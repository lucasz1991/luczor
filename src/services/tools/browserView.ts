/**
 * What a model needs from a browser result.
 *
 * The native scan describes every element in full, for workflows and research. A chat model
 * pays for each character with context and time, so its view keeps what identifies an element
 * and what state it is in, and leaves out what repeats or what only another program needs.
 */
type Fields = Record<string, unknown>

const fields = (value: unknown): Fields | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined
const HREF_LIMIT = 80
const OPTION_LIMIT = 20
/** A ref identifies an element; its name only has to be recognizable. */
const NAME_LIMIT = 100
const EXCERPT_LIMIT = 300
const clip = (text: unknown, limit: number): unknown =>
  typeof text === 'string' && text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text

/** A link target relative to the page it is on; a very long one only costs context. */
function shortHref(href: unknown, pageUrl: string | undefined): string | undefined {
  if (typeof href !== 'string' || !href || href.startsWith('javascript:')) return undefined
  let short = href
  try {
    const target = new URL(href, pageUrl)
    const page = pageUrl ? new URL(pageUrl) : undefined
    short = page && target.origin === page.origin ? `${target.pathname}${target.search}${target.hash}` : target.href
  } catch {
    // Not a resolvable address: keep what the page wrote.
  }
  return short.length <= HREF_LIMIT ? short : undefined
}

function element(value: unknown, pageUrl: string | undefined): unknown {
  const source = fields(value)
  if (!source) return value
  const view: Fields = {}
  if (typeof source.ref === 'string') view.ref = source.ref
  view.role = source.role
  view.name = clip(source.name, NAME_LIMIT)
  if (source.nameOmitted === true) view.nameOmitted = true
  if (typeof source.hint === 'string') view.hint = source.hint
  if (typeof source.type === 'string') view.type = source.type
  if (source.disabled === true) view.disabled = true
  if (source.required === true) view.required = true
  if (source.filled === true) view.filled = true
  if (typeof source.checked === 'boolean') view.checked = source.checked
  if (typeof source.expanded === 'boolean') view.expanded = source.expanded
  if (typeof source.selected === 'string') view.selected = source.selected
  if (Array.isArray(source.options)) {
    const labels = source.options
      .map(option => fields(option))
      .filter(option => option && option.disabled !== true)
      .map(option => String(option!.label || option!.value || ''))
    view.options = labels.slice(0, OPTION_LIMIT)
    if (labels.length > OPTION_LIMIT || source.optionsTruncated === true) view.optionsTruncated = true
  }
  const href = shortHref(source.href, pageUrl)
  if (href) view.href = href
  if (source.detailsOmitted === true) view.detailsOmitted = true
  return view
}

function overlay(value: unknown): unknown {
  const source = fields(value)
  if (!source) return undefined
  const elements = Array.isArray(source.elements) ? source.elements : []
  return {
    name: clip(source.name, NAME_LIMIT),
    // Tells a banner at the edge from a layer that hides the page.
    ...(source.coversCenter === true ? { coversPage: true } : {}),
    elements,
    guidance: elements.length
      ? 'This layer lies over the page. Answer it first with one of its elements; otherwise targets below it stay covered.'
      : source.uncontrollableFrame === true
        ? 'A layer from another site lies over the page, usually a consent dialog. This browser cannot operate it. Text can still be read with browser_dom_read; elements below it may not react. Tell the user if the task needs it answered.'
        : 'A layer lies over the page and offers no element to answer it. Try browser_press Escape; elements below it may not react.',
  }
}

/** A scan as the model sees it: identity, position in the list, state, and how to get more. */
function snapshot(data: Fields): Fields {
  const pageUrl = typeof data.documentUrl === 'string' ? data.documentUrl : undefined
  const elements = (data.elements as unknown[]).map(entry => element(entry, pageUrl))
  const offset = Number(data.offset)
  const total = typeof data.total === 'number' ? data.total : undefined
  const navigationFrom = typeof data.navigationFrom === 'number' ? data.navigationFrom : undefined
  const frames = Array.isArray(data.frames) ? data.frames.length : 0
  const visual = fields(data.vision)?.reason
  const layer = overlay(data.overlay)
  return {
    version: 1,
    title: data.title,
    ...(data.documentUrlMatchesBrowser === false
      ? { documentUrl: data.documentUrl, browserUrl: data.browserUrl, observationOnly: true }
      : {}),
    ...(layer ? { overlay: layer } : {}),
    ...(typeof data.excerpt === 'string' && data.excerpt ? { excerpt: clip(data.excerpt, EXCERPT_LIMIT) } : {}),
    elements,
    offset,
    ...(total !== undefined ? { total } : {}),
    nextOffset: typeof data.nextOffset === 'number' ? data.nextOffset : null,
    ...(data.truncated === true ? { truncated: true } : {}),
    // Menu links of header, footer and sidebars are listed after the content.
    ...(navigationFrom !== undefined && navigationFrom < offset + elements.length
      ? { menuLinksFrom: navigationFrom }
      : {}),
    ...(navigationFrom !== undefined && total !== undefined && navigationFrom >= offset + elements.length
      ? { menuLinksNotShown: total - navigationFrom }
      : {}),
    ...(frames ? { uncontrollableFrames: frames } : {}),
    ...(typeof visual === 'string' ? { visualOnly: visual } : {}),
  }
}

const isSnapshot = (data: Fields | undefined): data is Fields =>
  !!data && data.version === 1 && Array.isArray(data.elements) && typeof data.offset === 'number'

/** The receipt of an action: what happened, without the waiting details behind it. */
function receipt(data: Fields): Fields {
  const { settle, ok: _ok, ...rest } = data
  const settled = fields(settle)
  const dialogs = Array.isArray(data.dialogs) ? data.dialogs.map(fields).filter(Boolean) : []
  const refused = dialogs.find(dialog => dialog!.type === 'confirm' && dialog!.answer === 'cancelled')
  return {
    ...rest,
    ...(settled?.navigated === true ? { pageChanged: settled.arrived !== false } : {}),
    // A download or a refused page change ends without a new page and is not pending.
    ...(settled?.navigated === true && settled.arrived === false && settled.loading === true
      ? { pageChangePending: true }
      : {}),
    ...(refused
      ? {
          dialogGuidance:
            'The page asked a confirmation question and it was cancelled, so the action had no effect. Repeat the same action with accept_dialog true only if the user’s task calls for confirming it.',
        }
      : dialogs.some(dialog => dialog!.type === 'prompt')
        ? {
            dialogGuidance:
              'The page asked for text in a dialog. This browser cannot answer such a dialog; it was cancelled.',
          }
        : {}),
  }
}

/**
 * Reduce the result of a browser tool to the model's view. The envelope that later steps check
 * (ok, session, tab, URL, observation status) is kept as it is.
 */
export function browserModelView<T>(result: T): T {
  const outer = fields(result)
  if (!outer) return result
  const data = fields(outer.data)
  const observation = fields(outer.observation)
  const view: Fields = { ...outer }
  if (isSnapshot(data)) view.data = snapshot(data)
  else if (data && observation) view.data = receipt(data)
  if (observation?.status === 'ok') {
    const observed = fields(observation.data)
    if (isSnapshot(observed)) view.observation = { ...observation, data: snapshot(observed) }
  }
  return view as T
}

/** Page text for the model: the text, where it stands in the page, and how to continue. */
export function browserTextView(page: Fields): Fields {
  const total = typeof page.totalChars === 'number' ? page.totalChars : undefined
  const next = typeof page.nextOffset === 'number' ? page.nextOffset : null
  return {
    ok: true,
    sessionId: page.sessionId,
    tabId: page.tabId,
    url: page.url,
    ...(typeof page.title === 'string' && page.title ? { title: page.title } : {}),
    ...(page.documentUrlMatchesBrowser === false
      ? { documentUrl: page.documentUrl, browserUrl: page.browserUrl, observationOnly: true }
      : {}),
    text: page.text,
    offset: typeof page.offset === 'number' ? page.offset : 0,
    next_offset: next,
    ...(total !== undefined ? { total_chars: total } : {}),
    truncated: page.truncated === true,
    ...(next !== null ? { guidance: 'More text follows. Continue with offset set to next_offset.' } : {}),
  }
}
