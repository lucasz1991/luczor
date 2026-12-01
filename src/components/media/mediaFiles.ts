import { computed, ref, shallowRef } from 'vue'
import { isSupportedChatImage } from '@/services/imageSource'
import type { CameraPreview } from '@/services/media/cameraPreview'

export type LocalMediaKind = 'image' | 'audio' | 'video'
export type LocalMediaItem = {
  id: string
  kind: LocalMediaKind
  name: string
  bytes: number
  url: string
  captured: boolean
}

const extensions: Record<LocalMediaKind, string[]> = {
  image: [
    'apng',
    'avif',
    'bmp',
    'gif',
    'heic',
    'heif',
    'ico',
    'jfif',
    'jpeg',
    'jpg',
    'png',
    'svg',
    'tif',
    'tiff',
    'webp',
  ],
  audio: ['aac', 'aif', 'aiff', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'weba', 'wma'],
  video: ['avi', 'm4v', 'mkv', 'mov', 'mp4', 'mpeg', 'mpg', 'ogv', 'webm', 'wmv'],
}

export function classifyLocalMedia(file: File): LocalMediaKind | undefined {
  const mime = file.type.split(';', 1)[0]!.toLowerCase()
  const family = mime.split('/', 1)[0]
  if (family === 'image' || family === 'video' || family === 'audio') return family
  if (mime && mime !== 'application/octet-stream' && mime !== 'application/ogg') return undefined
  const ext = file.name.match(/\.([^.]+)$/u)?.[1]?.toLowerCase()
  if (!ext) return undefined
  for (const [kind, formats] of Object.entries(extensions)) {
    if (formats.includes(ext)) return kind as LocalMediaKind
  }
}

/** Blob URLs live in this window until the user closes their media workspace. */
export function createLocalMediaFiles(urls: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> = URL) {
  const files = shallowRef<LocalMediaItem[]>([])
  const imageFiles = new Map<string, File>()
  const chatImage = shallowRef<File | null>(null)
  const camera = shallowRef<CameraPreview | null>(null)
  const selected = ref('live')
  const current = computed(() => files.value.find(item => item.id === selected.value))
  let nextId = 0
  let disposed = false

  function open(batch: Iterable<File>, captured = false) {
    const added: LocalMediaItem[] = []
    const rejected: string[] = []
    for (const file of batch) {
      const kind = disposed ? undefined : classifyLocalMedia(file)
      if (!kind) {
        rejected.push(file.name)
        continue
      }
      try {
        const id = 'local-' + ++nextId
        added.push({
          id,
          url: urls.createObjectURL(file),
          name: file.name,
          kind,
          bytes: file.size,
          captured,
        })
        if (kind === 'image' && isSupportedChatImage(file)) imageFiles.set(id, file)
      } catch {
        rejected.push(file.name)
      }
    }
    files.value = [...files.value, ...added]
    if (added[0] && !captured) selected.value = added[0].id
    return { added, rejected }
  }

  function close(id: string) {
    const index = files.value.findIndex(file => file.id === id)
    if (index < 0) return
    if (chatImage.value === imageFiles.get(id)) chatImage.value = null
    imageFiles.delete(id)
    urls.revokeObjectURL(files.value.at(index)!.url)
    files.value = files.value.filter(item => item.id !== id)
    if (selected.value === id) selected.value = files.value.at(index)?.id ?? files.value.at(-1)?.id ?? 'live'
  }

  function dispose() {
    disposed = true
    camera.value = null
    chatImage.value = null
    imageFiles.clear()
    for (const file of files.value) urls.revokeObjectURL(file.url)
    files.value = []
    selected.value = 'live'
  }
  function imageForChat(id: string): File | undefined {
    return imageFiles.get(id)
  }

  return { files, selected, current, camera, open, close, dispose, chatImage, imageForChat }
}
