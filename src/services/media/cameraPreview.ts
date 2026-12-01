export type CameraPreviewStatus = {
  state: 'closed' | 'blocked' | 'unsupported' | 'stopped' | 'starting' | 'waiting_for_frame' | 'live' | 'error'
  permission: PermissionState | 'unknown'
  availableInputs: number | null
  device?: string
  frame?: { width: number; height: number }
  error?: string
}

export type CameraStill = { file: File; width: number; height: number }

export type CameraPreview = {
  status(): CameraPreviewStatus
  capture(): Promise<CameraStill | undefined>
}

/** The main chat's connection to one visible media workspace in this WebView. */
export type ChatCamera = {
  status(): CameraPreviewStatus
  capture(check: () => void): Promise<CameraStill | undefined>
}

export function cameraPreviewStatus(state: CameraPreviewStatus['state']): CameraPreviewStatus {
  return { state, permission: 'unknown', availableInputs: null }
}

export function cameraStatusMessage(status: CameraPreviewStatus): string {
  switch (status.state) {
    case 'closed':
      return 'Öffne im Luczor-Hauptfenster den Medien-Tab dieses Chats und starte die gewünschte Kamera.'
    case 'blocked':
      return 'Die Medienvorschau ist momentan gesperrt. Prüfe den Not-Aus und schließe geöffnete Einstellungen.'
    case 'unsupported':
      return 'Die Kameravorschau ist in dieser Desktop-Umgebung nicht verfügbar.'
    case 'error':
      return status.error || 'Die Kamera konnte nicht geöffnet werden. Prüfe die Quelle im Medien-Tab.'
    case 'starting':
      return status.permission === 'granted'
        ? 'Die Freigabe ist gespeichert. Die Kamera wird noch geöffnet.'
        : 'Die Kamera wird angefragt. Bestätige eine Freigabe, falls Luczor sie anzeigt.'
    case 'waiting_for_frame':
      return 'Die Kamera ist geöffnet. Luczor wartet auf ein aktuelles Bildsignal.'
    case 'stopped':
      return 'Starte im Medien-Tab die gewünschte Kamera. Wenn nur „Systemstandard“ erscheint, kann die WebView die Gerätenamen erst nach dem Zugriff anzeigen.'
    case 'live':
      return 'Die Kamera liefert ein Livebild. Ein Standbild kann nach einer Einzelbestätigung übernommen werden.'
  }
}
