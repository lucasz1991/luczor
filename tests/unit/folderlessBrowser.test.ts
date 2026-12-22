import { beforeEach, describe, expect, it, vi } from 'vitest'

const native = vi.hoisted(() => ({ invoke: vi.fn() }))
const mocks = vi.hoisted(() => ({
  principal: vi.fn(),
  workspace: vi.fn(),
  requireWorkspace: vi.fn(),
  access: vi.fn(),
  projects: [] as { id: string; archivedAt?: number }[],
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/path', () => ({
  appLocalDataDir: async () => 'C:/AppData/Luczor',
  join: async (...parts: string[]) => parts.join('/'),
}))
vi.mock('@/services/workflows/access', () => ({ captureWorkflowAccess: mocks.access }))
vi.mock('@/services/projectWorkspace', () => ({
  resolveWorkspacePrincipalId: mocks.principal,
  getProjectWorkspace: mocks.workspace,
  requireProjectWorkspace: mocks.requireWorkspace,
}))
vi.mock('@/state/store', () => ({ state: { projects: mocks.projects } }))

import { browserFailureOutcome } from '@/services/browserFailure'
import { executionGate, invalidateExecutionScope, updateExecutionControls } from '@/services/executionGate'
import { browserTools } from '@/services/tools/browser'
import { ToolPreflightError } from '@/services/tools/preflight'
import {
  clearToolSessions,
  closeToolSession,
  getToolSession,
  listToolSessions,
  retainToolSessionRun,
} from '@/services/tools/toolSessionCoordinator'
import type { ToolContext } from '@/services/tools/types'

const runId = '26fa96f7-6595-4db4-b4b0-68a170179c82'
const otherRunId = '0b7c5b0e-58d1-4a52-9d0e-6d2f4a7f1c11'
const chatContext = (id: string | undefined = runId, conversationId = 'chat'): ToolContext => ({
  projectId: 'chat-space',
  toolSessionId: id ?? `panel:${conversationId}`,
  execution: executionGate.capture(
    undefined,
    { projectId: 'chat-space', conversationId, ...(id ? { runId: id } : {}) },
    'act'
  ),
})
const browser = (name: string, args: Record<string, unknown>, ctx: ToolContext) =>
  browserTools.find(tool => tool.name === name)!.execute(args, ctx)
const calls = (command: string) =>
  native.invoke.mock.calls.filter(([name]) => name === command).map(([, input]) => input.payload)
const settled = () => new Promise(resolve => setTimeout(resolve, 0))

beforeEach(async () => {
  updateExecutionControls({ mode: 'act', killSwitch: false, scope: 'chat-space' })
  clearToolSessions()
  await settled()
  vi.clearAllMocks()
  mocks.projects.splice(0, mocks.projects.length, { id: 'chat-space' })
  mocks.principal.mockResolvedValue('device:v1:local')
  mocks.workspace.mockResolvedValue(null)
  mocks.requireWorkspace.mockRejectedValue(new Error('Diesem Projekt ist kein lokaler Ordner zugeordnet.'))
  mocks.access.mockRejectedValue(new Error('Für Workflows ist eine verifizierte Serververbindung erforderlich.'))
  native.invoke.mockImplementation(async (command: string, input) => {
    const payload = input?.payload
    const rootPath = `${payload?.centralRoot}/chat-${payload?.runId}`
    if (command === 'research_preview') return { rootPath }
    if (command === 'research_prepare')
      return {
        rootPath,
        workflowScope: {
          principalId: payload.principalId,
          projectId: payload.projectId,
          expectedRootPath: rootPath,
          expectedWorkspaceUpdatedAt: 1,
          runId: payload.runId,
          researchId: payload.runId,
        },
      }
    if (command === 'wf_browser_action')
      return {
        ok: true,
        sessionId: 'native-session',
        tabId: 'luczor-browser',
        url: payload.url ?? 'https://example.com/',
        data: payload.action === 'scan' ? { version: 1, elements: [], offset: 0, nextOffset: null } : {},
      }
    return true
  })
})

describe('browser without a project folder', () => {
  it('opens a page in a chat without folder and without server account', async () => {
    const ctx = chatContext()
    await expect(browser('browser_open', { url: 'https://example.com/' }, ctx)).resolves.toMatchObject({ ok: true })

    expect(mocks.access).not.toHaveBeenCalled()
    expect(calls('research_prepare')).toEqual([
      expect.objectContaining({
        principalId: 'device:v1:local',
        projectId: 'chat-space',
        chatId: 'chat',
        runId,
        target: 'central',
        centralRoot: 'C:/AppData/Luczor/chat-browser',
        expectedRootPath: `C:/AppData/Luczor/chat-browser/chat-${runId}`,
      }),
    ])
    const [open] = calls('wf_browser_action')
    expect(open).toMatchObject({
      action: 'open',
      scope: { runId, researchId: runId },
      // Native admission compares the exact permit of the grant.
      execution: { workflowExecutionId: runId, scope: { conversationId: 'chat', runId } },
    })
  })

  it('keeps using the bound folder when one is ready, without creating a grant', async () => {
    mocks.workspace.mockResolvedValue({ status: 'ready', rootPath: 'E:/workspace', updatedAt: 10 })
    await browser('browser_open', { project_path: 'dist/index.html' }, chatContext())
    expect(calls('research_prepare')).toEqual([])
    const [open] = calls('wf_browser_action')
    expect(open.scope).toEqual({
      principalId: 'device:v1:local',
      projectId: 'chat-space',
      expectedRootPath: 'E:/workspace',
      expectedWorkspaceUpdatedAt: 10,
      runId,
    })
    expect(open.url).toBe('file:///E:/workspace/dist/index.html')
  })

  it('refuses project_path without a folder before any page is opened and frees the browser', async () => {
    const error = await browser('browser_open', { project_path: 'index.html' }, chatContext()).catch(cause => cause)
    expect(error).toBeInstanceOf(ToolPreflightError)
    expect(error).toMatchObject({ code: 'workspace_not_bound', message: expect.stringContaining('url') })
    expect(calls('wf_browser_action')).toEqual([])
    expect(listToolSessions()).toEqual([])
  })

  it('reuses one grant for the whole run and releases it with the run', async () => {
    const ctx = chatContext()
    const finish = retainToolSessionRun(ctx)
    for (let index = 0; index < 2; index++) {
      await browser('browser_open', { url: 'https://example.com/' }, ctx)
      await closeToolSession(listToolSessions()[0]!.id)
    }
    expect(calls('research_prepare')).toHaveLength(1)
    expect(calls('research_release')).toEqual([])
    finish()
    expect(calls('research_release')).toEqual([expect.objectContaining({ runId })])
  })

  it('keeps the grant while the last page of a finished run is still open', async () => {
    const ctx = chatContext()
    const finish = retainToolSessionRun(ctx)
    await browser('browser_open', { url: 'https://example.com/' }, ctx)
    finish()
    expect(calls('research_release')).toEqual([])
    // The next chat takes over the browser and thereby ends the retained page.
    await browser('browser_open', { url: 'https://example.org/' }, chatContext(otherRunId, 'other-chat'))
    expect(calls('wf_browser_cleanup')).toHaveLength(1)
    expect(calls('research_release')).toEqual([expect.objectContaining({ runId })])
    expect(listToolSessions()).toEqual([expect.objectContaining({ runId: otherRunId, conversationId: 'other-chat' })])
  })

  it('gives the browser panel a run of its own inside the same chat', async () => {
    const panel = chatContext(undefined)
    await browser('browser_open', { url: 'https://example.com/' }, panel)
    await browser('browser_navigate', { url: 'https://example.com/next' }, chatContext(undefined))
    const prepared = calls('research_prepare')
    expect(prepared).toHaveLength(1)
    expect(prepared[0].runId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(prepared[0].execution.scope).toEqual({
      projectId: 'chat-space',
      conversationId: 'chat',
      runId: prepared[0].runId,
    })
    for (const action of calls('wf_browser_action')) {
      expect(action.execution.scope).toEqual(prepared[0].execution.scope)
      expect(action.scope.runId).toBe(prepared[0].runId)
    }
  })

  it('lets image analysis read the artifacts of the same folderless run, but never opens a grant for it', async () => {
    const ctx = chatContext()
    await expect(getToolSession(ctx, 'vision')).rejects.toThrow('Serververbindung')
    expect(calls('research_prepare')).toEqual([])
    await browser('browser_open', { url: 'https://example.com/' }, ctx)
    const page = await getToolSession(ctx, 'browser')
    const vision = await getToolSession(ctx, 'vision')
    expect(vision.scope).toBe(page.scope)
    await expect(getToolSession(ctx, 'terminal')).rejects.toThrow('Serververbindung')
  })

  it('does not let a research run adopt the folderless chat session', async () => {
    const ctx = chatContext()
    await browser('browser_open', { url: 'https://example.com/' }, ctx)
    const { scope } = await getToolSession(ctx, 'browser')
    await expect(getToolSession({ ...ctx, researchScope: scope }, 'browser')).rejects.toThrow(
      'research_tool_scope_changed'
    )
  })

  it('stops a revoked chat and never revives its grant', async () => {
    const ctx = chatContext()
    await browser('browser_open', { url: 'https://example.com/' }, ctx)
    invalidateExecutionScope({ runId })
    const before = calls('wf_browser_action').length
    await expect(browser('browser_navigate', { url: 'https://example.com/next' }, ctx)).rejects.toThrow()
    expect(calls('wf_browser_action')).toHaveLength(before)
  })

  it.each([
    ['archived', [{ id: 'chat-space', archivedAt: 1 }]],
    ['removed', []],
  ])('does not browse for an %s chat', async (_, projects) => {
    mocks.projects.splice(0, mocks.projects.length, ...projects)
    await expect(browser('browser_open', { url: 'https://example.com/' }, chatContext())).rejects.toThrow(
      'nicht mehr verfügbar'
    )
    expect(calls('research_prepare')).toEqual([])
  })

  it('does not create a grant in observe mode', async () => {
    const ctx: ToolContext = {
      projectId: 'chat-space',
      toolSessionId: 'observing-run',
      execution: executionGate.capture(
        undefined,
        { projectId: 'chat-space', conversationId: 'chat', runId: '7d0c1a52-0f0e-4c1e-8a55-3a9f0c9e2b10' },
        'observe'
      ),
    }
    await expect(browser('browser_open', { url: 'https://example.com/' }, ctx)).rejects.toThrow('Beobachten-Modus')
    expect(calls('research_prepare')).toEqual([])
  })

  it('names a failing private directory without exposing native codes and releases the half-open grant', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const working = native.invoke.getMockImplementation()!
    native.invoke.mockImplementation(async (command: string, input) => {
      if (command === 'research_prepare') throw 'research_directory_create_failed'
      return working(command, input)
    })
    const error = await browser('browser_open', { url: 'https://example.com/' }, chatContext()).catch(cause => cause)
    expect(browserFailureOutcome(error)).toMatchObject({
      ok: false,
      error: expect.stringContaining('Luczor-Datenordner'),
      output: { code: 'workflow_browser_storage_unavailable' },
    })
    expect(calls('research_release')).toHaveLength(1)
    expect(listToolSessions()).toEqual([])
  })
})
