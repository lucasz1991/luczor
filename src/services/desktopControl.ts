import { invoke } from '@tauri-apps/api/core'

export type DesktopControlConfig = {
  revision: number
  monitor: { id: number; name: string } | null
  inputMode: 'isolated' | 'shared'
  preferInternalBrowser: boolean
  showCursor: boolean
}
export type ControlMonitor = {
  id: number
  name: string
  x: number
  y: number
  width: number
  height: number
  scale_factor: number
  primary: boolean
}
export type DesktopControlStatus = {
  config: DesktopControlConfig
  monitors: ControlMonitor[]
  selectedAvailable: boolean
  monitorEnumerationAvailable?: boolean
  captureBlocker?: string | null
  isolatedBackend: 'win32_window_messages' | 'at_spi' | 'internal_browser_only'
  internalBrowserIndependent: boolean
}
export const loadDesktopControl = () => invoke<DesktopControlStatus>('desktop_control_status')
export const saveDesktopControl = (payload: DesktopControlConfig) =>
  invoke<DesktopControlConfig>('desktop_control_save', { payload })
export const previewDesktopControl = () => invoke<void>('desktop_control_preview')

const messages = {
  desktop_control_config_changed: 'Die Bildschirmsteuerung wurde inzwischen geändert. Bitte neu prüfen.',
  desktop_control_monitor_required: 'Bitte unter Bildschirmsteuerung einen Bildschirm wählen und speichern.',
  desktop_control_monitor_unavailable: 'Der gewählte Bildschirm ist nicht mehr verfügbar. Bitte neu auswählen.',
  desktop_control_monitor_ambiguous: 'Die Bildschirmzuordnung ist mehrdeutig. Bitte die Auswahl prüfen.',
  desktop_control_monitors_unavailable: 'Die aktiven Bildschirme konnten nicht ermittelt werden. Bitte neu prüfen.',
  desktop_control_capture_outside_selected_monitor:
    'Die angefragte Aufnahme liegt außerhalb des gewählten Bildschirms.',
  desktop_control_execution_interrupted: 'Die Bildschirmaufnahme wurde unterbrochen.',
  desktop_control_caller_denied: 'Dieses Fenster darf keine Bildschirmaufnahme starten.',
  desktop_control_busy: 'Die Bildschirmsteuerung ist gerade beschäftigt. Bitte Status prüfen.',
  desktop_control_capture_failed: 'Der Bildschirm konnte nicht aufgenommen werden.',
  desktop_control_capture_encoding_failed: 'Die Bildschirmaufnahme konnte nicht als Bild gespeichert werden.',
  desktop_control_capture_worker_failed: 'Die Bildschirmaufnahme konnte nicht abgeschlossen werden.',
  desktop_control_window_outside_selected_monitor:
    'Das Zielfenster muss vollständig auf dem gewählten Luczor-Bildschirm liegen.',
  desktop_control_wayland_overlay_unavailable_use_internal_browser:
    'Wayland kann die Bildschirmmarkierung hier nicht platzieren. Bitte den internen Luczor-Browser verwenden.',
  desktop_portal_consent_required: 'Bitte zuerst den gewünschten Bildschirm über den Linux-Systemdialog freigeben.',
  desktop_portal_monitor_unverified:
    'Die Linux-Bildschirmfreigabe passt nicht eindeutig zur Auswahl. Bitte neu freigeben.',
  desktop_portal_busy: 'Die Linux-Bildschirmfreigabe ist gerade beschäftigt. Bitte Status prüfen.',
} as const
type CaptureCode = keyof typeof messages
const captureMessages = new Map<string, string>(Object.entries(messages))

export function desktopControlCode(error: unknown): CaptureCode | undefined {
  const value = error && typeof error === 'object' && 'code' in error ? error.code : error
  return typeof value === 'string' && captureMessages.has(value) ? (value as CaptureCode) : undefined
}

export function desktopControlError(error: unknown): string {
  const code = desktopControlCode(error)
  return (code && captureMessages.get(code)) || 'Die Bildschirmsteuerung ist derzeit nicht verfügbar.'
}

export function desktopCaptureBlocker(
  status: DesktopControlStatus | null,
  monitorId?: number
): CaptureCode | undefined {
  if (!status?.config || !Number.isSafeInteger(status.config.revision)) return 'desktop_control_monitors_unavailable'
  if (status.captureBlocker) return desktopControlCode(status.captureBlocker) ?? 'desktop_control_monitors_unavailable'
  if (!status.config.monitor) return 'desktop_control_monitor_required'
  if (!status.selectedAvailable) return 'desktop_control_monitor_unavailable'
  if (monitorId !== undefined && monitorId !== status.config.monitor.id)
    return 'desktop_control_capture_outside_selected_monitor'
  return undefined
}

export function desktopCaptureFailure(cause: unknown, preflight: boolean) {
  const code = desktopControlCode(cause) ?? 'desktop_control_capture_failed'
  const notStarted =
    preflight || (!!cause && typeof cause === 'object' && 'effect' in cause && cause.effect === 'not_started')
  return {
    ok: false as const,
    code,
    error: desktopControlError(code),
    phase: notStarted ? 'preflight' : 'capture',
    effect: notStarted ? 'not_started' : 'unknown',
    ...(notStarted ? { executed: false as const, next_tool: 'os_control_status' } : {}),
  }
}
