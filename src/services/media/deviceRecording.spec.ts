import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordDevices, RECORDING_MINUTES } from './deviceRecording'

class Recorder {
  static current: Recorder
  static isTypeSupported = (type: string) => type.startsWith('audio/mp4') || type.startsWith('video/webm')
  mimeType: string
  state = 'inactive'
  ondataavailable: ((e: { data: Blob }) => void) | null = null
  onstop: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(_stream: unknown, options?: { mimeType: string }) {
    Recorder.current = this
    this.mimeType = options?.mimeType || ''
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
  }
  chunk(size = 3) {
    this.ondataavailable?.({ data: size === 3 ? new Blob(['abc'], { type: this.mimeType }) : ({ size } as Blob) })
  }
}
class Stream {
  constructor(readonly tracks: unknown[]) {}
}
const audio = { readyState: 'live', kind: 'audio', stop: vi.fn() } as unknown as MediaStreamTrack
const video = { readyState: 'live', kind: 'video', stop: vi.fn() } as unknown as MediaStreamTrack

describe('local media recorder', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('MediaRecorder', Recorder)
    vi.stubGlobal('MediaStream', Stream)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  it.each([
    { tracks: [audio], extension: 'm4a', type: 'audio/mp4' },
    { tracks: [video, audio], extension: 'webm', type: 'video/webm' },
  ])('finalizes actual $type into one file after final data is delivered', async ({ tracks, extension, type }) => {
    const saved = vi.fn()
    const failed = vi.fn()
    const session = recordDevices(tracks, saved, failed)
    const recorder = Recorder.current
    recorder.chunk()
    session.finish()
    expect(saved).not.toHaveBeenCalled()
    recorder.chunk()
    recorder.onstop?.()
    recorder.onstop?.()
    expect(saved).toHaveBeenCalledOnce()
    const file = saved.mock.calls[0]![0] as File
    expect(file.name.endsWith('.' + extension)).toBe(true)
    expect(file.type.startsWith(type)).toBe(true)
    expect(await file.text()).toBe('abcabc')
    expect(failed).not.toHaveBeenCalled()
    expect(audio.stop).not.toHaveBeenCalled()
  })
  it('discards queued final chunks after unmount, including when finish was already requested', () => {
    const saved = vi.fn()
    const session = recordDevices([audio], saved, vi.fn())
    session.finish()
    session.discard()
    Recorder.current.chunk()
    Recorder.current.onstop?.()
    expect(saved).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
  it('automatically finalizes a time-limited clip and rejects an oversized blob', () => {
    const saved = vi.fn()
    const failed = vi.fn()
    recordDevices([audio], saved, failed)
    Recorder.current.chunk()
    vi.advanceTimersByTime(RECORDING_MINUTES * 60_000)
    expect(Recorder.current.state).toBe('inactive')
    Recorder.current.onstop?.()
    expect(saved).toHaveBeenCalledOnce()
    recordDevices([audio], saved, failed)
    Recorder.current.chunk(65 * 1024 * 1024)
    Recorder.current.onstop?.()
    expect(failed).toHaveBeenCalledWith(expect.stringContaining('64 MiB'))
    expect(saved).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
