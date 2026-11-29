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
export type MemoryStateSavedDetail = { maintenance: boolean }

/** Window event announcing a completed memory save; it never carries memory content. */
export const MEMORY_STATE_SAVED_EVENT = 'luczor:memory-state-saved'

const STATUSES: ReadonlySet<string> = new Set<MemoryStateFileStatus>(['missing', 'ok', 'restored', 'corrupt'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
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
): Promise<void> {
  await invoke('memory_state_write', {
    content,
    refreshBackup: options.refreshBackup === true,
    preserveDamaged: options.preserveDamaged === true,
  })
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
