import { reactive } from 'vue'
import { appendPlaygroundTab, getChatPlaygroundState } from '@/services/chatPlayground'

/** Local presentation only. Page contents and URLs are never persisted. */
export const browserPanel = reactive({
  expanded: false,
  projectId: '',
  conversationId: '',
  viewMode: 'mini' as 'mini' | 'window',
  detached: false,
  detachedSessionId: '',
  error: '',
})

export function revealBrowserPanel(projectId: string, conversationId = ''): void {
  browserPanel.projectId = projectId
  browserPanel.conversationId = conversationId
  const playground = getChatPlaygroundState(projectId, conversationId)
  const browserTab = playground.tabs.find(tab => tab.kind === 'browser')
  if (browserTab) playground.activeTabId = browserTab.id
  browserPanel.expanded = true
}

export function revealCameraPanel(projectId: string, conversationId: string): void {
  const playground = getChatPlaygroundState(projectId, conversationId)
  appendPlaygroundTab(playground, { id: 'media', kind: 'media', title: 'Medien' })
  if (playground.mediaFiles) playground.mediaFiles.selected.value = 'live'
  browserPanel.projectId = projectId
  browserPanel.conversationId = conversationId
  browserPanel.expanded = true
}

export { browserFailure } from './browserFailure'
