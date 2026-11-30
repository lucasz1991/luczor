import { ref, shallowRef } from 'vue'

type InputKind = 'video' | 'audio'

export function deviceInputOptions(
  devices: ReadonlyArray<Pick<MediaDeviceInfo, 'deviceId' | 'kind' | 'label'>>,
  kind: 'videoinput' | 'audioinput'
) {
  const choices = devices
    .filter(device => device.kind === kind && device.deviceId)
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label.trim() || `${kind === 'videoinput' ? 'Kamera' : 'Mikrofon'} ${index + 1}`,
    }))
  const counts = new Map<string, number>()
  for (const item of choices) counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
  const number = new Map<string, number>()
  return choices.map(item => {
    if (counts.get(item.label) === 1) return item
    let ordinal = (number.get(item.label) ?? 0) + 1
    while (counts.has(`${item.label} (${ordinal})`)) ordinal++
    number.set(item.label, ordinal)
    return { deviceId: item.deviceId, label: `${item.label} (${ordinal})` }
  })
}

export function deviceStartLabel(kind: InputKind, permission?: PermissionState): string {
  const device = kind === 'video' ? 'Kamera' : 'Mikrofon'
  if (permission === 'granted') return `${device} wird gestartet · Freigabe gespeichert`
  if (permission === 'denied') return `${device} wird angefragt · Zugriff im Profil gesperrt`
  return `${device} wird angefragt…`
}

/** Wry 0.55.1 on macOS grants capture to every WebView origin after OS approval. */
export function captureSupported(native: boolean, buildPlatform: string | undefined, browserPlatform: string): boolean {
  return !native || !(/^(?:darwin|macos)$/i.test(buildPlatform ?? '') || /^Mac/i.test(browserPlatform))
}

function accessError(error: unknown, kind: InputKind): string {
  const label = kind === 'video' ? 'Kamera' : 'Mikrofon'
  switch (error instanceof Error ? error.name : '') {
    case 'NotAllowedError':
    case 'SecurityError':
      return `Zugriff verweigert. Bitte die ${label}-Freigabe für Luczor und die Datenschutzeinstellungen des Betriebssystems prüfen.`
    case 'NotFoundError':
    case 'OverconstrainedError':
      return `${label} nicht gefunden. Bitte die Geräte aktualisieren und eine Quelle auswählen.`
    case 'NotReadableError':
    case 'AbortError':
      return `${label} ist belegt oder wurde getrennt. Bitte die Verbindung und andere Apps prüfen.`
    default:
      return `${label} konnte nicht gestartet werden.`
  }
}

/** One permission request and one owned stream per device type. */
export function useDeviceInput(kind: InputKind, devices: () => MediaDevices | undefined) {
  const selected = ref('')
  const stream = shallowRef<MediaStream | null>(null)
  const pending = ref(false)
  const muted = ref(false)
  const error = ref('')
  let generation = 0
  let releaseTrackListeners: (() => void) | undefined

  function stop() {
    generation++
    pending.value = false
    releaseTrackListeners?.()
    releaseTrackListeners = undefined
    for (const track of stream.value?.getTracks() ?? []) track.stop()
    stream.value = null
    muted.value = false
  }

  async function start() {
    stop()
    const attempt = generation
    error.value = ''
    const host = devices()
    if (!host?.getUserMedia) {
      error.value = 'Diese WebView bietet keinen Gerätezugriff. Bitte die Desktop-App und die Systemfreigaben prüfen.'
      return
    }
    pending.value = true
    try {
      const constraints: MediaTrackConstraints =
        kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } : {}
      if (selected.value) constraints.deviceId = { exact: selected.value }
      const acquired = await host.getUserMedia({
        video: kind === 'video' ? constraints : false,
        audio: kind === 'audio' ? constraints : false,
      })
      const track = acquired.getTracks().find(item => item.kind === kind && item.readyState === 'live')
      if (attempt !== generation || !track) {
        acquired.getTracks().forEach(item => item.stop())
        if (attempt === generation) error.value = 'Die Quelle liefert kein aktives Signal.'
        return
      }
      const ended = () => {
        stop()
        error.value = 'Die Quelle wurde beendet. Bitte Freigabe und Verbindung prüfen.'
      }
      const updateMuted = () => {
        muted.value = track.muted
      }
      track.addEventListener('ended', ended)
      track.addEventListener('mute', updateMuted)
      track.addEventListener('unmute', updateMuted)
      releaseTrackListeners = () => {
        track.removeEventListener('ended', ended)
        track.removeEventListener('mute', updateMuted)
        track.removeEventListener('unmute', updateMuted)
      }
      updateMuted()
      stream.value = acquired
    } catch (cause) {
      if (attempt === generation) error.value = accessError(cause, kind)
    } finally {
      if (attempt === generation) pending.value = false
    }
  }
  return { selected, stream, pending, muted, error, start, stop }
}
