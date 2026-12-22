import { describe, expect, it, vi } from 'vitest'
import {
  createConversationSession,
  type ConversationTurn,
  resemblesPlayback,
} from '@/services/voice/conversationSession'
import { conversationHistoryForInference } from '@/services/chatPresentation'
import { dialogHasOpenQuestion, type DialogMessage } from '@/services/voice/dialogContext'
import type { VoiceEngineOptions } from '@/services/voice/voiceEngine'

function setup(submit?: (turn: ConversationTurn) => Promise<void>) {
  let options!: VoiceEngineOptions
  const scope = { projectId: 'p', conversationId: 'c' }
  const engine = {
    start: vi.fn(async (config: VoiceEngineOptions) => {
      options = config
    }),
    stop: vi.fn(async () => {}),
    setMuted: vi.fn(),
  }
  const output = {
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    current: vi.fn<() => { text: string; position: number } | null>(() => null),
  }
  const turns: ConversationTurn[] = []
  const messages: DialogMessage[] = []
  const report = vi.fn(),
    stopRun = vi.fn()
  const prepare = vi.fn(async () => ({ principalId: 'me', language: 'de' }))
  const transcribe = vi.fn(async () => 'Hallo.')
  const session = createConversationSession({
    engine,
    scope: () => scope,
    prepare,
    transcribe,
    output,
    report,
    stopRun,
    hasOpenQuestion: playback => dialogHasOpenQuestion(messages, playback),
    async submit(turn) {
      turns.push(turn)
      turn.bindRun('r' + turns.length)
      turn.bindAnswer('a' + turns.length)
      if (submit) await submit(turn)
    },
  })
  async function say(text: string) {
    options.conversation!.onSpeechStart()
    options.onCommand(text)
    options.conversation!.onSpeechEnd()
    await flush()
  }
  return {
    session,
    get input() {
      return options
    },
    say,
    turns,
    messages,
    scope,
    engine,
    output,
    prepare,
    transcribe,
    report,
    stopRun,
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

describe('Gespräch im Hauptchat', () => {
  it('records only relative durations, with one first playback per answer and a separate pause clock', async () => {
    const fixture = setup()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(2000)
    try {
      await fixture.session.start(true)
      fixture.input.conversation!.onSpeechStart(100)
      fixture.input.conversation!.onEndpoint!(1200)
      fixture.input.onCommand('Privat')
      fixture.input.conversation!.onSpeechEnd()
      await flush()
      const turn = fixture.turns[0]!
      const write = vi.fn()
      clock.mockReturnValue(2500)
      turn.timing.observe(write)
      turn.timing.mark('model')
      clock.mockReturnValue(2600)
      turn.timing.mark('first_text')
      clock.mockReturnValue(2700)
      turn.timing.mark('first_text')
      turn.timing.mark('speech_ready')
      clock.mockReturnValue(2750)
      turn.timing.mark('tts_request')
      clock.mockReturnValue(2980)
      turn.timing.mark('tts_audio')
      clock.mockReturnValue(3100)
      for (let i = 0; i < 2; i++) fixture.session.playback(turn, { phase: 'playing', played: '', pending: 'Antwort' })
      fixture.output.current.mockReturnValue({ text: 'Antwort', position: 1 })
      fixture.input.conversation!.onSpeechStart(2998)
      expect(write.mock.calls).toEqual([
        ['transcript', 800],
        ['model', 1300],
        ['first_text', 1400],
        ['speech_ready', 1500],
        ['tts_request', 1550],
        ['tts_audio', 1780],
        ['playback', 1900],
        ['pause', 102],
      ])
    } finally {
      clock.mockRestore()
      fixture.session.stop()
    }
  })

  it('starts on demand, claims once and keeps previews out of model requests', async () => {
    const fixture = setup()
    expect(fixture.engine.start).not.toHaveBeenCalled()
    await Promise.all([fixture.session.start(true), fixture.session.start(false)])
    expect(fixture.engine.start).toHaveBeenCalledTimes(1)
    expect(fixture.input.mode).toBe('continuous')
    expect(fixture.input.handsFree).toBeUndefined()
    expect(fixture.input.bargeIn).toBeUndefined()
    fixture.input.conversation!.onSpeechStart()
    fixture.input.onPartial!('Entwurf')
    expect(fixture.session.view.value.preview).toBe('Entwurf')
    expect(fixture.turns).toEqual([])
    await fixture.input.transcribe('abc', 'audio/wav')
    expect(fixture.transcribe).toHaveBeenCalledWith('abc', 'de')
    fixture.input.onCommand('Es ist Freitag.')
    fixture.input.conversation!.onSpeechEnd()
    await flush()
    expect(fixture.turns[0]).toMatchObject({
      principalId: 'me',
      projectId: 'p',
      conversationId: 'c',
      text: 'Es ist Freitag.',
      withVoice: true,
      allowTools: false,
    })
    expect(fixture.session.view.value.preview).toBe('')
    expect(fixture.session.view.value.hearing).toBe(false)
    fixture.session.stop()
    expect(fixture.engine.stop).toHaveBeenCalledOnce()
  })

  it('keeps a safe prefix and the correction, drops late completions and the unheard question', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    await fixture.say('Ich suche einen Kombi.')
    fixture.messages.push({
      role: 'assistant',
      visibility: 'visible',
      id: 'a1',
      content: 'Ein Kombi. Preis 20.000.',
      meta: { question: 'Welche Farbe?' },
    })
    fixture.session.playback(fixture.turns[0]!, {
      phase: 'playing',
      played: 'Ein Kombi.',
      pending: 'Preis 20.000. Welche Farbe?',
    })
    fixture.output.stop.mockImplementationOnce(() =>
      fixture.session.playback(fixture.turns[0]!, {
        phase: 'interrupted',
        played: 'Ein Kombi.',
        pending: 'Preis 20.000.',
      })
    )
    await fixture.say('Stopp, höchstens 18.000.')
    expect(fixture.turns[0]!.signal.aborted).toBe(true)
    expect(fixture.turns[1]!.text).toBe('Stopp, höchstens 18.000.')
    expect(fixture.turns[1]!.allowTools).toBe(false)
    expect(fixture.input.conversation!.hasOpenQuestion()).toBe(false)
    fixture.session.playback(fixture.turns[0]!, { phase: 'completed', played: 'Ein Kombi. Preis 20.000.', pending: '' })
    expect(fixture.session.view.value.interrupted.has('a1')).toBe(true)
    expect(fixture.stopRun).not.toHaveBeenCalled()
    for (const target of ['external', 'local'] as const) {
      const history = conversationHistoryForInference(fixture.messages, target, {
        playback: fixture.turns[1]!.playback,
      })
      expect(history.messages[0]?.content).toBe('Ein Kombi.\n\n[Sprachausgabe unterbrochen.]')
    }
    fixture.session.stop()
    expect(fixture.turns[1]!.playback.size).toBe(0)
  })

  it('stops only the old run and waits for admission to drain before sending a new turn', async () => {
    let finish!: () => void
    const fixture = setup(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    await fixture.session.start(true)
    await fixture.say('Öffne die Datei.')
    expect(fixture.turns[0]!.allowTools).toBe(true)
    await fixture.say('Nein, nur erklären.')
    expect(fixture.turns[0]!.signal.aborted).toBe(true)
    expect(fixture.stopRun.mock.calls).toEqual([['r1', 'p']])
    expect(fixture.turns).toHaveLength(1)
    finish()
    await flush()
    expect(fixture.turns).toHaveLength(2)
    expect(fixture.turns[1]!.allowTools).toBe(false)
    expect(fixture.turns[1]!.playback.get('a1')).toEqual({ played: '', interrupted: true })
    await fixture.say('Stopp!')
    expect(fixture.stopRun.mock.calls).toEqual([
      ['r1', 'p'],
      ['r2', 'p'],
    ])
    expect(fixture.session.view.value.active).toBe(true)
    finish()
    await fixture.say('Gespräch beenden.')
    expect(fixture.turns).toHaveLength(2)
    expect(fixture.session.view.value.active).toBe(false)
  })

  it('retains two rapid corrections while a previous cancellation drains, without combining tool grants', async () => {
    let finish!: () => void
    const fixture = setup(async turn => {
      if (turn.text === 'Warte.')
        await new Promise<void>(resolve => {
          finish = resolve
        })
    })
    await fixture.session.start(true)
    await fixture.say('Warte.')
    await fixture.say('Öffne die Datei.')
    await fixture.say('Erkläre erst den Inhalt.')
    expect(fixture.turns).toHaveLength(1)
    finish()
    await flush()
    expect(fixture.turns).toHaveLength(2)
    expect(fixture.turns[1]).toMatchObject({ text: 'Öffne die Datei.\nErkläre erst den Inhalt.', allowTools: false })
    fixture.session.stop()
  })

  it.each(['', 'Mhm.', 'Ähm …', 'Ein Kombi mit fünf Sitzen.'])(
    'pauses then resumes for noise or likely echo %s',
    async text => {
      const fixture = setup()
      await fixture.session.start(true)
      await fixture.say('Ein Auto.')
      const turn = fixture.turns[0]!
      fixture.session.playback(turn, { phase: 'playing', played: '', pending: 'Ein Kombi mit fünf Sitzen.' })
      fixture.output.current.mockReturnValue({ text: 'Ein Kombi mit fünf Sitzen.', position: 20 })
      fixture.output.stop.mockClear()
      fixture.output.pause.mockClear()
      fixture.output.resume.mockClear()
      await fixture.say(text)
      expect(fixture.output.pause).toHaveBeenCalledOnce()
      expect(fixture.output.resume).toHaveBeenCalledOnce()
      expect(fixture.output.stop).not.toHaveBeenCalled()
      expect(fixture.turns).toHaveLength(1)
      expect(turn.signal.aborted).toBe(false)
    }
  )

  it('honours the spoken end command even while that phrase is being explained', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    fixture.output.current.mockReturnValue({ text: 'Sag Gespräch beenden.', position: 21 })
    await fixture.say('Gespräch beenden')
    expect(fixture.session.view.value.active).toBe(false)
    expect(fixture.engine.stop).toHaveBeenCalledOnce()
  })
  it('does not drop single word corrections or an unrelated utterance', () => {
    expect(resemblesPlayback('Nein!', { text: 'Nein, nein.', position: 3 })).toBe(false)
    expect(resemblesPlayback('Ein Kombi', { text: 'Ein Kombi' + ' bla'.repeat(90), position: 350 })).toBe(false)
  })

  it('keeps the text context after blocked server speech and allows text-only mode', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    await fixture.say('Warum?')
    fixture.session.textOnly(fixture.turns[0]!)
    expect(fixture.session.view.value.notice).toContain('Text')
    await fixture.say('Ja.')
    expect(fixture.turns[1]!.playback.has('a1')).toBe(false)
    fixture.session.stop()
    await fixture.session.start(false)
    await fixture.say('Bitte nichts löschen.')
    expect(fixture.turns[2]).toMatchObject({ withVoice: false, allowTools: false })
    await fixture.say('Fünf.')
    expect(fixture.turns[3]!.playback.size).toBe(0)
  })

  it('keeps a completed question after the answer and drops retracted round flags', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    await fixture.say('Termin')
    const turn = fixture.turns[0]!
    fixture.messages.push({
      id: 'a1',
      role: 'assistant',
      visibility: 'visible',
      content: '',
      meta: { question: 'Wann passt es dir?' },
    })
    fixture.session.playback(turn, { phase: 'interrupted', played: '', pending: 'Zurückgezogen' })
    expect(fixture.session.view.value.interrupted.has('a1')).toBe(true)
    fixture.session.playback(turn, { phase: 'completed', played: 'Wann passt es dir?', pending: '' })
    expect(fixture.session.view.value.interrupted.has('a1')).toBe(false)
    expect(fixture.input.conversation!.hasOpenQuestion()).toBe(true)
    await fixture.say('Dienstag.')
    expect(turn.playback.get('a1')).toEqual({ played: 'Wann passt es dir?', interrupted: false })
  })

  it('drops mic events while muted and tears down on device loss', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    fixture.input.onPartial!('Zwischenstand')
    fixture.session.toggleMute()
    await fixture.say('Öffne alles.')
    expect(fixture.turns).toHaveLength(0)
    expect(fixture.session.view.value.preview).toBe('')
    fixture.session.toggleMute()
    expect(fixture.engine.setMuted.mock.calls).toEqual([[true], [false]])
    await fixture.say('Dienstag.')
    expect(fixture.turns).toHaveLength(1)
    fixture.input.onError!(new Error('private data'))
    expect(fixture.report).toHaveBeenCalledOnce()
    expect(fixture.report.mock.calls[0]![0]).not.toContain('private')
    expect(fixture.session.view.value.active).toBe(false)
    await fixture.say('Fremder Beitrag')
    expect(fixture.turns).toHaveLength(1)
  })
  it('invalidates pending starts, late callbacks and cross-chat input', async () => {
    const fixture = setup()
    const promise = fixture.session.start(true)
    fixture.session.stop()
    await promise
    expect(fixture.engine.start).not.toHaveBeenCalled()
    await fixture.session.start(true)
    const old = fixture.input
    fixture.session.stop()
    await fixture.session.start(true)
    old.onCommand('Darf nicht ankommen')
    old.onError!(new Error())
    expect(fixture.session.view.value.active).toBe(true)
    fixture.scope.conversationId = 'other'
    await fixture.say('Falscher Chat')
    expect(fixture.turns).toHaveLength(0)
  })
  it('runs ten consecutive spoken requests in one scope without wake words or accidental tools', async () => {
    const fixture = setup()
    await fixture.session.start(true)
    const samples = [
      'Ich suche einen Kombi und möchte erstmal überlegen.',
      'Bis 20.000.',
      'Stopp, höchstens 18.000.',
      'Fünf.',
      'Warum?',
      'Was würdest du prüfen?',
      'Bitte nichts suchen.',
      'Ich bin unsicher.',
      'Bei der Ausstattung bin ich flexibel.',
      'Was suchen wir jetzt?',
    ]
    for (const sample of samples) await fixture.say(sample)
    expect(fixture.turns.map(turn => turn.text)).toEqual(samples)
    expect(fixture.turns.every(turn => !turn.allowTools)).toBe(true)
    expect(new Set(fixture.turns.map(turn => turn.sessionId)).size).toBe(1)
  })
})
