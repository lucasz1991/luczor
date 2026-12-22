import type { ChatCommentary, Message } from '@/state/types'
import { commentaryForSpeech } from '@/services/chatCommentary'
import { createSpeechSource } from './speechSource'
import type { createCommentarySpeechQueue, CommentarySpeechResult } from './commentarySpeech'

type SpeechMessage = Pick<Message, 'content' | 'meta' | 'raw'> & Partial<Pick<Message, 'parsed'>>

/** Presentation strips trailing whitespace. Restore only the boundary, never raw model text. */
function hasSummaryBoundary(message: SpeechMessage): boolean {
  if (message.meta?.question?.trim()) return true
  const parsed = message.parsed
  if (parsed && typeof parsed === 'object' && 'complete' in parsed && parsed.complete === true) return true
  return !!message.raw && /\s$/u.test(message.raw) && message.raw.trim() === message.content
}

/** Binds live public paragraphs to their retained comment/final answer, without reading them twice. */
export function createProgressiveCommentary(options: {
  scope: string
  answerKey: string
  queue: ReturnType<typeof createCommentarySpeechQueue>
  readMessage: () => SpeechMessage | undefined
  conversation?: boolean
}) {
  type Round = {
    source: ReturnType<typeof createSpeechSource>
    readMessage: () => SpeechMessage | undefined
    result?: Promise<CommentarySpeechResult>
  }
  let round: Round | null = null
  let serial = 0
  let cancelled = false
  const sources = new Set<ReturnType<typeof createSpeechSource>>()

  function update(): void {
    if (cancelled) return
    const message = options.readMessage()
    if (!message?.content || message.content.trimStart().startsWith('[Fehler]')) {
      if (options.conversation) resetCurrent()
      return
    }
    if (!round) {
      round = {
        source: createSpeechSource('', { key: options.answerKey, conversation: options.conversation }),
        readMessage: options.readMessage,
      }
      sources.add(round.source)
    }
    // The envelope trims the summary. A following question supplies a
    // paragraph boundary, but its unfinished words must wait for finality.
    const boundary = options.conversation && hasSummaryBoundary(message)
    round.source.update(message.content, false, options.answerKey, boundary)
    // Load the voice and destination while a short answer is still arriving.
    // The queue checks consent first, and source.next() blocks synthesis until
    // a real boundary or final classification. No guessed words or audio cues.
    const prepare = options.conversation && (message.content.length >= 16 || /[.!?]$/u.test(message.content))
    if (!round.result && (prepare || round.source.ready)) {
      const own = round
      own.result = options.queue.enqueueMessage({
        scope: options.scope,
        key: `${options.answerKey}:stream-${++serial}`,
        source: own.source,
        readMessage: () => own.readMessage(),
      })
    }
  }

  function finish(key: string, readMessage: () => SpeechMessage | undefined): void {
    if (cancelled) return
    const own = round
    round = null
    const enqueueFinal = () => {
      if (!cancelled) return options.queue.enqueueMessage({ scope: options.scope, key, readMessage })
    }
    if (!own?.result) {
      if (own) sources.delete(own.source)
      void enqueueFinal()
      return
    }
    own.readMessage = readMessage
    const finalMessage = readMessage()
    // A prepared speaker may already be awaiting its first source part. The
    // queue's initial error check only saw the preceding, still valid draft.
    if (finalMessage?.content.trimStart().startsWith('[Fehler]')) {
      discard(own)
      return
    }
    const question = finalMessage?.meta?.question?.trim()
    const finalSource = (finalMessage?.content ?? '') + (question ? `\n\n${question}` : '')
    own.source.update(finalSource, true, key)
    // Queue this fallback synchronously behind the stream. Its privacy/settings
    // read happens there, and a consumed stream prefix can never be repeated.
    void options.queue.enqueueMessage({
      scope: options.scope,
      key,
      readMessage: () => (own.source.started || own.source.cancelled ? undefined : readMessage()),
    })
    void own.result.then(() => {
      sources.delete(own.source)
    })
  }

  function discard(own: Round) {
    own.source.cancel()
    options.queue.cancelSource(own.source)
    sources.delete(own.source)
  }

  function resetCurrent() {
    if (!round) return
    const own = round
    round = null
    discard(own)
  }

  return {
    update,
    resetCurrent,
    completeCommentary(entry: ChatCommentary) {
      if (options.conversation) return resetCurrent()
      const key = options.answerKey.replace(/:answer$/u, `:${entry.id}`)
      finish(key, () => commentaryForSpeech(entry))
    },
    completeAnswer() {
      finish(options.answerKey, options.readMessage)
    },
    cancel() {
      cancelled = true
      for (const source of sources) source.cancel()
      sources.clear()
      round = null
    },
  }
}
