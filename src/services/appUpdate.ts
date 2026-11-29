import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

/**
 * Desktop updates an administrator published in the Luczor admin area.
 *
 * `offer`: the window shows the version and installs only on request.
 * `auto`: the update is downloaded in the background and installed when the
 * app is idle or quit. Linux always asks once for the administrator password,
 * so an automatic Linux update stops at "ready" and waits for the user.
 */
export type UpdatePlatform = 'windows' | 'linux' | 'macos' | 'other'
export type UpdateMode = 'offer' | 'auto'
export type UpdatePhase =
  'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'installed' | 'failed'

export type UpdateInfo = { version: string; notes: string | null; publishedAt: string | null; mode: UpdateMode }
export type UpdateProgress = { received: number; total: number | null }
export type AppUpdateView = {
  phase: UpdatePhase
  platform: UpdatePlatform
  currentVersion: string
  reason: string | null
  info: UpdateInfo | null
  progress: UpdateProgress | null
  error: string | null
  /** Windows: installs during the next quit through the tray menu. */
  installOnExit: boolean
}

export type UpdateNative = {
  status: () => Promise<{ enabled: boolean; reason: string | null; currentVersion: string; platform: UpdatePlatform }>
  /** Untrusted IPC answer; validated by `parseInfo`. */
  check: () => Promise<unknown>
  download: () => Promise<void>
  install: () => Promise<'installed' | 'restarting'>
  installOnExit: (enabled: boolean) => Promise<void>
  restart: () => Promise<void>
  onProgress: (handler: (progress: UpdateProgress) => void) => Promise<UnlistenFn>
}

export type UpdaterOptions = {
  native: UpdateNative
  /** Running chats, agents or workflows; nothing restarts while true. */
  isBusy: () => boolean
  /** No recent input or window hidden; set by the caller's activity tracker. */
  isIdle: () => boolean
  onChange: (view: AppUpdateView) => void
  firstCheckMs?: number
  intervalMs?: number
  idlePollMs?: number
}

export const FIRST_CHECK_MS = 20_000
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
export const IDLE_POLL_MS = 60_000

export function updateErrorMessage(code: string): string {
  if (code === 'authorization_cancelled')
    return 'Die Anmeldung wurde abgebrochen oder abgelehnt. Das Update ist nicht installiert.'
  if (code === 'pkexec_missing')
    return 'Für die Installation fehlt Polkit (pkexec). Bitte das Paket über die Paketverwaltung installieren.'
  if (code === 'device_key_missing') return 'Dieses Gerät ist nicht mit einem Luczor-Konto verbunden.'
  if (code.startsWith('package_install_failed'))
    return 'Die Paketverwaltung hat die Installation abgebrochen. Bitte später erneut versuchen.'
  if (/signature/iu.test(code)) return 'Die Signatur des Updates ist ungültig. Es wurde nichts installiert.'
  return `Das Update ist fehlgeschlagen (${code}).`
}

function code(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.trim() || 'unknown_error'
}

function parseInfo(value: unknown): (UpdateInfo & { downloaded: boolean }) | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(record.version)) return null
  return {
    version: record.version,
    notes: typeof record.notes === 'string' && record.notes.trim() ? record.notes : null,
    publishedAt: typeof record.publishedAt === 'string' ? record.publishedAt : null,
    mode: record.mode === 'auto' ? 'auto' : 'offer',
    downloaded: record.downloaded === true,
  }
}

export function createAppUpdater(options: UpdaterOptions) {
  const { native } = options
  const view: AppUpdateView = {
    phase: 'disabled',
    platform: 'other',
    currentVersion: '',
    reason: null,
    info: null,
    progress: null,
    error: null,
    installOnExit: false,
  }
  const timers: ReturnType<typeof setTimeout>[] = []
  let stopProgress: UnlistenFn | undefined
  let stopped = false
  let step: Promise<void> | undefined

  const emit = () => options.onChange({ ...view, info: view.info && { ...view.info } })
  const set = (changes: Partial<AppUpdateView>) => {
    Object.assign(view, changes)
    emit()
  }
  // One native step at a time; later requests wait for the running one.
  const serial = (work: () => Promise<void>): Promise<void> => {
    const next = (step ?? Promise.resolve()).then(work, work)
    step = next.finally(() => {
      if (step === next) step = undefined
    })
    return next
  }

  async function check(): Promise<void> {
    if (stopped || view.phase === 'disabled') return
    if (['downloading', 'installing', 'installed'].includes(view.phase)) return
    const previous = view.phase
    set({ phase: 'checking' })
    let found: (UpdateInfo & { downloaded: boolean }) | null
    try {
      found = parseInfo(await native.check())
    } catch {
      // Network or server trouble is retried at the next interval, silently.
      set({ phase: previous === 'checking' ? 'idle' : previous })
      return
    }
    if (!found) {
      // Also covers a release that was withdrawn in the meantime.
      set({ phase: 'idle', info: null, progress: null, error: null, installOnExit: false })
      return
    }
    const { downloaded, ...info } = found
    const sameVersion = view.info?.version === info.version
    // The native side keeps the verified download until the version changes.
    const ready = downloaded || (sameVersion && previous === 'ready')
    set({
      phase: ready ? 'ready' : 'available',
      info,
      error: null,
      progress: null,
      installOnExit: sameVersion && ready ? view.installOnExit : false,
    })
    if (info.mode === 'auto') await proceedAutomatically()
  }

  async function download(): Promise<boolean> {
    if (view.phase === 'ready') return true
    set({ phase: 'downloading', progress: { received: 0, total: null }, error: null })
    try {
      await native.download()
      set({ phase: 'ready', progress: null })
      return true
    } catch (error) {
      set({ phase: 'failed', progress: null, error: updateErrorMessage(code(error)) })
      return false
    }
  }

  async function install(): Promise<void> {
    if (!(await download())) return
    set({ phase: 'installing', error: null })
    try {
      const result = await native.install()
      // Windows quits gracefully now and the installer restarts Luczor.
      set({ phase: result === 'restarting' ? 'installing' : 'installed' })
    } catch (error) {
      set({ phase: 'failed', error: updateErrorMessage(code(error)) })
    }
  }

  async function proceedAutomatically(): Promise<void> {
    if (!(await download())) return
    if (view.platform === 'windows') {
      try {
        await native.installOnExit(true)
        set({ installOnExit: true })
      } catch (error) {
        set({ phase: 'failed', error: updateErrorMessage(code(error)) })
      }
    } else if (view.platform === 'macos') {
      await install()
    }
    // Linux: stays "ready"; the password prompt must follow a user action.
  }

  /** Restarts or installs only while nothing runs and nobody uses the window. */
  async function idleTick(): Promise<void> {
    if (stopped || view.info?.mode !== 'auto' || options.isBusy() || !options.isIdle()) return
    if (view.phase === 'installed') {
      try {
        await native.restart()
      } catch {
        // The restart notice stays visible for a manual restart.
      }
    } else if (view.phase === 'ready' && view.platform === 'windows') await install()
  }

  return {
    view: () => ({ ...view }),
    async start(): Promise<void> {
      try {
        const status = await native.status()
        set({
          platform: status.platform,
          currentVersion: status.currentVersion,
          reason: status.reason,
          phase: status.enabled ? 'idle' : 'disabled',
        })
      } catch {
        set({ phase: 'disabled', reason: 'status_unavailable' })
      }
      if (view.phase === 'disabled' || stopped) return
      stopProgress = await native
        .onProgress(progress => {
          if (view.phase === 'downloading') set({ progress })
        })
        .catch(() => undefined)
      const every = (ms: number, work: () => void) => timers.push(setInterval(work, ms))
      timers.push(setTimeout(() => void serial(check), options.firstCheckMs ?? FIRST_CHECK_MS))
      every(options.intervalMs ?? CHECK_INTERVAL_MS, () => void serial(check))
      every(options.idlePollMs ?? IDLE_POLL_MS, () => void serial(idleTick))
    },
    /** A broadcast from the server after a new release was published. */
    wake: () => serial(check),
    check: () => serial(check),
    install: () => serial(install),
    restart: () => native.restart(),
    /** Windows: keep the download and install it when Luczor is quit. */
    async installLater(): Promise<void> {
      if (view.platform !== 'windows' || view.phase !== 'ready') return
      try {
        await native.installOnExit(true)
        set({ installOnExit: true })
      } catch {
        // Without the flag the update is offered again at the next check.
      }
    },
    stop(): void {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      stopProgress?.()
    },
  }
}

export const nativeAppUpdate: UpdateNative = {
  status: () => invoke('app_update_status'),
  check: () => invoke('app_update_check'),
  download: () => invoke('app_update_download'),
  install: () => invoke('app_update_install'),
  installOnExit: enabled => invoke('app_update_install_on_exit', { enabled }),
  restart: () => invoke('app_restart_after_update'),
  onProgress: handler =>
    listen<UpdateProgress>('luczor://app-update-progress', event => {
      const { received, total } = event.payload ?? {}
      if (typeof received === 'number') handler({ received, total: typeof total === 'number' ? total : null })
    }),
}

export const appUpdateAvailable = () => isTauri()

/** Recent keyboard/pointer input or a visible focused window counts as active use. */
export function createActivityTracker(idleAfterMs = 15 * 60 * 1000, now = () => Date.now()) {
  let last = now()
  const touch = () => {
    last = now()
  }
  const events = ['keydown', 'pointerdown', 'wheel'] as const
  for (const name of events) window.addEventListener(name, touch, { passive: true })
  return {
    isIdle: () => document.visibilityState === 'hidden' || now() - last >= idleAfterMs,
    stop: () => {
      for (const name of events) window.removeEventListener(name, touch)
    },
  }
}
