// src/services/memory/memoryUndo.ts
//
// Ten seconds of "Rückgängig" after the user changed a memory in the knowledge space or the context
// view. A change that already happened offers its inverse for the window. Forgetting is deferred
// instead, because an erasure has no inverse: the store is asked to forget only once the window
// closed without an undo, so closing the app inside the window keeps the memory. Entries carry ids
// and fixed labels only, never memory text. Rendered by <MemoryUndoToast />.

import { reactive } from 'vue'
import { pushToast } from '@/services/toast'

export const MEMORY_UNDO_MS = 10_000
/** Records forgotten in this session; views hide their text from older snapshots. */
const MAX_FORGOTTEN_IDS = 500

export type MemoryUndoEntry = {
  id: number
  /** `undo`: the change happened and can be reverted. `forget`: the erasure waits for the window. */
  kind: 'undo' | 'forget'
  message: string
  duration: number
  recordIds: string[]
  busy: boolean
  error: string
}

type PendingAction = { run: () => Promise<unknown>; timer?: ReturnType<typeof setTimeout> }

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

function add(
  kind: MemoryUndoEntry['kind'],
  message: string,
  recordIds: readonly string[],
  run: () => Promise<unknown>
) {
  const id = nextId++
  memoryUndoState.items.push({
    id,
    kind,
    message,
    duration: MEMORY_UNDO_MS,
    recordIds: [...recordIds],
    busy: false,
    error: '',
  })
  actions.set(id, {
    run,
    // When the window closes, a reverted change simply stands; a deferred erasure runs now.
    timer: setTimeout(() => (kind === 'forget' ? void commitForget(id) : remove(id)), MEMORY_UNDO_MS),
  })
  return id
}

/** Offers `undo` for a change that already happened, for MEMORY_UNDO_MS. */
export function offerMemoryUndo(message: string, undo: () => Promise<unknown>, recordIds: readonly string[] = []) {
  return add('undo', message, recordIds, undo)
}

/** Erases only after the window: `forget` runs once it closed without "Rückgängig". */
export function deferMemoryForget(message: string, forget: () => Promise<unknown>, recordIds: readonly string[]) {
  return add('forget', message, recordIds, forget)
}

/** Whether a record waits for its deferred erasure. */
export function isMemoryForgetPending(recordId: string): boolean {
  return memoryUndoState.items.some(item => item.kind === 'forget' && item.recordIds.includes(recordId))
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

async function commitForget(id: number): Promise<void> {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action || item.busy) return
  action.timer = undefined
  // Stays pending (and cannot be undone) until the store answered, so views never flash back.
  item.busy = true
  try {
    await action.run()
    markMemoryForgotten(item.recordIds)
    pushToast('Erinnerung vergessen.', 'success', 3000)
  } catch (error) {
    pushToast(`Vergessen fehlgeschlagen: ${memoryActionError(error)}`, 'error', 8000)
  } finally {
    remove(id)
  }
}

/** "Rückgängig": a deferred erasure is dropped, a change is reverted. A failed revert stays visible. */
export async function undoMemoryAction(id: number): Promise<void> {
  const item = entry(id)
  const action = actions.get(id)
  if (!item || !action || item.busy) return
  if (action.timer) clearTimeout(action.timer)
  action.timer = undefined
  if (item.kind === 'forget') {
    remove(id)
    pushToast('Die Erinnerung bleibt erhalten.', 'info', 3000)
    return
  }
  item.busy = true
  item.error = ''
  try {
    await action.run()
    remove(id)
    pushToast('Rückgängig gemacht.', 'success', 3000)
  } catch (error) {
    item.busy = false
    item.error = memoryActionError(error)
  }
}

/** Closes an undo offer; the change stands. A deferred erasure cannot be closed, only undone. */
export function closeMemoryUndo(id: number): void {
  const item = entry(id)
  if (!item || item.busy || item.kind === 'forget') return
  remove(id)
}

/**
 * Drops every waiting entry. Used when the account changes: a deferred erasure bound to the old
 * account is not run against the new one, and the user is told the memory was kept. An action
 * already running finishes; the store's account guard keeps it in its own account.
 */
export function cancelPendingMemoryActions(): void {
  const waiting = memoryUndoState.items.filter(item => !item.busy)
  const forgets = waiting.filter(item => item.kind === 'forget').length
  for (const item of waiting) remove(item.id)
  forgottenMemoryIds.clear()
  if (forgets) pushToast('Kontowechsel: Das Vergessen wurde abgebrochen, die Erinnerung bleibt erhalten.', 'info', 8000)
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
