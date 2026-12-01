export type ImageSource = 'camera' | 'desktop' | 'browser'

const camera = /(?:^|[^\p{L}])(?:(?:webcam|webkamera|kamera|camera|caméra)s?|kamerabild(?:er|es)?)(?!\p{L})/giu
const desktop = /(?:bildschirm(?:foto|aufnahme|screenshot)?|desktop|monitor)(?!\p{L})/giu
const browser = /\b(?:browser|browserscreenshot|webseitenaufnahme)(?!\p{L})/giu
const capture = /aufnehm|aufnahme|screenshot|fotograf|foto|\bcapture\b|\bfilm(?:e|en)?\b/iu
const cameraAction =
  /öffn|oeffn|start|aktivier|anschalt|einschalt|nutz|verwend|prüf|pruef|test|erkenn|erkannt|erfass|verfügbar|funktionier|analys|beschreib|schau|guck|\b(?:läuft|seh(?:e|en|t)?|sieh(?:st|t)?|lies|lesen|open|turn on|show|see|describe|analy[sz]e|read|check|detect)\b/iu
const suppliedImage = /\b(?:bereitgestellt\p{L}*|angehängt\p{L}*|hochgeladen\p{L}*|attached|provided)\b/iu
const explanation =
  /^(?:bitte )?(?:wie|warum|how|why)\b|\b(?:implementier|quellcode|programmier|dokumentier|pseudocode|beispielcode)/iu
const sceneQuestion =
  /analys|beschreib|describe|what (?:do you see|is (?:visible|shown))|was (?:sieh(?:st|t)|ist (?:da|dort|zu sehen)|erkennst)|welche\p{L}* (?:objekt|farbe|form|person)/iu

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
  if (
    mentionsSource(objective, camera) &&
    (requestsCapture || (!suppliedImage.test(objective) && cameraAction.test(objective)))
  )
    kinds.push('camera')
  if (requestsCapture && mentionsSource(objective, desktop)) kinds.push('desktop')
  if (requestsCapture && mentionsSource(objective, browser)) kinds.push('browser')
  return kinds.length === 1 ? kinds[0] : undefined
}

export function requestedImageQuestion(text: string, source: ImageSource): string | undefined {
  const question = text.trim()
  return question.length <= 12000 && requestedImageSource(question) === source && sceneQuestion.test(question)
    ? question
    : undefined
}

export function isSupportedChatImage(file: File): boolean {
  return (
    /^image\/(?:png|jpeg)$/i.test(file.type) ||
    ((!file.type || file.type === 'application/octet-stream') && /\.(?:png|jpe?g)$/i.test(file.name))
  )
}

export function imageSourceAllowsTool(
  source: ImageSource | undefined,
  tool: string,
  args?: Record<string, unknown>
): boolean {
  if (tool.startsWith('camera_')) return source === 'camera'
  if (!source) return true
  if (tool === 'os_screen_capture' || (tool === 'image_analyze' && args?.action === 'capture'))
    return source === 'desktop'
  if (tool === 'browser_screenshot') return source === 'browser'
  return true
}
