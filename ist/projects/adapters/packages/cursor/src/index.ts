import { AdapterRegistry } from '@ist/adapters-core'
import { CursorAdapter } from './CursorAdapter'

// Auto-register on import
AdapterRegistry.register(new CursorAdapter())

export { CursorAdapter }
