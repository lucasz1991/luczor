import type * as MemoryStateFileModule from '@/services/memory/memoryStateFile'

const MEMORY_FILE = 'luczor.memory.json'
const STATE_KEYS = ['state_v3_encrypted', 'state_v2', 'records_v1'] as const

/**
 * Test double for the native memory file: it serves `readMemoryStateFile` and
 * `writeMemoryStateFile` from the plugin-store double the test already mocks, so tests can keep
 * seeding and inspecting `luczor.memory.json` through their store harness. Production never
 * loads the memory file through plugin-store.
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
    async writeMemoryStateFile(content: string) {
      const store = await Store.load(MEMORY_FILE)
      const values = new Map<string, unknown>(Object.entries(JSON.parse(content) as Record<string, unknown>))
      for (const key of STATE_KEYS) {
        if (values.has(key)) await store.set(key, values.get(key))
        else await store.delete(key)
      }
      await store.save()
    },
  }
}
