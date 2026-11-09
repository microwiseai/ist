import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseCommandBlock, normalizeCommand, targetSig, commandContains, screenSig, TARGET_SIG_RE } from './dialogParse.js'
import { PUBLISH_DIALOG, DASH, RULE } from './screens.test.fixture.js'

describe('targetSig (smon-core contract, schemaVersion 1)', () => {
  const vectors = JSON.parse(readFileSync(join(__dirname, '..', 'test', 'fixtures', 'targetSig.v1.json'), 'utf-8'))

  it('the vector file comes from smon-core targetSig()', () => {
    expect(vectors.source).toMatch(/^@ist\/smon-core@/)
    expect(vectors.vectors.length).toBeGreaterThanOrEqual(10)
  })

  for (const v of JSON.parse(readFileSync(join(__dirname, '..', 'test', 'fixtures', 'targetSig.v1.json'), 'utf-8')).vectors as { target: string; sig: string }[]) {
    it(`matches smon-core for ${JSON.stringify(v.target).slice(0, 50)}`, () => {
      expect(targetSig(v.target)).toBe(v.sig)
      expect(v.sig).toMatch(TARGET_SIG_RE)
    })
  }

  it('literal from smon-core denyWatch.test.ts', () => {
    expect(targetSig('echo hi')).toBe('ts1:0955c2ea80eae312')
  })

  it('normalizeCommand removes every whitespace and │, nothing else', () => {
    expect(normalizeCommand(' │ a\tb\r\n c │ ')).toBe('abc')
    expect(normalizeCommand('A-b_"q"')).toBe('A-b_"q"')
  })
})

describe('parseCommandBlock', () => {
  it('command between two dashed rules', () => {
    expect(parseCommandBlock(PUBLISH_DIALOG)).toEqual({ command: 'glpkg publish --push false 2>&1 | tail -8', partial: false })
    expect(screenSig(PUBLISH_DIALOG).sig).toBe(targetSig('glpkg publish --push false 2>&1 | tail -8'))
  })

  it('multi-line command keeps its lines (frame borders removed)', () => {
    const pane = [RULE, ' Bash command', DASH, ' │ cd /tmp │', ' │ npm test │', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(parseCommandBlock(pane)).toEqual({ command: 'cd /tmp\nnpm test', partial: false })
  })

  it('only the lower dashed rule visible (top scrolled off) → partial, no sig', () => {
    const pane = [' │ npm run build │', ' │ glpkg publish beta │', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(parseCommandBlock(pane)).toEqual({ command: 'npm run build\nglpkg publish beta', partial: true })
    expect(screenSig(pane).sig).toBeNull()
  })

  it('a dialog without a command frame (edit / question) → null', () => {
    expect(parseCommandBlock([RULE, ' Edit file', ' src/a.ts', ' Do you want to make this edit to a.ts?', ' ❯ 1. Yes', '   2. No'].join('\n'))).toBeNull()
    expect(parseCommandBlock('  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n')).toBeNull()
    expect(screenSig(null)).toEqual({ sig: null, block: null })
  })

  it('a command frame in the transcript ABOVE the last rule is not the dialog', () => {
    const pane = [DASH, ' rm -rf old', DASH, RULE, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(parseCommandBlock(pane)).toBeNull()
  })
})

describe('commandContains (--expect-command)', () => {
  it('substring after normalizeCommand; screen wrap inside a token still matches', () => {
    expect(commandContains('glpkg pub\nlish beta', 'glpkg publish beta')).toBe(true)
    expect(commandContains('glpkg publish --push false', 'publish --push')).toBe(true)
  })
  it('case-sensitive; other command → false; empty → false', () => {
    expect(commandContains('glpkg publish', 'GLPKG')).toBe(false)
    expect(commandContains('npm test', 'glpkg publish')).toBe(false)
    expect(commandContains('npm test', '  │ ')).toBe(false)
  })
})

describe('pipe continued on the next line (QA M1): ASCII "|" is part of the command', () => {
  const PIPE_DIALOG = [
    RULE, ' Bash command', DASH, ' cat a.log', ' | grep err', DASH,
    ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel',
  ].join('\n')

  it('the block keeps the leading "|"; screenSig = smon-core targetSig vector', () => {
    expect(parseCommandBlock(PIPE_DIALOG)).toEqual({ command: 'cat a.log\n| grep err', partial: false })
    expect(screenSig(PIPE_DIALOG).sig).toBe('ts1:fc7d327d3fbe062d') // targetSig.v1.json, smon-core 0.5.0-beta.1
  })

  it('--expect-command with the pipe matches', () => {
    const b = parseCommandBlock(PIPE_DIALOG)!
    expect(commandContains(b.command, 'cat a.log | grep err')).toBe(true)
  })

  it('frame borders │ / ┃ are still removed', () => {
    const framed = PIPE_DIALOG.replace(' cat a.log', ' │ cat a.log │').replace(' | grep err', ' ┃ | grep err ┃')
    expect(parseCommandBlock(framed)!.command).toBe('cat a.log\n| grep err')
  })
})
