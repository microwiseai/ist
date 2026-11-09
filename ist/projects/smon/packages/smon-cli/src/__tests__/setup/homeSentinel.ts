/**
 * Vitest globalSetup — fake HOME + sentinel regression guard.
 *
 * Every test worker runs with HOME pointing at a throwaway dir, so code that
 * falls back to homedir() (~/.ist/smon/{prompts,logs,audit,escalations}) can
 * never touch the developer's real data. That dir is seeded with OLD files that
 * any prune (smon retention or the smon-core PromptCaptureStore prune-on-start)
 * would delete; teardown fails the run if one of them disappeared — i.e. some
 * test reached a real pruner through the default home path.
 */
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const OLD = new Date('2000-01-02T00:00:00Z')

export default function setup(): () => void {
  const realHome = process.env.HOME
  const home = mkdtempSync(join(tmpdir(), 'smon-cli-test-home-'))
  const smon = join(home, '.ist', 'smon')
  const sentinels = [
    join(smon, 'prompts', '2000-01-01.jsonl'),      // PromptCaptureStore day-file prune
    join(smon, 'prompts', '.recent', 'sentinel'),   // PromptCaptureStore dedup-marker prune
    join(smon, 'logs', 'smon-sentinel.log'),        // smon retention
    join(smon, 'audit', 'audit-2000-01-01.jsonl'),
    join(smon, 'escalations', 'sentinel.txt'),
  ]
  for (const f of sentinels) {
    mkdirSync(join(f, '..'), { recursive: true })
    writeFileSync(f, 'sentinel\n')
    utimesSync(f, OLD, OLD)
  }
  // Workers are spawned after globalSetup and inherit this env.
  process.env.HOME = home
  process.env.USERPROFILE = home
  // Capture-ON paths (watch default, collector) honour SMON_PROMPTS_DIR — keep
  // them off the default store so the prompts sentinels only trip when some
  // path IGNORES the override (e.g. a capture-off capturer building the
  // default PromptCaptureStore). Tests that check the override set/clear it.
  const realPromptsDir = process.env.SMON_PROMPTS_DIR
  process.env.SMON_PROMPTS_DIR = join(home, 'prompts-test')

  return () => {
    process.env.HOME = realHome
    if (realPromptsDir === undefined) delete process.env.SMON_PROMPTS_DIR
    else process.env.SMON_PROMPTS_DIR = realPromptsDir
    const missing = sentinels.filter((f) => !existsSync(f))
    try { rmSync(home, { recursive: true, force: true }) } catch { /* best-effort */ }
    if (missing.length > 0) {
      throw new Error(`[homeSentinel] tests pruned files under the (fake) home dir — some code path used the default ~/.ist/smon store: ${missing.map((m) => m.slice(home.length)).join(', ')}`)
    }
  }
}
