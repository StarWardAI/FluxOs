#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const targetArg = process.argv[2]
if (!targetArg) {
  process.stderr.write('Usage: binaryTriage.mjs <binary-or-artifact-path>\n')
  process.exit(2)
}

const filePath = resolve(targetArg)
let fileStat
try { fileStat = statSync(filePath) } catch {}
if (!fileStat || !fileStat.isFile()) {
  process.stderr.write(`File not found: ${filePath}\n`)
  process.exit(1)
}
if (fileStat.size > 64 * 1024 * 1024) {
  process.stderr.write(`Binary exceeds 64 MB triage size limit (${fileStat.size} bytes): ${filePath}\n`)
  process.exit(1)
}

const buf = readFileSync(filePath)
const sha256 = createHash('sha256').update(buf).digest('hex')

function parseFormat(b) {
  if (b.length >= 20 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) {
    const is64 = b[4] === 2
    const le = b[5] === 1
    const u16 = off => le ? b.readUInt16LE(off) : b.readUInt16BE(off)
    const eType = u16(16)
    const machine = u16(18)
    const archMap = { 3: 'x86', 62: 'x86_64', 40: 'ARM', 183: 'AArch64', 243: 'RISC-V' }
    return {
      format: is64 ? 'ELF64' : 'ELF32',
      endian: le ? 'little' : 'big',
      architecture: archMap[machine] || `machine-${machine}`,
      pieCandidate: eType === 3,
    }
  }
  if (b.length >= 8) {
    const magicBE = b.readUInt32BE(0)
    const magicLE = b.readUInt32LE(0)
    if (magicLE === 0xfeedfacf || magicBE === 0xfeedfacf) {
      const le = magicLE === 0xfeedfacf
      const cpu = (le ? b.readUInt32LE(4) : b.readUInt32BE(4))
      const flags = b.length >= 28 ? (le ? b.readUInt32LE(24) : b.readUInt32BE(24)) : 0
      return {
        format: 'Mach-O 64-bit',
        endian: le ? 'little' : 'big',
        architecture: cpu === 0x0100000c ? 'arm64' : cpu === 0x01000007 ? 'x86_64' : `cpu-0x${cpu.toString(16)}`,
        pieCandidate: Boolean(flags & 0x200000),
      }
    }
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
      return { format: 'Mach-O Universal (Fat)', endian: 'big', architecture: 'multi-arch' }
    }
  }
  if (b.length >= 64 && b[0] === 0x4d && b[1] === 0x5a) {
    const peOff = b.readUInt32LE(0x3c)
    if (peOff + 6 <= b.length && b.subarray(peOff, peOff + 4).toString('ascii') === 'PE\0\0') {
      const machine = b.readUInt16LE(peOff + 4)
      return {
        format: 'PE/COFF',
        endian: 'little',
        architecture: machine === 0x8664 ? 'x86_64' : machine === 0xaa64 ? 'arm64' : machine === 0x014c ? 'x86' : `0x${machine.toString(16)}`,
      }
    }
  }
  return { format: 'Raw / Unknown Binary', architecture: 'unknown' }
}

const strings = []
let current = ''
for (let i = 0; i < Math.min(buf.length, 4 * 1024 * 1024); i++) {
  const byte = buf[i]
  if (byte >= 0x20 && byte <= 0x7e) {
    current += String.fromCharCode(byte)
  } else {
    if (current.length >= 5) strings.push(current)
    current = ''
  }
}
if (current.length >= 5) strings.push(current)

const urls = strings.filter(s => /https?:\/\/[^\s"'<>]+/i.test(s)).slice(0, 20)
const flagHints = strings.filter(s => /(?:flag\{|ctf\{|secret|password|apikey|private_key)/i.test(s)).slice(0, 20)
const dangerousSinks = strings.filter(s => /\b(?:system|popen|execve|strcpy|sprintf|gets|scanf|VirtualAlloc|LoadLibrary|ptrace)\b/.test(s)).slice(0, 25)
const securityMarkers = {
  stackCanary: strings.some(s => s.includes('__stack_chk_fail') || s.includes('__security_check_cookie')),
  fortifySource: strings.some(s => s.includes('_chk@') || s.includes('__fortify_fail')),
  debugSymbolsHint: strings.some(s => s.includes('.debug_info') || s.includes('.symtab')),
}

process.stdout.write(JSON.stringify({
  tool: 'binary-elf-macho-triage',
  file: filePath,
  sizeBytes: buf.length,
  sha256,
  header: parseFormat(buf),
  securityMarkers,
  extractedStringCount: strings.length,
  interesting: {
    urls,
    flagOrSecretHints: flagHints,
    dangerousSinks: [...new Set(dangerousSinks)],
    sampleStrings: strings.slice(0, 30),
  },
}, null, 2) + '\n')
