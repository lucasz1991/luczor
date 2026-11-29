import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toasts = vi.hoisted(() => vi.fn())
vi.mock('@/services/toast', () => ({ pushToast: toasts }))

import {
  MEMORY_UNDO_MS,
  cancelPendingMemoryActions,
  closeMemoryUndo,
  deferMemoryForget,
  forgottenMemoryIds,
  isMemoryForgetPending,
  listenForMemoryUndoEvents,
  memoryActionError,
  memoryUndoState,
  offerMemoryUndo,
  resetMemoryUndoForTests,
  undoMemoryAction,
} from '@/services/memory/memoryUndo'

describe('memory undo window', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    toasts.mockClear()
    resetMemoryUndoForTests()
  })
  afterEach(() => {
    resetMemoryUndoForTests()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('offers an undo for ten seconds and lets the change stand afterwards', async () => {
    const undo = vi.fn(async () => undefined)
    offerMemoryUndo('Erinnerung als nicht mehr gültig markiert.', undo, ['m1'])
    expect(memoryUndoState.items).toEqual([
      expect.objectContaining({
        kind: 'undo',
        message: 'Erinnerung als nicht mehr gültig markiert.',
        recordIds: ['m1'],
      }),
    ])
    expect(MEMORY_UNDO_MS).toBe(10_000)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS - 1)
    expect(memoryUndoState.items).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(memoryUndoState.items).toHaveLength(0)
    expect(undo).not.toHaveBeenCalled()
  })

  it('reverts a change on "Rückgängig" and keeps a failed revert visible with a German error', async () => {
    const undo = vi.fn(async () => undefined)
    const id = offerMemoryUndo('Text korrigiert.', undo)
    await undoMemoryAction(id)
    expect(undo).toHaveBeenCalledTimes(1)
    expect(memoryUndoState.items).toHaveLength(0)
    expect(toasts).toHaveBeenCalledWith('Rückgängig gemacht.', 'success', 3000)

    const failing = offerMemoryUndo('Text korrigiert.', async () => {
      throw new Error('Memory cannot be restored.')
    })
    await undoMemoryAction(failing)
    expect(memoryUndoState.items).toEqual([
      expect.objectContaining({
        id: failing,
        busy: false,
        error: 'Diese Erinnerung kann nicht wiederhergestellt werden.',
      }),
    ])
    // The window no longer closes on its own once a revert failed; the user closes it.
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(memoryUndoState.items).toHaveLength(1)
    closeMemoryUndo(failing)
    expect(memoryUndoState.items).toHaveLength(0)
  })

  it('forgets only after the window closed without an undo', async () => {
    const forget = vi.fn(async () => undefined)
    deferMemoryForget('Erinnerung wird in 10 Sekunden vergessen.', forget, ['m1'])
    expect(isMemoryForgetPending('m1')).toBe(true)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS - 1)
    expect(forget).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(isMemoryForgetPending('m1')).toBe(false)
    expect(forgottenMemoryIds.has('m1')).toBe(true)
    expect(toasts).toHaveBeenCalledWith('Erinnerung vergessen.', 'success', 3000)
  })

  it('never erases when the deferred forget is undone, closed early or the account changes', async () => {
    const forget = vi.fn(async () => undefined)
    const undone = deferMemoryForget('Erinnerung wird vergessen.', forget, ['m1'])
    await undoMemoryAction(undone)
    expect(toasts).toHaveBeenCalledWith('Die Erinnerung bleibt erhalten.', 'info', 3000)

    const unclosable = deferMemoryForget('Erinnerung wird vergessen.', forget, ['m2'])
    closeMemoryUndo(unclosable)
    expect(isMemoryForgetPending('m2')).toBe(true)

    cancelPendingMemoryActions()
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(forget).not.toHaveBeenCalled()
    expect(memoryUndoState.items).toHaveLength(0)
    expect(toasts).toHaveBeenLastCalledWith(
      'Kontowechsel: Das Vergessen wurde abgebrochen, die Erinnerung bleibt erhalten.',
      'info',
      8000
    )
  })

  it('keeps a running erasure pending until the store answered; it can no longer be undone', async () => {
    let finish!: () => void
    const forget = vi.fn(() => new Promise<void>(resolve => (finish = resolve)))
    const id = deferMemoryForget('Erinnerung wird vergessen.', forget, ['m1'])
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(isMemoryForgetPending('m1')).toBe(true)
    await undoMemoryAction(id)
    cancelPendingMemoryActions()
    expect(isMemoryForgetPending('m1')).toBe(true)
    expect(toasts).not.toHaveBeenCalledWith(expect.stringContaining('Kontowechsel'), 'info', 8000)
    finish()
    await vi.advanceTimersByTimeAsync(0)
    expect(isMemoryForgetPending('m1')).toBe(false)
    expect(forgottenMemoryIds.has('m1')).toBe(true)
  })

  it('reports a failed deferred erasure and keeps the record unmarked', async () => {
    deferMemoryForget(
      'Erinnerung wird vergessen.',
      async () => {
        throw new Error('scope_changed')
      },
      ['m1']
    )
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forgottenMemoryIds.has('m1')).toBe(false)
    expect(toasts).toHaveBeenCalledWith(
      'Vergessen fehlgeschlagen: Das Konto wurde gewechselt. Es wurde nichts geändert.',
      'error',
      8000
    )
  })

  it('tracks erasures announced by the store and cancels pending work on an identity change', async () => {
    vi.stubGlobal('window', new EventTarget())
    const stop = listenForMemoryUndoEvents()
    window.dispatchEvent(new CustomEvent('luczor:memory-forgotten', { detail: { ids: ['a', 7, 'b'] } }))
    expect([...forgottenMemoryIds]).toEqual(['a', 'b'])
    const forget = vi.fn(async () => undefined)
    deferMemoryForget('Erinnerung wird vergessen.', forget, ['c'])
    window.dispatchEvent(new Event('luczor:api-identity-changing'))
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forget).not.toHaveBeenCalled()
    expect(forgottenMemoryIds.size).toBe(0)
    stop()
    window.dispatchEvent(new CustomEvent('luczor:memory-forgotten', { detail: { ids: ['d'] } }))
    expect(forgottenMemoryIds.has('d')).toBe(false)
  })

  it('maps known service errors to German text and hides unknown details', () => {
    expect(memoryActionError(new Error('Memory content failed the privacy policy.'))).toBe(
      'Der Text enthält vertrauliche Daten und kann so nicht gespeichert werden.'
    )
    expect(memoryActionError(new Error('This memory cannot move to all projects.'))).toBe(
      'Diese Erinnerung kann nicht für alle Projekte übernommen werden.'
    )
    expect(memoryActionError(new Error('ENOENT C:\\secret\\path'))).toBe(
      'Die Aktion ist fehlgeschlagen. Bitte erneut versuchen.'
    )
    expect(memoryActionError('nope')).toBe('Die Aktion ist fehlgeschlagen. Bitte erneut versuchen.')
  })
})
