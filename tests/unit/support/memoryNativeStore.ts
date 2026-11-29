import { createHash } from 'node:crypto'

const MEMORY_FILE = 'luczor.memory.json'
const BACKUP_FILE = `${MEMORY_FILE}.bak`
const ENCRYPTED_STATE_KEY = 'state_v3_encrypted'

export type NativeWrite = { refreshBackup: boolean; preserveDamaged: boolean }

/**
 * Stateful stand-in for the native memory store and the OS memory key (`memory_store.rs`,
 * `device_key.rs`), served through a mocked `invoke`: the main file, its backup generation,
 * files kept aside, and the key entry. It follows the native rules a renderer relies on:
 * a damaged main file is reported `corrupt` or replaced by a valid backup (and kept aside),
 * an ordinary write never replaces a damaged file, a fresh-start write moves it aside, a key
 * is only created while no encrypted state is on disk, set-aside compares a SHA-256, and
 * nothing is ever deleted. Tests seed raw file text and inject failures.
 *
 *   const native = createNativeMemoryStore()
 *   vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string, args?: unknown) => native.invoke(command, args) }))
 */
export function createNativeMemoryStore(options: { seed?: string; now?: number } = {}) {
  const files = {
    main: undefined as string | undefined,
    backup: undefined as string | undefined,
    /** Files kept aside, by name: damaged, undecryptable or orphaned by a lost key. */
    aside: new Map<string, string>(),
  }
  const control = {
    /** The OS key entry (64 hex characters); `undefined` is a lost or never created key. */
    seed: options.seed as string | undefined,
    now: options.now ?? 1_764_400_000,
    /** The next `memory_state_read` rejects with this native error code. */
    failNextRead: undefined as string | undefined,
    /** The next `memory_state_write` rejects with this native error code. */
    failNextWrite: undefined as string | undefined,
    /** A requested backup refresh can neither replace nor remove the old backup. */
    backupStuck: false,
  }
  const writes: NativeWrite[] = []
  const calls: string[] = []

  function inspect(text: string | undefined): 'missing' | 'valid' | 'empty' | 'damaged' {
    if (text === undefined) return 'missing'
    try {
      const value: unknown = JSON.parse(text)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'damaged'
      return Object.keys(value).length ? 'valid' : 'empty'
    } catch {
      return 'damaged'
    }
  }

  function asideName(base: string, label: string): string {
    for (let attempt = 0; ; attempt++) {
      const name = attempt ? `${base}.${label}-${control.now}-${attempt}` : `${base}.${label}-${control.now}`
      if (!files.aside.has(name)) return name
    }
  }

  function moveMainAside(label: string): string {
    const name = asideName(MEMORY_FILE, label)
    files.aside.set(name, files.main as string)
    files.main = undefined
    return name
  }

  function encryptedStateOnDisk(): boolean {
    return [files.main, files.backup].some(text => {
      if (inspect(text) !== 'valid') return false
      const envelope = new Map(Object.entries(JSON.parse(text as string) as object)).get(ENCRYPTED_STATE_KEY)
      return typeof envelope === 'string' && envelope.length > 0
    })
  }

  function read() {
    if (control.failNextRead) {
      const failure = control.failNextRead
      control.failNextRead = undefined
      throw failure
    }
    const main = inspect(files.main)
    if (main === 'valid') return { status: 'ok', content: files.main }
    const backup = inspect(files.backup) === 'valid' ? files.backup : undefined
    if (backup !== undefined) {
      const preserved = main === 'damaged' ? moveMainAside('corrupt') : undefined
      return preserved ? { status: 'restored', content: backup, preserved } : { status: 'restored', content: backup }
    }
    return main === 'damaged' ? { status: 'corrupt' } : { status: 'missing' }
  }

  function write(args: Record<string, unknown>) {
    const content = String(args.content)
    const options: NativeWrite = {
      refreshBackup: args.refreshBackup === true,
      preserveDamaged: args.preserveDamaged === true,
    }
    writes.push(options)
    if (control.failNextWrite) {
      const failure = control.failNextWrite
      control.failNextWrite = undefined
      throw failure
    }
    if (inspect(content) !== 'valid') throw 'memory_state_invalid'
    let preserved: string | undefined
    if (inspect(files.main) === 'damaged') {
      if (!options.preserveDamaged) throw 'memory_state_damaged'
      preserved = moveMainAside('corrupt')
    }
    files.main = content
    let backupStale = false
    if (options.refreshBackup || files.backup === undefined) {
      if (control.backupStuck && options.refreshBackup) backupStale = files.backup !== undefined
      else files.backup = content
    }
    return { ...(backupStale ? { backupStale } : {}), ...(preserved ? { preserved } : {}) }
  }

  function setAside(args: Record<string, unknown>) {
    const current =
      inspect(files.main) === 'valid' ? files.main : inspect(files.backup) === 'valid' ? files.backup : undefined
    const digest = current === undefined ? '' : createHash('sha256').update(current, 'utf8').digest('hex')
    if (!digest || digest !== String(args.expectedSha256).toLowerCase()) throw 'memory_state_changed'
    const names: string[] = []
    if (files.main !== undefined) names.push(moveMainAside('unreadable'))
    if (args.includeBackup === true && files.backup !== undefined) {
      const name = asideName(BACKUP_FILE, 'unreadable')
      files.aside.set(name, files.backup)
      files.backup = undefined
      names.push(name)
    }
    return names
  }

  function startOverWithoutKey() {
    if (control.seed) throw 'memory_key_present'
    const names: string[] = []
    if (files.main !== undefined) names.push(moveMainAside('key-lost'))
    if (files.backup !== undefined) {
      const name = asideName(BACKUP_FILE, 'key-lost')
      files.aside.set(name, files.backup)
      files.backup = undefined
      names.push(name)
    }
    return names
  }

  async function invoke(command: string, args: unknown = {}): Promise<unknown> {
    calls.push(command)
    const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
    switch (command) {
      case 'memory_key_get_or_create':
        if (control.seed) return control.seed
        if (encryptedStateOnDisk()) throw 'memory_key_missing'
        control.seed = 'ab'.repeat(32)
        return control.seed
      case 'memory_state_read':
        return read()
      case 'memory_state_write':
        return write(input)
      case 'memory_state_read_backup':
        return inspect(files.backup) === 'valid' ? files.backup : null
      case 'memory_state_set_aside':
        return setAside(input)
      case 'memory_key_start_over':
        return startOverWithoutKey()
      default:
        throw new Error(`Unexpected command: ${command}`)
    }
  }

  return { files, control, writes, calls, invoke }
}

export type NativeMemoryStore = ReturnType<typeof createNativeMemoryStore>
