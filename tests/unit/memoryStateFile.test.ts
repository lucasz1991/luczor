import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))

import { createHash } from 'node:crypto'
import {
  emitMemoryStateSaved,
  MEMORY_STATE_SAVED_EVENT,
  onMemoryStateSaved,
  readMemoryStateBackup,
  readMemoryStateFile,
  setMemoryStateAside,
  startOverAfterMemoryKeyLoss,
  writeMemoryStateFile,
} from '@/services/memory/memoryStateFile'

const STATE = '{"state_v3_encrypted":"{\\"v\\":3}"}'
const PRESERVED = 'luczor.memory.json.corrupt-1764400000'

beforeEach(() => {
  native.invoke.mockReset()
})

describe('memory state file IPC', () => {
  it('returns the main file content for a healthy store', async () => {
    native.invoke.mockResolvedValueOnce({ status: 'ok', content: STATE })
    await expect(readMemoryStateFile()).resolves.toEqual({ status: 'ok', content: STATE })
    expect(native.invoke).toHaveBeenCalledWith('memory_state_read')
  })

  it('passes restored backup content and the preserved file name through', async () => {
    native.invoke.mockResolvedValueOnce({ status: 'restored', content: STATE, preserved: PRESERVED })
    await expect(readMemoryStateFile()).resolves.toEqual({ status: 'restored', content: STATE, preserved: PRESERVED })
  })

  it('reports a fresh installation and a corrupt store without content', async () => {
    native.invoke.mockResolvedValueOnce({ status: 'missing' })
    await expect(readMemoryStateFile()).resolves.toEqual({ status: 'missing' })
    native.invoke.mockResolvedValueOnce({ status: 'corrupt', content: null, preserved: PRESERVED })
    await expect(readMemoryStateFile()).resolves.toEqual({ status: 'corrupt', preserved: PRESERVED })
  })

  it.each([
    undefined,
    null,
    'ok',
    {},
    { status: 'empty' },
    { status: 'ok' },
    { status: 'restored', content: 42 },
    { status: 'missing', content: STATE },
    { status: 'corrupt', content: STATE, preserved: PRESERVED },
  ])('fails closed on the unexpected native answer %j', async answer => {
    native.invoke.mockResolvedValueOnce(answer)
    await expect(readMemoryStateFile()).rejects.toThrow('memory_state_read_invalid')
  })

  it('propagates native read failures instead of reporting an empty store', async () => {
    native.invoke.mockRejectedValueOnce('memory_state_read_failed')
    await expect(readMemoryStateFile()).rejects.toBe('memory_state_read_failed')
  })

  it('always sends explicit backup refresh and fresh-start flags', async () => {
    native.invoke.mockResolvedValue(undefined)
    await writeMemoryStateFile(STATE)
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_write', {
      content: STATE,
      refreshBackup: false,
      preserveDamaged: false,
    })
    await writeMemoryStateFile(STATE, { refreshBackup: true })
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_write', {
      content: STATE,
      refreshBackup: true,
      preserveDamaged: false,
    })
    await writeMemoryStateFile(STATE, { preserveDamaged: true })
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_write', {
      content: STATE,
      refreshBackup: false,
      preserveDamaged: true,
    })
    await writeMemoryStateFile(STATE, {})
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_write', {
      content: STATE,
      refreshBackup: false,
      preserveDamaged: false,
    })
  })

  it('propagates native write failures', async () => {
    native.invoke.mockRejectedValueOnce('memory_state_replace_failed')
    await expect(writeMemoryStateFile(STATE)).rejects.toBe('memory_state_replace_failed')
  })

  it('reports a stale backup and a preserved damaged file from a completed save', async () => {
    native.invoke.mockResolvedValueOnce({})
    await expect(writeMemoryStateFile(STATE)).resolves.toEqual({ backupStale: false })
    native.invoke.mockResolvedValueOnce({ backupStale: true })
    await expect(writeMemoryStateFile(STATE, { refreshBackup: true })).resolves.toEqual({ backupStale: true })
    native.invoke.mockResolvedValueOnce({ preserved: PRESERVED })
    await expect(writeMemoryStateFile(STATE, { preserveDamaged: true })).resolves.toEqual({
      backupStale: false,
      preserved: PRESERVED,
    })
    // Anything but an explicit `true` is an ordinary save.
    native.invoke.mockResolvedValueOnce({ backupStale: 'yes', preserved: '' })
    await expect(writeMemoryStateFile(STATE)).resolves.toEqual({ backupStale: false })
  })

  it('reads the backup generation only as text and fails closed on anything else', async () => {
    native.invoke.mockResolvedValueOnce(STATE)
    await expect(readMemoryStateBackup()).resolves.toBe(STATE)
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_read_backup')
    native.invoke.mockResolvedValueOnce(null)
    await expect(readMemoryStateBackup()).resolves.toBeNull()
    for (const answer of ['', 42, { content: STATE }]) {
      native.invoke.mockResolvedValueOnce(answer)
      await expect(readMemoryStateBackup()).rejects.toThrow('memory_state_read_invalid')
    }
  })

  it('sets aside only the exact content that failed to decrypt, identified by its SHA-256', async () => {
    const aside = ['luczor.memory.json.unreadable-1764400000', 'luczor.memory.json.bak.unreadable-1764400000']
    native.invoke.mockResolvedValueOnce(aside)
    await expect(setMemoryStateAside(STATE, { includeBackup: true })).resolves.toEqual(aside)
    expect(native.invoke).toHaveBeenLastCalledWith('memory_state_set_aside', {
      expectedSha256: createHash('sha256').update(STATE, 'utf8').digest('hex'),
      includeBackup: true,
    })
    native.invoke.mockResolvedValueOnce([])
    await setMemoryStateAside(STATE, { includeBackup: false })
    expect(native.invoke).toHaveBeenLastCalledWith(
      'memory_state_set_aside',
      expect.objectContaining({ includeBackup: false })
    )
    native.invoke.mockRejectedValueOnce('memory_state_changed')
    await expect(setMemoryStateAside(STATE, { includeBackup: true })).rejects.toBe('memory_state_changed')
    native.invoke.mockResolvedValueOnce([42])
    await expect(setMemoryStateAside(STATE, { includeBackup: true })).rejects.toThrow('memory_state_answer_invalid')
  })

  it('starts over after a lost key only through its own native command', async () => {
    native.invoke.mockResolvedValueOnce(['luczor.memory.json.key-lost-1764400000'])
    await expect(startOverAfterMemoryKeyLoss()).resolves.toEqual(['luczor.memory.json.key-lost-1764400000'])
    expect(native.invoke).toHaveBeenLastCalledWith('memory_key_start_over')
    native.invoke.mockRejectedValueOnce('memory_key_present')
    await expect(startOverAfterMemoryKeyLoss()).rejects.toBe('memory_key_present')
    native.invoke.mockResolvedValueOnce(undefined)
    await expect(startOverAfterMemoryKeyLoss()).rejects.toThrow('memory_state_answer_invalid')
  })
})

describe('memory state saved notifications', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('delivers the maintenance flag on the documented window event until disposed', () => {
    const listener = vi.fn()
    const dispose = onMemoryStateSaved(listener)
    const raw: unknown[] = []
    window.addEventListener(MEMORY_STATE_SAVED_EVENT, event => raw.push((event as CustomEvent).detail))
    emitMemoryStateSaved({ maintenance: false })
    emitMemoryStateSaved({ maintenance: true })
    expect(MEMORY_STATE_SAVED_EVENT).toBe('luczor:memory-state-saved')
    expect(raw).toEqual([{ maintenance: false }, { maintenance: true }])
    expect(listener.mock.calls).toEqual([[{ maintenance: false }], [{ maintenance: true }]])
    dispose()
    dispose()
    emitMemoryStateSaved({ maintenance: false })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('treats a missing or malformed detail as an ordinary save', () => {
    const listener = vi.fn()
    onMemoryStateSaved(listener)
    window.dispatchEvent(new CustomEvent(MEMORY_STATE_SAVED_EVENT, { detail: { maintenance: 'yes' } }))
    window.dispatchEvent(new Event(MEMORY_STATE_SAVED_EVENT))
    expect(listener.mock.calls).toEqual([[{ maintenance: false }], [{ maintenance: false }]])
  })

  it('emits nothing without a window and refuses to promise notifications it cannot deliver', () => {
    vi.stubGlobal('window', undefined)
    expect(() => emitMemoryStateSaved({ maintenance: false })).not.toThrow()
    expect(() => onMemoryStateSaved(() => {})).toThrow('memory_state_events_unavailable')
  })
})
