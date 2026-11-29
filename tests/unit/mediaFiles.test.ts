import { describe, expect, it, vi } from 'vitest'
import { classifyLocalMedia, createLocalMediaFiles } from '@/components/media/mediaFiles'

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
})
