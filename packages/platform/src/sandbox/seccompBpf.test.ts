import { describe, expect, it } from 'vitest'
import {
  AF_VSOCK,
  AUDIT_ARCH_AARCH64,
  AUDIT_ARCH_X86_64,
  compileSeccompBpf,
  decodeSeccompBpfInstructions,
  LINUX_SYSCALLS_ARM64,
  LINUX_SYSCALLS_X64,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO_EPERM,
  SECCOMP_RET_KILL_PROCESS,
  simulateSeccompBpf,
  validateSeccompBpfProgram,
  X32_SYSCALL_BIT,
} from './seccompBpf'

describe('Linux Inline Seccomp-BPF Bytecode Generator', () => {
  it('emits valid 8-byte little-endian sock_filter frames for x64 and arm64 with legal jump offsets', () => {
    const x64Prog = compileSeccompBpf({ arch: 'x64', blockVsock: true })
    const arm64Prog = compileSeccompBpf({ arch: 'arm64', blockVsock: true })

    expect(x64Prog.length % 8).toBe(0)
    expect(arm64Prog.length % 8).toBe(0)

    const x64Valid = validateSeccompBpfProgram(x64Prog)
    const arm64Valid = validateSeccompBpfProgram(arm64Prog)
    expect(x64Valid).toEqual({ valid: true, instructionCount: x64Prog.length / 8 })
    expect(arm64Valid).toEqual({ valid: true, instructionCount: arm64Prog.length / 8 })

    const x64Insns = decodeSeccompBpfInstructions(x64Prog)
    const arm64Insns = decodeSeccompBpfInstructions(arm64Prog)
    expect(x64Insns[1]?.k).toBe(AUDIT_ARCH_X86_64)
    expect(arm64Insns[1]?.k).toBe(AUDIT_ARCH_AARCH64)
  })

  it('rejects foreign syscall architectures and x86_64 x32 ABI syscalls', () => {
    const x64Kill = compileSeccompBpf({ arch: 'x64', blockVsock: true })
    const x64Errno = compileSeccompBpf({ arch: 'x64', blockVsock: true, archMismatchAction: 'errno' })
    const arm64Kill = compileSeccompBpf({ arch: 'arm64', blockVsock: true })

    // ia32 (0x40000003) or arm64 on x64 filter -> killed / EPERM
    expect(simulateSeccompBpf(x64Kill, { arch: 0x40000003, nr: 1 })).toBe(SECCOMP_RET_KILL_PROCESS)
    expect(simulateSeccompBpf(x64Errno, { arch: AUDIT_ARCH_AARCH64, nr: 1 })).toBe(SECCOMP_RET_ERRNO_EPERM)
    expect(simulateSeccompBpf(arm64Kill, { arch: AUDIT_ARCH_X86_64, nr: 64 })).toBe(SECCOMP_RET_KILL_PROCESS)

    // x32 syscall bit on x86_64 -> EPERM
    expect(simulateSeccompBpf(x64Kill, { arch: AUDIT_ARCH_X86_64, nr: X32_SYSCALL_BIT | 1 })).toBe(SECCOMP_RET_ERRNO_EPERM)
  })

  it('returns SECCOMP_RET_ERRNO | EPERM for io_uring, ptrace, process_vm_*, kexec_load, bpf, and userfaultfd on both architectures', () => {
    const x64Prog = compileSeccompBpf({ arch: 'x64', blockVsock: true })
    const arm64Prog = compileSeccompBpf({ arch: 'arm64', blockVsock: true })

    const blockedNames = [
      'io_uring_setup',
      'io_uring_enter',
      'io_uring_register',
      'ptrace',
      'process_vm_readv',
      'process_vm_writev',
      'kexec_load',
      'bpf',
      'userfaultfd',
    ] as const

    for (const name of blockedNames) {
      expect(
        simulateSeccompBpf(x64Prog, { arch: AUDIT_ARCH_X86_64, nr: LINUX_SYSCALLS_X64[name] }),
        `x64 ${name}`,
      ).toBe(SECCOMP_RET_ERRNO_EPERM)

      expect(
        simulateSeccompBpf(arm64Prog, { arch: AUDIT_ARCH_AARCH64, nr: LINUX_SYSCALLS_ARM64[name] }),
        `arm64 ${name}`,
      ).toBe(SECCOMP_RET_ERRNO_EPERM)
    }

    // Standard syscalls (read=0/63, write=1/64, openat=257/56, execve=59/221) remain allowed
    for (const safeNr of [0, 1, 9, 59, 257]) {
      expect(simulateSeccompBpf(x64Prog, { arch: AUDIT_ARCH_X86_64, nr: safeNr })).toBe(SECCOMP_RET_ALLOW)
    }
    for (const safeNr of [56, 63, 64, 221, 222]) {
      expect(simulateSeccompBpf(arm64Prog, { arch: AUDIT_ARCH_AARCH64, nr: safeNr })).toBe(SECCOMP_RET_ALLOW)
    }
  })

  it('blocks socket(AF_VSOCK) when blockVsock=true (including high-bit register smuggling) and allows other socket families', () => {
    const x64Blocked = compileSeccompBpf({ arch: 'x64', blockVsock: true })
    const arm64Blocked = compileSeccompBpf({ arch: 'arm64', blockVsock: true })
    const x64Open = compileSeccompBpf({ arch: 'x64', blockVsock: false })

    // AF_VSOCK (40) -> EPERM when blockVsock=true
    expect(
      simulateSeccompBpf(x64Blocked, { arch: AUDIT_ARCH_X86_64, nr: LINUX_SYSCALLS_X64.socket, args: [AF_VSOCK, 1, 0] }),
    ).toBe(SECCOMP_RET_ERRNO_EPERM)
    expect(
      simulateSeccompBpf(arm64Blocked, { arch: AUDIT_ARCH_AARCH64, nr: LINUX_SYSCALLS_ARM64.socket, args: [AF_VSOCK, 1, 0] }),
    ).toBe(SECCOMP_RET_ERRNO_EPERM)

    // Upper 32-bit register smuggling ((1n << 32n) | 40n) still truncated to AF_VSOCK by kernel int -> must also return EPERM
    expect(
      simulateSeccompBpf(x64Blocked, {
        arch: AUDIT_ARCH_X86_64,
        nr: LINUX_SYSCALLS_X64.socket,
        args: [(1n << 32n) | BigInt(AF_VSOCK), 1, 0],
      }),
    ).toBe(SECCOMP_RET_ERRNO_EPERM)

    // AF_UNIX (1), AF_INET (2), AF_INET6 (10) -> ALLOW
    for (const domain of [1, 2, 10]) {
      expect(
        simulateSeccompBpf(x64Blocked, { arch: AUDIT_ARCH_X86_64, nr: LINUX_SYSCALLS_X64.socket, args: [domain, 1, 0] }),
      ).toBe(SECCOMP_RET_ALLOW)
      expect(
        simulateSeccompBpf(arm64Blocked, { arch: AUDIT_ARCH_AARCH64, nr: LINUX_SYSCALLS_ARM64.socket, args: [domain, 1, 0] }),
      ).toBe(SECCOMP_RET_ALLOW)
    }

    // When blockVsock=false, AF_VSOCK is allowed
    expect(
      simulateSeccompBpf(x64Open, { arch: AUDIT_ARCH_X86_64, nr: LINUX_SYSCALLS_X64.socket, args: [AF_VSOCK, 1, 0] }),
    ).toBe(SECCOMP_RET_ALLOW)
  })
})
