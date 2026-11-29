import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNativeMemoryStore, type NativeMemoryStore } from './support/memoryNativeStore'

// The real memory service and IPC wrappers run against a stateful native double, so these tests
// cover the glue between them: how storage problems are reported, starting over, and write flags.
const harness = vi.hoisted(() => ({
  native: undefined as undefined | { invoke: (command: string, args?: unknown) => Promise<unknown> },
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: unknown) => {
    if (!harness.native) throw new Error(`Unexpected command: ${command}`)
    return harness.native.invoke(command, args)
  },
}))
vi.mock('@tauri-apps/plugin-store', () => ({
  Store: {
    load: async () => ({
      get: async (key: string) => (key === 'memory_use_server' ? false : undefined),
      set: async () => undefined,
      delete: async () => true,
      save: async () => undefined,
    }),
  },
}))
vi.mock('@/services/accountPrincipal', () => ({ getVerifiedAccountSnapshot: async () => null }))

const SEED = '12'.repeat(32)
const OTHER_SEED = '34'.repeat(32)
const NEW_SEED = 'ab'.repeat(32)
const UNAVAILABLE = 'Local memory storage is unavailable'
const aside = (file: string, label: string) => `${file}.${label}-1764400000`

let native: NativeMemoryStore
let problems: unknown[]

beforeEach(() => {
  vi.resetModules()
  native = createNativeMemoryStore({ seed: SEED })
  harness.native = native
  problems = []
  vi.stubGlobal('window', new EventTarget())
  window.addEventListener('luczor:memory-storage-problem', event => problems.push((event as CustomEvent).detail))
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Unexpected network request')
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const boot = () => import('@/services/memory/luczorMemory')
/** A restart: fresh modules, so neither a cached key nor a reported problem survives. */
async function restart() {
  vi.resetModules()
  return boot()
}
type Memory = Awaited<ReturnType<typeof boot>>

function remember(memory: Memory, content: string) {
  return memory.luczorMemory.remember({ content, projectId: 'p1', writeIntent: 'confirmed' })
}
async function contents(memory: Memory): Promise<string[]> {
  return (await memory.luczorMemory.inspectLocal({})).records.map(record => record.content)
}
/** The error code or message a rejected operation carries (native rejects with strings). */
async function failure(operation: Promise<unknown>): Promise<string> {
  const reason: unknown = await operation.then(
    () => 'resolved',
    (error: unknown) => error
  )
  return String(reason instanceof Error ? reason.message : reason)
}
/** Flips one ciphertext bit of an encrypted memory file; the file stays valid JSON. */
function damageCiphertext(file: string): string {
  const outer = JSON.parse(file) as { state_v3_encrypted: string }
  const envelope = JSON.parse(outer.state_v3_encrypted) as { ciphertext: string }
  const bytes = Buffer.from(envelope.ciphertext, 'base64')
  bytes.writeUInt8(bytes.readUInt8(0) ^ 1, 0)
  envelope.ciphertext = bytes.toString('base64')
  return JSON.stringify({ state_v3_encrypted: JSON.stringify(envelope) })
}

describe('memory storage problems', () => {
  it('fails closed on a damaged file without a backup and reports it once, without content', async () => {
    native.files.main = '{"state_v3_encrypted":"{\\"v\\":3,'
    const memory = await boot()
    expect(await failure(remember(memory, 'Darf nicht gespeichert werden.'))).toContain(UNAVAILABLE)
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'corrupt' })
    expect(problems).toEqual([{ kind: 'corrupt' }])
    expect(native.writes).toEqual([])
    expect(native.files.main).toBe('{"state_v3_encrypted":"{\\"v\\":3,')
  })

  it('reports a restored backup with the kept file name and makes it the main file again', async () => {
    let memory = await boot()
    await remember(memory, 'Die Sicherung trägt diese Erinnerung.')
    const saved = native.files.main as string
    expect(native.files.backup).toBe(saved)
    native.files.main = 'torn'
    memory = await restart()
    expect(await contents(memory)).toEqual(['Die Sicherung trägt diese Erinnerung.'])
    const preserved = aside('luczor.memory.json', 'corrupt')
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'restored', preserved })
    expect(problems).toEqual([{ kind: 'restored', preserved }])
    expect(native.files.aside.get(preserved)).toBe('torn')
    expect(native.files.main).toBe(saved)
    expect(native.writes.at(-1)).toEqual({ refreshBackup: false, preserveDamaged: false })
  })

  it('reports memory this key cannot decrypt, tries the backup, and sets both aside only on request', async () => {
    let memory = await boot()
    await remember(memory, 'Unter dem bisherigen Schlüssel gespeichert.')
    await remember(memory, 'Noch eine Erinnerung.')
    const main = native.files.main as string
    const backup = native.files.backup as string
    expect(main).not.toBe(backup)
    // For example a memory folder copied from another computer with its own key.
    native.control.seed = OTHER_SEED
    memory = await restart()
    const writes = native.writes.length
    expect(await failure(remember(memory, 'Darf nichts überschreiben.'))).toContain(UNAVAILABLE)
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'undecryptable' })
    expect(problems).toEqual([{ kind: 'undecryptable' }])
    expect(native.calls).toContain('memory_state_read_backup')
    expect([native.files.main, native.files.backup, native.writes.length]).toEqual([main, backup, writes])

    await expect(memory.luczorMemory.startFreshAfterDamage()).resolves.toEqual({
      kind: 'undecryptable',
      preserved: [aside('luczor.memory.json', 'unreadable'), aside('luczor.memory.json.bak', 'unreadable')],
    })
    expect(memory.currentMemoryStorageProblem()).toBeNull()
    expect(native.files.aside.get(aside('luczor.memory.json', 'unreadable'))).toBe(main)
    expect(native.files.aside.get(aside('luczor.memory.json.bak', 'unreadable'))).toBe(backup)
    // The device keeps its key; only the unreadable files moved.
    expect(native.control.seed).toBe(OTHER_SEED)
    await remember(memory, 'Neu begonnen.')
    expect(await contents(memory)).toEqual(['Neu begonnen.'])
    expect(native.writes.every(write => !write.preserveDamaged)).toBe(true)
  })

  it('lets an intact backup take over when only the main file cannot be decrypted', async () => {
    let memory = await boot()
    await remember(memory, 'Steht in beiden Generationen.')
    await remember(memory, 'Steht nur in der Hauptdatei.')
    const damaged = damageCiphertext(native.files.main as string)
    native.files.main = damaged
    memory = await restart()
    expect(await contents(memory)).toEqual(['Steht in beiden Generationen.'])
    const preserved = aside('luczor.memory.json', 'unreadable')
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'restored', preserved })
    expect(native.files.aside.get(preserved)).toBe(damaged)
    expect(native.files.main).toBe(native.files.backup)
    await remember(memory, 'Danach geht es normal weiter.')
    expect(await contents(memory)).toHaveLength(2)
  })

  it('starts over after a lost key only on request, keeps the old files and uses a new key', async () => {
    let memory = await boot()
    await remember(memory, 'Mit dem verlorenen Schlüssel verschlüsselt.')
    const main = native.files.main as string
    const backup = native.files.backup as string
    native.control.seed = undefined
    memory = await restart()
    expect(await failure(remember(memory, 'Neu'))).toContain(UNAVAILABLE)
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'key_missing' })
    // No key is ever created silently while encrypted memory exists.
    expect(native.control.seed).toBeUndefined()

    await expect(memory.luczorMemory.startFreshAfterDamage()).resolves.toEqual({
      kind: 'key_missing',
      preserved: [aside('luczor.memory.json', 'key-lost'), aside('luczor.memory.json.bak', 'key-lost')],
    })
    expect(memory.currentMemoryStorageProblem()).toBeNull()
    expect(native.files.aside.get(aside('luczor.memory.json', 'key-lost'))).toBe(main)
    expect(native.files.aside.get(aside('luczor.memory.json.bak', 'key-lost'))).toBe(backup)
    await remember(memory, 'Mit dem neuen Schlüssel.')
    expect(native.control.seed).toBe(NEW_SEED)
    expect(await contents(memory)).toEqual(['Mit dem neuen Schlüssel.'])
  })

  it('keeps the files when the lost key is back by the time the user confirms', async () => {
    let memory = await boot()
    await remember(memory, 'Der Schlüssel taucht wieder auf.')
    native.control.seed = undefined
    memory = await restart()
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'key_missing' })
    native.control.seed = SEED
    expect(await failure(memory.luczorMemory.startFreshAfterDamage())).toBe('memory_key_present')
    expect(native.files.aside.size).toBe(0)
    expect(memory.currentMemoryStorageProblem()).toBeNull()
    expect(await contents(memory)).toEqual(['Der Schlüssel taucht wieder auf.'])
  })

  it('a failed fresh start changes nothing: memory keeps failing closed and no later write moves the file', async () => {
    native.files.main = 'torn'
    const memory = await boot()
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    native.control.failNextWrite = 'memory_state_preserve_failed'
    expect(await failure(memory.luczorMemory.startFreshAfterDamage())).toBe('memory_state_preserve_failed')
    expect(native.writes).toEqual([{ refreshBackup: false, preserveDamaged: true }])
    // Reads still fail instead of showing an empty memory; an automatic write never starts over.
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    expect(await failure(remember(memory, 'Automatisch erfasst.'))).toContain(UNAVAILABLE)
    expect(native.writes).toHaveLength(1)
    expect(native.files.main).toBe('torn')
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'corrupt' })

    // Confirming again works; only that one write may move the damaged file aside.
    const preserved = aside('luczor.memory.json', 'corrupt')
    await expect(memory.luczorMemory.startFreshAfterDamage()).resolves.toEqual({
      kind: 'corrupt',
      preserved: [preserved],
    })
    expect(native.files.aside.get(preserved)).toBe('torn')
    expect(memory.currentMemoryStorageProblem()).toBeNull()
    await remember(memory, 'Nach dem Neubeginn.')
    expect(native.writes.map(write => write.preserveDamaged)).toEqual([true, true, false])
    expect(await contents(memory)).toEqual(['Nach dem Neubeginn.'])
  })

  it('offers no fresh start without a problem that needs one', async () => {
    const memory = await boot()
    await remember(memory, 'Alles in Ordnung.')
    await expect(memory.luczorMemory.startFreshAfterDamage()).resolves.toBeNull()
    expect(native.writes.every(write => !write.preserveDamaged)).toBe(true)
    expect(native.calls).not.toContain('memory_state_set_aside')
    expect(native.calls).not.toContain('memory_key_start_over')
  })

  it('completes a forget whose old backup can neither be renewed nor removed, and renews it with the next write', async () => {
    const memory = await boot()
    const saved: unknown[] = []
    window.addEventListener('luczor:memory-state-saved', event => saved.push((event as CustomEvent).detail))
    const forgotten = await remember(memory, 'Soll vergessen werden.')
    const staleBackup = native.files.backup
    native.control.backupStuck = true
    const announced = saved.length
    // The forget succeeds (resolves true) although the stale backup could not be renewed yet.
    await expect(memory.luczorMemory.forgetRecord(forgotten.id)).resolves.toBe(true)
    expect(native.writes.at(-1)).toEqual({ refreshBackup: true, preserveDamaged: false })
    expect(saved).toHaveLength(announced + 1)
    expect(native.files.backup).toBe(staleBackup)
    expect(await contents(memory)).toEqual([])

    native.control.backupStuck = false
    await remember(memory, 'Die nächste Speicherung erneuert die Sicherung.')
    expect(native.writes.at(-1)).toEqual({ refreshBackup: true, preserveDamaged: false })
    expect(native.files.backup).toBe(native.files.main)
    await remember(memory, 'Danach wieder ohne Erneuerung.')
    expect(native.writes.at(-1)).toEqual({ refreshBackup: false, preserveDamaged: false })
  })

  it('reports a save over the size limit and withdraws the notice with the next save that fits', async () => {
    const memory = await boot()
    native.control.failNextWrite = 'memory_state_too_large'
    expect(await failure(remember(memory, 'Passt nicht mehr hinein.'))).toBe('memory_state_too_large')
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'too_large' })
    await remember(memory, 'Passt wieder.')
    expect(memory.currentMemoryStorageProblem()).toBeNull()
    expect(problems).toEqual([{ kind: 'too_large' }, null])
  })

  it('reports a file too large to load and withdraws the notice once it loads again', async () => {
    native.control.failNextRead = 'memory_state_too_large'
    const memory = await boot()
    expect(await failure(contents(memory))).toContain(UNAVAILABLE)
    expect(memory.currentMemoryStorageProblem()).toEqual({ kind: 'too_large', unreadable: true })
    expect(native.writes).toEqual([])
    expect(await contents(memory)).toEqual([])
    expect(memory.currentMemoryStorageProblem()).toBeNull()
  })
})
