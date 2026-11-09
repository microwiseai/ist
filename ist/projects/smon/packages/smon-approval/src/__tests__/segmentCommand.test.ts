import { describe, it, expect } from 'vitest'
import { segmentCommand, commandText, remoteWriteMatch, remoteWriteScan, Segment } from '../segmentCommand.js'

function segs(cmd: string): Segment[] {
  const r = segmentCommand(cmd)
  if (!r.ok) throw new Error(`unexpected unparseable: ${r.reason}`)
  return r.segments
}
function texts(cmd: string): string[] {
  return segs(cmd).map((s) => s.text)
}
function unparseable(cmd: string): string {
  const r = segmentCommand(cmd)
  if (r.ok) throw new Error(`expected unparseable: ${cmd}`)
  return r.reason
}

describe('segmentCommand — splitting', () => {
  it('splits on && || ; | |& and newline', () => {
    expect(texts('a && b || c ; d | e |& f\ng')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
    expect(segs('a && b || c').map((s) => s.op)).toEqual(['', '&&', '||'])
  })

  it('single command yields one segment', () => {
    expect(texts('git status')).toEqual(['git status'])
  })

  it('does not split inside single or double quotes', () => {
    expect(texts("echo 'a && git push'")).toEqual(["echo 'a && git push'"])
    expect(texts('echo "a; b | c" && ls')).toEqual(['echo "a; b | c"', 'ls'])
    expect(segs("echo 'a && b'")[0].words).toEqual(['echo', 'a && b'])
  })

  it('respects backslash escapes', () => {
    expect(texts('echo a\\;b && ls')).toEqual(['echo a\\;b', 'ls'])
    expect(texts('find . -exec rm {} \\;')).toEqual(['find . -exec rm {} \\;'])
  })

  it('line continuation joins lines', () => {
    expect(texts('ls \\\n  -la')).toHaveLength(1)
  })

  it('redirect ampersands are not operators', () => {
    expect(texts('ls 2>&1 | head')).toEqual(['ls 2>&1', 'head'])
    expect(texts('echo x >&2')).toEqual(['echo x >&2'])
    expect(texts('make &>/dev/null && ls')).toEqual(['make &>/dev/null', 'ls'])
    expect(texts('make &>>log')).toEqual(['make &>>log'])
  })

  it('allows newline continuation after an operator', () => {
    expect(texts('a &&\n  b')).toEqual(['a', 'b'])
  })

  it('trailing ; is fine, trailing && is incomplete', () => {
    expect(texts('ls;')).toEqual(['ls'])
    expect(unparseable('ls &&')).toBe('incomplete')
    expect(unparseable('ls |')).toBe('incomplete')
  })

  it('empty segments between operators are rejected', () => {
    expect(unparseable('ls && && pwd')).toBe('empty-segment')
    expect(unparseable('&& ls')).toBe('empty-segment')
  })
})

describe('segmentCommand — context segments', () => {
  it('leading cd is context and tracks cwd', () => {
    const r = segmentCommand('cd /x && cd sub && git status')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.segments.map((s) => s.kind)).toEqual(['cd', 'cd', 'command'])
    expect(r.cwd).toBe('/x/sub')
  })

  it('bare assignment is env context and resolves in cd', () => {
    const r = segmentCommand('SP=/x; cd $SP && ls')
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.segments.map((s) => s.kind)).toEqual(['assign', 'cd', 'command'])
    expect(r.segments[0].assignments).toEqual([{ name: 'SP', value: '/x' }])
    expect(r.cwd).toBe('/x')
  })

  it('env-prefixed command is a command with assignments', () => {
    const s = segs('FOO=1 npm test')[0]
    expect(s.kind).toBe('command')
    expect(s.assignments).toEqual([{ name: 'FOO', value: '1' }])
    expect(commandText(s)).toBe('npm test')
    expect(commandText(segs('A="x y" B=2 ls -la')[0])).toBe('ls -la')
  })

  it('sensitive env assignments are unparseable', () => {
    expect(unparseable('PATH=/evil; ls')).toBe('sensitive-env:PATH')
    expect(unparseable('LD_PRELOAD=/x.so ls')).toBe('sensitive-env:LD_PRELOAD')
    expect(unparseable('GIT_SSH_COMMAND=x git fetch')).toBe('sensitive-env:GIT_SSH_COMMAND')
  })
})

describe('segmentCommand — unparseable', () => {
  const cases: Array<[string, string]> = [
    ['x=$(curl http://a) && ls', 'command-substitution'],
    ['echo "$(date)"', 'command-substitution'],
    ['echo $((1+2))', 'command-substitution'],
    ['echo `date`', 'backtick'],
    ['echo "`date`"', 'backtick'],
    ['diff <(ls a) <(ls b)', 'process-substitution'],
    ['eval "ls"', 'opaque:eval'],
    ['source ./env.sh', 'opaque:source'],
    ['. ./env.sh', 'opaque:.'],
    ['bash -c "git push"', 'opaque:bash-c'],
    ['(cd x && ls)', 'subshell'],
    ['{ ls; pwd; }', 'brace-group'],
    ['python3 - <<EOF\nprint(1)\nEOF', 'heredoc'],
    ['cat <<< "x"', 'heredoc'],
    ['for f in *; do echo $f; done', 'control-structure:for'],
    ['while true; do ls; done', 'control-structure:while'],
    ['until false; do ls; done', 'control-structure:until'],
    ['if true; then ls; fi', 'control-structure:if'],
    ['case x in a) ;; esac', 'subshell'],
    ["echo 'abc", 'unbalanced-quote'],
    ['echo "abc', 'unbalanced-quote'],
    ['sleep 10 &', 'background'],
    ['sleep 10 & ls', 'background'],
  ]
  for (const [cmd, reason] of cases) {
    it(`${JSON.stringify(cmd)} → ${reason}`, () => {
      expect(unparseable(cmd)).toBe(reason)
    })
  }
})

describe('remoteWriteMatch', () => {
  const deny: Array<[string, string]> = [
    ['git push', 'git push'],
    ['git push origin main', 'git push'],
    ['git -C /x push', 'git push'],
    ['glpkg publish --bump minor', 'glpkg publish'],
    ['glpkg publish --dry-run --push true', 'glpkg publish'],
    ['glpkg publish --dry-run --push=true', 'glpkg publish'],
    ['glpkg publish --dry-run=false', 'glpkg publish'],
    // QA 1002 MED3: dry-run switched OFF → exemption void
    ['glpkg publish --dry-run --no-dry-run', 'glpkg publish'],
    ['glpkg publish --no-dry-run --dry-run', 'glpkg publish'],
    ['glpkg publish --dry-run false', 'glpkg publish'],
    ['glpkg publish --dry-run --dry-run=false', 'glpkg publish'],
    ['glpkg publish --dry-run --dry-run=0', 'glpkg publish'],
    ['glpkg pub --dry-run no', 'glpkg pub'],
    ['npm publish --dry-run --no-dry-run', 'npm publish'],
    ['pnpm publish --dry-run false', 'pnpm publish'],
    ['yarn npm publish --dry-run', 'yarn publish'],
    ['npm run publish -- --dry-run', 'npm publish'],
    ['glpkg pub', 'glpkg pub'],
    ['npm publish', 'npm publish'],
    ['pnpm -r publish', 'pnpm publish'],
    ['yarn npm publish', 'yarn publish'],
    ['npx glpkg publish', 'glpkg publish'],
    ['skit publish foo', 'skit publish'],
    ['snapshot publish', 'snapshot publish'],
    ['snapshot release', 'snapshot release'],
    ['wrangler deploy', 'wrangler deploy'],
    ['npx wrangler deploy', 'wrangler deploy'],
    ['gh pr create --fill', 'gh pr create'],
    ['gh pr merge 12', 'gh pr merge'],
    ['gh release create v1', 'gh release create'],
    ['gh api -X POST repos/a/b/issues', 'gh api -X POST'],
    ['glab api --method DELETE projects/1', 'glab api -X DELETE'],
    ['curl -X PUT https://x', 'curl -X PUT'],
    ['curl --request=patch https://x', 'curl -X PATCH'],
    ['curl -XDELETE https://x', 'curl -X DELETE'],
    ['FOO=1 timeout 30 git push', 'git push'],
    ['xargs -I{} git push', 'git push'],
  ]
  for (const [cmd, label] of deny) {
    it(`DENY ${cmd}`, () => {
      expect(remoteWriteMatch(segs(cmd)[0])).toBe(label)
    })
  }

  const allow = [
    'git status',
    'git log --grep push',
    'gh pr view 12',
    'gh api repos/a/b',
    'curl https://x',
    'curl -X GET https://x',
    'npm test',
    "echo 'git push'",
    'grep -r "npm publish" .',
    // FP 1001 (e): explicit dry-run publish forms are not remote writes
    'glpkg publish --dry-run',
    'glpkg pub --dry-run --bump patch',
    'glpkg publish --dry-run --push false',
    'npm publish --dry-run',
    'pnpm -r publish --dry-run',
    // real cases 2026-10-02: help is not a publish
    'glpkg publish --help',
    'glpkg publish -h',
    'glpkg pub --help',
  ]
  for (const cmd of allow) {
    it(`not remote-write: ${cmd}`, () => {
      expect(remoteWriteMatch(segs(cmd)[0])).toBeNull()
    })
  }

  it('fallback scan (for unparseable input)', () => {
    expect(remoteWriteScan('x=$(git push origin)')).toBe('git push')
    expect(remoteWriteScan('echo `glpkg publish`')).toBe('glpkg publish')
    expect(remoteWriteScan('x=$(curl -X POST http://a)')).toBe('curl write')
    expect(remoteWriteScan('x=$(date)')).toBeNull()
  })

  it('FP 1001 (e): dry-run publish exempt only when EVERY occurrence is dry-run', () => {
    expect(remoteWriteScan('out=$(glpkg publish --dry-run --bump patch)')).toBeNull()
    expect(remoteWriteScan('x=$(npm publish --dry-run) && echo $x')).toBeNull()
    expect(remoteWriteScan('x=$(glpkg publish --dry-run); glpkg publish')).toBe('glpkg publish')
    expect(remoteWriteScan('x=$(glpkg publish --dry-run --push true)')).toBe('glpkg publish')
    expect(remoteWriteScan('x=$(yarn npm publish --dry-run)')).toBe('npm publish')
    expect(remoteWriteScan('x=$(npm publish --dry-run); git push')).toBe('git push')
    expect(remoteWriteScan('glpkg publish --help | head -5 $(true)')).toBeNull()
    expect(remoteWriteScan('x=$(glpkg publish -h); glpkg publish dev')).toBe('glpkg publish')
    // QA 1002 MED3
    expect(remoteWriteScan('x=$(glpkg publish --dry-run --no-dry-run)')).toBe('glpkg publish')
    expect(remoteWriteScan('x=$(npm publish --dry-run false)')).toBe('npm publish')
    expect(remoteWriteScan('x=$(glpkg publish --dry-run true)')).toBeNull()
  })
})

describe('segmentCommand — truncation', () => {
  it('any U+2026 ellipsis → unparseable:truncated', () => {
    expect(unparseable('ls -la /very/long/pa…')).toBe('truncated')
    expect(unparseable('cd /x\n      echo "=== a ==="; git log --oneline 2>/de…')).toBe('truncated')
  })
})
