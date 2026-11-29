import { invoke } from '@tauri-apps/api/core'

/**
 * Crash-safe access to the encrypted memory file through the native memory store:
 * temporary file, fsync and atomic replace, plus one backup generation. Callers
 * encrypt before writing; this module never sees plaintext memory.
 */

/**
 * - `missing`: no memory file and no usable backup (fresh installation).
 * - `ok`: the memory file holds a non-empty JSON object.
 * - `restored`: the memory file was missing, empty or damaged; `content` comes from the backup.
 * - `corrupt`: the memory file is damaged and no usable backup exists. The damaged
 *   file stays in place, so every read reports it until the user starts over.
 *
 * A damaged memory file is never deleted: when the backup replaces it, it is renamed
 * aside and its file name (in the app data folder) is reported in `preserved`.
 */
export type MemoryStateFileStatus = 'missing' | 'ok' | 'restored' | 'corrupt'
export type MemoryStateFileRead = { status: MemoryStateFileStatus; content?: string; preserved?: string }
/**
 * A completed save; the new state is durable in every case. `backupStale`: a requested
 * backup refresh failed and the old backup could not be removed, so it may still hold
 * erased data until the next write that refreshes it. `preserved`: the file name under
 * which a damaged memory file was kept (fresh start only).
 */
export type MemoryStateWriteResult = { backupStale: boolean; preserved?: string }
export type MemoryStateSavedDetail = { maintenance: boolean }

/** Window event announcing a completed memory save; it never carries memory content. */
export const MEMORY_STATE_SAVED_EVENT = 'luczor:memory-state-saved'

const STATUSES: ReadonlySet<string> = new Set<MemoryStateFileStatus>(['missing', 'ok', 'restored', 'corrupt'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function fileNames(answer: unknown): string[] {
  if (!Array.isArray(answer) || !answer.every(name => typeof name === 'string' && name))
    throw new Error('memory_state_answer_invalid')
  return answer as string[]
}

/** An unexpected native answer fails closed instead of reading as an empty memory. */
export async function readMemoryStateFile(): Promise<MemoryStateFileRead> {
  const answer: unknown = await invoke('memory_state_read')
  if (!isRecord(answer) || typeof answer.status !== 'string' || !STATUSES.has(answer.status))
    throw new Error('memory_state_read_invalid')
  const status = answer.status as MemoryStateFileStatus
  const carriesContent = status === 'ok' || status === 'restored'
  if (carriesContent !== (typeof answer.content === 'string')) throw new Error('memory_state_read_invalid')
  const result: MemoryStateFileRead = { status }
  if (carriesContent) result.content = answer.content as string
  if (typeof answer.preserved === 'string' && answer.preserved) result.preserved = answer.preserved
  return result
}

/**
 * Atomically replaces the memory file with `content` (a non-empty JSON object).
 * Pass `refreshBackup` after deletions so forgotten data leaves the backup as well.
 * Pass `preserveDamaged` only after the user chose to start over from a damaged file:
 * the damaged file is then renamed aside; otherwise a damaged file refuses the write.
 */
export async function writeMemoryStateFile(
  content: string,
  options: { refreshBackup?: boolean; preserveDamaged?: boolean } = {}
): Promise<MemoryStateWriteResult> {
  const answer: unknown = await invoke('memory_state_write', {
    content,
    refreshBackup: options.refreshBackup === true,
    preserveDamaged: options.preserveDamaged === true,
  })
  const result: MemoryStateWriteResult = { backupStale: isRecord(answer) && answer.backupStale === true }
  if (isRecord(answer) && typeof answer.preserved === 'string' && answer.preserved) result.preserved = answer.preserved
  return result
}

/**
 * The backup generation's content when it holds a non-empty JSON object, for a memory file
 * this device's key cannot decrypt. Changes nothing on disk.
 */
export async function readMemoryStateBackup(): Promise<string | null> {
  const answer: unknown = await invoke('memory_state_read_backup')
  if (answer === null || answer === undefined) return null
  if (typeof answer !== 'string' || !answer) throw new Error('memory_state_read_invalid')
  return answer
}

/**
 * Renames the generation a read returns aside, never deleting it, after this device's key
 * failed to decrypt `content`; with `includeBackup` the backup goes as well (starting over).
 * Native refuses with `memory_state_changed` unless a read still returns exactly `content`,
 * so a newer save is never moved away. Returns the new file names in the app data folder.
 */
export async function setMemoryStateAside(content: string, options: { includeBackup: boolean }): Promise<string[]> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(content))
  const expectedSha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return fileNames(
    await invoke('memory_state_set_aside', { expectedSha256, includeBackup: options.includeBackup === true })
  )
}

/**
 * Starts over after the OS credential store lost the memory key (the user confirmed it). Native
 * refuses with `memory_key_present` while the key exists; otherwise it renames the encrypted
 * memory files aside and keeps a copy of each entry encrypted with keys derived from the lost
 * key before clearing it, so a new key can be created. Returns the names of the kept files.
 */
export async function startOverAfterMemoryKeyLoss(): Promise<string[]> {
  return fileNames(await invoke('memory_key_start_over'))
}

export function emitMemoryStateSaved(detail: MemoryStateSavedDetail): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<MemoryStateSavedDetail>(MEMORY_STATE_SAVED_EVENT, {
      detail: { maintenance: detail.maintenance === true },
    })
  )
}

/**
 * Observes completed memory saves in this window and returns the disposer. Throws when
 * no window can deliver them, so callers never rely on notifications that cannot arrive.
 * A missing or malformed detail counts as an ordinary (non-maintenance) save.
 */
export function onMemoryStateSaved(listener: (detail: MemoryStateSavedDetail) => void): () => void {
  if (typeof window === 'undefined') throw new Error('memory_state_events_unavailable')
  const target = window
  const handler = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail
    listener({ maintenance: isRecord(detail) && detail.maintenance === true })
  }
  target.addEventListener(MEMORY_STATE_SAVED_EVENT, handler)
  return () => target.removeEventListener(MEMORY_STATE_SAVED_EVENT, handler)
}
