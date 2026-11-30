import { describe, expect, it, vi } from 'vitest'
import { captureSupported, deviceInputOptions, deviceStartLabel, useDeviceInput } from './deviceInput'

function fixture(kind: 'audio' | 'video') {
  const track = Object.assign(new EventTarget(), { kind, readyState: 'live', muted: false, stop: vi.fn() })
  const stream = { getTracks: () => [track] } as unknown as MediaStream
  return { stream, track }
}

describe('local device input ownership', () => {
  it('labels pending access without claiming a prompt or a live image', () => {
    expect(deviceStartLabel('video')).toBe('Kamera wird angefragt…')
    expect(deviceStartLabel('video', 'prompt')).toBe(deviceStartLabel('video'))
    expect(deviceStartLabel('video', 'granted')).toBe('Kamera wird gestartet · Freigabe gespeichert')
    expect(deviceStartLabel('audio', 'denied')).toContain('Zugriff im Profil gesperrt')
  })
  it('distinguishes duplicate camera and microphone names without changing source IDs', () => {
    const devices = [
      { deviceId: 'a', label: 'USB', kind: 'videoinput' },
      { deviceId: 'b', label: 'USB', kind: 'videoinput' },
      { deviceId: 'c', label: 'USB (1)', kind: 'videoinput' },
      { deviceId: '', label: '', kind: 'videoinput' },
      { deviceId: 'd', label: '', kind: 'videoinput' },
      { deviceId: 'e', label: 'USB', kind: 'audioinput' },
      { deviceId: 'f', label: 'USB', kind: 'audioinput' },
    ] as const
    expect(deviceInputOptions(devices, 'videoinput')).toEqual([
      { deviceId: 'a', label: 'USB (2)' },
      { deviceId: 'b', label: 'USB (3)' },
      { deviceId: 'c', label: 'USB (1)' },
      { deviceId: 'd', label: 'Kamera 4' },
    ])
    expect(deviceInputOptions(devices, 'audioinput')).toEqual([
      { deviceId: 'e', label: 'USB (1)' },
      { deviceId: 'f', label: 'USB (2)' },
    ])
  })
  it('withholds native macOS capture in packaged and development builds while allowing supported hosts', () => {
    expect(captureSupported(true, 'macos', '')).toBe(false)
    expect(captureSupported(true, undefined, 'MacIntel')).toBe(false)
    expect(captureSupported(true, 'windows', 'Win32')).toBe(true)
    expect(captureSupported(true, undefined, 'Linux x86_64')).toBe(true)
    expect(captureSupported(false, undefined, 'MacIntel')).toBe(true)
  })
  it('requests only the selected camera and leaves an independently opened microphone active', async () => {
    const video = fixture('video')
    const audio = fixture('audio')
    const getUserMedia = vi.fn().mockResolvedValueOnce(audio.stream).mockResolvedValueOnce(video.stream)
    const devices = () => ({ getUserMedia }) as unknown as MediaDevices
    const camera = useDeviceInput('video', devices)
    const mic = useDeviceInput('audio', devices)
    expect(getUserMedia).not.toHaveBeenCalled()
    await mic.start()
    camera.selected.value = 'test-device'
    await camera.start()
    expect(getUserMedia).toHaveBeenCalledWith({ audio: {}, video: false })
    expect(getUserMedia).toHaveBeenCalledWith({
      video: expect.objectContaining({ deviceId: { exact: 'test-device' } }),
      audio: false,
    })
    camera.stop()
    expect(video.track.stop).toHaveBeenCalledOnce()
    expect(audio.track.stop).not.toHaveBeenCalled()
    expect(mic.stream.value).toBe(audio.stream)
    mic.stop()
  })

  it('releases a late permission grant after closure and preserves the newer selection', async () => {
    const old = fixture('video')
    const fresh = fixture('video')
    let grant!: (stream: MediaStream) => void
    const getUserMedia = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            grant = resolve
          })
      )
      .mockResolvedValueOnce(fresh.stream)
    const input = useDeviceInput('video', () => ({ getUserMedia }) as unknown as MediaDevices)
    const pending = input.start()
    input.stop()
    await input.start()
    grant(old.stream)
    await pending
    expect(old.track.stop).toHaveBeenCalledOnce()
    expect(input.stream.value).toBe(fresh.stream)
    expect(fresh.track.stop).not.toHaveBeenCalled()
    input.stop()
  })

  it('shows mute, revoked source and denied access without silently reopening the device', async () => {
    const audio = fixture('audio')
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(audio.stream)
      .mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    const input = useDeviceInput('audio', () => ({ getUserMedia }) as unknown as MediaDevices)
    await input.start()
    audio.track.muted = true
    audio.track.dispatchEvent(new Event('mute'))
    expect(input.muted.value).toBe(true)
    audio.track.dispatchEvent(new Event('ended'))
    expect(input.stream.value).toBeNull()
    expect(input.error.value).toContain('beendet')
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    await input.start()
    expect(input.pending.value).toBe(false)
    expect(input.error.value).toContain('Mikrofon-Freigabe')
  })
})
