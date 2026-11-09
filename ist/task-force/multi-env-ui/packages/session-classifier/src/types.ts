/**
 * SSOT contract types for the pluggable session-role classifier.
 *
 * The whole system is Open/Closed: new cases are added by registering more
 * {@link SessionClassifier}s (in-process or via external plugins listed in the
 * config file) — never by editing the core resolver.
 */

/**
 * Minimal shape of a "session" that a classifier inspects.
 *
 * Intentionally permissive (open record) so this package stays decoupled from
 * sesh core. The only field this package's built-in classifiers rely on is
 * {@link Session.profile} — the LEAF profile name (e.g. `'qa-code'`).
 */
export interface Session {
  /** The leaf profile name, e.g. `'qa-code'`, `'tda-worker'`. */
  profile?: string;
  /**
   * Optional pre-resolved role, typically stamped by a producer/detector that
   * has filesystem access to the profiles. Browser consumers read this field
   * (via the `sessionRoleFieldClassifier`) instead of touching the filesystem.
   */
  sessionRole?: string;
  /**
   * Legacy alias for {@link Session.sessionRole}. The currently-deployed detector
   * still stamps the resolved role here; read for backward compatibility until
   * the `tdaRole` → `sessionRole` rename has fully propagated to every producer.
   */
  tdaRole?: string;
  // Structurally open: any concrete session shape (e.g. SessionInfo) is
  // assignable. Classifiers needing extra fields can narrow via
  // `Session & { myField?: T }`. (No string index signature on purpose, so
  // structured types like SessionInfo remain assignable to Session.)
}

/**
 * The result a classifier returns when it recognizes a session.
 * Returning `null` means "I don't classify this session — defer to others".
 */
export interface ClassifierMatch {
  /** Resolved role, e.g. `'worker'` | `'manager'`. */
  sessionRole?: string;
  /** Optional logical grouping for the session. */
  group?: string;
  /** Optional human-friendly label. */
  label?: string;
  /**
   * Optional per-match priority. When present it overrides the registration
   * priority for ordering. Higher wins.
   */
  priority?: number;
}

/**
 * The single SSOT contract every classifier (built-in or plugin) implements.
 *
 * Synchronous and side-effect free with respect to its return value; returns
 * `null` to abstain.
 */
export type SessionClassifier = (session: Session) => ClassifierMatch | null;

/**
 * A classifier registered with the resolver, carrying a name (for logging /
 * debugging) and an optional default priority used for ordering when a match
 * does not specify its own.
 */
export interface RegisteredClassifier {
  /** Identifier for diagnostics (usually the plugin/package name). */
  name: string;
  /** The contract implementation. */
  classifier: SessionClassifier;
  /** Default ordering priority (higher runs/wins first). Defaults to 0. */
  priority?: number;
}

/** Shape of the on-disk classifier registry config file. */
export interface ClassifierConfig {
  /**
   * List of plugin specifiers to load. Each may be:
   *  - a bare npm module specifier (e.g. `"@acme/role-classifier"`), or
   *  - an absolute path, or
   *  - a path relative to the config file (starting with `.`/`..`).
   */
  classifiers?: string[];
}

/** Optional logger used for fail-soft diagnostics. */
export type ClassifierLogger = (message: string) => void;
