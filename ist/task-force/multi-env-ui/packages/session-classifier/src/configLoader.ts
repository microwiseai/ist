import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ClassifierConfig,
  ClassifierLogger,
  RegisteredClassifier,
  SessionClassifier,
} from './types.js';
import { registerClassifier } from './registry.js';
import { defaultConfigPath } from './paths.js';

export interface LoadOptions {
  /** Register loaded classifiers into the live registry. Default `true`. */
  register?: boolean;
  /** Diagnostics sink for fail-soft skips. Default `console.warn`. */
  logger?: ClassifierLogger;
}

const defaultLogger: ClassifierLogger = (msg) =>
  console.warn(`[session-classifier] ${msg}`);

/** Turn a config specifier into something `import()` can consume. */
function toImportSpecifier(spec: string, configPath: string): string {
  if (spec.startsWith('.')) {
    return pathToFileURL(resolvePath(dirname(configPath), spec)).href;
  }
  if (isAbsolute(spec)) {
    return pathToFileURL(spec).href;
  }
  return spec; // bare module specifier resolved from node_modules
}

/**
 * Extract one or more {@link RegisteredClassifier}s from a loaded plugin module.
 *
 * Supported (documented) export shapes:
 *   - `export const classifier: SessionClassifier` (+ optional `priority`, `name`)
 *   - `export const classifiers: RegisteredClassifier[] | SessionClassifier[]`
 *   - `export default` being any of the above (function or array)
 */
function toRegistrations(
  mod: Record<string, unknown>,
  sourceName: string
): RegisteredClassifier[] {
  const regs: RegisteredClassifier[] = [];
  const modPriority =
    typeof mod.priority === 'number' ? (mod.priority as number) : undefined;
  const modName = typeof mod.name === 'string' ? (mod.name as string) : sourceName;

  const pushFn = (fn: unknown, name = modName, priority = modPriority) => {
    if (typeof fn === 'function') {
      regs.push({ name, classifier: fn as SessionClassifier, priority });
    }
  };

  pushFn(mod.classifier ?? mod.sessionClassifier);
  if (typeof mod.default === 'function') pushFn(mod.default);

  const arr =
    (mod.classifiers as unknown) ??
    (mod.sessionClassifiers as unknown) ??
    (Array.isArray(mod.default) ? mod.default : undefined);

  if (Array.isArray(arr)) {
    for (const item of arr) {
      if (typeof item === 'function') {
        pushFn(item);
      } else if (item && typeof (item as RegisteredClassifier).classifier === 'function') {
        const ri = item as RegisteredClassifier;
        regs.push({
          name: ri.name ?? sourceName,
          classifier: ri.classifier,
          priority: ri.priority ?? modPriority,
        });
      }
    }
  }

  return regs;
}

/**
 * Load classifier plugins listed in the config file and (by default) register
 * them into the live registry.
 *
 * Config file (default `~/.ist/classifiers.json`) format:
 *   { "classifiers": ["@acme/role-classifier", "./local/plugin.js"] }
 *
 * Fail-soft contract: a missing file, malformed JSON, an unresolvable plugin,
 * or a plugin that throws on import are all logged and skipped. This function
 * NEVER throws and always resolves.
 *
 * @returns The classifiers that were successfully loaded.
 */
export async function loadClassifiersFromConfig(
  configPath: string = defaultConfigPath(),
  opts: LoadOptions = {}
): Promise<RegisteredClassifier[]> {
  const log = opts.logger ?? defaultLogger;
  const shouldRegister = opts.register !== false;

  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    log(`config not found at ${configPath} — skipping plugin load`);
    return [];
  }

  let cfg: ClassifierConfig;
  try {
    cfg = JSON.parse(raw) as ClassifierConfig;
  } catch (e) {
    log(`invalid JSON in ${configPath}: ${(e as Error).message} — skipping`);
    return [];
  }

  const specs = Array.isArray(cfg?.classifiers) ? cfg.classifiers : [];
  const loaded: RegisteredClassifier[] = [];

  for (const spec of specs) {
    if (typeof spec !== 'string' || spec === '') {
      log(`ignoring invalid classifier entry: ${JSON.stringify(spec)}`);
      continue;
    }
    try {
      const mod = (await import(toImportSpecifier(spec, configPath))) as Record<
        string,
        unknown
      >;
      const regs = toRegistrations(mod, spec);
      if (regs.length === 0) {
        log(`plugin '${spec}' exported no classifier — skipping`);
        continue;
      }
      loaded.push(...regs);
    } catch (e) {
      log(`failed to load plugin '${spec}': ${(e as Error).message} — skipping`);
    }
  }

  if (shouldRegister) {
    for (const reg of loaded) registerClassifier(reg);
  }
  return loaded;
}
