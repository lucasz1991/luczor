// src/services/memory/memoryUndo.ts
//
// Ten seconds of "Rückgängig" after the user changed a memory in the knowledge space or the context
// view. A change that already happened offers its inverse for the window. Forgetting is deferred
// instead, because an erasure has no inverse: the store is asked to forget only once the window
// closed without an undo. A change that would erase a server copy (retiring or demoting a
// synchronized memory) waits the same way. Until then the memory stays in use. Quitting Luczor
// inside the window carries the waiting changes out at once (`commitPendingMemoryActions`); only a
// crash drops them. Hovering or focusing a message holds its countdown. Entries carry ids and
// fixed labels only, never memory text. Rendered by <MemoryUndoToast />.

import { reactive } from 'vue'
import { pushToast } from '@/services/toast'

export const MEMORY_UNDO_MS = 10_000
/** Records forgotten in this session; views hide their text from older snapshots. */
const MAX_FORGOTTEN_IDS = 500

export type MemoryUndoEntry = {
  id: number
  /**
   * `undo`: the change happened and can be reverted. `forget`: the erasure waits for the window.
   * `defer`: another change waits the same way, because it would erase a server copy.
   */
  kind: 'undo' | 'forget' | 'defer'
  message: string
  /** What views show for the entry's records while it waits (`forget`, `defer`). */
  pendingLabel: string
  duration: number
  /** The countdown is held while the message is hovered or focused. */
  paused: boolean
  recordIds: string[]
  busy: boolean
  error: string
}

/** Why a countdown is held: the pointer rests on the message, or focus is inside it. */
export type MemoryUndoHold = 'hover' | 'focus'

/** `undo` callbacks may resolve a note that replaces the default success text. */
type UndoAction = () => Promise<string | void>

type PendingAction = {
  run: () => Promise<unknown>
  /** Success text of a deferred change (`defer`). */
  done?: string
  timer?: ReturnType<typeof setTimeout>
  /** When the running countdown ends. */
  deadline: number
  /** Time left while the countdown is held. */
  remaining: number
  holds: Set<MemoryUndoHold>
  /** The waiting change while it is carried out. */
  committing?: Promise<void>
}

export const memoryUndoState = reactive<{ items: MemoryUndoEntry[] }>({ items: [] })
export const forgottenMemoryIds = reactive(new Set<string>())
const actions = new Map<number, PendingAction>()
let nextId = 1

const KNOWN_ERRORS = new Map<string, string>([
  ['Memory is no longer available.', 'Diese Erinnerung ist nicht mehr verfügbar.'],
  ['Memory cannot be restored.', 'Diese Erinnerung kann nicht wiederhergestellt werden.'],
  ['A newer version of this memory is active.', 'Eine neuere Fassung dieser Erinnerung ist bereits aktiv.'],
  [
    'Memory content failed the privacy policy.',
    'Der Text enthält vertrauliche Daten und kann so nicht gespeichert werden.',
  ],
  ['Memory content must not be empty.', 'Der Text darf nicht leer sein.'],
  [
    'Only project memories can be accepted for the project.',
    'Nur Projekt-Vorschläge können für das Projekt übernommen werden.',
  ],
  ['This memory cannot move to all projects.', 'Diese Erinnerung kann nicht für alle Projekte übernommen werden.'],
  ['A project is required for memory candidates.', 'Für Vorschläge wird ein Projekt benötigt.'],
  ['scope_changed', 'Das Konto wurde gewechselt. Es wurde nichts geändert.'],
  [
    'The current server memory version could not be verified; keeping the local memory as a candidate.',
    'Die aktuelle Server-Fassung konnte nicht geprüft werden. Der Vorschlag bleibt offen.',
  ],
])

/** German text for a failed memory action; unknown causes get a generic hint, never raw details. */
export function memoryActionError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  return KNOWN_ERRORS.get(message) ?? 'Die Aktion ist fehlgeschlagen. Bitte erneut versuchen.'
}

function entry(id: number): MemoryUndoEntry | undefined {
  return memoryUndoState.items.find(item => item.id === id)
}

function remove(id: number): void {
  const action = actions.get(id)
  if (action?.timer) clearTimeout(action.timer)
  actions.delete(id)
  const index = memoryUndoState.items.findIndex(item => item.id === id)
  if (index !== -1) memoryUndoState.items.splice(index, 1)
}

function arm(id: number, kind: MemoryUndoEntry['kind'], action: PendingAction, delay: number): void {
  action.deadline = Date.now() + delay
  // When the window closes, a reverted change simply stands; a waiting change runs now.
  action.timer = setTimeout(() => (kind === 'undo' ? remove(id) : void commit(id)), delay)
}

function add(
  kind: MemoryUndoEntry['kind'],
  message: string,
  recordIds: readonly string[],
  run: () => Promise<unknown>,
  labels: { pendingLabel?: string; done?: string } = {}
) {
  const id = nextId++
  memoryUndoState.items.push({
    id,
    kind,
    message,
    pendingLabel: labels.pendingLabel ?? '',
    duration: MEMORY_UNDO_MS,
    paused: false,
    recordIds: [...recordIds],
    busy: false,
    error: '',
  })
  const action: PendingAction = { run, done: labels.done, deadline: 0, remaining: MEMORY_UNDO_MS, holds: new Set() }
  actions.set(id, action)
  arm(id, kind, action, MEMORY_UNDO_MS)
  return id
}

/**
 * Offers `undo` for a change that already happened, for MEMORY_UNDO_MS. A string the undo resolves
 * replaces the default success text, e.g. when only a device-local copy could return.
 */
export function offerMemoryUndo(message: string, undo: UndoAction, recordIds: readonly string[] = []) {
  return add('undo', message, recordIds, undo)
}

/**
 * Erases only after the window: `forget` runs once it closed without "Rückgängig". A `forget` that
 * resolves `false` found nothing to erase; the record is then not reported or marked as forgotten.
 */
export function deferMemoryForget(message: string, forget: () => Promise<unknown>, recordIds: readonly string[]) {
  return add('forget', message, recordIds, forget, { pendingLabel: 'Wird gleich vergessen.' })
}

/**
 * Waits with a change like with an erasure, for a change the undo could not fully revert (one that
 * erases a server copy): `change` runs once the window closed without "Rückgängig". `pendingLabel`
 * is shown for the records meanwhile, `done` once the change went through.
 */
export function deferMemoryChange(
  message: string,
  change: () => Promise<unknown>,
  recordIds: readonly string[],
  labels: { pendingLabel: string; done: string }
) {
  return add('defer', message, recordIds, change, labels)
}

/** Whether a record waits for its deferred erasure. */
export function isMemoryForgetPending(recordId: string): boolean {
  return memoryUndoState.items.some(item => item.kind === 'forget' && item.recordIds.includes(recordId))
}

/** The waiting erasure or deferred change of a record, if any. */
export function pendingMemoryChange(recordId: string): MemoryUndoEntry | undefined {
  return memoryUndoState.items.find(item => item.kind !== 'undo' && item.recordIds.includes(recordId))
}

export function markMemoryForgotten(ids: readonly string[]): void {
  for (const id of ids) {
    forgottenMemoryIds.delete(id)
    forgottenMemoryIds.add(id)
  }
  // Oldest first: a Set keeps insertion order.
  for (const id of forgottenMemoryIds) {
    if (forgottenMemoryIds.size <= MAX_FORGOTTEN_IDS) break
    forgottenMemoryIds.delete(id)
  }
}

/** Carries out a waiting erasure or change; never rejects, a failure is reported as a toast. */
function commit(id: number): Promise<void> {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action || item.kind === 'undo') return Promise.resolve()
  if (action.committing) return action.committing
  if (action.timer) clearTimeout(action.timer)
  action.timer = undefined
  // Stays pending (and cannot be undone) until the store answered, so views never flash back.
  item.busy = true
  item.paused = false
  action.committing = (async () => {
    try {
      const result = await action.run()
      if (item.kind === 'defer') pushToast(action.done ?? 'Änderung übernommen.', 'success', 3000)
      else if (result === false) pushToast('Diese Erinnerung ist nicht mehr verfügbar.', 'info', 4000)
      else {
        markMemoryForgotten(item.recordIds)
        pushToast('Erinnerung vergessen.', 'success', 3000)
      }
    } catch (error) {
      const what = item.kind === 'forget' ? 'Vergessen' : 'Änderung'
      pushToast(`${what} fehlgeschlagen: ${memoryActionError(error)}`, 'error', 8000)
    } finally {
      remove(id)
    }
  })()
  return action.committing
}

/** "Rückgängig": a waiting change is dropped, a change is reverted. A failed revert stays visible. */
export async function undoMemoryAction(id: number): Promise<void> {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action || item.busy) return
  if (action.timer) clearTimeout(action.timer)
  action.timer = undefined
  if (item.kind !== 'undo') {
    remove(id)
    pushToast(
      item.kind === 'forget' ? 'Die Erinnerung bleibt erhalten.' : 'Die Erinnerung bleibt unverändert.',
      'info',
      3000
    )
    return
  }
  item.busy = true
  item.paused = false
  item.error = ''
  try {
    const note = await action.run()
    remove(id)
    if (typeof note === 'string' && note) pushToast(note, 'success', 6000)
    else pushToast('Rückgängig gemacht.', 'success', 3000)
  } catch (error) {
    item.busy = false
    item.error = memoryActionError(error)
  }
}

/** Closes an undo offer; the change stands. A waiting change cannot be closed, only undone. */
export function closeMemoryUndo(id: number): void {
  const item = entry(id)
  if (!item || item.busy || item.kind !== 'undo') return
  remove(id)
}

/** Holds the countdown while the message is hovered or focused, so it can be read and reached. */
export function holdMemoryUndo(id: number, reason: MemoryUndoHold): void {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action) return
  action.holds.add(reason)
  if (!action.timer) return
  clearTimeout(action.timer)
  action.timer = undefined
  action.remaining = Math.max(0, action.deadline - Date.now())
  item.paused = true
}

/** Ends one hold; without another, the countdown continues with the time it had left. */
export function releaseMemoryUndo(id: number, reason: MemoryUndoHold): void {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action) return
  action.holds.delete(reason)
  if (action.holds.size || !item.paused || item.busy || item.error) return
  item.paused = false
  arm(id, item.kind, action, action.remaining)
}

/**
 * Carries out every waiting erasure and deferred change at once, and awaits those already running.
 * Used when Luczor quits: the user already decided, and quitting must not drop it silently. Never
 * rejects; failures are reported like at the end of the window.
 */
export async function commitPendingMemoryActions(): Promise<void> {
  await Promise.all(memoryUndoState.items.filter(item => item.kind !== 'undo').map(item => commit(item.id)))
}

/**
 * Drops every waiting entry. Used when the account changes: a deferred change bound to the old
 * account is not run against the new one, and the user is told the memory was kept. An action
 * already running finishes; the store's account guard keeps it in its own account. Forgotten ids
 * stay, so views still holding an older snapshot never show forgotten text again.
 */
export function cancelPendingMemoryActions(): void {
  const waiting = memoryUndoState.items.filter(item => !item.busy)
  const forgets = waiting.filter(item => item.kind === 'forget').length
  const changes = waiting.filter(item => item.kind === 'defer').length
  for (const item of waiting) remove(item.id)
  if (forgets) pushToast('Kontowechsel: Das Vergessen wurde abgebrochen, die Erinnerung bleibt erhalten.', 'info', 8000)
  if (changes)
    pushToast('Kontowechsel: Die Änderung wurde abgebrochen, die Erinnerung bleibt unverändert.', 'info', 8000)
}

/** App-lifetime listeners of the toast host; returns the cleanup. */
export function listenForMemoryUndoEvents(): () => void {
  if (typeof window === 'undefined') return () => {}
  const forgotten = (event: Event) => {
    const ids = (event as CustomEvent<{ ids?: unknown } | undefined>).detail?.ids
    if (Array.isArray(ids)) markMemoryForgotten(ids.filter((id): id is string => typeof id === 'string'))
  }
  window.addEventListener('luczor:memory-forgotten', forgotten)
  window.addEventListener('luczor:api-identity-changing', cancelPendingMemoryActions)
  return () => {
    window.removeEventListener('luczor:memory-forgotten', forgotten)
    window.removeEventListener('luczor:api-identity-changing', cancelPendingMemoryActions)
  }
}

/** Test hook: clears entries, timers and forgotten ids. */
export function resetMemoryUndoForTests(): void {
  for (const item of [...memoryUndoState.items]) remove(item.id)
  forgottenMemoryIds.clear()
}
