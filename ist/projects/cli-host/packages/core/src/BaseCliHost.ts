import type { ICliHost } from './ICliHost'
import type { BuildCommandOptions, CliFeature } from './launch/types'
import type { DisplayConfig } from './display/types'
import { escapeForShell, replacePlaceholders } from './launch/shell'

/**
 * Base CLI host providing common launch/display behaviour.
 *
 * Extend this class in `@ist/cli-host-<cli>`. Behaviour is byte-identical to the
 * launch/display part of `BaseAdapter` (@ist/adapters-core ≤0.4.2), so the legacy
 * `BaseAdapter` can extend this class without behaviour change.
 */
export abstract class BaseCliHost implements ICliHost {
  abstract readonly type: string
  abstract readonly displayName: string
  abstract readonly command: string
  readonly defaultArgs: string[] = []

  protected abstract readonly displayConfig: DisplayConfig
  protected abstract readonly supportedFeatures: CliFeature[]

  /**
   * Build the full command to launch this CLI.
   * Override in subclass for CLI-specific arguments.
   */
  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    const sessionIdArg = this.getSessionIdArg()
    if (sessionIdArg && options.sessionId) {
      args.push(sessionIdArg, options.sessionId)
    }

    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }

    return args.join(' ')
  }

  /**
   * Build the CLI invocation as a clean argv array (see ICliHost docs).
   * Default: command + defaultArgs + sessionId (if supported) + extraArgs, all RAW.
   */
  buildArgs(options: BuildCommandOptions): string[] {
    const argv: string[] = [this.command, ...this.defaultArgs]

    const sessionIdArg = this.getSessionIdArg()
    if (sessionIdArg && options.sessionId) {
      argv.push(sessionIdArg, options.sessionId)
    }

    if (options.extraArgs) {
      argv.push(...options.extraArgs)
    }

    return argv
  }

  /** Session ID argument name; override in subclass if supported. */
  getSessionIdArg(): string | undefined {
    return undefined
  }

  supportsFeature(feature: CliFeature): boolean {
    return this.supportedFeatures.includes(feature)
  }

  getDisplayConfig(): DisplayConfig {
    return { ...this.displayConfig }
  }

  /** Default: crypto.randomUUID(); override for provider-specific logic. */
  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }

  /** Default: undefined (unknown); override to provide one. */
  getInstallHint(): string | undefined {
    return undefined
  }

  /** Default: `[command]` (bare name → caller's PATH lookup). Side-effect free. */
  resolveLaunchPrefix(): string[] {
    return [this.command]
  }

  /** Default: nothing to clear. */
  getInheritedEnvToClear(): string[] {
    return []
  }

  /** Escape string for shell usage */
  protected escapeForShell(str: string): string {
    return escapeForShell(str)
  }

  /** Replace placeholders in profile content */
  protected replacePlaceholders(content: string, options: BuildCommandOptions): string {
    return replacePlaceholders(content, options)
  }
}
