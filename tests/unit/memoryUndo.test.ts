import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toasts = vi.hoisted(() => vi.fn())
vi.mock('@/services/toast', () => ({ pushToast: toasts }))

import {
  MEMORY_UNDO_MS,
  cancelPendingMemoryActions,
  closeMemoryUndo,
  commitPendingMemoryActions,
  deferMemoryChange,
  deferMemoryForget,
  forgottenMemoryIds,
  holdMemoryUndo,
  isMemoryForgetPending,
  listenForMemoryUndoEvents,
  memoryActionError,
  memoryUndoState,
  offerMemoryUndo,
  pendingMemoryChange,
  releaseMemoryUndo,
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
    // Snapshots of the previous account may still be on screen: forgotten text stays hidden there.
    expect([...forgottenMemoryIds]).toEqual(['a', 'b'])
    stop()
    window.dispatchEvent(new CustomEvent('luczor:memory-forgotten', { detail: { ids: ['d'] } }))
    expect(forgottenMemoryIds.has('d')).toBe(false)
  })

  it('reports nothing as forgotten when the store found nothing to erase', async () => {
    deferMemoryForget('Erinnerung wird vergessen.', async () => false, ['gone'])
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forgottenMemoryIds.has('gone')).toBe(false)
    expect(toasts).not.toHaveBeenCalledWith('Erinnerung vergessen.', 'success', 3000)
    expect(toasts).toHaveBeenCalledWith('Diese Erinnerung ist nicht mehr verfügbar.', 'info', 4000)
  })

  it('shows the note an undo resolves instead of the default success text', async () => {
    const id = offerMemoryUndo('Erinnerung ist wieder gültig.', async () => 'Nur noch auf diesem Gerät.')
    await undoMemoryAction(id)
    expect(toasts).toHaveBeenCalledWith('Nur noch auf diesem Gerät.', 'success', 6000)
    expect(toasts).not.toHaveBeenCalledWith('Rückgängig gemacht.', 'success', 3000)
  })

  it('holds the countdown while the message is hovered or focused and continues with the time left', async () => {
    const forget = vi.fn(async () => undefined)
    const id = deferMemoryForget('Erinnerung wird vergessen.', forget, ['m1'])
    await vi.advanceTimersByTimeAsync(4_000)
    holdMemoryUndo(id, 'hover')
    holdMemoryUndo(id, 'focus')
    expect(memoryUndoState.items[0]).toEqual(expect.objectContaining({ paused: true }))
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 3)
    expect(forget).not.toHaveBeenCalled()
    // Still focused: leaving with the pointer alone does not restart the countdown.
    releaseMemoryUndo(id, 'hover')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forget).not.toHaveBeenCalled()
    releaseMemoryUndo(id, 'focus')
    expect(memoryUndoState.items[0]).toEqual(expect.objectContaining({ paused: false }))
    await vi.advanceTimersByTimeAsync(6_000 - 1)
    expect(forget).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(forget).toHaveBeenCalledTimes(1)
  })

  it('never restarts a failed revert when the pointer leaves it', async () => {
    const id = offerMemoryUndo('Text korrigiert.', async () => {
      throw new Error('Memory cannot be restored.')
    })
    holdMemoryUndo(id, 'hover')
    await undoMemoryAction(id)
    releaseMemoryUndo(id, 'hover')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(memoryUndoState.items).toEqual([expect.objectContaining({ id, error: expect.any(String) })])
  })

  it('defers a change like an erasure: undo cancels it, the end of the window carries it out', async () => {
    const retire = vi.fn(async () => undefined)
    const labels = {
      pendingLabel: 'Wird gleich als nicht mehr gültig markiert.',
      done: 'Erinnerung als nicht mehr gültig markiert.',
    }
    const undone = deferMemoryChange('Wird in 10 Sekunden markiert.', retire, ['s1'], labels)
    expect(pendingMemoryChange('s1')).toEqual(
      expect.objectContaining({ kind: 'defer', pendingLabel: labels.pendingLabel, busy: false })
    )
    expect(isMemoryForgetPending('s1')).toBe(false)
    closeMemoryUndo(undone)
    expect(pendingMemoryChange('s1')).toBeDefined()
    await undoMemoryAction(undone)
    expect(toasts).toHaveBeenCalledWith('Die Erinnerung bleibt unverändert.', 'info', 3000)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(retire).not.toHaveBeenCalled()

    deferMemoryChange('Wird in 10 Sekunden markiert.', retire, ['s1'], labels)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(retire).toHaveBeenCalledTimes(1)
    expect(pendingMemoryChange('s1')).toBeUndefined()
    expect(forgottenMemoryIds.has('s1')).toBe(false)
    expect(toasts).toHaveBeenCalledWith(labels.done, 'success', 3000)

    deferMemoryChange('Wird in 10 Sekunden markiert.', retire, ['s2'], labels)
    cancelPendingMemoryActions()
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(retire).toHaveBeenCalledTimes(1)
    expect(toasts).toHaveBeenLastCalledWith(
      'Kontowechsel: Die Änderung wurde abgebrochen, die Erinnerung bleibt unverändert.',
      'info',
      8000
    )
  })

  it('carries out waiting erasures and changes at once when Luczor quits, awaiting running ones', async () => {
    let finish!: () => void
    const running = vi.fn(() => new Promise<void>(resolve => (finish = resolve)))
    deferMemoryForget('Erinnerung wird vergessen.', running, ['r1'])
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(running).toHaveBeenCalledTimes(1)

    const forget = vi.fn(async () => undefined)
    const change = vi.fn(async () => undefined)
    const undo = vi.fn(async () => undefined)
    deferMemoryForget('Erinnerung wird vergessen.', forget, ['f1'])
    deferMemoryChange('Wird geändert.', change, ['c1'], { pendingLabel: 'Wartet.', done: 'Geändert.' })
    offerMemoryUndo('Erinnerung ist wieder gültig.', undo, ['u1'])
    let settled = false
    const quitting = commitPendingMemoryActions().then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(change).toHaveBeenCalledTimes(1)
    expect(forgottenMemoryIds.has('f1')).toBe(true)
    // The erasure already running is awaited too, before quitting may continue.
    expect(settled).toBe(false)
    finish()
    await quitting
    expect(forgottenMemoryIds.has('r1')).toBe(true)
    // A change that already happened simply stands; its undo is not run.
    expect(undo).not.toHaveBeenCalled()
    expect(memoryUndoState.items).toEqual([expect.objectContaining({ kind: 'undo' })])
    // Nothing runs twice when the window would have closed afterwards.
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(change).toHaveBeenCalledTimes(1)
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
