import { describe, expect, it } from 'vitest'
import { trimSpeechLead } from '@/services/voice/speechLead'
import { encodeWavPCM16 } from '@/services/voice/wav'

const wave = (rate: number, startMs: number) => {
  const pcm = new Float32Array(rate)
  pcm[Math.round((rate * startMs) / 1000)] = -0.003 // preserve even a very soft onset
  pcm.fill(0.35, Math.round((rate * (startMs + 40)) / 1000))
  return encodeWavPCM16([pcm], rate, rate)
}

describe('first spoken reply', () => {
  it.each([16000, 22050, 48000])('keeps quiet consonants and 60 ms of lead at %i Hz', async rate => {
    const input = wave(rate, 300)
    const clip = new Blob([new Uint8Array(input)], { type: 'audio/wav' })
    const output = await trimSpeechLead(clip)
    const skip = (Math.round(rate * 0.3) - Math.ceil(rate * 0.06)) * 2
    const bytes = new Uint8Array(await output.arrayBuffer())
    const header = new DataView(bytes.buffer)
    expect(output.type).toBe(clip.type)
    expect(output.size).toBe(clip.size - skip)
    expect(header.getUint32(4, true)).toBe(output.size - 8)
    expect(header.getUint32(40, true)).toBe(output.size - 44)
    expect(bytes.slice(44)).toEqual(input.slice(44 + skip))
  })

  it.each([0, 40, 60, 650])('does not cut when the onset is at %i ms', async start => {
    const input = new Blob([new Uint8Array(wave(16000, start))])
    expect(await trimSpeechLead(input)).toBe(input)
  })

  it.each([4, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40])(
    'keeps unfamiliar WAV headers unchanged (field %i)',
    async offset => {
      const bytes = new Uint8Array(wave(16000, 300))
      new DataView(bytes.buffer).setUint8(offset, 255)
      const clip = new Blob([bytes])
      expect(await trimSpeechLead(clip)).toBe(clip)
    }
  )

  it('leaves silent and short responses unchanged', async () => {
    for (const input of [
      new Blob([new Uint8Array(encodeWavPCM16([new Float32Array(32000)], 16000))]),
      new Blob(['RIFF0000WAVE']),
    ]) {
      expect(await trimSpeechLead(input)).toBe(input)
    }
  })
})
