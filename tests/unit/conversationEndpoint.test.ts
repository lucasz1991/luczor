import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceEngine, type VoiceEngineOptions } from '@/services/voice/voiceEngine'
import { createConversationSession, type ConversationTurn } from '@/services/voice/conversationSession'

vi.mock('@/state/hud', () => ({ setMicLevel: vi.fn(), pulse: vi.fn(), setStatus: vi.fn() }))

class Microphone extends EventTarget {
  enabled = true
  readyState = 'live'
  stop = vi.fn()
}

class Capture {
  static current: Capture
  static rate = 48000
  sampleRate = Capture.rate
  destination = {}
  node = { connect: vi.fn(), disconnect: vi.fn() }
  processor = { ...this.node, onaudioprocess: null as null | ((event: unknown) => void) }
  frameSize = 0
  createMediaStreamSource() {
    return this.node
  }
  createScriptProcessor(size: number) {
    Capture.current = this
    this.frameSize = size
    return this.processor
  }
  close = vi.fn(async () => {})
}

function deferred() {
  let resolve!: (value: string) => void
  const promise = new Promise<string>(done => {
    resolve = done
  })
  return { promise, resolve }
}

let engine: VoiceEngine
let mic: Microphone
let getMedia: ReturnType<typeof vi.fn>
let questionOpen: boolean

function options() {
  return {
    mode: 'continuous',
    transcribe: vi.fn<VoiceEngineOptions['transcribe']>().mockResolvedValue('Fünf.'),
    onCommand: vi.fn(),
    onPartial: vi.fn(),
    onError: vi.fn(),
    onStateChange: vi.fn(),
    conversation: {
      onSpeechStart: vi.fn(),
      onSpeechEnd: vi.fn(),
      hasOpenQuestion: vi.fn(() => questionOpen),
    },
  } satisfies VoiceEngineOptions
}

function frames(count: number, level = 0.1, size = Capture.current.frameSize) {
  const block = new Float32Array(size).fill(level)
  for (let index = 0; index < count; index++) {
    Capture.current.processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => block } })
  }
}

// Include the first frame at/after the chosen silence boundary. Time is
// controlled by the input blocks here, never by wall-clock sleeps.
function silence(ms = 450) {
  frames(Math.ceil((ms * Capture.current.sampleRate) / (1000 * Capture.current.frameSize)), 0)
}

function utterance() {
  frames(3)
  silence()
}

async function settle() {
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  questionOpen = false
  engine = new VoiceEngine()
  mic = new Microphone()
  Capture.rate = 48000
  getMedia = vi.fn(async () => ({ getTracks: () => [mic] }))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: getMedia } })
  vi.stubGlobal('AudioContext', Capture)
})

afterEach(async () => {
  await engine.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('conversation capture in the main chat', () => {
  it('keeps 100 requests, 50 corrections and 50 simulated echoes separate in one live audio stream', async () => {
    // Exercise VAD, WAV encoding, admission, pause and ownership together. The
    // transcript and playback cursor are scripted, this is not an acoustic test.
    const turns: ConversationTurn[] = []
    let transcript = ''
    let player: { text: string; position: number } | null = null
    const error = vi.fn()
    const session = createConversationSession({
      engine,
      scope: () => ({ projectId: 'p', conversationId: 'c' }),
      prepare: async () => ({ principalId: 'test', language: 'de' }),
      hasOpenQuestion: () => false,
      transcribe: async () => transcript,
      submit: async turn => {
        turns.push(turn)
        turn.bindAnswer('a' + turns.length)
      },
      stopRun: vi.fn(),
      output: {
        current: () => player,
        pause: vi.fn(),
        resume: vi.fn(),
        stop: () => {
          player = null
        },
      },
      report: error,
    })
    await session.start(true)
    const say = async (value: string, blocks: number) => {
      transcript = value
      frames(blocks, 0.06 + (blocks % 4) * 0.02)
      silence()
      await settle()
    }
    const expected: string[] = []
    for (let i = 0; i < 100; i++) {
      const request = 'Was ist Vorschlag Nummer ' + (i + 1) + '?'
      await say(request, 3 + (i % 12))
      expected.push(request)
      const turn = turns.at(-1)!
      const answerId = 'a' + expected.length
      const answer = 'Wir prüfen erst den Platz im Kofferraum.'
      player = { text: answer, position: 18 }
      session.playback(turn, { phase: 'playing', played: '', pending: answer })
      if (i % 2 === 0) {
        const correction = 'Stopp, höchstens ' + (18000 + i) + ' Euro.'
        await say(correction, 5 + (i % 7))
        expected.push(correction)
        session.playback(turn, { phase: 'completed', played: answer, pending: '' })
        session.playback(turns.at(-1)!, { phase: 'completed', played: 'Okay.', pending: '' })
      } else {
        await say('erst den Platz im Kofferraum', 6)
        session.playback(turn, { phase: 'completed', played: answer, pending: '' })
        player = null
      }
      const corrected = i % 2 === 0
      expect(turn.signal.aborted).toBe(corrected)
      expect(turn.playback.get(answerId)).toEqual({ played: corrected ? '' : answer, interrupted: corrected })
    }
    expect(turns.map(turn => turn.text)).toEqual(expected)
    expect(turns.every(turn => !turn.allowTools)).toBe(true)
    expect(session.view.value.interrupted.size).toBe(50)
    expect(getMedia).toHaveBeenCalledOnce()
    expect(error).not.toHaveBeenCalled()
    session.stop()
    expect(mic.stop).toHaveBeenCalledOnce()
  })

  it.each([
    { name: 'close', data: readFileSync('tests/fixtures/audio-triggers/close.wav') },
    { name: 'negative', data: readFileSync('tests/fixtures/audio-triggers/negative.wav') },
    { name: 'wake-probe', data: readFileSync('tests/fixtures/audio-triggers/wake-probe.wav') },
  ])('cuts a single Piper fixture "$name" without extra STT work', async ({ data }) => {
    // Exercise real PCM, segmentation and WAV encoding. Recognition remains a
    // test double, so this test does not depend on bundled models or devices.
    Capture.rate = data.readUInt32LE(24)
    const input = options()
    await engine.start(input)
    const size = Capture.current.frameSize
    for (let offset = 44; offset < data.length; offset += size * 2) {
      const block = Float32Array.from({ length: size }, (_, i) =>
        offset + i * 2 < data.length ? data.readInt16LE(offset + i * 2) / 32768 : 0
      )
      Capture.current.processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => block } })
    }
    silence()
    await settle()
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).toHaveBeenCalledOnce()
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it.each([16000, 44100, 48000, 96000])('uses acoustic time at %i Hz, including a short answer', async rate => {
    Capture.rate = rate
    const input = options()
    questionOpen = true
    await engine.start(input)
    // All speech before threshold is retained, but a single loud block is insufficient.
    const ms = (Capture.current.frameSize * 1000) / rate
    const voiced = Math.max(2, Math.ceil(80 / ms))
    frames(voiced - 1)
    expect(input.conversation.onSpeechStart).not.toHaveBeenCalled()
    frames(1)
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
    expect(voiced * ms).toBeLessThan(150)
    frames(Math.ceil(450 / ms) - 1, 0)
    await settle()
    // Recognition overlaps the wait, while the chat still gets no text.
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
    frames(1, 0)
    await settle()
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Fünf.')
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
    expect(input.onCommand.mock.invocationCallOrder[0]).toBeLessThan(
      input.conversation.onSpeechEnd.mock.invocationCallOrder[0]!
    )
  })

  it('requests echo control, ignores sporadic peaks and keeps the background quiet', async () => {
    const input = options()
    await engine.start(input)
    expect(getMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    })
    for (let i = 0; i < 50; i++) {
      frames(3, 0.01)
      frames(1, 0.3)
      frames(12, 0.008)
    }
    await settle()
    expect(input.conversation.onSpeechStart).not.toHaveBeenCalled()
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.transcribe).not.toHaveBeenCalled()
  })

  it.each(['', '[BLANK_AUDIO]', '[noise]'])('releases playback after a rejected final "%s"', async text => {
    const input = options()
    input.transcribe.mockResolvedValue(text)
    await engine.start(input)
    utterance()
    await settle()
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
    expect(input.onPartial).toHaveBeenLastCalledWith('')
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('overlaps a 180 ms decode with the acoustic pause and commits only at the deadline', async () => {
    const input = options()
    input.transcribe.mockImplementation(
      async () => new Promise(resolve => setTimeout(() => resolve('Wie viel Uhr ist es?'), 180))
    )
    await engine.start(input)
    frames(9)
    const ms = (Capture.current.frameSize * 1000) / Capture.current.sampleRate
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(ms)
      frames(1, 0)
    }
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(ms)
    frames(1, 0)
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Wie viel Uhr ist es?')
    expect(input.transcribe).toHaveBeenCalledOnce()
  })

  it.each(['ready', 'pending'] as const)(
    'discards a %s early result if the speaker continues after 260 ms',
    async state => {
      const input = options()
      const tentative = deferred()
      input.transcribe.mockReturnValueOnce(tentative.promise).mockResolvedValueOnce('Bestelle das bitte nicht.')
      await engine.start(input)
      frames(8)
      silence(250)
      await settle()
      expect(input.transcribe).toHaveBeenCalledOnce()
      if (state === 'ready') tentative.resolve('Bestelle das bitte.')
      await settle()
      frames(7)
      tentative.resolve('Bestelle das bitte.')
      await settle()
      expect(input.onCommand).not.toHaveBeenCalled()
      silence()
      await settle()
      expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Bestelle das bitte nicht.')
      expect(input.transcribe).toHaveBeenCalledTimes(2)
      const bytes = Buffer.from(input.transcribe.mock.calls[1]![0], 'base64')
      expect(bytes.readUInt32LE(40)).toBeGreaterThan(30000)
    }
  )

  it('keeps a longer explanation across 640 ms sentence breaks and decodes once at a natural seam', async () => {
    const input = options()
    const first = 'Wir haben am Samstag ungefähr drei Stunden Zeit, bevor wir die Kinder abholen müssen.'
    const second = 'Bei Regen bleiben wir in der Nähe. Was schlägst du vor?'
    input.transcribe.mockImplementation(async wav => (Buffer.from(wav, 'base64').length > 250000 ? first : second))
    await engine.start(input)
    frames(201)
    silence(625)
    await settle()
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.onPartial).toHaveBeenLastCalledWith(first)
    frames(36)
    silence()
    await settle()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith(first + ' ' + second)
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
  })

  it('does not deliver an early negation when stopped before the end of the pause', async () => {
    const input = options()
    input.transcribe.mockResolvedValue('Nein.')
    await engine.start(input)
    frames(6)
    silence(210)
    await settle()
    await engine.stop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
  })

  it('retries a failed early decode only once after the pause is confirmed', async () => {
    const input = options()
    input.transcribe.mockRejectedValueOnce(new Error('busy'))
    await engine.start(input)
    frames(8)
    silence(210)
    await settle()
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
    silence(250)
    await settle()
    expect(input.transcribe).toHaveBeenCalledTimes(2)
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Fünf.')
    expect(input.onError).not.toHaveBeenCalled()
  })

  it('joins a continuation over a pause and never submits the early text', async () => {
    const input = options()
    input.transcribe
      .mockResolvedValueOnce('Ich suche einen Kombi und …')
      .mockResolvedValueOnce('brauche Platz für fünf.')
    await engine.start(input)
    frames(10)
    silence(800)
    await settle()
    expect(input.onPartial).toHaveBeenLastCalledWith('Ich suche einen Kombi und …')
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.conversation.onSpeechEnd).not.toHaveBeenCalled()
    frames(10)
    silence()
    await settle()
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Ich suche einen Kombi und brauche Platz für fünf.')
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('accepts a short answer ending in a comma without waiting for more words', async () => {
    questionOpen = true
    const input = options()
    input.transcribe.mockResolvedValueOnce('fünf,')
    await engine.start(input)
    utterance()
    await settle()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('fünf,')
  })

  it('collapses an exact decoder loop while preserving a correction', async () => {
    const input = options()
    const sentence = 'Bei der Ausstattung bin ich flexibel.'
    const correction = 'Nein. Nein. Nein. Nein. Doch Freitag.'
    input.transcribe.mockResolvedValueOnce((sentence + ' ').repeat(20)).mockResolvedValueOnce(correction)
    await engine.start(input)
    utterance()
    await settle()
    utterance()
    await settle()
    expect(input.onCommand.mock.calls).toEqual([[sentence], [correction]])
  })

  it('waits from the last voiced frame, even when STT is very slow', async () => {
    const input = options()
    const result = deferred()
    input.transcribe.mockReturnValueOnce(result.promise)
    await engine.start(input)
    utterance()
    await vi.advanceTimersByTimeAsync(1400)
    expect(input.onCommand).not.toHaveBeenCalled()
    result.resolve('Ich suche einen Kombi und.')
    await settle()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Ich suche einen Kombi und.')
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('does not close an unfinished clause before 1.2 seconds or wait on a new timer after decoding', async () => {
    const input = options()
    input.transcribe.mockResolvedValueOnce('Ich wollte fragen, ob …')
    await engine.start(input)
    utterance()
    await vi.advanceTimersByTimeAsync(1199)
    expect(input.onCommand).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Ich wollte fragen, ob …')
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('waits for new speech already in capture when the first final result arrives', async () => {
    const input = options()
    const pending = deferred()
    input.transcribe.mockReturnValueOnce(pending.promise).mockResolvedValueOnce('Nein, Freitag.')
    await engine.start(input)
    utterance()
    await settle()
    frames(4)
    pending.resolve('Dienstag.')
    await settle()
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.conversation.onSpeechEnd).not.toHaveBeenCalled()
    silence()
    await settle()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Dienstag. Nein, Freitag.')
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('retains the beginning of 38 voiced blocks through WAV encoding and discards interim text', async () => {
    const input = options()
    const interim = deferred()
    input.transcribe.mockReturnValueOnce(interim.promise).mockResolvedValueOnce('Nein, Freitag.')
    await engine.start(input)
    for (let i = 1; i <= 38; i++) frames(1, i / 100 + 0.1, 4096)
    silence()
    await settle()
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
    interim.resolve('Dienstag?')
    await settle()
    const wav = Buffer.from(input.transcribe.mock.calls.at(-1)![0], 'base64')
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(16000)
    for (let i = 0; i < 38; i++) {
      const sample = wav.readInt16LE(44 + Math.floor(((i + 0.5) * 4096) / 3) * 2)
      expect(sample / 32767).toBeCloseTo((i + 1) / 100 + 0.1, 3)
    }
    expect(input.onPartial).toHaveBeenCalledWith('Dienstag?')
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Nein, Freitag.')
    expect(input.conversation.onSpeechStart).toHaveBeenCalledOnce()
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledOnce()
  })

  it('accepts ten consecutive turns including corrections and short replies without a wake word', async () => {
    const input = options()
    const lines = [
      'Ich suche einen Kombi.',
      'Bis zwanzigtausend.',
      'Stopp, höchstens achtzehntausend.',
      'Fünf.',
      'Warum?',
      'Nein.',
      'Bitte nichts suchen.',
      'Ich bin mir unsicher.',
      'Bei der Ausstattung bin ich flexibel.',
      'Was suchen wir jetzt?',
    ]
    await engine.start(input)
    for (const text of lines) {
      input.transcribe.mockResolvedValueOnce(text)
      questionOpen = text === 'Fünf.' || text === 'Nein.'
      utterance()
      await settle()
    }
    await vi.advanceTimersByTimeAsync(6000)
    expect(input.onCommand.mock.calls.map(([text]) => text)).toEqual(lines)
    expect(input.conversation.onSpeechStart).toHaveBeenCalledTimes(10)
    expect(input.conversation.onSpeechEnd).toHaveBeenCalledTimes(10)
  })

  it('invalidates pending STT, disables the media track and ignores loud audio while muted', async () => {
    const input = options()
    const pending = deferred()
    input.transcribe.mockReturnValueOnce(pending.promise)
    await engine.start(input)
    utterance()
    await settle()
    engine.setMuted(true)
    expect(mic.enabled).toBe(false)
    expect(input.onPartial).toHaveBeenLastCalledWith('')
    frames(50)
    silence()
    engine.setMuted(false)
    expect(mic.enabled).toBe(true)
    pending.resolve('Privater alter Text.')
    await settle()
    expect(input.transcribe).toHaveBeenCalledOnce()
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.conversation.onSpeechEnd).not.toHaveBeenCalled()
    utterance()
    await settle()
    expect(input.onCommand).toHaveBeenCalledExactlyOnceWith('Fünf.')
  })

  it('never sends a pending turn on stop, even across a restart', async () => {
    const previous = options()
    const pending = deferred()
    previous.transcribe.mockReturnValueOnce(pending.promise)
    await engine.start(previous)
    const oldTrack = mic
    utterance()
    await settle()
    await engine.stop()
    expect(oldTrack.stop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    mic = new Microphone()
    const fresh = options()
    await engine.start(fresh)
    oldTrack.dispatchEvent(new Event('ended'))
    utterance()
    expect(fresh.transcribe).not.toHaveBeenCalled()
    pending.resolve('Alte Antwort.')
    await settle()
    expect(previous.onCommand).not.toHaveBeenCalled()
    expect(previous.conversation.onSpeechEnd).not.toHaveBeenCalled()
    expect(fresh.onCommand).toHaveBeenCalledExactlyOnceWith('Fünf.')
    expect(fresh.onError).not.toHaveBeenCalled()
  })

  it('stops cleanly on device loss and discards buffered text', async () => {
    const input = options()
    input.transcribe.mockResolvedValueOnce('Ich habe …')
    await engine.start(input)
    utterance()
    await settle()
    mic.dispatchEvent(new Event('ended'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(mic.stop).toHaveBeenCalledOnce()
    expect(Capture.current.close).toHaveBeenCalledOnce()
    expect(input.onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('Mikrofon') })
    )
    expect(input.onStateChange).toHaveBeenLastCalledWith('error')
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(engine.isRunning).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops on a saturated final queue rather than silently losing a correction', async () => {
    const input = options()
    const pending = deferred()
    input.transcribe.mockReturnValueOnce(pending.promise)
    await engine.start(input)
    utterance()
    await settle()
    utterance()
    utterance()
    utterance()
    await settle()
    pending.resolve('Nicht senden.')
    await settle()
    expect(input.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'voice_backlog' }))
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(mic.stop).toHaveBeenCalledOnce()
    expect(engine.isRunning).toBe(false)
  })

  it('does not deliver previews or commands if the caller mutes during onset', async () => {
    const input = options()
    input.conversation.onSpeechStart.mockImplementation(() => engine.setMuted(true))
    await engine.start(input)
    utterance()
    await settle()
    expect(mic.enabled).toBe(false)
    expect(input.transcribe).not.toHaveBeenCalled()
    expect(input.onCommand).not.toHaveBeenCalled()
    expect(input.conversation.onSpeechEnd).not.toHaveBeenCalled()
  })
})
