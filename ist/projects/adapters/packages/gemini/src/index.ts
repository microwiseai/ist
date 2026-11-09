import { AdapterRegistry } from '@ist/adapters-core'
import { GeminiAdapter } from './GeminiAdapter'

// Auto-register on import
AdapterRegistry.register(new GeminiAdapter())

export { GeminiAdapter }
