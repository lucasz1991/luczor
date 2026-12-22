import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import DeleteProjectDialog from '@/components/projects/DeleteProjectDialog.vue'
import { DEFAULT_STATE } from '@/state/defaults'
import { mutations, state } from '@/state/store'
import { deleteLocalProject, prepareProjectDeletion } from '@/services/projectDeletion'
import { cloudProjectPrincipal } from '@/services/cloudProjectAccess'

const host = vi.hoisted(() => ({
  invoke: vi.fn(),
  native: vi.fn(),
  account: vi.fn(),
  mirror: vi.fn(),
  invalidate: vi.fn(),
  save: vi.fn(),
  graph: vi.fn(),
  clearPlan: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke, isTauri: host.native }))
vi.mock('@/services/accountPrincipal', () => ({ getVerifiedAccountSnapshot: host.account }))
vi.mock('@/services/api/luczorApi', () => ({ LuczorApi: {} }))
vi.mock('@/services/coordination/mirror', () => ({ projectMirrorRunning: host.mirror }))
vi.mock('@/services/executionGate', () => ({ invalidateExecutionScope: host.invalidate }))
vi.mock('@/services/persistence', () => ({ saveAppStateStrict: host.save }))
vi.mock('@/services/plan', () => ({ clearPlan: host.clearPlan, planState: { activePrincipalId: 'owner' } }))
vi.mock('@/services/repositoryGraph', () => ({ unbindRepository: host.graph }))

const binding = {
  projectId: 'default',
  principalId: 'owner',
  status: 'ready',
  rootPath: '/work/demo',
  displayName: 'demo',
  isGitRepository: false,
  updatedAt: 123,
  supportsDirectoryDeletion: true,
} as const
const prepare = () => prepareProjectDeletion(state.projects.find(project => project.id === 'default')!)
const idle = () => undefined

beforeEach(() => {
  vi.resetAllMocks()
  mutations.hydrate(DEFAULT_STATE)
  mutations.ensureDefaults()
  cloudProjectPrincipal.value = 'owner'
  host.native.mockReturnValue(true)
  host.account.mockResolvedValue({ principalId: 'owner' })
  host.save.mockResolvedValue(undefined)
  host.graph.mockResolvedValue(undefined)
  host.invoke.mockImplementation(async (command, { payload }) => {
    if (command === 'project_workspace_get') return binding
    if (command === 'project_workspace_unbind')
      return { removed: !payload.validateOnly, directoryValidated: true, directoryDeleted: !payload.validateOnly }
    throw new Error('Unexpected command')
  })
})

describe('project deletion dialog', () => {
  it('initially keeps the folder, displays the exact path and distinguishes cloud copies', async () => {
    const props = { loading: false, busy: false, name: 'Demo', cloud: true, error: '' }
    const render = (workspace: typeof binding | null) =>
      renderToString(createSSRApp({ render: () => h(DeleteProjectDialog, { ...props, workspace }) }))
    const html = await render(binding)
    expect(html).toContain('role="switch"')
    expect(html).not.toContain('checked')
    expect(html).toContain(binding.rootPath)
    expect(html).toContain('bleiben erhalten')
    expect(html).toContain('Cloud-Kopie')
    expect(await render(null)).toMatch(/role="switch"[^>]+disabled/)
  })
})

describe('local project removal', () => {
  it('unbinds only the requested project without passing any file deletion flags by default', async () => {
    mutations.addProject({ id: 'keep', name: 'Keep' })
    const target = await prepare()
    await deleteLocalProject(target, false, idle)
    expect(host.invoke).toHaveBeenCalledTimes(2)
    expect(host.invoke).toHaveBeenLastCalledWith('project_workspace_unbind', {
      payload: { principalId: 'owner', projectId: 'default' },
    })
    expect(host.invalidate).toHaveBeenCalledWith({ projectId: 'default' }, 'execution_workspace_changed')
    expect(host.graph).toHaveBeenCalledWith('owner', 'default', true)
    expect(host.clearPlan).toHaveBeenCalledWith('default', 'owner')
    expect(state.global.ui?.lastProjectId).toBe('keep')
    expect(state.projects.map(item => item.id)).toEqual(['keep'])
  })

  it('validates, saves, then deletes the exact reviewed directory with its binding revision', async () => {
    const target = await prepare()
    await deleteLocalProject(target, true, idle)
    for (const [index, validateOnly] of [
      [2, true],
      [3, false],
    ] as const) {
      expect(host.invoke).toHaveBeenNthCalledWith(index, 'project_workspace_unbind', {
        payload: {
          principalId: 'owner',
          projectId: 'default',
          expectedRootPath: binding.rootPath,
          expectedWorkspaceUpdatedAt: binding.updatedAt,
          deleteDirectory: true,
          validateOnly,
        },
      })
    }
    expect(host.invoke.mock.invocationCallOrder[1]).toBeLessThan(host.save.mock.invocationCallOrder[0]!)
    expect(host.invoke.mock.invocationCallOrder[2]).toBeGreaterThan(host.save.mock.invocationCallOrder[0]!)
    expect(state.projects).toMatchObject([{ kind: 'standalone-chat' }])
  })

  it('keeps the project and files untouched on validation failure, then allows deletion without files', async () => {
    const target = await prepare()
    host.invoke.mockRejectedValueOnce(new Error('Geschützter Ordner'))
    await expect(deleteLocalProject(target, true, idle)).rejects.toThrow('Geschützter Ordner')
    expect(host.save).not.toHaveBeenCalled()
    expect(state.projects).toContain(target.project)
    await deleteLocalProject(target, false, idle)
    expect(state.projects).not.toContain(target.project)
  })

  it('rolls back a failed save before any destructive native call', async () => {
    const target = await prepare()
    host.save.mockRejectedValueOnce(new Error('Disk full'))
    await expect(deleteLocalProject(target, true, idle)).rejects.toThrow('Disk full')
    expect(host.invoke).toHaveBeenCalledTimes(2)
    expect(host.invoke.mock.lastCall?.[1].payload.validateOnly).toBe(true)
    expect(state.projects).toEqual([target.project])
    expect(host.graph).not.toHaveBeenCalled()
  })

  it('restores chats on a native error instead of reporting success', async () => {
    const target = await prepare()
    const original = JSON.stringify(state)
    host.invoke.mockResolvedValueOnce({ directoryValidated: true, directoryDeleted: false })
    host.invoke.mockRejectedValueOnce(new Error('Ordner wurde geändert'))
    await expect(deleteLocalProject(target, true, idle)).rejects.toThrow('geändert')
    expect(JSON.stringify(state)).toEqual(original)
    expect(host.save).toHaveBeenCalledTimes(2)
    expect(host.clearPlan).not.toHaveBeenCalled()
  })

  it('rejects stale accounts, busy projects and in-flight folder transfers', async () => {
    const target = await prepare()
    host.account.mockResolvedValueOnce({ principalId: 'other' })
    await expect(deleteLocalProject(target, false, idle)).rejects.toThrow('Konto')
    await expect(
      deleteLocalProject(target, false, () => {
        throw new Error('busy')
      })
    ).rejects.toThrow('busy')
    host.mirror.mockReturnValueOnce(true)
    await expect(deleteLocalProject(target, false, idle)).rejects.toThrow('Ordnerabgleich')
    expect(host.save).not.toHaveBeenCalled()
    expect(host.invoke).toHaveBeenCalledOnce()
  })

  it('does not send a destructive payload for unbound, unavailable or legacy folders', async () => {
    for (const workspace of [
      null,
      { ...binding, status: 'missing' },
      { ...binding, supportsDirectoryDeletion: false },
    ]) {
      host.invoke.mockResolvedValueOnce(workspace)
      await expect(deleteLocalProject(await prepare(), true, idle)).rejects.toThrow()
    }
    expect(host.invoke).toHaveBeenCalledTimes(3)
    expect(host.save).not.toHaveBeenCalled()
  })

  it('cancels the directory operation if the account changes during persistence', async () => {
    const target = await prepare()
    const events = new EventTarget()
    vi.stubGlobal('window', events)
    try {
      host.save.mockImplementationOnce(async () => events.dispatchEvent(new Event('luczor:api-identity-changing')))
      await expect(deleteLocalProject(target, true, idle)).rejects.toThrow('Konto')
      expect(state.projects).toEqual([target.project])
      expect(host.invoke).toHaveBeenCalledTimes(2)
      expect(host.invoke.mock.lastCall?.[1].payload.validateOnly).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('deletes an unbound local project without any filesystem action', async () => {
    host.invoke.mockResolvedValueOnce(null)
    await deleteLocalProject(await prepare(), false, idle)
    expect(host.invoke).toHaveBeenCalledOnce()
    expect(host.save).toHaveBeenCalledOnce()
    expect(state.projects).toMatchObject([{ kind: 'standalone-chat' }])
  })

  it('refuses another project’s binding even when the principal matches', async () => {
    host.invoke.mockResolvedValueOnce({ ...binding, projectId: 'other' })
    await expect(prepare()).rejects.toThrow('Projektzuordnung')
    expect(host.invoke).toHaveBeenCalledOnce()
    expect(host.save).not.toHaveBeenCalled()
  })

  it('reports an index cleanup error without restoring a project whose files were removed', async () => {
    host.graph.mockRejectedValueOnce(new Error('Graph unavailable'))
    const result = await deleteLocalProject(await prepare(), true, idle)
    expect(result.indexCleanupFailed).toBe(true)
    expect(state.projects.some(item => item.id === binding.projectId)).toBe(false)
  })

  it('keeps preview state in memory', async () => {
    host.native.mockReturnValue(false)
    await deleteLocalProject(await prepare(), false, idle)
    expect(state.projects).toMatchObject([{ kind: 'standalone-chat' }])
    expect(host.invoke).not.toHaveBeenCalled()
    expect(host.save).not.toHaveBeenCalled()
  })
})
