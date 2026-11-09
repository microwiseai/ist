/**
 * Skit package manifest types
 */

export interface SkitComponent {
  name: string;
  file: string;
  description?: string;
}

/**
 * Extended profile component with optional scoped prompts
 */
export interface SkitProfileComponent extends SkitComponent {
  /** Prompt names scoped to this profile (installed to profile-specific dir) */
  prompts?: string[];
}

export interface SkitCli {
  name: string;
  package: string;  // npm package name (e.g., "@ist/logsession")
  /**
   * @deprecated DEAD FIELD — declared but never consumed. The CLI install path
   * (`installCliTools` → `buildGlobalInstallCommand`) installs `package` globally
   * and lets npm/glpkg link the package's own declared `bin`; skit never reads or
   * applies this override. Retained (not removed) to avoid breaking manifests /
   * downstream type importers. Do not rely on it.
   */
  bin?: string;     // binary name if different from name
}

export interface SkitStateComponent {
  name: string;           // profile 이름과 매칭
  file: string;           // 디렉토리 경로 (e.g., "states/reviewer")
  description?: string;
}

/**
 * Hook component types
 */
export type HookType = 'chook' | 'dhook' | 'phook';

export interface SkitHook {
  name: string;
  type: HookType;
  file: string;           // 디렉토리 경로 (e.g., "hooks/npm-guard/")
  description?: string;
}

export interface SkitComponents {
  clis?: SkitCli[];
  profiles?: SkitProfileComponent[];
  prompts?: SkitComponent[];
  packs?: SkitComponent[];
  states?: SkitStateComponent[];
  hooks?: SkitHook[];
}

export interface SkitInstallPaths {
  profiles?: string;
  prompts?: string;
  packs?: string;
  states?: string;  // ~/.ist/state/profiles/
  pre?: string[];   // pre-install scripts
  post?: string[];  // post-install scripts
}

/**
 * CLI tool dependency (external tools like glpkg, npm, pip, etc.)
 *
 * @deprecated DEAD SHAPE — this interface (used only by `SkitDependencies.cli`)
 * has NO consumer in the install path: nothing ever reads `install`/`check`/
 * `optional`. It predates the working co-install paths and was never wired to an
 * installer. Declare npm-based CLI tools under `dependencies.npm` (installed via
 * `installNpmDeps`) or `components.clis` (installed via `installCliTools`)
 * instead. Kept for backward-compatible typing; do not use.
 */
export interface CliDependency {
  name: string;
  install: string;       // 설치 명령어 (glpkg, npm, pip 등)
  check?: string;        // 설치 확인 명령어 (optional)
  optional?: boolean;    // true면 실패해도 계속 진행
}

/**
 * Per-dependency install source for `dependencies.npm` (free-pivot: plain-npm,
 * NO glpkg binary required).
 * - 'npm':   install from the PUBLIC npmjs registry (default registry). Use for
 *            packages published to npmjs (e.g. @glpkg/cli). No proxy, no glpkg.
 * - 'gitlab': install DIRECTLY from the scope's GitLab group package registry.
 *            Anonymous-tolerant (like the kit-tarball path): a PUBLIC package
 *            installs token-free; a PRIVATE one attaches the ambient GitLab PAT
 *            (GITLAB_TOKEN env / glpkg token file). The concrete registry URL is
 *            taken from the manifest `registry[scope].url`; a scope without a
 *            declared URL degrades to the 'proxy' anonymous path (no regression).
 * - 'proxy': install from the registry-proxy ANONYMOUSLY via plain npm + a
 *            temporary scoped .npmrc (scope -> proxy registry, NO auth line).
 *            Use as the token-bypass path (server-side license, client anonymous).
 */
export type NpmDependencySource = 'npm' | 'gitlab' | 'proxy';

/**
 * Object form of a `dependencies.npm` value, letting a kit author pin the
 * install source per dependency. The bare-string form (`"1.2.3"`) is still
 * accepted and defaults to `source: 'gitlab'` (gitlab-direct, anonymous-tolerant).
 */
export interface NpmDependencySpec {
  version: string;
  /** install source; defaults to 'gitlab' when omitted */
  source?: NpmDependencySource;
}

/**
 * Dependencies structure for skit packages
 */
export interface SkitDependencies {
  /**
   * npm 패키지 의존성 (권장). A value may be a bare version string (defaults to
   * source 'gitlab') OR an object `{ version, source }` to pin the install source
   * per dependency ('npm' | 'gitlab' | 'proxy'). All npm deps install via plain
   * `npm` — the glpkg binary is no longer required.
   */
  npm?: Record<string, string | NpmDependencySpec>;
  /**
   * @deprecated NO-OP FIELD — skit-to-skit recursive install is removed. No kit
   * used `dependencies.skit`, and skit bundling is consolidated onto the snapshot
   * package manager. The install path no longer reads this field: a declared
   * value is IGNORED (never recursively installed). Retained for
   * backward-compatible typing only; use the snapshot package manager to bundle
   * skits together.
   */
  skit?: Record<string, string>;
  /**
   * 파이썬(pip/pypi) 의존성 — 아직 미지원.
   *
   * skit는 현재 pip/pypi 에코시스템 설치를 구현하지 않는다(로드맵: distkit
   * ecosystem 축 확정 후 실제 설치 도입). 이 필드가 선언되면 설치는 실패하지
   * 않고 계속되지만, silent skip 대신 loud 경고를 방출한 뒤 스킵한다.
   * @example { "requests": ">=2.0.0", "pyyaml": "^6.0" }
   */
  pip?: Record<string, string>;
  /**
   * @deprecated DEAD FIELD — declared but never consumed by any install code
   * path (verified: no reader for `dependencies.cli`). Use `dependencies.npm`
   * (npm packages) or `components.clis` (glpkg-installed CLIs) instead. Retained
   * for backward-compatible typing only.
   */
  cli?: CliDependency[];
}

/**
 * Scope → registry routing entry. Declares, for a scope, WHICH GitLab group and
 * (optionally) WHICH proxy/registry URL its packages resolve through. Routing
 * ONLY — access decisions stay server-side (SSOT); this is never an access grant.
 *
 * `url` is OPTIONAL and additive (distkit ADR-0001 shared registry model v2,
 * "snapshot.json 형태 정합"):
 *   - present → the author's own proxy/registry for this scope (enables the
 *     generalization / gitlab-direct / third-party-reuse cases where the bundled
 *     proxy constant must not be assumed);
 *   - absent  → the resolver falls back to the ambient/bundled registry, so the
 *     current anonymous tokenless `source: 'proxy'` flow is unchanged.
 * Manifests carrying only `{ group }` (no `url`) remain fully valid.
 */
export interface ScopeRegistryEntry {
  /** GitLab group name (routing/provenance hint; authority is server-side). */
  group: string;
  /**
   * Proxy/registry base URL this scope resolves through (e.g.
   * "https://registry-proxy.example.dev/"). Optional: when omitted the resolver
   * uses the ambient/bundled registry — preserves the anonymous tokenless flow.
   */
  url?: string;
}

/**
 * Scope to GitLab group mapping for npm dependencies (legacy scope→group form,
 * now extended with an optional per-scope `url` — see ScopeRegistryEntry).
 * Retained for backward compatibility; superseded by the group-keyed
 * `glpkg.groups` block (see GroupPackageMapping / §4C) for new manifests.
 * @example { "@ist": { "group": "microwiseai", "url": "https://registry-proxy.../" } }
 * @example { "@mwd-tools": { "group": "microwiseai" } }  // url omitted → bundled registry
 */
export interface ScopeRegistryMapping {
  [scope: string]: ScopeRegistryEntry;
}

/**
 * Group-keyed package mapping (glpkg ADR §4C — dependency group provenance).
 * Maps a GitLab group name to the packages resolved from that group. Group-keyed
 * (rather than per-package) to keep the block short; auto-managed by glpkg on
 * install (idempotent, sorted, deduped). This is a routing/provenance HINT — the
 * authoritative access decision remains server-side (SSOT), never the manifest.
 * @example { "microwiseai": ["@ist/foo", "@ist/bar"], "otherorg": ["@other/x"] }
 */
export type GroupPackageMapping = Record<string, string[]>;

export interface SkitManifest {
  name: string;
  version: string;
  description?: string;
  type: 'skit';
  files?: string[];
  exclude?: string[];
  dependencies?: SkitDependencies;
  /** Scope to GitLab group mapping for npm dependencies (legacy; see `glpkg.groups`) */
  registry?: ScopeRegistryMapping;
  /**
   * glpkg-managed namespace (§4C / glpkg G2 convention f7a5c3f). Native skit.json
   * home for the group dimension of dependencies and this package's install policy.
   * Auto-added/updated on install; read by glpkg from the manifest (no CLI flag).
   */
  glpkg?: {
    /** group-keyed dependency provenance (§4C). Auto-managed. */
    groups?: GroupPackageMapping;
    /**
     * Install-condition policy name for THIS package (named condition catalog, G1).
     * DECLARATION ONLY — the server resolves policyRef → real install conditions at
     * install time (SSOT); the client never asserts or enforces. glpkg reads this
     * key (`glpkg.policy`) from the manifest and forwards it as `policyRef`.
     * Format: ^[a-z0-9]+(?:[-/][a-z0-9]+)*$  (e.g. 'public', 'ist-login', 'tier/pro').
     */
    policy?: string;
  };
  components: SkitComponents;
  install: SkitInstallPaths;
  /** Pricing metadata (informational; access control is server-side / SSOT). */
  pricing?: SkitPricing;
  /**
   * @deprecated DEAD FIELD — declared but never consumed. skit does NOT read
   * `requires` at install time: prerequisite/first-install ordering is not
   * resolved or enforced. (`dependencies.skit` recursive install has also been
   * removed — skit bundling is consolidated onto the snapshot package manager.)
   * Retained for backward-compatible typing only.
   */
  requires?: string[];
  /**
   * Runtime packages a purchase entitles (e.g. the binaries a prompt documents).
   * Informational/provenance — the authoritative entitlement decision is server-side.
   */
  runtime?: SkitRuntimeEntitlement;
  /**
   * Profile permission overlays applied on install (and reverted on uninstall).
   * Maps a target profile name to allowedTools entries to union into that
   * profile's front-matter. Enables a paid add-on to grant execution permission
   * (e.g. `Bash(smon:*)`) to a profile shipped by a separate (free) base kit.
   * @example { "tda-manager": ["Bash(smon:*)"] }
   */
  profilePermissions?: ProfilePermissions;
}

/**
 * Pricing metadata block.
 */
export interface SkitPricing {
  price: number;
  currency?: string;
  billing?: 'one-time' | 'subscription' | string;
}

/**
 * Runtime entitlement descriptor.
 */
export interface SkitRuntimeEntitlement {
  description?: string;
  entitlements: string[];
}

/**
 * Profile permission overlay map: profileName -> allowedTools entries to add.
 */
export type ProfilePermissions = Record<string, string[]>;

/**
 * Named-policy identifier pattern (license G1 condition catalog). Lowercase
 * alphanumerics separated by single '-' or '/'. e.g. 'public', 'ist-login', 'tier/pro'.
 */
export const POLICY_NAME_PATTERN = /^[a-z0-9]+(?:[-/][a-z0-9]+)*$/;

/**
 * Validate a policy name against the license G1 catalog format.
 */
export function isValidPolicyName(name: string): boolean {
  return POLICY_NAME_PATTERN.test(name);
}

/**
 * Read + validate a manifest's declared named-policy reference (glpkg G2
 * convention f7a5c3f: `manifest.glpkg.policy`). Mirrors glpkg's readPolicy:
 * returns the policy name, undefined when none declared, and THROWS (fail-fast)
 * on a malformed name. The server (G1 catalog) resolves it — client only forwards.
 */
export function readManifestPolicy(
  manifest: { glpkg?: { policy?: string } } | null | undefined
): string | undefined {
  const policy = manifest?.glpkg?.policy;
  if (policy === undefined) return undefined;
  if (!isValidPolicyName(policy)) {
    throw new Error(
      `Invalid glpkg.policy '${policy}' — must match ${POLICY_NAME_PATTERN} ` +
        `(lowercase alphanumerics, '-' or '/' separators).`
    );
  }
  return policy;
}

/**
 * Component type names
 */
export type ComponentType = keyof SkitComponents;

/**
 * File-based component types (excludes CLIs, packs, and hooks)
 */
export type FileComponentType = Exclude<ComponentType, 'clis' | 'packs' | 'hooks'>;

/**
 * Installable component types (file-based + packs)
 */
export type InstallableComponentType = FileComponentType | 'packs';

/**
 * Default install paths for file-based components
 */
export const DEFAULT_INSTALL_PATHS: Record<FileComponentType, string> = {
  profiles: '~/.ist/profiles/',
  prompts: '~/.ist/prompts/global/',
  states: '~/.ist/state/profiles/',
};

/**
 * Profile-scoped prompts directory (prompts only visible to specific profile)
 */
export const PROFILE_PROMPTS_PATH = '~/.ist/prompts/profiles/';

/**
 * Permission packs JSON file path
 */
export const PERMISSION_PACKS_PATH = '~/.sesh/permission-packs.json';

/**
 * Pack data structure in permission-packs.json
 */
export interface PackData {
  allowedTools: string[];
}

/**
 * Permission packs JSON structure
 */
export interface PermissionPacksJson {
  packs: Record<string, PackData>;
}

/**
 * Installation result for a single component
 */
export interface InstallResult {
  component: SkitComponent;
  type: InstallableComponentType;
  sourcePath: string;
  targetPath: string;
  success: boolean;
  error?: string;
}

/**
 * Overall installation summary
 */
export interface InstallSummary {
  packageName: string;
  version: string;
  results: InstallResult[];
  totalComponents: number;
  successCount: number;
  failCount: number;
}
