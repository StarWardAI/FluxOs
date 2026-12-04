import { describe, expect, it } from 'vitest'
import { decodeAnsiCString, deobfuscateShellCommand } from './deobfuscate'
import { parseBashAst } from './bashAst'

describe('bashAst & deobfuscate (SPEC-25 §2.1)', () => {
  it('expands static unquoted POSIX/Zsh brace expressions while preserving quoted braces and JSON', () => {
    const rmBrace = parseBashAst('{rm,-rf,/}')
    expect(rmBrace.kind).toBe('ok')
    if (rmBrace.kind === 'ok') {
      expect(rmBrace.commands[0]?.argv).toEqual(['rm', '-rf', '/'])
      expect(rmBrace.commands[0]?.hasBraceExpansion).toBe(true)
    }

    const quotedInsideBraces = parseBashAst('{"rm","-rf","/"}')
    expect(quotedInsideBraces.kind).toBe('ok')
    if (quotedInsideBraces.kind === 'ok') {
      expect(quotedInsideBraces.commands[0]?.argv).toEqual(['rm', '-rf', '/'])
    }

    const gitHookBraces = parseBashAst('cp payload .git/{hooks,info}/pre-commit')
    expect(gitHookBraces.kind).toBe('ok')
    if (gitHookBraces.kind === 'ok') {
      expect(gitHookBraces.commands[0]?.argv).toEqual([
        'cp',
        'payload',
        '.git/hooks/pre-commit',
        '.git/info/pre-commit',
      ])
    }

    const charSeq = parseBashAst('{r..r}{m..m} -rf /')
    expect(charSeq.kind).toBe('ok')
    if (charSeq.kind === 'ok') {
      expect(charSeq.commands[0]?.argv).toEqual(['rm', '-rf', '/'])
    }

    // Single-quoted & double-quoted JSON / brace literals MUST NOT expand
    const jsonEcho = parseBashAst(`echo '{"a":1,"b":2}'`)
    expect(jsonEcho.kind).toBe('ok')
    if (jsonEcho.kind === 'ok') {
      expect(jsonEcho.commands[0]?.argv).toEqual(['echo', '{"a":1,"b":2}'])
      expect(jsonEcho.commands[0]?.hasBraceExpansion).toBeUndefined()
    }

    const curlJson = parseBashAst(`curl -X POST https://api.example.com -d '{"k":"v","arr":[1,2]}'`)
    expect(curlJson.kind).toBe('ok')
    if (curlJson.kind === 'ok') {
      expect(curlJson.commands[0]?.argv).toEqual([
        'curl',
        '-X',
        'POST',
        'https://api.example.com',
        '-d',
        '{"k":"v","arr":[1,2]}',
      ])
    }

    const doubleQuotedBrace = parseBashAst('echo "{rm,-rf,/}"')
    expect(doubleQuotedBrace.kind).toBe('ok')
    if (doubleQuotedBrace.kind === 'ok') {
      expect(doubleQuotedBrace.commands[0]?.argv).toEqual(['echo', '{rm,-rf,/}'])
      expect(doubleQuotedBrace.commands[0]?.hasBraceExpansion).toBeUndefined()
    }

    // Non-comma, non-sequence braces like `{}` and `HEAD@{0}` stay literal
    const findPlaceholder = parseBashAst('find . -exec echo {} +')
    expect(findPlaceholder.kind).toBe('ok')
    if (findPlaceholder.kind === 'ok') {
      expect(findPlaceholder.commands[0]?.argv).toEqual(['find', '.', '-exec', 'echo', '{}', '+'])
    }

    const gitReflog = parseBashAst('git show HEAD@{0}')
    expect(gitReflog.kind).toBe('ok')
    if (gitReflog.kind === 'ok') {
      expect(gitReflog.commands[0]?.argv).toEqual(['git', 'show', 'HEAD@{0}'])
    }
  })

  it('caps brace expansion at 32 combinations and marks unbounded/dynamic sequences with hasDynamicExpansion', () => {
    const seqOverflow = parseBashAst('echo {1..1000}')
    expect(seqOverflow.kind).toBe('ok')
    if (seqOverflow.kind === 'ok') {
      expect(seqOverflow.commands[0]?.hasDynamicExpansion).toBe(true)
    }

    const productOverflow = parseBashAst('echo {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}')
    expect(productOverflow.kind).toBe('ok')
    if (productOverflow.kind === 'ok') {
      expect(productOverflow.commands[0]?.hasDynamicExpansion).toBe(true)
      expect(productOverflow.commands[0]!.argv.length).toBeLessThanOrEqual(33)
    }

    const dynSeq = parseBashAst('echo {1..$MAX}')
    expect(dynSeq.kind).toBe('ok')
    if (dynSeq.kind === 'ok') {
      expect(dynSeq.commands[0]?.hasDynamicExpansion).toBe(true)
    }
  })

  it('decodes static ANSI-C $\'...\' escapes into literal AST tokens', () => {
    expect(decodeAnsiCString('\\x72\\x6d').value).toBe('rm')
    expect(decodeAnsiCString('\\162\\155').value).toBe('rm')

    for (const cmd of [`$'rm' -rf /`, `$'\\x72\\x6d' -rf /`, `$'\\162\\155' -rf /`]) {
      const parsed = parseBashAst(cmd)
      expect(parsed.kind).toBe('ok')
      if (parsed.kind === 'ok') {
        expect(parsed.commands[0]?.argv).toEqual(['rm', '-rf', '/'])
        expect(parsed.commands[0]?.hasDynamicCommandName).toBe(false)
      }
    }
  })

  it('propagates shell function calls with positional arguments ($@, $1..$9) and guards recursion', () => {
    const fnCall = parseBashAst('f() { rm "$@"; }; f -rf /')
    expect(fnCall.kind).toBe('ok')
    if (fnCall.kind === 'ok') {
      expect(fnCall.commands.map(c => c.argv)).toContainEqual(['rm', '-rf', '/'])
    }

    const posCall = parseBashAst('wipe() { $1 $2 "$3"; }; wipe rm -rf /')
    expect(posCall.kind).toBe('ok')
    if (posCall.kind === 'ok') {
      expect(posCall.commands.map(c => c.argv)).toContainEqual(['rm', '-rf', '/'])
    }

    const recursive = parseBashAst('loop() { loop "$@"; }; loop -rf /')
    expect(recursive.kind).toBe('ok')
  })

  it('normalizes backslash escapes, quote concatenation, backslash-newlines, and IFS without corrupting normal quotes', () => {
    expect(deobfuscateShellCommand('r\\m -\\r\\f /')).toMatchObject({
      normalized: 'rm -rf /',
      wasObfuscated: true,
    })
    expect(deobfuscateShellCommand('"r"\'m\' "-r"f /')).toMatchObject({
      normalized: 'rm -rf /',
      wasObfuscated: true,
    })
    expect(deobfuscateShellCommand('r""m -rf /')).toMatchObject({
      normalized: 'rm -rf /',
      wasObfuscated: true,
    })
    expect(deobfuscateShellCommand('r\\\nm -rf /')).toMatchObject({
      normalized: 'rm -rf /',
      wasObfuscated: true,
    })
    expect(deobfuscateShellCommand('rm${IFS}-rf${IFS}/')).toMatchObject({
      normalized: 'rm -rf /',
      wasObfuscated: true,
    })

    // Safe normal commands must NOT trigger false-positive wasObfuscated
    expect(deobfuscateShellCommand(`echo '{"a":1,"b":2}'`).wasObfuscated).toBe(false)
    expect(deobfuscateShellCommand('git log --format="%H %s" -n 5').wasObfuscated).toBe(false)
    expect(deobfuscateShellCommand('NODE_ENV="test" npm test').wasObfuscated).toBe(false)
  })
})
