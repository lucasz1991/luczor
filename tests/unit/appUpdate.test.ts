import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAppUpdater,
  updateErrorMessage,
  type AppUpdateView,
  type UpdateNative,
  type UpdatePlatform,
} from '@/services/appUpdate'

type Release = { version: string; notes: string | null; publishedAt: string | null; mode: string; downloaded: boolean }

function setup(
  options: {
    platform?: UpdatePlatform
    enabled?: boolean
    release?: Release | null
    busy?: boolean
    idle?: boolean
    install?: () => Promise<'installed' | 'restarting'>
  } = {}
) {
  let release = options.release === undefined ? null : options.release
  const state = { busy: options.busy ?? false, idle: options.idle ?? false }
  const views: AppUpdateView[] = []
  const native = {
    status: vi.fn(async () => ({
      enabled: options.enabled ?? true,
      reason: options.enabled === false ? 'updater_not_configured' : null,
      currentVersion: '2.9.4',
      platform: options.platform ?? 'linux',
    })),
    check: vi.fn(async () => release),
    download: vi.fn(async () => undefined),
    install: vi.fn(options.install ?? (async () => (options.platform === 'windows' ? 'restarting' : 'installed'))),
    installOnExit: vi.fn(async () => undefined),
    restart: vi.fn(async () => undefined),
    onProgress: vi.fn(async () => () => {}),
  } satisfies UpdateNative
  const updater = createAppUpdater({
    native,
    isBusy: () => state.busy,
    isIdle: () => state.idle,
    onChange: view => views.push(view),
    firstCheckMs: 1000,
    intervalMs: 60_000,
    idlePollMs: 5000,
  })
  return {
    updater,
    native,
    state,
    views,
    last: () => views.at(-1)!,
    publish: (next: Release | null) => {
      release = next
    },
  }
}

const release = (mode: string, changes: Partial<Release> = {}): Release => ({
  version: '2.9.5',
  notes: 'Fehlerbehebungen',
  publishedAt: '2026-11-29T10:00:00Z',
  mode,
  downloaded: false,
  ...changes,
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('desktop updates released in the admin area', () => {
  it('stays inert when the native updater is disabled', async () => {
    const { updater, native, last } = setup({ enabled: false })
    await updater.start()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(last().phase).toBe('disabled')
    expect(last().reason).toBe('updater_not_configured')
    expect(native.check).not.toHaveBeenCalled()
  })

  it('offers a published version without downloading and checks again on the interval', async () => {
    const { updater, native, last, publish } = setup()
    await updater.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(last().phase).toBe('idle')
    publish(release('offer'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(last()).toMatchObject({ phase: 'available', info: { version: '2.9.5', mode: 'offer' } })
    expect(native.download).not.toHaveBeenCalled()
  })

  it('checks immediately when the server announces a release', async () => {
    const { updater, native, last, publish } = setup()
    await updater.start()
    publish(release('offer'))
    await updater.wake()
    expect(native.check).toHaveBeenCalledOnce()
    expect(last().phase).toBe('available')
  })

  it('a withdrawn release disappears at the next check', async () => {
    const { updater, last, publish } = setup({ release: release('offer') })
    await updater.start()
    await updater.check()
    publish(null)
    await updater.check()
    expect(last()).toMatchObject({ phase: 'idle', info: null })
  })

  it('installs an offered update on Linux only after the user asks and hands over to the restart notice', async () => {
    const { updater, native, views, last } = setup({ release: release('offer') })
    await updater.start()
    await updater.check()
    await updater.install()
    expect(views.map(view => view.phase)).toEqual(
      expect.arrayContaining(['available', 'downloading', 'ready', 'installing', 'installed'])
    )
    expect(native.download).toHaveBeenCalledOnce()
    expect(native.install).toHaveBeenCalledOnce()
    expect(last().phase).toBe('installed')
  })

  it('an automatic Linux update downloads but waits for the user because of the password prompt', async () => {
    const { updater, native, last } = setup({ release: release('auto'), idle: true })
    await updater.start()
    await updater.check()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(native.download).toHaveBeenCalledOnce()
    expect(native.install).not.toHaveBeenCalled()
    expect(last().phase).toBe('ready')
  })

  it('an automatic Windows update is armed for the next quit and installed only when idle and not busy', async () => {
    const { updater, native, state, last } = setup({ platform: 'windows', release: release('auto'), busy: true })
    await updater.start()
    await updater.check()
    expect(native.installOnExit).toHaveBeenCalledWith(true)
    expect(last()).toMatchObject({ phase: 'ready', installOnExit: true })
    state.idle = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(native.install).not.toHaveBeenCalled()
    state.busy = false
    await vi.advanceTimersByTimeAsync(5000)
    expect(native.install).toHaveBeenCalledOnce()
    expect(last().phase).toBe('installing')
  })

  it('an automatic macOS update installs silently and restarts only when idle', async () => {
    const { updater, native, state, last } = setup({ platform: 'macos', release: release('auto') })
    await updater.start()
    await updater.check()
    expect(native.install).toHaveBeenCalledOnce()
    expect(last().phase).toBe('installed')
    await vi.advanceTimersByTimeAsync(5000)
    expect(native.restart).not.toHaveBeenCalled()
    state.idle = true
    await vi.advanceTimersByTimeAsync(5000)
    expect(native.restart).toHaveBeenCalledOnce()
  })

  it('an offered update never restarts on its own', async () => {
    const { updater, native, state } = setup({ platform: 'macos', release: release('offer'), idle: true })
    await updater.start()
    await updater.check()
    await updater.install()
    state.idle = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(native.restart).not.toHaveBeenCalled()
  })

  it('"later" on Windows keeps the download for the next quit', async () => {
    const { updater, native, last } = setup({ platform: 'windows', release: release('offer', { downloaded: true }) })
    await updater.start()
    await updater.check()
    expect(last().phase).toBe('ready')
    await updater.installLater()
    expect(native.installOnExit).toHaveBeenCalledWith(true)
    expect(last().installOnExit).toBe(true)
  })

  it('a failed check stays silent while a failed installation is shown', async () => {
    const { updater, native, last } = setup({
      release: release('offer'),
      install: async () => {
        throw new Error('authorization_cancelled')
      },
    })
    await updater.start()
    native.check.mockRejectedValueOnce(new Error('network'))
    await updater.check()
    expect(last().phase).toBe('idle')
    await updater.check()
    await updater.install()
    expect(last()).toMatchObject({ phase: 'failed', error: updateErrorMessage('authorization_cancelled') })
  })

  it('ignores malformed native answers', async () => {
    const { updater, last } = setup({ release: { ...release('offer'), version: '2.9.5-beta' } })
    await updater.start()
    await updater.check()
    expect(last().phase).toBe('idle')
  })
})
