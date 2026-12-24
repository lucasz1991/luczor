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

type ControlFailure = { error: string; started?: true; next_tool?: string }
/** Every native refusal below happens before the effect, unless `started` says otherwise. */
const controlFailures = new Map<string, ControlFailure>(
  Object.entries({
    desktop_control_own_window_protected: {
      error: 'Luczor bedient seine eigenen Fenster nicht selbst. Freigaben, Modus und Not-Aus bleiben beim Nutzer.',
    },
    desktop_control_target_elevated: {
      error:
        'Das Programm läuft mit Administratorrechten oder ist geschützt. Windows lässt dort keine Bedienung durch Luczor zu. Dem Nutzer mitteilen, nicht umgehen.',
    },
    desktop_control_window_outside_selected_monitor: {
      error:
        'Das Fenster liegt nicht vollständig auf Luczors Bildschirm. Mit os_window_control und action to_monitor dorthin holen, dann erneut versuchen.',
      next_tool: 'os_window_control',
    },
    desktop_control_window_not_found: {
      error: 'Dieses Fenster gibt es nicht mehr. Fensterliste neu lesen.',
      next_tool: 'os_list_windows',
    },
    desktop_control_target_changed: {
      error: 'Das Fenster gehört inzwischen zu einem anderen Programm. Fensterliste neu lesen.',
      next_tool: 'os_list_windows',
    },
    desktop_control_window_position_invalid: { error: 'x und y gehören zusammen.' },
    desktop_control_window_action_failed: {
      error: 'Windows hat die Fensteraktion nicht bestätigt. Zustand mit os_list_windows prüfen.',
      started: true,
      next_tool: 'os_list_windows',
    },
    desktop_control_isolated_focus_not_supported: {
      error:
        'Bei getrennten Eingaben nimmt Luczor dem Nutzer den Fokus nicht weg. os_ui_read und os_ui_action funktionieren ohne Fokus. Nur wenn das nicht reicht: Der Nutzer kann unter Einstellungen, Bildschirmsteuerung den gemeinsamen Modus wählen.',
      next_tool: 'os_ui_read',
    },
    desktop_control_shared_mode_required: {
      error:
        'Ziehen mit der Maus braucht den gemeinsamen Modus. Der Nutzer kann ihn unter Einstellungen, Bildschirmsteuerung wählen.',
    },
    desktop_control_isolated_action_unsupported_use_internal_browser_or_supported_control: {
      error:
        'Dieses Bedienelement nimmt keine getrennte Mauseingabe an. Die Bedienelemente mit os_ui_read lesen und mit os_ui_action bedienen.',
      next_tool: 'os_ui_read',
    },
    desktop_control_external_browser_launch_uses_system_focus_use_browser_open: {
      error: 'Bei getrennten Eingaben Webseiten mit browser_open im internen Browser öffnen.',
      next_tool: 'browser_open',
    },
    desktop_control_delivery_unconfirmed_do_not_repeat_without_observation: {
      error: 'Das Programm hat die Aktion nicht bestätigt. Vor jeder Wiederholung den Zustand mit os_ui_read prüfen.',
      started: true,
      next_tool: 'os_ui_read',
    },
    desktop_control_read_only: { error: 'Dieses Feld ist schreibgeschützt.' },
    desktop_control_platform_unsupported: { error: 'Diese Funktion gibt es auf diesem Betriebssystem noch nicht.' },
    desktop_accessibility_observation_missing_or_consumed: {
      error: 'Die Beobachtung ist unbekannt oder abgelaufen. Fenster mit os_ui_read neu lesen.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_observation_expired_or_changed: {
      error: 'Die Beobachtung ist abgelaufen. Fenster mit os_ui_read neu lesen.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_target_changed: {
      error: 'Das Bedienelement ist nicht mehr dasselbe. Fenster mit os_ui_read neu lesen.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_node_not_observed: {
      error: 'Diese ref stammt nicht aus der Beobachtung. Eine ref aus os_ui_read unverändert übernehmen.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_target_disabled: {
      error: 'Das Bedienelement ist gerade gesperrt. Oft fehlt vorher eine Eingabe oder Auswahl.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_action_unsupported: {
      error: 'Das Bedienelement kennt diese Aktion nicht. Nur eine unter actions genannte Aktion verwenden.',
      next_tool: 'os_ui_read',
    },
    desktop_accessibility_value_invalid: { error: 'Der Wert passt nicht zu diesem Bedienelement.' },
    desktop_accessibility_unavailable: { error: 'Die Bedienelemente dieses Fensters sind nicht lesbar.' },
    desktop_app_path_invalid: {
      error: 'Nur vorhandene Dateien, Ordner und Programme auf lokalen Laufwerken mit vollständigem Pfad.',
    },
    desktop_app_start_cancelled: { error: 'Der Start wurde abgebrochen, zum Beispiel in der Windows-Rückfrage.' },
    desktop_app_start_failed: { error: 'Windows konnte das Programm oder die Datei nicht öffnen.' },
    desktop_app_catalog_unavailable: { error: 'Die Liste der installierten Programme ist nicht lesbar.' },
    system_shell_unavailable: { error: 'Diese Shell gibt es auf diesem Betriebssystem nicht.' },
    system_shell_cmd_requires_one_line: { error: 'cmd nimmt nur eine Zeile an. Für mehrere Zeilen powershell nutzen.' },
    system_shell_command_too_long: { error: 'Der Befehl ist zu lang.' },
    system_shell_command_invalid: { error: 'Der Befehl ist leer oder zu lang.' },
    system_shell_directory_invalid: { error: 'Der Arbeitsordner muss ein vorhandener vollständiger Pfad sein.' },
    system_shell_timeout_invalid: { error: 'Das Zeitlimit muss zwischen 1 und 600 Sekunden liegen.' },
  })
)

/** A known native refusal as a tool result; anything else stays an exception with unknown effect. */
export function desktopControlFailure(cause: unknown) {
  const code = typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : ''
  const known = controlFailures.get(code)
  if (known)
    return {
      ok: false as const,
      code,
      error: known.error,
      ...(known.started ? {} : { executed: false as const }),
      ...(known.next_tool ? { next_tool: known.next_tool } : {}),
    }
  const blocked = desktopControlCode(code)
  return blocked
    ? { ok: false as const, code: blocked, error: desktopControlError(blocked), executed: false as const }
    : undefined
}
