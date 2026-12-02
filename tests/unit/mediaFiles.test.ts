import { describe, expect, it, vi } from 'vitest'
import { classifyLocalMedia, createLocalMediaFiles } from '@/components/media/mediaFiles'
import {
  appendPlaygroundTab,
  cameraForChat,
  closePlaygroundTab,
  getChatPlaygroundState,
} from '@/services/chatPlayground'

const file = (name: string, type: string) => new File(['test'], name, { type })

describe('local media workspace files', () => {
  it('uses the picker MIME or a known extension when the platform omits the type', () => {
    expect(classifyLocalMedia(file('ohne Endung', 'audio/webm; codecs=opus'))).toBe('audio')
    expect(classifyLocalMedia(file('Grüße 👋.JPG', ''))).toBe('image')
    expect(classifyLocalMedia(file('Film.MKV', 'application/octet-stream'))).toBe('video')
    expect(classifyLocalMedia(file('untergeschoben.jpg', 'text/html'))).toBeUndefined()
  })

  it('leases each selected file independently and releases every URL exactly once', () => {
    const urls = { createObjectURL: vi.fn(() => 'blob:' + ++serial), revokeObjectURL: vi.fn() }
    let serial = 0
    const workspace = createLocalMediaFiles(urls)
    const opened = workspace.open([
      file('Film', 'video/webm'),
      file('nicht lesbar.txt', 'text/plain'),
      file('Film', 'audio/wav'),
    ])
    expect(opened.rejected).toEqual(['nicht lesbar.txt'])
    expect(workspace.current.value).toEqual(opened.added[0])
    expect(urls.createObjectURL).toHaveBeenCalledTimes(2)
    workspace.close(opened.added[0]!.id)
    expect(workspace.current.value).toEqual(opened.added[1])
    workspace.close(opened.added[0]!.id)
    workspace.dispose()
    workspace.dispose()
    expect(workspace.selected.value).toBe('live')
    expect(urls.revokeObjectURL.mock.calls).toEqual([['blob:1'], ['blob:2']])
  })

  it('opens a standbild or recording without interrupting the selected live device', () => {
    const workspace = createLocalMediaFiles({ createObjectURL: () => 'blob:shot', revokeObjectURL: vi.fn() })
    expect(workspace.open([file('Standbild.png', 'image/png')], true).added[0]).toMatchObject({ captured: true })
    expect(workspace.selected.value).toBe('live')
  })

  it('keeps only selected PNG or JPEG files eligible for a chat submission and clears closed files', () => {
    const workspace = createLocalMediaFiles({ createObjectURL: () => 'blob:fixture', revokeObjectURL: vi.fn() })
    const jpeg = file('Foto.JPG', 'application/octet-stream')
    const { added } = workspace.open([jpeg, file('Foto.png', 'image/png'), file('Vorschau.svg', 'image/svg+xml')])
    const [photo, png, svg] = added
    expect(workspace.imageForChat(photo!.id)).toBe(jpeg)
    expect(workspace.imageForChat(png!.id)?.type).toBe('image/png')
    expect(workspace.imageForChat(svg!.id)).toBeUndefined()
    expect(workspace.chatImage.value).toBeNull()
    workspace.chatImage.value = workspace.imageForChat(photo!.id)!
    workspace.close(photo!.id)
    expect(workspace.chatImage.value).toBeNull()
    expect(workspace.imageForChat(photo!.id)).toBeUndefined()
  })

  it('preserves the successful portion of a multi-file selection on URL creation failure', () => {
    const workspace = createLocalMediaFiles({
      createObjectURL: vi
        .fn()
        .mockReturnValueOnce('blob:ok')
        .mockImplementationOnce(() => {
          throw Error('failed')
        }),
      revokeObjectURL: vi.fn(),
    })
    const result = workspace.open([file('gut.png', 'image/png'), file('defekt.png', 'image/png')])
    expect(result.rejected).toEqual(['defekt.png'])
    expect(workspace.current.value?.name).toBe('gut.png')
  })

  it('only adds a camera frame to its own live media workspace', async () => {
    const workspace = getChatPlaygroundState('test-camera-project', 'own')
    appendPlaygroundTab(workspace, { id: 'media', kind: 'media', title: 'Medien' })
    const still = { file: file('Standbild.png', 'image/png'), width: 4, height: 3 }
    const capture = vi.fn(async () => still)
    workspace.mediaFiles!.camera.value = {
      status: () => ({ state: 'live', permission: 'granted', availableInputs: 1, device: 'Andock Kamera' }),
      capture,
    }

    const other = cameraForChat('test-camera-project', 'other', () => true)
    expect(other.status().state).toBe('closed')
    expect(await other.capture(() => {})).toBeUndefined()
    expect(capture).not.toHaveBeenCalled()

    let visible = true
    const own = cameraForChat('test-camera-project', 'own', () => visible)
    expect(own.status().device).toBe('Andock Kamera')
    expect(await own.capture(() => {})).toBe(still)
    expect(workspace.mediaFiles!.files.value).toHaveLength(1)
    capture.mockImplementationOnce(async () => {
      visible = false
      return still
    })
    expect(await own.capture(() => {})).toBeUndefined()
    expect(workspace.mediaFiles!.files.value).toHaveLength(1)
    closePlaygroundTab(workspace, 'media')
  })
})
