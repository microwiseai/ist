/**
 * Structural contract for @ist/command-analyzer (49c0969, precise mode) —
 * passbook design v2 §4 / §9.1. The gate takes the analyzer as an injected
 * dependency (TierDOptions.analyzer) so this package builds without an
 * unreleased analyzer; once released, smon-cli injects
 * `{ analyze, programWords }` from '@ist/command-analyzer'.
 *
 * Only the fields the gate reads are declared.
 */

export interface AnalyzerWriteTarget {
  via: 'redirect' | 'tee' | 'cp' | 'mv' | 'install' | 'ln' | 'dd'
  word: string
  /** absolute, `~…`, or relative to the session cwd; null = unknown */
  path: string | null
  op?: string
  fd?: string
}

export interface AnalyzerSegment {
  text: string
  words: string[]
  op: string
  kind: 'cd' | 'assign' | 'command'
  assignments: Array<{ name: string; value: string }>
  cdPath?: string
  argv: string[]
  program: string
  heredocs: string[]
  context?: string
  depth?: number
  cwd?: string | null
  cwdAlternatives?: Array<string | null | undefined>
  vars?: Record<string, string>
  writeTargets?: AnalyzerWriteTarget[]
}

export interface AnalyzerNestedCode {
  kind: string
  lang: 'sh' | 'foreign'
  code: string
  segment: number
  interpreter?: string
  consumer?: string
  use?: 'data' | 'exec' | 'unknown'
  literal?: boolean
}

export interface AnalyzerResult {
  ok: boolean
  segments: AnalyzerSegment[]
  nestedCode: AnalyzerNestedCode[]
  cwd?: string | null
  unparseable?: string
}

export interface CommandAnalyzer {
  analyze(command: string, opts: { mode: 'precise'; heredocExec: 'report' }): AnalyzerResult
  /** Program words after assignments / wrappers (program options kept). */
  programWords(words: string[]): string[]
}
