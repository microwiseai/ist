import { describe, it, expect } from 'vitest'
import * as RoomTypes from '../src/index.js'

// @ist/room-types is types-only: the module has no runtime exports. This smoke
// test exists so the runtime project is non-empty; the real coverage is the
// type-level suite in wire.test-d.ts (run via vitest --typecheck).
describe('@ist/room-types runtime surface', () => {
  it('loads with no runtime exports', () => {
    expect(Object.keys(RoomTypes)).toHaveLength(0)
  })
})
