import { CliHostRegistry } from '@ist/cli-host-core'
import {
  AgyCliHost,
  DEFAULT_AGY_SESSION_SETTINGS,
  agyDataDir,
  agyWin32InstallPath,
  findAgyConversationsSince
} from './AgyCliHost'
export type { AgyCliHostOptions } from './AgyCliHost'

// Self-register as the DEFAULT host for 'agy' (never overwrites an explicit
// registration, e.g. the legacy @ist/adapters-agy superset).
CliHostRegistry.registerDefault(new AgyCliHost())

export { AgyCliHost, DEFAULT_AGY_SESSION_SETTINGS, agyDataDir, agyWin32InstallPath, findAgyConversationsSince }
