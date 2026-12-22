import { markRaw, reactive, type Raw } from 'vue'
import { createLocalMediaFiles } from '@/components/media/mediaFiles'
import { cameraPreviewStatus, type ChatCamera } from '@/services/media/cameraPreview'

export type ChatPlaygroundTab = {
  id: string
  kind: 'files' | 'browser' | 'terminal' | 'file' | 'media'
  title: string
  path?: string
  url?: string
  content?: string
  loading?: boolean
  error?: string
}

export type ChatPlaygroundState = {
  tabs: ChatPlaygroundTab[]
  mediaFiles: Raw<ReturnType<typeof createLocalMediaFiles>> | null
  activeTabId: string
  expandedDirectories: Set<string>
  directories: Map<string, Array<{ path: string; name: string; kind: string; bytes: number }>>
}

const scopedPlaygrounds = new Map<string, ChatPlaygroundState>()

export function chatPlaygroundToolSessionId(projectId: string, conversationId: string): string {
  return `chat-playground:${JSON.stringify([projectId, conversationId])}`
}

function initialState(): ChatPlaygroundState {
  return reactive({
    mediaFiles: null,
    tabs: [
      { id: 'files', kind: 'files', title: 'Dateien' },
      { id: 'browser', kind: 'browser', title: 'Browser' },
      { id: 'terminal', kind: 'terminal', title: 'Terminal' },
    ],
    activeTabId: 'files',
    expandedDirectories: new Set<string>(),
    directories: new Map(),
  })
}

export function getChatPlaygroundState(projectId: string, conversationId: string): ChatPlaygroundState {
  const key = JSON.stringify([projectId, conversationId])
  let state = scopedPlaygrounds.get(key)
  if (!state) {
    state = initialState()
    scopedPlaygrounds.set(key, state)
  }
  return state
}

export function cameraForChat(projectId: string, conversationId: string, isVisible: () => boolean): ChatCamera {
  const key = JSON.stringify([projectId, conversationId])
  const media = () => (isVisible() ? scopedPlaygrounds.get(key)?.mediaFiles : null)
  return {
    status: () => media()?.camera.value?.status() ?? cameraPreviewStatus('closed'),
    async capture(check) {
      const workspace = media()
      const preview = workspace?.camera.value
      if (!workspace || !preview) return
      check()
      const frame = await preview.capture()
      check()
      if (!frame || media() !== workspace || workspace.camera.value !== preview) return
      if (workspace.open([frame.file], true).added.length) return frame
    },
  }
}

export function appendPlaygroundTab(state: ChatPlaygroundState, tab: ChatPlaygroundTab): void {
  if (tab.kind === 'media') state.mediaFiles ??= markRaw(createLocalMediaFiles())
  const existing = state.tabs.find(item => item.id === tab.id)
  if (existing) {
    Object.assign(existing, tab)
  } else {
    state.tabs.push(tab)
  }
  state.activeTabId = tab.id
}

export function setPlaygroundDirectory(
  state: ChatPlaygroundState,
  path: string,
  entries: Array<{ path: string; name: string; kind: string; bytes: number }>
): void {
  state.directories.set(path, entries)
}

export function closePlaygroundTab(state: ChatPlaygroundState, tabId: string): void {
  if (tabId === 'files') return
  const index = state.tabs.findIndex(tab => tab.id === tabId)
  if (index < 0) return
  if (state.tabs.at(index)?.kind === 'media') {
    state.mediaFiles?.dispose()
    state.mediaFiles = null
  }
  state.tabs.splice(index, 1)
  if (state.activeTabId === tabId) state.activeTabId = state.tabs[Math.max(0, index - 1)]?.id ?? 'files'
}

export function clearProjectPlaygrounds(projectId: string, conversationIds: string[]): void {
  for (const conversationId of conversationIds) {
    const key = JSON.stringify([projectId, conversationId])
    scopedPlaygrounds.get(key)?.mediaFiles?.dispose()
    scopedPlaygrounds.delete(key)
  }
}

export function clearPlaygroundMedia(): void {
  for (const state of scopedPlaygrounds.values()) {
    const tab = state.tabs.find(item => item.kind === 'media')
    if (tab) closePlaygroundTab(state, tab.id)
  }
}
