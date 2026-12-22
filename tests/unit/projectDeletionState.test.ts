import { watchSyncEffect } from 'vue'
import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_STATE } from '@/state/defaults'
import { mutations, state } from '@/state/store'
import type { AppState } from '@/state/types'

const snapshot = (): AppState => JSON.parse(JSON.stringify(state))

function populate(projectId: string) {
  const first = mutations.getActiveConversationId(projectId)
  mutations.addMessage(mutations.makeMsg('user', 'Verlauf', projectId, first))
  const chat = mutations.createConversation(projectId, 'Planung')
  chat.draft = 'Entwurf'
  mutations.deleteConversation(projectId, first)
  mutations.addHiddenToolMessage(projectId, { ok: true }, { conversationId: chat.id })
  mutations.queueToolCall(projectId, {
    id: 'tool-' + projectId,
    conversationId: chat.id,
    name: 'project.set_summary',
    requiresApproval: true,
    status: 'proposed',
    args: {},
  })
  state.todos.push({ projectId })
  state.todoSteps.push({ projectId })
  state.projectMemories.push({ projectId })
  state.global.memories.push({ ...state.global.memories[0]!, id: 'memory-' + projectId, projectId })
  state.summaries.push({ id: 'summary-' + projectId, projectId, text: 'Zusammenfassung', createdAt: 1 })
  state.toolArtifacts ??= []
  state.toolArtifacts.push({
    id: 'artifact-' + projectId,
    label: 'Ergebnis',
    projectId,
    sourceSessionIds: [],
    createdAt: 1,
    retention: 'project',
  })
}

describe('local project deletion', () => {
  beforeEach(() => {
    mutations.hydrate(DEFAULT_STATE)
    mutations.ensureDefaults()
    populate('default')
  })

  it('removes all scoped records including archived chats, hidden messages and tool results across a reload', () => {
    const original = snapshot()
    mutations.addProject({ id: 'remove', name: 'Entfernen' })
    populate('remove')
    mutations.deleteProject('remove', 'default')
    expect(mutations.getActiveConversationId('remove')).toBe('')
    expect(mutations.getProjectMessages('remove', { includeHidden: true })).toEqual([])
    expect(snapshot()).toEqual(original)
    mutations.hydrate(snapshot())
    mutations.ensureDefaults()
    expect(snapshot()).toEqual(original)
  })

  it('leaves the active conversation untouched when deleting an inactive project', () => {
    const original = snapshot()
    mutations.addProject({ id: 'inactive', name: 'Inaktiv' }, false)
    mutations.deleteProject('inactive', 'default')
    expect(snapshot()).toEqual(original)
  })

  it('opens one independent standalone chat after deleting the last accessible project, including default', () => {
    mutations.addProject({ id: 'hidden', name: 'Anderes Konto' }, false)
    const hidden = state.projects.find(project => project.id === 'hidden')!
    hidden.cloud = {
      principalId: 'other',
      projectId: 2,
      externalId: 'other-id',
      revision: 1,
      fingerprint: 'other',
      syncedAt: 1,
    }
    mutations.deleteProject('default')
    mutations.hydrate(snapshot())
    mutations.ensureDefaults()
    const selected = state.global.ui!.lastProjectId!
    expect(state.projects).toHaveLength(2)
    expect(state.projects.find(project => project.id === selected)).toMatchObject({ kind: 'standalone-chat' })
    expect(state.projects.find(project => project.id === 'hidden')).toEqual(hidden)
    expect(state.projects.some(project => project.id === 'default')).toBe(false)
    expect(state.conversations?.filter(chat => chat.projectId === selected)).toMatchObject([{ title: 'Neuer Chat' }])
    expect(mutations.getProjectMessages(selected).some(message => message.role === 'user')).toBe(false)
  })

  it('restores a failed deletion once, preserving new messages and selection in other projects', () => {
    mutations.addProject({ id: 'second', name: 'Zwei' }, false)
    mutations.addProject({ id: 'third', name: 'Drei' }, false)
    const original = snapshot()
    const undo = mutations.deleteProject('default', 'second')
    mutations.setActiveProject('third')
    const message = mutations.makeMsg('assistant', 'Spätere Antwort', 'third')
    mutations.addMessage(message)
    undo()
    undo()
    expect(state.global.ui?.lastProjectId).toBe('third')
    expect(state.messages).toEqual([...original.messages, message])
    expect(state.conversations).toEqual(original.conversations)
    expect(state.pending).toEqual(original.pending)
    expect(state.projects.map(project => project.id)).toEqual(original.projects.map(project => project.id))
  })

  it('undoes a generated fallback without recreating the deleted project from a synchronous watcher', () => {
    const original = snapshot()
    const stop = watchSyncEffect(() => {
      mutations.getActiveConversationId(state.global.ui!.lastProjectId!)
    })
    try {
      const undo = mutations.deleteProject('default')
      expect(state.projects.map(project => project.kind)).toEqual(['standalone-chat'])
      undo()
      expect(snapshot()).toEqual(original)
    } finally {
      stop()
    }
  })

  it('rejects invalid targets and fallbacks before changing any state', () => {
    mutations.addProject({ id: 'chat', name: 'Chat', kind: 'standalone-chat' }, false)
    mutations.addProject({ id: 'archived', name: 'Archiv' }, false)
    state.projects.find(project => project.id === 'archived')!.archivedAt = 1
    const original = snapshot()
    for (const id of ['absent', 'archived', '__proto__', 'chat']) expect(() => mutations.deleteProject(id)).toThrow()
    for (const id of ['absent', 'archived', 'constructor', 'default'])
      expect(() => mutations.deleteProject('default', id)).toThrow()
    expect(snapshot()).toEqual(original)
  })
})
