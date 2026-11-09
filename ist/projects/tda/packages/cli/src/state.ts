/**
 * Read a session's istate `manager` without swallowing errors.
 *
 * `@ist/istate` getState() maps every read/parse failure to `{}` (= "no value"), which would
 * let an unreadable state file silently bypass the "different manager = error" restart rule.
 * Here only a missing file (ENOENT) or an absent/empty key is `none`; anything else is
 * `unreadable` so callers can fail closed (restart) or warn (tree/stop).
 */

import * as fs from "fs";

export type RecordedManager =
  | { kind: "none" }
  | { kind: "value"; manager: string }
  | { kind: "unreadable"; error: string };

export function readRecordedManagerFile(
  statePath: string,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf-8")
): RecordedManager {
  let raw: string;
  try {
    raw = readFile(statePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "none" };
    return { kind: "unreadable", error: e instanceof Error ? e.message : String(e) };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { kind: "unreadable", error: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { kind: "unreadable", error: "state is not a JSON object" };
  }
  const v = (data as Record<string, unknown>).manager;
  if (v === undefined || v === null || v === "") return { kind: "none" };
  if (typeof v !== "string") return { kind: "unreadable", error: `manager is ${typeof v}, not a string` };
  const trimmed = v.trim();
  return trimmed ? { kind: "value", manager: trimmed } : { kind: "none" };
}
