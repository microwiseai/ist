# Changelog

## Unreleased

### Breaking

- **retire tdaRole -> sessionRole** — the legacy `tdaRole` naming is fully retired
  across the public API, data fields, and profile frontmatter (no fallback / no
  alias). Downstream consumers must migrate:
  - Profile frontmatter key `tdaRole:` → `sessionRole:`
  - `Session.tdaRole` → `Session.sessionRole`
  - `ClassifierMatch.role` → `ClassifierMatch.sessionRole`
  - `resolveProfileTdaRole()` → `resolveProfileSessionRole()`
  - `tdaRoleFieldClassifier` → `sessionRoleFieldClassifier`
  - `TDA_ROLE_FIELD_PRIORITY` → `SESSION_ROLE_FIELD_PRIORITY`
  - Registered classifier name `'tdaRoleFieldClassifier'` → `'sessionRoleFieldClassifier'`
  - Module path `./plugins/tdaRoleFieldClassifier.js` → `./plugins/sessionRoleFieldClassifier.js`

  Unchanged: `resolveRole()` entry point, and `legacyProfileClassifier`
  (`tda-worker`/`tda-manager` profile-name mapping; does not read the role field).
