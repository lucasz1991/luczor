import { shallowRef } from 'vue'
import { executionAbortReason } from '@/services/inference/interruption'
import type { VoiceEngine, VoiceEngineOptions } from './voiceEngine'
import type { SpeechPlayback } from './speak'
import { dialogAllowsTools, type DialogPlayback } from './dialogContext'

type TimingStage =
  'transcript' | 'model' | 'first_text' | 'speech_ready' | 'tts_request' | 'tts_audio' | 'playback' | 'pause'
// Relative times only. No audio, transcripts, device identifiers or wall clock.
function turnTiming(endpoint = performance.now()) {
  const transcript = performance.now()
  let write: ((stage: TimingStage, ms: number) => void) | undefined
  const seen = new Set<TimingStage>()
  function mark(stage: TimingStage, from = endpoint, to = performance.now()) {
    if (!write || (stage !== 'pause' && seen.has(stage))) return
    seen.add(stage)
    write(stage, Math.max(0, Math.round(to - from)))
  }
  return {
    observe(listener: NonNullable<typeof write>) {
      write = listener
      mark('transcript', endpoint, transcript)
    },
    mark,
  }
}

export type ConversationTurn = {
  text: string
  sessionId: string
  principalId: string
  projectId: string
  conversationId: string
  signal: AbortSignal
  withVoice: boolean
  allowTools: boolean
  playback: ReadonlyMap<string, DialogPlayback>
  timing: ReturnType<typeof turnTiming>
  bindRun: (id: string) => void
  bindAnswer: (id: string) => void
}

type Scope = { projectId: string; conversationId: string }
type Dependencies = {
  engine: Pick<VoiceEngine, 'start' | 'stop' | 'setMuted'>
  scope: () => Scope
  prepare: (signal: AbortSignal) => Promise<{ principalId: string; language: string }>
  transcribe: (wav: string, language: string) => Promise<string>
  hasOpenQuestion: (playback: ReadonlyMap<string, DialogPlayback>) => boolean
  submit: (turn: ConversationTurn) => Promise<void>
  stopRun: (runId: string, projectId: string) => void
  output: {
    pause: () => void
    resume: () => void
    stop: () => void
    current: () => { text: string; position: number } | null
  }
  report: (text: string) => void
}

export type ConversationView = {
  active: boolean
  starting: boolean
  muted: boolean
  hearing: boolean
  thinking: boolean
  speaking: boolean
  withVoice: boolean
  preview: string
  notice: string
  interrupted: ReadonlySet<string>
}

const idle = (): ConversationView => ({
  active: false,
  starting: false,
  muted: false,
  hearing: false,
  thinking: false,
  speaking: false,
  withVoice: false,
  preview: '',
  notice: '',
  interrupted: new Set<string>(),
})
type PendingTurn = {
  waitingText?: string
  timing: ReturnType<typeof turnTiming>
  controller: AbortController
  runId?: string
  messageId?: string
  finished: boolean
  completedAudio: boolean
  withVoice: boolean
}
type Session = Scope & {
  id: string
  controller: AbortController
  playback: Map<string, DialogPlayback>
  current?: PendingTurn
  queue: Promise<void>
  endpoint?: number
  echo?: { text: string; position: number } | null
}

function words(text: string) {
  return text
    .toLocaleLowerCase('de-DE')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Compare only against the neighbourhood of the player, never the entire message history. */
export function resemblesPlayback(text: string, current?: Session['echo']) {
  if (!current) return false
  const phrase = words(text)
  if (phrase.length < 5 || !phrase.includes(' ')) return false
  const near = current.text.slice(Math.max(0, current.position - text.length - 90), current.position + 55)
  return (' ' + words(near) + ' ').includes(' ' + phrase + ' ')
}

/** Session-owned capture is independent of the draft, ordinary dictation and the chat's busy flag. */
export function createConversationSession(deps: Dependencies) {
  let session: Session | undefined
  const view = shallowRef(idle())
  const update = (patch: Partial<ConversationView>) => {
    view.value = { ...view.value, ...patch }
  }
  function valid(owner: Session) {
    const scope = deps.scope()
    return (
      owner === session &&
      !owner.controller.signal.aborted &&
      scope.projectId === owner.projectId &&
      scope.conversationId === owner.conversationId
    )
  }
  function markInterrupted(owner: Session, turn: PendingTurn, played: string) {
    if (!turn.messageId) return
    owner.playback.set(turn.messageId, { played, interrupted: true })
    update({ interrupted: new Set(view.value.interrupted).add(turn.messageId) })
  }
  function interrupt(owner: Session) {
    const turn = owner.current
    deps.output.stop()
    if (turn && !turn.controller.signal.aborted) {
      if (turn.messageId && !turn.completedAudio && (turn.withVoice || !turn.finished))
        markInterrupted(owner, turn, owner.playback.get(turn.messageId)?.played ?? '')
      turn.controller.abort(executionAbortReason('user_stop'))
      if (!turn.finished && turn.runId) deps.stopRun(turn.runId, owner.projectId)
    }
    owner.current = undefined
    owner.echo = null
    update({ thinking: false, speaking: false, preview: '' })
  }
  function stop() {
    const owner = session
    if (!owner) return
    interrupt(owner)
    session = undefined
    owner.controller.abort()
    owner.playback.clear()
    view.value = idle()
    void deps.engine.stop()
  }
  const isCurrent = (turn: ConversationTurn) =>
    !!session &&
    valid(session) &&
    turn.sessionId === session.id &&
    session.current?.controller.signal === turn.signal &&
    !turn.signal.aborted
  function fail(owner: Session, message: string) {
    if (owner !== session) return
    stop()
    deps.report(message)
  }
  function command(owner: Session, principalId: string, value: string) {
    if (!valid(owner) || view.value.muted) return
    let text = value.trim()
    const normalized = words(text)
    if (!normalized) return
    if (
      /^(?:luczor |luxor |lukzor )?(?:gespräch beenden|gespräch stoppen|beende (?:das )?gespräch|gesprächsmodus beenden)$/u.test(
        normalized
      )
    ) {
      stop()
      return
    }
    if (/^(?:m+h+m*|h+m+|äh+m*|äh|uh huh)$/u.test(normalized)) return
    const stopOnly =
      /^(?:(?:luczor|luxor|lukzor|bitte) )?(?:stopp?|halt|ruhe|hör auf|vorlesen stoppen)(?: bitte)?$/u.test(normalized)
    if (!stopOnly && resemblesPlayback(text, owner.echo)) return
    // Two corrections can arrive while a cancelled run is still committing
    // its journal. Preserve both in one follow-up, without joining commands
    // into an executable instruction. A plain stop discards pending input.
    const waiting = owner.current?.waitingText
    interrupt(owner)
    update({ notice: stopOnly ? 'Antwort gestoppt' : '' })
    if (stopOnly) return
    if (waiting) text = waiting + '\n' + text
    const pending: PendingTurn = {
      waitingText: text,
      timing: turnTiming(owner.endpoint),
      controller: new AbortController(),
      finished: false,
      completedAudio: false,
      withVoice: view.value.withVoice,
    }
    owner.current = pending
    update({ thinking: true })
    const turn: ConversationTurn = {
      text,
      sessionId: owner.id,
      principalId,
      projectId: owner.projectId,
      conversationId: owner.conversationId,
      signal: pending.controller.signal,
      withVoice: pending.withVoice,
      allowTools: !waiting && dialogAllowsTools(text),
      playback: owner.playback,
      timing: pending.timing,
      bindRun: id => {
        pending.runId = id
      },
      bindAnswer: id => {
        pending.messageId = id
      },
    }
    // Admission also owns asynchronous journal writes. Let it unwind before sending the correction.
    owner.queue = owner.queue.then(async () => {
      if (!isCurrent(turn)) return
      pending.waitingText = undefined
      try {
        await deps.submit(turn)
      } catch {
        if (isCurrent(turn)) update({ notice: 'Antwort fehlgeschlagen. Bitte den Chat prüfen.' })
      } finally {
        pending.finished = true
        if (isCurrent(turn)) update({ thinking: false })
      }
    })
  }
  async function start(withVoice: boolean) {
    if (session) return
    const owner: Session = {
      ...deps.scope(),
      id: crypto.randomUUID(),
      controller: new AbortController(),
      playback: new Map(),
      queue: Promise.resolve(),
    }
    session = owner
    update({ active: true, starting: true, withVoice })
    try {
      const { principalId, language } = await deps.prepare(owner.controller.signal)
      if (!valid(owner)) return
      const options: VoiceEngineOptions = {
        mode: 'continuous',
        conversation: {
          hasOpenQuestion: () => valid(owner) && deps.hasOpenQuestion(owner.playback),
          onEndpoint(at) {
            if (valid(owner)) owner.endpoint = at
          },
          onSpeechStart(onsetAt) {
            if (!valid(owner) || view.value.muted) return
            owner.endpoint = undefined
            owner.echo = deps.output.current()
            update({ hearing: true, preview: '', notice: '' })
            deps.output.pause()
            if (owner.echo && onsetAt !== undefined) owner.current?.timing.mark('pause', onsetAt)
          },
          onSpeechEnd() {
            if (!valid(owner)) return
            owner.echo = null
            update({ hearing: false, preview: '' })
            deps.output.resume()
          },
        },
        onPartial: text => {
          if (valid(owner) && !view.value.muted) update({ preview: text })
        },
        onCommand: text => command(owner, principalId, text),
        transcribe: wav => deps.transcribe(wav, language),
        onError: error =>
          fail(
            owner,
            (error as Error & { code?: string }).code === 'voice_backlog'
              ? 'Spracherkennung überlastet. Gespräch beendet. Bitte den letzten Abschnitt wiederholen.'
              : 'Gespräch beendet. Bitte Mikrofon und lokale Spracherkennung prüfen.'
          ),
      }
      await deps.engine.start(options)
      if (valid(owner)) update({ starting: false })
    } catch {
      fail(owner, 'Gespräch konnte nicht starten. Bitte Mikrofonzugriff und lokale Spracherkennung prüfen.')
    }
  }
  return {
    view,
    start,
    stop,
    isCurrent,
    interrupt() {
      if (session) interrupt(session)
    },
    toggleMute() {
      if (!session || view.value.starting) return
      const muted = !view.value.muted
      update({ muted, hearing: false, preview: '' })
      session.echo = null
      deps.engine.setMuted(muted)
      if (muted) deps.output.resume()
    },
    playback(turn: ConversationTurn, progress: Pick<SpeechPlayback, 'played' | 'pending' | 'phase'>) {
      const owner = session
      if (!owner?.current || !isCurrent(turn)) return
      const current = owner.current
      if (progress.phase === 'playing') current.timing.mark('playback')
      current.completedAudio = progress.phase === 'completed'
      update({ speaking: progress.phase === 'playing' })
      if (progress.phase === 'interrupted') markInterrupted(owner, current, progress.played)
      else if (current.messageId) {
        owner.playback.set(current.messageId, { played: progress.played, interrupted: false })
        if (view.value.interrupted.has(current.messageId)) {
          const interrupted = new Set(view.value.interrupted)
          interrupted.delete(current.messageId)
          update({ interrupted })
        }
      }
    },
    textOnly(turn: ConversationTurn) {
      if (!isCurrent(turn) || !session?.current) return
      session.current.withVoice = false
      update({ notice: 'Diese Antwort ist nur als Text verfügbar.', speaking: false })
    },
  }
}
