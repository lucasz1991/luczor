import { beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen, type EventCallback } from '@tauri-apps/api/event'
import { useDevicePermissions } from './devicePermissions'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const native = vi.mocked(invoke)
const listenNative = vi.mocked(listen)
const allowedCamera = { camera: 'granted', microphone: 'prompt' }
const allowedMicrophone = { camera: 'prompt', microphone: 'granted' }
const off = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  listenNative.mockResolvedValue(off)
})

it('reads actual profile decisions and forgets only the selected permission', async () => {
  const stop = vi.fn()
  const local = useDevicePermissions(stop)
  native.mockResolvedValueOnce({ camera: 'denied', microphone: 'granted' })
  await local.observe()
  expect(native).toHaveBeenCalledExactlyOnceWith('media_permission_status')
  expect(stop).not.toHaveBeenCalled()
  expect(local.decisions.value?.camera).toBe('denied')
  native.mockResolvedValue(allowedMicrophone)
  await local.forget('camera')
  expect(native).toHaveBeenCalledWith('media_permission_forget', { kind: 'camera' })
  expect(stop).toHaveBeenCalledExactlyOnceWith('camera')
  expect(local.decisions.value).toEqual(allowedMicrophone)
  local.dispose()
  expect(off).toHaveBeenCalledOnce()
})

it('stops a once-allowed source when another window forgets it, even if no permanent grant existed', async () => {
  const stop = vi.fn()
  const local = useDevicePermissions(stop)
  native.mockResolvedValue(allowedCamera)
  await local.observe()
  const callback = listenNative.mock.calls[0]![1] as EventCallback<{ kind: 'microphone'; state: 'prompt' }>
  callback({ event: 'luczor://media-permission-changed', id: 1, payload: { kind: 'microphone', state: 'prompt' } })
  expect(stop).toHaveBeenCalledExactlyOnceWith('microphone')
  local.dispose()
})

it('ignores a stale status response and cancels active grants that were subsequently removed', async () => {
  const stop = vi.fn()
  const local = useDevicePermissions(stop)
  native.mockResolvedValueOnce(allowedCamera)
  await local.observe()
  let resolveOld!: (s: unknown) => void
  native.mockImplementationOnce(() => new Promise(resolve => (resolveOld = resolve)))
  const old = local.refresh()
  native.mockResolvedValueOnce(allowedMicrophone)
  await local.refresh()
  resolveOld(allowedCamera)
  await old
  expect(local.decisions.value).toEqual(allowedMicrophone)
  expect(stop).toHaveBeenCalledExactlyOnceWith('camera')
  local.dispose()
})

it('surfaces native errors without claiming a reset or reopening a stream', async () => {
  const stop = vi.fn()
  const local = useDevicePermissions(stop)
  native.mockResolvedValueOnce(allowedCamera)
  await local.observe()
  native.mockRejectedValueOnce(new Error('denied'))
  await local.forget('camera')
  expect(local.decisions.value).toEqual(allowedCamera)
  expect(local.error.value).toMatch(/nicht zurückgesetzt/)
  native.mockRejectedValueOnce(new Error('query unavailable'))
  await local.refresh()
  expect(local.decisions.value).toBeNull()
  expect(local.error.value).toMatch(/nicht gelesen/)
  local.dispose()
})

it('releases an event subscription that only arrives after leaving the live tab', async () => {
  let subscribe!: (f: () => void) => void
  listenNative.mockImplementationOnce(() => new Promise(resolve => (subscribe = resolve)))
  const local = useDevicePermissions(vi.fn())
  const observing = local.observe()
  local.dispose()
  subscribe(off)
  await observing
  expect(off).toHaveBeenCalledOnce()
  expect(native).not.toHaveBeenCalled()
})
