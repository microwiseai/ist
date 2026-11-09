/**
 * SessionRegistry unit tests (R4 persistence + reattach logic) — pure, DI'd store + ping.
 */
import { describe, it, expect } from 'vitest'
import { SessionRegistry, defaultRegistryPath, type RegistryEntry, type RegistryStore } from './SessionRegistry.js'

function memStore(seed: RegistryEntry[] = []): RegistryStore & { data: RegistryEntry[] } {
  let data = [...seed]
  return {
    get data() {
      return data
    },
    load: () => [...data],
    save: (e) => {
      data = [...e]
    },
  }
}
const entry = (name: string, hostPid = 1): RegistryEntry => ({
  name,
  pipe: `\\\\.\\pipe\\ist-sess-${name}`,
  hostPid,
  meta: { name, pid: hostPid, createdAt: '2026-01-01T00:00:00Z', cols: 80, rows: 24 },
  createdAt: '2026-01-01T00:00:00Z',
})

describe('SessionRegistry', () => {
  it('add/get/has/all persist through the store', () => {
    const store = memStore()
    const r = new SessionRegistry(store)
    r.add(entry('ist--a'))
    r.add(entry('ist--b'))
    expect(r.has('ist--a')).toBe(true)
    expect(r.all().map((e) => e.name).sort()).toEqual(['ist--a', 'ist--b'])
    expect(store.data.map((e) => e.name).sort()).toEqual(['ist--a', 'ist--b'])
  })

  it('loads existing entries from the store on construction', () => {
    const store = memStore([entry('ist--seed')])
    const r = new SessionRegistry(store)
    expect(r.has('ist--seed')).toBe(true)
  })

  it('remove + rename persist', () => {
    const store = memStore()
    const r = new SessionRegistry(store)
    r.add(entry('ist--x'))
    r.rename('ist--x', 'ist--y')
    expect(r.has('ist--x')).toBe(false)
    expect(r.get('ist--y')?.meta.name).toBe('ist--y')
    r.remove('ist--y')
    expect(r.all()).toEqual([])
    expect(store.data).toEqual([])
  })

  it('reattach keeps live hosts and prunes stale ones', async () => {
    const store = memStore([entry('ist--live'), entry('ist--dead')])
    const r = new SessionRegistry(store)
    const alive = await r.reattach(async (e) => e.name === 'ist--live')
    expect(alive.map((e) => e.name)).toEqual(['ist--live'])
    expect(r.has('ist--live')).toBe(true)
    expect(r.has('ist--dead')).toBe(false)
    expect(store.data.map((e) => e.name)).toEqual(['ist--live']) // pruned + persisted
  })

  it('reattach treats a throwing ping as dead (no crash)', async () => {
    const store = memStore([entry('ist--boom')])
    const r = new SessionRegistry(store)
    const alive = await r.reattach(async () => {
      throw new Error('pipe blew up')
    })
    expect(alive).toEqual([])
    expect(r.has('ist--boom')).toBe(false)
  })

  it('defaultRegistryPath uses LOCALAPPDATA on win32', () => {
    const p = defaultRegistryPath('win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } as NodeJS.ProcessEnv)
    expect(p.replace(/\\/g, '/')).toBe('C:/Users/me/AppData/Local/ist/supervisor/sessions.json')
  })
})
