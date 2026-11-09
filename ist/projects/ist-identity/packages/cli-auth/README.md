# @ist/cli-auth

CLI authentication module for IST — login, logout, whoami, and username management.

## Installation

```bash
# Global (recommended for CLI usage)
glpkg install @ist/cli-auth -g

# As a dependency
glpkg install @ist/cli-auth
```

## CLI Usage

```bash
ist-auth login             # Register a new identity and log in
ist-auth whoami            # Show current identity (uid, username, api)
ist-auth logout            # Clear stored credentials
ist-auth username          # Show current username
ist-auth username change   # Change to a new random username
ist-auth --help            # Show help
```

### Example

```
$ ist-auth login
Registering...
Logged in successfully!
  uid:      a1b2c3d4-...
  username: bright-fox-7k2m
  api:      https://ist-identity-api.sisung-kim1.workers.dev

$ ist-auth whoami
Current identity:
  username: bright-fox-7k2m
  uid:      a1b2c3d4-...
  api:      https://ist-identity-api.sisung-kim1.workers.dev
  since:    2026-05-26T21:54:00.053Z
```

## Programmatic API

The package also exports credential helpers for use in other tools:

```ts
import {
  readCredentials,
  writeCredentials,
  clearCredentials,
  getApiUrl,
  DEFAULT_API_URL,
} from '@ist/cli-auth';
import type { Credentials } from '@ist/cli-auth';

// Read stored credentials (returns null if not logged in)
const creds = readCredentials();
if (creds) {
  console.log(creds.uid, creds.username, creds.token);
}
```

### `Credentials`

```ts
interface Credentials {
  uid: string;
  token: string;
  username: string;
  apiUrl: string;
  createdAt: string;
}
```

## Configuration

| Environment Variable | Description | Default |
|---|---|---|
| `IST_API_URL` | Identity API base URL | `https://ist-identity-api.sisung-kim1.workers.dev` |
| `NO_COLOR` | Disable ANSI color output when set | _(unset)_ |

## Credential Storage

Credentials are stored at `~/.ist/credentials.json` with `0600` permissions.

```json
{
  "uid": "a1b2c3d4-...",
  "token": "eyJ...",
  "username": "bright-fox-7k2m",
  "apiUrl": "https://ist-identity-api.sisung-kim1.workers.dev",
  "createdAt": "2026-05-26T21:54:00.053Z"
}
```

## Dependencies

- [@ist/identity](https://gitlab.com/microwiseai/ist-identity.packages.identity) — username generation and identity client

## License

SSPL-1.0
