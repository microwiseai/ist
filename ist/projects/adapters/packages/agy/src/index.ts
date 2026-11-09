// MUST come first: @ist/cli-host-agy self-registers a DEFAULT host
// (registerDefault). The legacy superset below then replaces it via register().
import '@ist/cli-host-agy'
import { AdapterRegistry } from '@ist/adapters-core'
import { AgyAdapter } from './AgyAdapter'

// Auto-register on import (legacy superset wins over the cli-host default)
AdapterRegistry.register(new AgyAdapter())

export { AgyAdapter }
