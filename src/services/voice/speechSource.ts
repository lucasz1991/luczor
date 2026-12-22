import { speechAbortError } from './serverTts'

/** A clip is a paragraph/sentence group, never an individual highlighted word. */
export const SPEECH_CHUNK_TARGET = 700
export const SPEECH_CHUNK_LIMIT = 1000

export type SpeechPart = { text: string; start: number }
export type SpeechSource = {
  snapshot: () => { text: string; key: string }
  next: (signal: AbortSignal) => Promise<SpeechPart | null>
  subscribe: (listener: () => void) => () => void
  readonly cancelled: boolean
}

/** Blank lines inside fenced code do not finish a paragraph. */
function paragraphEnds(text: string): number[] {
  const ends: number[] = []
  let fence = ''
  let hasContent = false
  for (const match of text.matchAll(/[^\n]*(?:\n|$)/gu)) {
    const line = match[0]
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? ''
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = ''
    }
    if (line.trim()) hasContent = true
    else if (!fence && hasContent && line.endsWith('\n')) {
      ends.push(match.index + line.length)
      hasContent = false
    }
  }
  return ends
}

function sentenceEnd(text: string, limit: number): number {
  let end = 0
  for (const match of text.slice(0, limit + 1).matchAll(/[.!?…](?:[”"')\]]*)\s+/gu)) {
    end = match.index + match[0].length
  }
  return Math.min(limit, end)
}

// Start with one stable German phrase. Waiting for following whitespace avoids
// committing a streamed decimal, domain or unfinished token on its first dot.
const ABBREVIATION =
  /(?:^|[^\p{L}\p{N}])(?:\p{L}|Dr|Prof|Dipl|Ing|bzw|ca|etc|evtl|inkl|exkl|zzgl|ggf|vgl|usw|Nr|Str|Std|Min|Mio|Mrd|Tel|Abt|Art|Abs|bes|sog|z\.B|u\.a|d\.h)\.$/iu

// A comma alone could introduce a list, a name or a decimal. Require a
// complete connective and a substantive lead-in before splitting on it.
const CONNECTIVE = /^(?:aber|denn|doch|weil|obwohl|sodass|damit|während|sondern|deshalb|daher)\s/iu
const DEPENDENT_START = /^(?:wenn|falls|bevor|nachdem|sobald|ob|obwohl|weil|während|damit|als|um|da|dass)\s/iu

function firstConversationPart(text: string, complete: boolean, boundary: boolean): number {
  // Only the scanner sees a separator that the presenter trimmed. Playback
  // progress and the source snapshot always refer to the unchanged text.
  const head = boundary && text.length <= SPEECH_CHUNK_TARGET ? text + ' ' : text.slice(0, SPEECH_CHUNK_TARGET + 1)
  for (const match of head.matchAll(/(?:[.!?]+[”’“»«"')*_]*|[,;:])\s+/gu)) {
    const before = head.slice(0, match.index)
    // Code, lists, and links need the complete Markdown context. Leave these
    // to the usual paragraph reader rather than speaking a partial reference.
    if (/[`[|~]|^\s*(?:[-+#>]|\d+\.)\s/mu.test(before)) return 0
    // An opening emphasis run can still become formatting as the stream
    // grows. Do not have the engine pronounce it as a literal asterisk.
    const emphasis = (before + match[0]).match(/\*+|_+/gu)
    if (emphasis && emphasis.length % 2 !== 0) continue
    if (!/[\p{L}\p{N}]/u.test(before)) continue
    if (/^[,;:]/u.test(match[0])) {
      // Avoid extra requests for an already final short sentence. In the
      // stream there is still generation time to overlap with synthesis.
      if (complete && text.length <= 160) continue
      const lead = before.trim()
      if (lead.length < 22 || DEPENDENT_START.test(lead)) continue
      const words = lead.split(/\s+/u).filter(token => /[\p{L}\p{N}]/u.test(token))
      if (words.length < 4) continue
      if (/[(){}"„“”«»]|https?:\/\/|www\.|@/iu.test(lead)) continue
      const tail = head.slice(match.index + match[0].length)
      if (match[0].startsWith(',')) {
        // Parallel clauses can start with the same preposition. Keep a
        // simple enumeration together until both clauses are recognizable.
        const parallel = /^(beim|am|im|zum)\s/iu.exec(lead)?.[1]?.toLowerCase()
        if (!CONNECTIVE.test(tail) && !(parallel && tail.toLowerCase().startsWith(parallel + ' '))) continue
      } else {
        // A list may start with a quantity. Require a word before the
        // colon and a complete number afterwards, never split a clock time.
        const quantity = match[0].startsWith(':') && /\p{L}$/u.test(lead) && /^(?:\d+|\d+[,.]\d+)\s+\p{L}/u.test(tail)
        if (!quantity && !/^\p{L}/u.test(tail)) continue
      }
    }
    if (match[0].startsWith('.')) {
      if (match[0].startsWith('..') || /\d$/u.test(before) || ABBREVIATION.test(before + '.')) continue
    }
    // Keep the separator mutable. The final envelope may move the following
    // question into its own field, replacing a space with a paragraph break.
    return match.index + match[0].trimEnd().length
  }
  return 0
}

/** Short answers stay fluent; long answers start without a 4000-character request. */
export function speechChunkEnd(text: string): number {
  if (text.length <= SPEECH_CHUNK_TARGET) return text.length
  const paragraphs = paragraphEnds(text).filter(end => end <= SPEECH_CHUNK_LIMIT)
  const preferred = paragraphs.find(end => end >= 240 && end >= SPEECH_CHUNK_TARGET / 2)
  if (preferred) return preferred
  const sentence = sentenceEnd(text, SPEECH_CHUNK_TARGET)
  if (sentence >= 240) return sentence
  if (text.length <= SPEECH_CHUNK_LIMIT) return text.length
  const whitespace = [...text.slice(0, SPEECH_CHUNK_TARGET).matchAll(/\s+/gu)].at(-1)
  let end = whitespace && whitespace.index > 0 ? whitespace.index + whitespace[0].length : SPEECH_CHUNK_TARGET
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
  return end
}

/** One transient, append-only public answer round. No audio or source text is persisted. */
export function createSpeechSource(
  initialText = '',
  options: { complete?: boolean; key?: string; conversation?: boolean } = {}
) {
  let text = initialText
  let key = options.key ?? ''
  let complete = options.complete === true
  let boundary = false
  let cancelled = false
  let cursor = 0
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(listener => listener())

  function availableEnd(): number {
    if (cancelled) return 0
    if (!cursor && options.conversation) {
      const first = firstConversationPart(text, complete, boundary)
      if (first) return first
    }
    if (complete) return text.length
    const rest = text.slice(cursor)
    const ends = paragraphEnds(rest)
    // Start after two complete paragraphs. Later batches also avoid tiny fragments.
    if (ends.length >= 2 || (cursor > 0 && (ends[0] ?? 0) >= 240)) return cursor + ends.at(-1)!
    // A long answer without paragraph breaks must not wait for its final token.
    if (rest.length > SPEECH_CHUNK_LIMIT && !/^\s*(`{3,}|~{3,})/mu.test(rest)) {
      const end = sentenceEnd(rest, SPEECH_CHUNK_TARGET)
      if (end >= 240) return cursor + end
    }
    return cursor
  }

  const source = {
    snapshot: () => ({ text, key }),
    get cancelled() {
      return cancelled
    },
    get ready() {
      const end = availableEnd()
      return end > cursor && !!text.slice(cursor, end).trim()
    },
    get started() {
      return cursor > 0
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(nextText: string, done = false, nextKey = key, confirmedBoundary = false): void {
      if (cancelled || complete) return
      // Rewritten committed text belongs to a different round; never replay it as an append.
      if (nextText.slice(0, cursor) !== text.slice(0, cursor)) {
        source.cancel()
        return
      }
      text = nextText
      key = nextKey
      complete = done
      boundary = confirmedBoundary
      notify()
    },
    cancel(): void {
      cancelled = true
      notify()
    },
    async next(signal: AbortSignal): Promise<SpeechPart | null> {
      while (!cancelled) {
        if (signal.aborted) throw speechAbortError()
        const end = availableEnd()
        if (end > cursor) {
          const rest = text.slice(cursor, end)
          const length = speechChunkEnd(rest)
          const start = cursor
          cursor += length
          if (rest.slice(0, length).trim()) return { text: rest.slice(0, length), start }
          continue
        }
        if (complete) return null
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            listeners.delete(wake)
            signal.removeEventListener('abort', abort)
          }
          const wake = () => {
            cleanup()
            resolve()
          }
          const abort = () => {
            cleanup()
            reject(speechAbortError())
          }
          listeners.add(wake)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        })
      }
      return null
    },
  }
  return source
}
