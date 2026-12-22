/** A session is already explicitly active. No wake or send phrase is consumed here. */
export type ConversationInput = {
  onSpeechStart: (onsetAt?: number) => void
  onEndpoint?: (lastVoiceAt: number) => void
  onSpeechEnd: () => void
  hasOpenQuestion: () => boolean
}

const CONVERSATION_SILENCE_MS = 450
const CONTINUATION_MS = 1200
// Start local inference while waiting for the end of the pause. A later
// voiced frame invalidates this result, never the underlying recording.
const EARLY_DECODE_MS = 200
const SENTENCE_BREAK_MS = 740

// Whisper often inserts a full stop even after an unfinished conjunction.
// Wait a little longer, but never block the mic indefinitely on a guess.
function expectsContinuation(text: string, answering: boolean): boolean {
  if (!text) return false
  const words = text.toLocaleLowerCase('de-DE').match(/[\p{L}\p{N}]+/gu) ?? []
  const last = words.at(-1) ?? ''
  if (/^(und|oder|aber|weil|wenn|dass|denn|sondern|obwohl|damit|sowie|falls|also|äh|ähm)$/u.test(last)) return true
  if (answering && words.length === 1) return false
  if (/(?:…|\.{2,}|[,;:/–—-])$/u.test(text)) return true
  return /^(ich|wir|ein|eine|einen|einem|einer|eines|der|die|das|dem|den|mit|für|zum|zur|nach|von|bis|zwischen)$/u.test(
    last
  )
}

function joinSpeech(before: string, text: string): string {
  if (!text) return before
  const prefix = before.replace(/(?:…|\.{2,})$/u, '').trimEnd()
  const clean = expectsContinuation(prefix, false) ? prefix.replace(/\.$/u, '') : prefix
  return clean ? clean + ' ' + text : text
}

/** Some short WAVs produce an exact loop of the same punctuated sentence
 * until Whisper hits its token budget. Never remove individually repeated
 * words, numbers, corrections or pieces of a longer transcript. */
function withoutDecoderLoop(text: string): string {
  const boundary = text.search(/[.!?]\s/u)
  if (boundary < 0) return text
  const sentence = text.slice(0, boundary + 1)
  const count = (text.length + 1) / (sentence.length + 1)
  return count >= 4 && Number.isInteger(count) && (sentence + ' ').repeat(count) === text + ' ' ? sentence : text
}

/**
 * One spoken turn may consist of several final STT windows. A fast decoder
 * leaves us time to accept a continuation. A slow decoder must not restart
 * the silence timer. No audio or cross-session memory is retained here.
 */
export class ConversationEndpoint {
  private active = false
  private text = ''
  private waitMs = CONVERSATION_SILENCE_MS
  private quietMs = 0
  private lastVoiceAt = 0

  get lastVoicedFrameAt(): number {
    return this.lastVoiceAt
  }

  voice(): void {
    this.quietMs = 0
    this.lastVoiceAt = performance.now()
  }

  silence(ms: number): void {
    this.quietMs += ms
  }

  /** Use the media clock to cut WAVs. A blocked main thread is not silence. */
  get segmentReady(): boolean {
    return this.quietMs >= CONVERSATION_SILENCE_MS
  }

  get inPause(): boolean {
    return this.quietMs > 0
  }

  get canPrepare(): boolean {
    return this.quietMs >= EARLY_DECODE_MS
  }

  get remainingSilenceMs(): number {
    return Math.max(0, CONVERSATION_SILENCE_MS - this.quietMs)
  }

  /** Returns true only for the initial confirmed onset, never for a continuation. */
  begin(): boolean {
    if (this.active) return false
    this.active = true
    return true
  }

  preview(text: string): string {
    return joinSpeech(this.text, withoutDecoderLoop(text))
  }

  commit(text: string, answering: boolean): void {
    const segment = withoutDecoderLoop(text)
    this.text = joinSpeech(this.text, segment)
    // A longer explanation often contains full sentence breaks. Keep these
    // in the same user message without slowing down a short direct question.
    const extended = !/[?？]$/u.test(segment) && (segment.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 8
    this.waitMs = expectsContinuation(this.text, answering)
      ? CONTINUATION_MS
      : extended
        ? SENTENCE_BREAK_MS
        : CONVERSATION_SILENCE_MS
  }

  /** Call only with capture idle and the decoder and final queue both drained. */
  take(): string | null {
    if (!this.active || !this.segmentReady) return null
    if (Math.max(this.quietMs, performance.now() - this.lastVoiceAt) < this.waitMs) return null
    const text = this.text
    this.active = false
    this.text = ''
    return text // Empty STT still releases a paused player.
  }
}
