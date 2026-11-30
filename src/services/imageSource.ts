export type ImageSource = 'camera' | 'desktop' | 'browser'

const camera = /(?:^|[^\p{L}])(?:webcam|webkamera|kamera|camera|caméra)s?(?!\p{L})/giu
const desktop = /(?:bildschirm(?:foto|aufnahme|screenshot)?|desktop|monitor)(?!\p{L})/giu
const browser = /\b(?:browser|browserscreenshot|webseitenaufnahme)(?!\p{L})/giu
const capture = /aufnehm|aufnahme|screenshot|fotograf|foto|\bcapture\b|\bfilm(?:e|en)?\b/iu
const cameraAction =
  /öffn|oeffn|start|aktivier|anschalt|einschalt|benutz|prüf|pruef|test|\bopen\b|\bturn on\b|\bshow\b/iu
const explanation =
  /^(?:bitte )?(?:wie|warum|how|why)\b|\b(?:implementier|quellcode|programmier|dokumentier|pseudocode|beispielcode)/iu

function mentionsSource(text: string, pattern: RegExp): boolean {
  return [...text.matchAll(pattern)].some(match => {
    const before = text.slice(0, match.index).trimEnd()
    const after = text.slice(match.index + match[0].length).trimStart()
    return (
      !/\b(?:kein|keine|keinen|keiner|keinem|ohne|statt|no|not|without|instead of)(?: (?:der|die|das|den|dem|the))?$/iu.test(
        before
      ) && !/^(?:bitte )?(?:nicht|not)\b/iu.test(after)
    )
  })
}

/** Recognize an explicit image request without inferring its source from tool output or chat history. */
export function requestedImageSource(text: string): ImageSource | undefined {
  const objective = text.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (!objective || explanation.test(objective)) return undefined
  const requestsCapture = capture.test(objective)
  const kinds: ImageSource[] = []
  if (mentionsSource(objective, camera) && (requestsCapture || cameraAction.test(objective))) kinds.push('camera')
  if (requestsCapture && mentionsSource(objective, desktop)) kinds.push('desktop')
  if (requestsCapture && mentionsSource(objective, browser)) kinds.push('browser')
  return kinds.length === 1 ? kinds[0] : undefined
}

export const manualCameraMessage =
  'Öffne die Medienansicht und wähle dort „Kamera starten“. Für eine Beschreibung braucht es anschließend ein freigegebenes Kamerabild und ein bildfähiges Modell.'

export function imageSourceAllowsTool(
  source: ImageSource | undefined,
  tool: string,
  args?: Record<string, unknown>
): boolean {
  if (!source) return true
  if (tool === 'os_screen_capture' || (tool === 'image_analyze' && args?.action === 'capture'))
    return source === 'desktop'
  if (tool === 'browser_screenshot') return source === 'browser'
  return true
}
