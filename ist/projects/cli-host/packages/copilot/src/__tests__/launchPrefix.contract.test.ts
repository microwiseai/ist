/** cli-host-core 0.1.1 contract: resolveLaunchPrefix override matches ICliHost; env-clear default []. */
import { describe, it, expect, expectTypeOf } from 'vitest'
import type { ICliHost } from '@ist/cli-host-core'
import { CopilotCliHost } from '../index'

describe('ICliHost 0.1.1 launch-prefix contract', () => {
  it('override is assignable to ICliHost and side-effect free on linux', () => {
    const h: ICliHost = new CopilotCliHost({ platform: 'linux', fileExists: () => { throw new Error('probed') } })
    expect(h.resolveLaunchPrefix!()).toEqual(['copilot'])
    expect(h.getInheritedEnvToClear!()).toEqual([])
    expectTypeOf<CopilotCliHost['resolveLaunchPrefix']>().toEqualTypeOf<() => string[]>()
  })
})
