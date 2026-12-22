// Shorten only the leading pause on the first clip. Do not seek through
// compressed audio or guess offsets in WAV files with extra chunks.
export async function trimSpeechLead(clip: Blob): Promise<Blob> {
  const header = 44
  if (clip.size <= header || clip.size % 2 !== 0) return clip
  const head = await clip.slice(0, header).arrayBuffer()
  const wav = new DataView(head)
  const rate = wav.getUint32(24, true)
  if (
    wav.getUint32(0) !== 0x52494646 || // RIFF
    wav.getUint32(4, true) !== clip.size - 8 ||
    wav.getUint32(8) !== 0x57415645 || // WAVE
    wav.getUint32(12) !== 0x666d7420 || // fmt
    wav.getUint32(16, true) !== 16 ||
    wav.getUint16(20, true) !== 1 || // PCM
    wav.getUint16(22, true) !== 1 || // mono
    rate < 8000 ||
    rate > 48000 ||
    wav.getUint32(28, true) !== rate * 2 ||
    wav.getUint16(32, true) !== 2 ||
    wav.getUint16(34, true) !== 16 ||
    wav.getUint32(36) !== 0x64617461 || // data
    wav.getUint32(40, true) !== clip.size - header
  )
    return clip

  // Keep 60 ms before even a quiet onset (peak near -54 dBFS).
  // If no onset is found in the first 600 ms, leave the file alone.
  const pcm = new DataView(await clip.slice(header, header + Math.floor(rate * 0.6) * 2).arrayBuffer())
  const reserve = Math.ceil(rate * 0.06) * 2
  for (let i = 0; i < pcm.byteLength; i += 2) {
    if (Math.abs(pcm.getInt16(i, true)) < 64) continue
    const skip = i - reserve
    if (skip <= 0) return clip
    wav.setUint32(4, clip.size - skip - 8, true)
    wav.setUint32(40, clip.size - skip - header, true)
    return new Blob([head, clip.slice(header + skip)], { type: clip.type })
  }
  return clip
}
