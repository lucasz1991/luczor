import type * as MemoryStateFileModule from '@/services/memory/memoryStateFile'

const MEMORY_FILE = 'luczor.memory.json'
const STATE_KEYS = ['state_v3_encrypted', 'state_v2', 'records_v1'] as const

/**
 * Test double for the native memory file: it serves `readMemoryStateFile` and
 * `writeMemoryStateFile` from the plugin-store double the test already mocks, so tests can keep
 * seeding and inspecting `luczor.memory.json` through their store harness. Production never
 * loads the memory file through plugin-store.
 *
 * The plugin-store double holds one healthy file without a backup generation, so it never reports
 * damage: a write that asks to move a damaged file aside (`preserveDamaged`) is a regression and
 * fails the test, and there is no backup to read or files to set aside. Storage problems (restored,
 * corrupt, undecryptable, lost key, stale backup) are covered with `createNativeMemoryStore` in
 * `./memoryNativeStore`, which models the native semantics.
 *
 * Usage in a test file that mocks `@tauri-apps/plugin-store`:
 *   vi.mock('@/services/memory/memoryStateFile', async importOriginal =>
 *     (await import('./support/memoryStateFileStoreBridge')).memoryStateFileStoreBridge(await importOriginal())
 *   )
 */
export async function memoryStateFileStoreBridge(
  actual: typeof MemoryStateFileModule
): Promise<typeof MemoryStateFileModule> {
  const { Store } = await import('@tauri-apps/plugin-store')
  return {
    ...actual,
    async readMemoryStateFile() {
      const store = await Store.load(MEMORY_FILE)
      const values = new Map<string, unknown>()
      for (const key of STATE_KEYS) {
        const value = await store.get(key)
        if (value !== undefined && value !== null) values.set(key, value)
      }
      return values.size ? { status: 'ok', content: JSON.stringify(Object.fromEntries(values)) } : { status: 'missing' }
    },
    async writeMemoryStateFile(content: string, options: { refreshBackup?: boolean; preserveDamaged?: boolean } = {}) {
      if (options.preserveDamaged === true) throw new Error('memory_state_bridge: preserveDamaged without damage')
      const store = await Store.load(MEMORY_FILE)
      const values = new Map<string, unknown>(Object.entries(JSON.parse(content) as Record<string, unknown>))
      for (const key of STATE_KEYS) {
        if (values.has(key)) await store.set(key, values.get(key))
        else await store.delete(key)
      }
      await store.save()
      return { backupStale: false }
    },
    async readMemoryStateBackup() {
      return null
    },
    async setMemoryStateAside() {
      throw new Error('memory_state_bridge: nothing to set aside')
    },
    async startOverAfterMemoryKeyLoss() {
      throw new Error('memory_state_bridge: no lost key')
    },
  }
}
