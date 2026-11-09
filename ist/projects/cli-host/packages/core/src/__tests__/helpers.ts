import { BaseCliHost } from '../BaseCliHost'
import type { CliFeature } from '../launch/types'
import type { DisplayConfig } from '../display/types'

/** Minimal concrete host for tests. */
export class TestHost extends BaseCliHost {
  readonly type: string
  readonly displayName: string
  readonly command: string
  protected readonly displayConfig: DisplayConfig
  protected readonly supportedFeatures: CliFeature[] = ['session-id']

  constructor(type: string, command = type) {
    super()
    this.type = type
    this.displayName = `Test ${type}`
    this.command = command
    this.displayConfig = { icon: '*', statusBarColor: 'blue', statusBarLabel: this.displayName }
  }
}
