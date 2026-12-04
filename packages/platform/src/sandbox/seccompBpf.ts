/**
 * Pure-TypeScript Linux Classic Seccomp-BPF (`struct sock_filter`) bytecode generator.
 *
 * Emits 8-byte little-endian BPF instructions (`{ code: uint16, jt: uint8, jf: uint8, k: uint32 }`)
 * ready for injection via `bwrap --seccomp <fd>` on `x64` (`AUDIT_ARCH_X86_64`) and `arm64` (`AUDIT_ARCH_AARCH64`).
 */

export const AUDIT_ARCH_X86_64 = 0xc000003e
export const AUDIT_ARCH_AARCH64 = 0xc00000b7
export const X32_SYSCALL_BIT = 0x40000000

export const SECCOMP_RET_KILL_PROCESS = 0x80000000
export const SECCOMP_RET_KILL_THREAD = 0x00000000
export const SECCOMP_RET_ERRNO = 0x00050000
export const SECCOMP_RET_ALLOW = 0x7fff0000
export const EPERM = 1
export const SECCOMP_RET_ERRNO_EPERM = (SECCOMP_RET_ERRNO | EPERM) >>> 0

export const AF_VSOCK = 40

// Classic BPF opcodes (<linux/bpf_common.h> & <linux/filter.h>)
export const BPF_LD_W_ABS = 0x20 // BPF_LD (0x00) | BPF_W (0x00) | BPF_ABS (0x20)
export const BPF_JMP_JA = 0x05 // BPF_JMP (0x05) | BPF_JA (0x00)
export const BPF_JMP_JEQ_K = 0x15 // BPF_JMP (0x05) | BPF_JEQ (0x10) | BPF_K (0x00)
export const BPF_JMP_JGE_K = 0x35 // BPF_JMP (0x05) | BPF_JGE (0x30) | BPF_K (0x00)
export const BPF_RET_K = 0x06 // BPF_RET (0x06) | BPF_K (0x00)

// Offsets inside Linux `struct seccomp_data` (<linux/seccomp.h>)
export const SECCOMP_DATA_OFFSET_NR = 0
export const SECCOMP_DATA_OFFSET_ARCH = 4
export const SECCOMP_DATA_OFFSET_ARGS0_LO = 16
export const SECCOMP_DATA_SIZE = 64
export const BPF_MAXINSNS = 4096

export type SeccompTargetArch = 'x64' | 'arm64'

export interface BlockedSyscallMap {
  readonly io_uring_setup: number
  readonly io_uring_enter: number
  readonly io_uring_register: number
  readonly ptrace: number
  readonly process_vm_readv: number
  readonly process_vm_writev: number
  readonly kexec_load: number
  readonly bpf: number
  readonly userfaultfd: number
  readonly socket: number
}

export const LINUX_SYSCALLS_X64: BlockedSyscallMap = {
  io_uring_setup: 425,
  io_uring_enter: 426,
  io_uring_register: 427,
  ptrace: 101,
  process_vm_readv: 310,
  process_vm_writev: 311,
  kexec_load: 246,
  bpf: 321,
  userfaultfd: 323,
  socket: 41,
} as const

export const LINUX_SYSCALLS_ARM64: BlockedSyscallMap = {
  io_uring_setup: 425,
  io_uring_enter: 426,
  io_uring_register: 427,
  ptrace: 117,
  process_vm_readv: 270,
  process_vm_writev: 271,
  kexec_load: 104,
  bpf: 280,
  userfaultfd: 282,
  socket: 198,
} as const

export interface SockFilterInstruction {
  code: number
  jt: number
  jf: number
  k: number
}

export interface SeccompBpfOptions {
  arch?: SeccompTargetArch
  blockVsock?: boolean
  archMismatchAction?: 'kill' | 'errno'
}

export function isSeccompArchSupported(arch: string = process.arch): arch is SeccompTargetArch {
  return arch === 'x64' || arch === 'arm64'
}

type SymbolicInsn =
  | { kind: 'stmt'; code: number; k: number; label?: string }
  | { kind: 'jump'; code: number; k: number; jtLabel: string; jfLabel: string; label?: string }

function assembleBpf(program: readonly SymbolicInsn[]): Buffer {
  const labels = new Map<string, number>()
  for (let idx = 0; idx < program.length; idx += 1) {
    const label = program[idx]!.label
    if (label) {
      if (labels.has(label)) {
        throw new Error(`Duplicate BPF label: ${label}`)
      }
      labels.set(label, idx)
    }
  }

  const resolveJumpDelta = (fromIdx: number, targetLabel: string): number => {
    const targetIdx = targetLabel === 'NEXT' ? fromIdx + 1 : labels.get(targetLabel)
    if (targetIdx === undefined) {
      throw new Error(`Unresolved BPF label: ${targetLabel}`)
    }
    const delta = targetIdx - (fromIdx + 1)
    if (delta < 0 || delta > 255) {
      throw new Error(`BPF relative jump out of uint8 bounds (${delta}) from ${fromIdx} to ${targetLabel}`)
    }
    return delta
  }

  const out = Buffer.alloc(program.length * 8)
  for (let idx = 0; idx < program.length; idx += 1) {
    const insn = program[idx]!
    const offset = idx * 8
    const jt = insn.kind === 'jump' ? resolveJumpDelta(idx, insn.jtLabel) : 0
    const jf = insn.kind === 'jump' ? resolveJumpDelta(idx, insn.jfLabel) : 0
    out.writeUInt16LE(insn.code & 0xffff, offset)
    out.writeUInt8(jt & 0xff, offset + 2)
    out.writeUInt8(jf & 0xff, offset + 3)
    out.writeUInt32LE(insn.k >>> 0, offset + 4)
  }
  return out
}

export function compileSeccompBpf(options: SeccompBpfOptions = {}): Buffer {
  const arch = options.arch ?? (process.arch as SeccompTargetArch)
  if (!isSeccompArchSupported(arch)) {
    throw new Error(`Unsupported Seccomp-BPF architecture "${arch}" (expected "x64" or "arm64")`)
  }

  const blockVsock = options.blockVsock ?? true
  const archMagic = arch === 'x64' ? AUDIT_ARCH_X86_64 : AUDIT_ARCH_AARCH64
  const syscalls = arch === 'x64' ? LINUX_SYSCALLS_X64 : LINUX_SYSCALLS_ARM64
  const mismatchRet = options.archMismatchAction === 'errno'
    ? SECCOMP_RET_ERRNO_EPERM
    : SECCOMP_RET_KILL_PROCESS

  const unconditionalBlocked: readonly number[] = [
    syscalls.io_uring_setup,
    syscalls.io_uring_enter,
    syscalls.io_uring_register,
    syscalls.ptrace,
    syscalls.process_vm_readv,
    syscalls.process_vm_writev,
    syscalls.kexec_load,
    syscalls.bpf,
    syscalls.userfaultfd,
  ]

  const insns: SymbolicInsn[] = [
    // 1. Validate seccomp_data.arch
    { kind: 'stmt', code: BPF_LD_W_ABS, k: SECCOMP_DATA_OFFSET_ARCH },
    { kind: 'jump', code: BPF_JMP_JEQ_K, k: archMagic, jtLabel: 'LOAD_NR', jfLabel: 'ARCH_MISMATCH' },
    { kind: 'stmt', code: BPF_RET_K, k: mismatchRet, label: 'ARCH_MISMATCH' },

    // 2. Load seccomp_data.nr
    { kind: 'stmt', code: BPF_LD_W_ABS, k: SECCOMP_DATA_OFFSET_NR, label: 'LOAD_NR' },
  ]

  // Reject x32 ABI syscalls (__X32_SYSCALL_BIT) on x86_64 to prevent syscall table confusion
  if (arch === 'x64') {
    insns.push({
      kind: 'jump',
      code: BPF_JMP_JGE_K,
      k: X32_SYSCALL_BIT,
      jtLabel: 'DENY_EPERM',
      jfLabel: 'NEXT',
    })
  }

  // 3. Block dangerous kernel attack-surface syscalls with EPERM
  for (const nr of unconditionalBlocked) {
    insns.push({
      kind: 'jump',
      code: BPF_JMP_JEQ_K,
      k: nr,
      jtLabel: 'DENY_EPERM',
      jfLabel: 'NEXT',
    })
  }

  // 4. Conditionally block socket(AF_VSOCK, ...) to prevent host/hypervisor VSOCK escape
  if (blockVsock) {
    insns.push(
      {
        kind: 'jump',
        code: BPF_JMP_JEQ_K,
        k: syscalls.socket,
        jtLabel: 'CHECK_VSOCK_DOMAIN',
        jfLabel: 'ALLOW',
      },
      // Load low 32 bits of args[0] (`int domain`), matching Linux kernel 32-bit int truncation
      {
        kind: 'stmt',
        code: BPF_LD_W_ABS,
        k: SECCOMP_DATA_OFFSET_ARGS0_LO,
        label: 'CHECK_VSOCK_DOMAIN',
      },
      {
        kind: 'jump',
        code: BPF_JMP_JEQ_K,
        k: AF_VSOCK,
        jtLabel: 'DENY_EPERM',
        jfLabel: 'ALLOW',
      },
    )
  }

  // 5. Default allow & shared EPERM return block
  insns.push(
    { kind: 'stmt', code: BPF_RET_K, k: SECCOMP_RET_ALLOW, label: 'ALLOW' },
    { kind: 'stmt', code: BPF_RET_K, k: SECCOMP_RET_ERRNO_EPERM, label: 'DENY_EPERM' },
  )

  return assembleBpf(insns)
}

export function decodeSeccompBpfInstructions(bytecode: Buffer): SockFilterInstruction[] {
  if (bytecode.length === 0 || bytecode.length % 8 !== 0) {
    throw new Error(`Invalid BPF bytecode length ${bytecode.length} (must be a positive multiple of 8 bytes)`)
  }
  const count = bytecode.length / 8
  const instructions: SockFilterInstruction[] = []
  for (let i = 0; i < count; i += 1) {
    const off = i * 8
    instructions.push({
      code: bytecode.readUInt16LE(off),
      jt: bytecode.readUInt8(off + 2),
      jf: bytecode.readUInt8(off + 3),
      k: bytecode.readUInt32LE(off + 4),
    })
  }
  return instructions
}

export function validateSeccompBpfProgram(bytecode: Buffer): { valid: boolean; reason?: string; instructionCount: number } {
  if (bytecode.length === 0 || bytecode.length % 8 !== 0) {
    return { valid: false, reason: `Bytecode length (${bytecode.length}) is not a positive multiple of 8`, instructionCount: 0 }
  }
  const insns = decodeSeccompBpfInstructions(bytecode)
  if (insns.length > BPF_MAXINSNS) {
    return { valid: false, reason: `Instruction count (${insns.length}) exceeds BPF_MAXINSNS (${BPF_MAXINSNS})`, instructionCount: insns.length }
  }

  for (let pc = 0; pc < insns.length; pc += 1) {
    const insn = insns[pc]!
    if (insn.code === BPF_LD_W_ABS) {
      if (insn.k % 4 !== 0 || insn.k >= SECCOMP_DATA_SIZE) {
        return { valid: false, reason: `Invalid seccomp_data load offset ${insn.k} at pc=${pc}`, instructionCount: insns.length }
      }
    } else if (insn.code === BPF_JMP_JEQ_K || insn.code === BPF_JMP_JGE_K) {
      const trueTarget = pc + 1 + insn.jt
      const falseTarget = pc + 1 + insn.jf
      if (trueTarget >= insns.length || falseTarget >= insns.length) {
        return {
          valid: false,
          reason: `Out-of-bounds jump target at pc=${pc} (jt->${trueTarget}, jf->${falseTarget}, len=${insns.length})`,
          instructionCount: insns.length,
        }
      }
    } else if (insn.code === BPF_JMP_JA) {
      const target = pc + 1 + insn.k
      if (target >= insns.length) {
        return { valid: false, reason: `Out-of-bounds unconditional jump at pc=${pc} (->${target})`, instructionCount: insns.length }
      }
    } else if (insn.code === BPF_RET_K) {
      // Valid return instruction
    } else {
      return { valid: false, reason: `Unsupported classic BPF opcode 0x${insn.code.toString(16)} at pc=${pc}`, instructionCount: insns.length }
    }
  }

  const last = insns[insns.length - 1]!
  if (last.code !== BPF_RET_K) {
    return { valid: false, reason: 'Final BPF instruction must be BPF_RET_K', instructionCount: insns.length }
  }
  return { valid: true, instructionCount: insns.length }
}

export interface SeccompSimulationInput {
  nr: number
  arch: number
  instructionPointer?: bigint
  args?: readonly (number | bigint)[]
}

export function simulateSeccompBpf(bytecode: Buffer, input: SeccompSimulationInput): number {
  const check = validateSeccompBpfProgram(bytecode)
  if (!check.valid) {
    throw new Error(`Invalid Seccomp-BPF program: ${check.reason}`)
  }
  const data = Buffer.alloc(SECCOMP_DATA_SIZE)
  data.writeInt32LE(input.nr | 0, SECCOMP_DATA_OFFSET_NR)
  data.writeUInt32LE(input.arch >>> 0, SECCOMP_DATA_OFFSET_ARCH)
  data.writeBigUInt64LE(input.instructionPointer ?? 0n, 8)
  const args = input.args ?? []
  for (let i = 0; i < Math.min(6, args.length); i += 1) {
    const raw = args[i]!
    const asBig = typeof raw === 'bigint' ? BigInt.asUintN(64, raw) : BigInt(raw >>> 0)
    data.writeBigUInt64LE(asBig, 16 + i * 8)
  }

  const insns = decodeSeccompBpfInstructions(bytecode)
  let accumulator = 0
  let pc = 0
  while (pc < insns.length) {
    const insn = insns[pc]!
    switch (insn.code) {
      case BPF_LD_W_ABS:
        accumulator = data.readUInt32LE(insn.k)
        pc += 1
        break
      case BPF_JMP_JA:
        pc = pc + 1 + insn.k
        break
      case BPF_JMP_JEQ_K:
        pc = pc + 1 + ((accumulator >>> 0) === (insn.k >>> 0) ? insn.jt : insn.jf)
        break
      case BPF_JMP_JGE_K:
        pc = pc + 1 + ((accumulator >>> 0) >= (insn.k >>> 0) ? insn.jt : insn.jf)
        break
      case BPF_RET_K:
        return insn.k >>> 0
      default:
        throw new Error(`Unsupported BPF opcode 0x${insn.code.toString(16)}`)
    }
  }
  throw new Error('Seccomp-BPF execution fell off end of program without return')
}
