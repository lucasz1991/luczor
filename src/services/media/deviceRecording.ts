export const RECORDING_MINUTES = 5
const STOP_AT_BYTES = 48 * 1024 * 1024
const MAX_BYTES = 64 * 1024 * 1024

function preferredMimeType(hasVideo: boolean, recorder: typeof MediaRecorder) {
  const candidates = hasVideo
    ? ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    : ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
  return candidates.find(candidate => recorder.isTypeSupported?.(candidate))
}

export interface DeviceRecording {
  finish(): void
  discard(): void
}

/** The recorder borrows live tracks. Their owner controls when devices stop. */
export function recordDevices(
  tracks: MediaStreamTrack[],
  saved: (file: File) => void,
  failed: (message: string) => void
): DeviceRecording {
  if (!tracks.length || tracks.some(track => track.readyState !== 'live'))
    throw new Error('Keine aktive Aufnahmequelle.')
  if (typeof MediaRecorder === 'undefined') throw new Error('Diese WebView unterstützt keine Aufnahme.')
  const hasVideo = tracks.some(track => track.kind === 'video')
  const mimeType = preferredMimeType(hasVideo, MediaRecorder)
  const recorder = new MediaRecorder(new MediaStream(tracks), mimeType ? { mimeType } : undefined)
  let chunks: Blob[] = []
  let bytes = 0
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function finish() {
    if (recorder.state !== 'inactive') recorder.stop()
  }
  function discard() {
    settled = true
    clearTimeout(timer)
    recorder.ondataavailable = null
    recorder.onerror = null
    recorder.onstop = null
    chunks = []
    finish()
  }
  function fail(message: string) {
    if (settled) return
    discard()
    failed(message)
  }
  recorder.onerror = () => fail('Die WebView hat die Aufnahme unterbrochen.')
  recorder.ondataavailable = event => {
    if (settled || !event.data.size) return
    bytes += event.data.size
    if (bytes > MAX_BYTES) {
      fail('Die Aufnahme überschreitet 64 MiB. Bitte einen kürzeren Ausschnitt aufnehmen.')
      return
    }
    chunks.push(event.data)
    if (bytes >= STOP_AT_BYTES) finish()
  }
  recorder.onstop = () => {
    if (settled) return
    if (!chunks.length) {
      fail('Die Quelle hat keine Aufnahmedaten geliefert.')
      return
    }
    const type = recorder.mimeType || chunks[0]!.type || mimeType
    const extension = type?.includes('webm')
      ? 'webm'
      : type?.includes('mp4')
        ? hasVideo
          ? 'mp4'
          : 'm4a'
        : type?.includes('ogg')
          ? 'ogg'
          : null
    if (!extension || !type) {
      fail('Das Aufnahmeformat dieser WebView wird nicht unterstützt.')
      return
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = new File(chunks, `Luczor-${hasVideo ? 'Video' : 'Audio'}-${stamp}.${extension}`, { type })
    discard()
    saved(file)
  }
  try {
    recorder.start(1000)
    timer = setTimeout(finish, RECORDING_MINUTES * 60_000)
  } catch (error) {
    discard()
    throw error
  }
  return { finish, discard }
}
