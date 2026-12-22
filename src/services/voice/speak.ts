import { getApiConfigSnapshot, LuczorApiError } from '@/services/api/luczorApi'
import { setStatus } from '@/state/hud'
import { serverTts, speechAbortError } from './serverTts'
import {
  beginReadAlong,
  endReadAlong,
  sentenceSpeechPosition,
  updateReadAlong,
  updateReadAlongSource,
} from './readAlong'
import { createSpeechSource, speechChunkEnd, type SpeechSource } from './speechSource'
import { prepareSpokenText } from './spokenText'
import { trimSpeechLead } from './speechLead'

export type SpeechPlayback = {
  key: string
  /** Original source text up to the last fully played WAV, without guessing word times. */
  played: string
  pending: string
  phase: 'playing' | 'completed' | 'interrupted'
}

type SpeechSession = {
  controller: AbortController
  readAlongOwner: number
  paused: boolean
  pauseAudio?: () => void
  resumeAudio?: () => void
  stopAudio?: () => void
  report: (phase: SpeechPlayback['phase'], confirmedEnd?: number) => void
}
let active: SpeechSession | null = null
let suspensionDepth = 0

function current(session: SpeechSession): boolean {
  return active === session && !session.controller.signal.aborted
}

/** Hold the current owner, including a clip still being synthesized. */
export function pauseSpeechPlayback(): void {
  if (!active || active.paused) return
  active.paused = true
  active.pauseAudio?.()
}

/** A rejected interruption can resume the same clip after rechecking consent. */
export function resumeSpeechPlayback(): void {
  if (!active?.paused) return
  active.paused = false
  active.resumeAudio?.()
}

/** Group sentences/paragraphs into fluent clips with a bounded preparation time. */
export function splitSentences(text: string): string[] {
  const result: string[] = []
  let rest = text.trim()
  while (rest) {
    const end = speechChunkEnd(rest)
    result.push(rest.slice(0, end).trim())
    rest = rest.slice(end).trimStart()
  }
  return result
}

function play(
  clip: Blob,
  volume: number,
  session: SpeechSession,
  sourcePositions: number[],
  permitted: () => Promise<boolean>,
  playbackRate = 1
): Promise<void> {
  if (!current(session)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const source = URL.createObjectURL(clip)
    let audio: HTMLAudioElement
    try {
      audio = new Audio(source)
    } catch {
      URL.revokeObjectURL(source)
      reject(new Error('Audio-Wiedergabe konnte nicht gestartet werden.'))
      return
    }
    audio.volume = volume
    audio.playbackRate = playbackRate
    let settled = false
    let frame: number | undefined
    let playing = false
    let started = false
    let attempt = 0
    const updatePosition = () => {
      if (current(session) && playing)
        updateReadAlong(
          session.readAlongOwner,
          'playing',
          sourcePositions[sentenceSpeechPosition(0, sourcePositions.length - 1, audio.currentTime, audio.duration)]
        )
    }
    const tick = () => {
      frame = undefined
      if (settled || !playing || !current(session)) return
      updatePosition()
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick)
    }
    const stopFrames = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      audio.onended = null
      audio.onerror = null
      audio.onplaying = null
      audio.onwaiting = null
      audio.onpause = null
      audio.ontimeupdate = null
      audio.ondurationchange = null
      playing = false
      stopFrames()
      session.stopAudio = undefined
      session.pauseAudio = undefined
      session.resumeAudio = undefined
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(source)
      if (error) reject(error)
      else resolve()
    }
    session.stopAudio = () => finish()
    audio.onended = () => {
      if (settled || !current(session)) return
      // Commit here, before promise resolution. A stop in this same event
      // loop turn must include the last real completion, never a prefetch.
      session.report('playing', sourcePositions.at(-1))
      finish()
    }
    audio.onerror = () => finish(new Error('Audio-Wiedergabe fehlgeschlagen.'))
    audio.onplaying = () => {
      if (!settled && current(session) && !session.paused) {
        setStatus('speaking')
        playing = true
        stopFrames()
        tick()
        if (!started) {
          started = true
          session.report('playing')
        }
      }
    }
    audio.onwaiting = () => {
      playing = false
      stopFrames()
      if (!settled && current(session)) {
        setStatus('thinking')
        updateReadAlong(session.readAlongOwner, 'waiting')
      }
    }
    audio.onpause = () => {
      if (!settled) audio.onwaiting?.(new Event('waiting'))
    }
    audio.ontimeupdate = updatePosition
    audio.ondurationchange = updatePosition
    const start = () => {
      if (settled || !current(session) || session.paused) return
      const owner = ++attempt
      const failed = () => {
        // pause() rejects a pending play() promise. Its eventual rejection
        // must not kill a subsequent resume or a new playback session.
        if (owner === attempt) finish(new Error('Audio-Wiedergabe konnte nicht gestartet werden.'))
      }
      try {
        void audio.play().catch(failed)
      } catch {
        failed()
      }
    }
    session.pauseAudio = () => {
      attempt++
      playing = false
      stopFrames()
      audio.pause()
      updateReadAlong(session.readAlongOwner, 'waiting')
    }
    session.resumeAudio = () => {
      const owner = ++attempt
      void permitted().then(
        allowed => {
          if (allowed && owner === attempt) start()
        },
        () => {
          if (owner === attempt) finish(new Error('Audio-Wiedergabe konnte nicht freigegeben werden.'))
        }
      )
    }
    start()
  })
}

function cancelSession(session: SpeechSession | null): void {
  if (!session) return
  session.controller.abort()
  session.stopAudio?.()
  session.report('interrupted')
  endReadAlong(session.readAlongOwner)
}

export type SpeakOptions = {
  rate?: number
  volume?: number
  signal?: AbortSignal
  key?: string
  voiceId?: string
  source?: SpeechSource
  conversation?: boolean
  startPaused?: boolean
  onPlayback?: (progress: SpeechPlayback) => void
  onFirstClip?: (stage: 'tts_request' | 'tts_audio') => void
  /** Revalidate settings, scope and local-content consent before each request/playback. */
  beforeChunk?: () => boolean | Promise<boolean>
}
export type SpeakResult = 'completed' | 'cancelled'

/** One cancellable playback owner, continuous paragraph clips, at most one clip prefetched. */
export async function streamSpeak(text: string, opts: SpeakOptions = {}): Promise<SpeakResult> {
  if (suspensionDepth > 0) {
    throw new LuczorApiError(0, 'Die Server-Einstellungen werden gespeichert. Bitte danach erneut sprechen lassen.')
  }
  if (opts.signal?.aborted || opts.source?.cancelled) return 'cancelled'
  if (!opts.source && !text?.trim()) return 'completed'
  const source =
    opts.source ?? createSpeechSource(text, { complete: true, key: opts.key, conversation: opts.conversation })
  cancelSession(active)
  let playedUntil = 0
  let reportedEnd = false
  const session: SpeechSession = {
    controller: new AbortController(),
    readAlongOwner: beginReadAlong(source.snapshot().key, source.snapshot().text),
    paused: !!opts.startPaused,
    report(phase, confirmedEnd) {
      if (!opts.onPlayback || reportedEnd) return
      reportedEnd = phase !== 'playing'
      const snapshot = source.snapshot()
      if (confirmedEnd !== undefined) playedUntil = Math.max(playedUntil, confirmedEnd)
      try {
        opts.onPlayback({
          key: snapshot.key || opts.key || '',
          played: snapshot.text.slice(0, playedUntil),
          pending: snapshot.text.slice(playedUntil),
          phase,
        })
      } catch {
        // A consumer must not prevent cancellation, media cleanup or URL revocation.
      }
    },
  }
  active = session
  setStatus('thinking')
  const rate = Number.isFinite(opts.rate) ? Math.max(0.5, Math.min(2, opts.rate!)) : 1
  const volume = Number.isFinite(opts.volume) ? Math.max(0, Math.min(1, opts.volume!)) : 0.9
  const voiceId = opts.voiceId?.trim()
  const v2 = !!voiceId && voiceId !== 'piper'
  let rejectCancellation: (error: Error) => void = () => undefined
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject
  })
  const abort = () => rejectCancellation(speechAbortError())
  session.controller.signal.addEventListener('abort', abort, { once: true })
  const callerAbort = () => {
    if (active === session) stopSpeak()
  }
  opts.signal?.addEventListener('abort', callerAbort, { once: true })
  const refreshSource = () => {
    if (source.cancelled) cancelSession(session)
    else updateReadAlongSource(session.readAlongOwner, source.snapshot().text, source.snapshot().key)
  }
  const unsubscribe = source.subscribe(refreshSource)
  // Keep cancellation observed even if the final abort only cleans up a prefetch.
  void cancellation.catch(() => undefined)
  try {
    const config = Object.freeze({ ...(await Promise.race([getApiConfigSnapshot(), cancellation])) })
    if (!current(session)) return 'cancelled'
    type Prepared = ReturnType<typeof prepareSpokenText>
    const pieces: Prepared[] = []
    let mappedSource = ''
    let mappedText: Prepared = { text: '', sourcePositions: [0] }
    const permitted = async () => {
      if (opts.beforeChunk && !(await Promise.race([opts.beforeChunk(), cancellation]))) {
        cancelSession(session)
        return false
      }
      return current(session)
    }
    let firstClip = true
    const prepareNext = async () => {
      while (!pieces.length && current(session)) {
        const part = await source.next(session.controller.signal)
        if (!part) return null
        // Keep the surrounding Markdown context even when a long code block or
        // formatted sentence crosses a clip boundary. Only this part is sent.
        const sourceText = source.snapshot().text
        if (mappedSource !== sourceText) {
          mappedSource = sourceText
          mappedText = prepareSpokenText(sourceText)
        }
        const start = mappedText.sourcePositions.findIndex(position => position >= part.start)
        const end = mappedText.sourcePositions.findIndex(position => position >= part.start + part.text.length)
        const prepared: Prepared = {
          text: mappedText.text.slice(start, end),
          sourcePositions: mappedText.sourcePositions.slice(start, end + 1),
        }
        // Symbol expansion also respects the small clip limit, with its own source mapping.
        let offset = 0
        while (offset < prepared.text.length) {
          const length = speechChunkEnd(prepared.text.slice(offset))
          const raw = prepared.text.slice(offset, offset + length)
          const left = raw.length - raw.trimStart().length
          const right = raw.trimEnd().length
          if (right > left)
            pieces.push({
              text: raw.slice(left, right),
              sourcePositions: prepared.sourcePositions.slice(offset + left, offset + right + 1),
            })
          offset += length
        }
      }
      const part = pieces.shift()
      if (!part || !(await permitted())) return null
      if (firstClip) opts.onFirstClip?.('tts_request')
      const clip = await serverTts(part.text, config, {
        speed: v2 ? 1 : rate,
        signal: session.controller.signal,
        ...(voiceId ? { voiceId } : {}),
      })
      const audio = firstClip && opts.conversation ? await trimSpeechLead(clip) : clip
      if (firstClip && current(session)) opts.onFirstClip?.('tts_audio')
      firstClip = false
      return { clip: audio, sourcePositions: part.sourcePositions }
    }
    // Both outcomes are observed immediately, including a failed or cancelled prefetch.
    const next = () =>
      prepareNext().then(
        value => ({ value, error: null }),
        (error: unknown) => ({ value: null, error })
      )
    let pending = next()
    while (current(session)) {
      setStatus('thinking')
      updateReadAlong(session.readAlongOwner, 'preparing')
      const result = await Promise.race([pending, cancellation])
      if (!current(session)) return 'cancelled'
      if (result.error) throw result.error
      if (!result.value) break
      if (!(await permitted())) return 'cancelled'
      updateReadAlong(session.readAlongOwner, 'preparing', result.value.sourcePositions[0])
      pending = next()
      await play(result.value.clip, volume, session, result.value.sourcePositions, permitted, v2 ? rate : 1)
    }
    if (current(session)) session.report('completed')
    return current(session) ? 'completed' : 'cancelled'
  } catch (error) {
    if (!current(session)) return 'cancelled'
    const safeError =
      error instanceof LuczorApiError || (error instanceof Error && error.message.startsWith('Audio-Wiedergabe'))
        ? error
        : new Error('Server-Sprachausgabe fehlgeschlagen. Bitte die Server-Einstellungen prüfen.')
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('luczor:debug', {
          detail: { level: 'error', event: 'server_tts_playback_failed', detail: { message: safeError.message } },
        })
      )
    }
    throw safeError
  } finally {
    unsubscribe()
    session.controller.signal.removeEventListener('abort', abort)
    opts.signal?.removeEventListener('abort', callerAbort)
    cancelSession(session)
    if (active === session) {
      active = null
      setStatus('idle')
    }
  }
}

export function stopSpeak(): void {
  const session = active
  active = null
  cancelSession(session)
  if (!active) setStatus('idle')
}

/** Block new snapshots during an API identity update that writes URL and key separately. */
export function suspendSpeech(): () => void {
  suspensionDepth++
  stopSpeak()
  let resumed = false
  return () => {
    if (resumed) return
    resumed = true
    suspensionDepth--
  }
}
