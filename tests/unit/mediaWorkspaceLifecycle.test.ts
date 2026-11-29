import { createSSRApp } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import BrowserPanel from '@/components/browser/BrowserPanel.vue'
import { browserPanel } from '@/services/browserPanel'
import {
  appendPlaygroundTab,
  clearPlaygroundMedia,
  closePlaygroundTab,
  getChatPlaygroundState,
} from '@/services/chatPlayground'
import {
  announceMediaIdentityChange,
  detachedMediaStopped,
  mediaIdentityKey,
  publishMediaStop,
} from '@/services/media/windowControls'

afterEach(() => {
  clearPlaygroundMedia()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('retains files on a fresh Playground mount and removes the live controls while collapsed', async () => {
  const context = {
    projectId: 'media-remount',
    conversationId: 'chat',
    projectName: 'Projekt',
    workspaceName: '',
    workspaceReady: false,
    mode: 'observe' as const,
    killSwitch: false,
  }
  const state = getChatPlaygroundState(context.projectId, context.conversationId)
  appendPlaygroundTab(state, { id: 'media', title: 'Medien', kind: 'media' })
  const workspace = state.mediaFiles!
  const shot = new File(['pixels'], 'Standbild.png', { type: 'image/png' })
  const [opened] = workspace.open([shot], true).added
  const revoke = vi.spyOn(URL, 'revokeObjectURL')
  const render = (options = {}) => renderToString(createSSRApp(BrowserPanel, { ...context, ...options }))
  browserPanel.expanded = true
  expect(await render()).toContain('Kamera starten')
  browserPanel.expanded = false
  expect(await render()).not.toContain('Kamera starten')
  expect(revoke).not.toHaveBeenCalled()
  browserPanel.expanded = true
  expect(await render()).toContain(shot.name)
  expect(await render({ killSwitch: true })).not.toContain('Kamera starten')
  expect(await render({ detached: true, mediaStopped: true })).not.toContain('Kamera starten')
  closePlaygroundTab(state, 'media')
  expect(revoke).toHaveBeenCalledExactlyOnceWith(opened!.url)
  expect(workspace.open([shot], true).added).toEqual([])
})
it('clears all chat media at an identity boundary and isolates late recorder callbacks', () => {
  const state = getChatPlaygroundState('media-identity', 'chat')
  appendPlaygroundTab(state, { id: 'media', title: 'Medien', kind: 'media' })
  const old = state.mediaFiles!
  clearPlaygroundMedia()
  appendPlaygroundTab(state, { id: 'media', title: 'Medien', kind: 'media' })
  expect(state.mediaFiles).not.toBe(old)
  expect(old.open([new File(['clip'], 'clip.webm')], true).added).toEqual([])
  expect(state.mediaFiles!.files.value).toEqual([])
})

it('reads the main window stop state and distinguishes successive account changes', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('window', { localStorage: { setItem: store.set.bind(store), getItem: store.get.bind(store) } })
  expect(detachedMediaStopped()).toBe(true)
  publishMediaStop(false)
  expect(detachedMediaStopped()).toBe(false)
  publishMediaStop(true)
  expect(detachedMediaStopped()).toBe(true)
  announceMediaIdentityChange()
  const original = store.get(mediaIdentityKey)
  announceMediaIdentityChange()
  expect(store.get(mediaIdentityKey)).not.toBe(original)
})
