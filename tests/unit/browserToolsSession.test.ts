import { beforeEach, describe, expect, it, vi } from 'vitest'
const native = vi.hoisted(() => ({ invoke: vi.fn() }))
const workspace = vi.hoisted(() => ({ rootPath: 'E:/workspace' }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@/services/workflows/access', () => ({
  captureWorkflowAccess: vi.fn(async (_ctx, projectId) => ({
    principalId: 'owner',
    projectId,
  })),
}))
vi.mock('@/services/projectWorkspace', () => ({
  requireProjectWorkspace: vi.fn(async () => ({
    rootPath: workspace.rootPath,
    updatedAt: 10,
  })),
  resolveWorkspacePrincipalId: vi.fn(async () => 'owner'),
  getProjectWorkspace: vi.fn(async () => ({
    status: 'ready',
    rootPath: workspace.rootPath,
    updatedAt: 10,
  })),
}))
vi.mock('@/state/store', () => ({ state: { projects: [{ id: 'project' }] } }))
import { browserTools } from '@/services/tools/browser'
import {
  clearToolSessions,
  acquireBrowserToolSession,
  closeToolSession,
  closeToolSessionsForOwner,
  getToolSession,
  listToolSessions,
  retainToolSessionRun,
} from '@/services/tools/toolSessionCoordinator'
import { executionGate, updateExecutionControls } from '@/services/executionGate'
import { browserPanel } from '@/services/browserPanel'
import { chatPlaygroundToolSessionId } from '@/services/chatPlayground'
const context = { projectId: 'project' }
const screenshotArtifactId = 'c2556347-6bcb-45a1-8dfd-6af9d34f2740'
const execute = (name: string, args: Record<string, unknown>) =>
  browserTools.find(tool => tool.name === name)!.execute(args, context)
const openTimeout = {
  version: 1,
  code: 'workflow_browser_navigation_timeout',
  phase: 'readiness',
  operation: 'open',
  sessionId: 'untrusted-error-session',
  backend: 'webview2',
  elapsedMs: 15000,
  outcome: 'unknown',
} as const

beforeEach(() => {
  clearToolSessions()
  workspace.rootPath = 'E:/workspace'
  native.invoke.mockReset().mockImplementation(async (command, input) => {
    if (command === 'wf_browser_action')
      return {
        ok: true,
        sessionId: 'native-session',
        tabId: 'luczor-browser',
        url: input.payload.url ?? 'https://example.test',
        data:
          input.payload.action === 'scan'
            ? {
                version: 1,
                elements: [{ ref: 'ref:current', role: 'button', name: 'Next' }],
                offset: 0,
                nextOffset: null,
              }
            : input.payload.action === 'screenshot'
              ? { artifactId: screenshotArtifactId }
              : { text: 'page', truncated: false },
      }
    return true
  })
  updateExecutionControls({ mode: 'act', killSwitch: false, scope: 'project' })
  browserPanel.expanded = false
})

describe('chat browser native session', () => {
  it.each([
    ['browser_status', []],
    ['browser_close', ['allowed_hosts']],
    ['browser_open', ['url', 'project_path', 'timeout_ms', 'allowed_hosts']],
    ['browser_navigate', ['url', 'project_path', 'timeout_ms', 'allowed_hosts']],
    ['browser_dom_scan', ['selector', 'query', 'offset', 'limit', 'timeout_ms', 'allowed_hosts']],
    ['browser_dom_read', ['selector', 'offset', 'max_chars', 'allowed_hosts']],
    ['browser_screenshot', ['name', 'allowed_hosts']],
    ['browser_click', ['selector', 'accept_dialog', 'timeout_ms', 'allowed_hosts']],
    ['browser_fill', ['selector', 'value', 'submit', 'timeout_ms', 'allowed_hosts']],
    ['browser_select', ['selector', 'value', 'timeout_ms', 'allowed_hosts']],
    ['browser_press', ['key', 'selector', 'timeout_ms', 'allowed_hosts']],
    ['browser_download', ['url', 'name', 'timeout_ms', 'allowed_hosts']],
  ])('offers only the arguments used by %s plus legacy compatibility', (name, fields) => {
    const parameters = browserTools.find(tool => tool.name === name)!.parameters
    expect(Object.keys(parameters.properties as object).sort()).toEqual([...fields].sort())
  })
  it('describes status as own-session metadata without probing native browser readiness', async () => {
    const result = await execute('browser_status', {})
    expect(result).toMatchObject({
      session: null,
      native_readiness: 'not_checked',
      next_tool: 'browser_open',
      guidance: expect.stringContaining('browser_open'),
    })
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_action')).toBe(false)
    expect(browserTools.find(tool => tool.name === 'browser_status')!.description).toContain('metadata')
  })

  it('uses the browser capture for a direct local image question and gives vision a separate cleanup handle', async () => {
    const runId = '26fa96f7-6595-4db4-b4b0-68a170179c82'
    const execution = executionGate.capture(undefined, { projectId: context.projectId, conversationId: 'chat', runId })
    const analyze = vi.fn(async () => ({
      content: 'Ein Kreis.',
      finishReason: 'stop',
      toolCalls: [],
      rawToolCalls: [],
    }))
    const ctx = {
      ...context,
      execution,
      inferenceTarget: 'local' as const,
      localVision: { modelId: 'active-4', analyze },
    }
    await browserTools.find(tool => tool.name === 'browser_open')!.execute({}, ctx)
    const visionSession = await getToolSession(ctx, 'vision')
    const browserSession = await getToolSession(ctx, 'browser')
    expect(visionSession.meta.id).not.toBe(browserSession.meta.id)
    expect(visionSession.scope).toEqual(browserSession.scope)
    await closeToolSession(visionSession.meta.id)
    expect(listToolSessions().map(session => session.id)).toEqual([browserSession.meta.id])

    const capture = browserTools.find(tool => tool.name === 'browser_screenshot')!
    await capture.execute({}, ctx)
    expect(analyze).not.toHaveBeenCalled()
    await expect(
      capture.execute({}, { ...ctx, imageQuestion: 'Was siehst du im Browser-Screenshot?' })
    ).resolves.toMatchObject({
      data: { artifactId: screenshotArtifactId },
      vision: { ok: true, model: 'active-4', text: 'Ein Kreis.' },
    })
    expect(analyze).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: { kind: 'artifact', scope: { ...browserSession.scope, runId }, artifactId: screenshotArtifactId },
        execution: expect.objectContaining({ workflowExecutionId: runId }),
      })
    )
  })
  it('explains a no-URL basic test without inventing a website or claiming form coverage', async () => {
    const status = await execute('browser_status', {})
    expect(status).toMatchObject({
      session: null,
      next_tool: 'browser_open',
      guidance: expect.stringContaining('browser_open {}'),
    })
    expect(status).toMatchObject({
      guidance: expect.stringContaining('no interactive elements'),
    })
    const open = browserTools.find(tool => tool.name === 'browser_open')!
    expect(open.description.slice(0, 160)).toContain('use {}')
    expect(open.description).toContain('existing owned page')
    expect(open.description).toContain('task names a URL or local file')
    expect(open.description).toContain('not a form-interaction test')
    expect(browserTools.find(tool => tool.name === 'browser_dom_scan')!.description).toContain('browser_open first')
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_action')).toBe(false)
  })
  it('leaves omitted URL selection to the native session and preserves an existing owned page', async () => {
    await execute('browser_open', {})
    const created = listToolSessions()[0]!.id
    const nativeCalls = () => native.invoke.mock.calls.filter(([, input]) => input?.payload?.action === 'open')
    expect(nativeCalls()[0]![1].payload).toMatchObject({
      action: 'open',
      url: undefined,
      sessionId: undefined,
    })
    await execute('browser_open', { url: 'https://example.test/task' })
    await execute('browser_open', {})
    expect(listToolSessions()[0]!.id).toBe(created)
    expect(nativeCalls()[1]![1].payload).toMatchObject({
      action: 'open',
      url: 'https://example.test/task',
    })
    expect(nativeCalls()[2]![1].payload).toMatchObject({
      action: 'open',
      url: undefined,
      sessionId: 'native-session',
    })
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(false)
    await expect(execute('browser_status', {})).resolves.toMatchObject({
      session: { id: created },
      next_tool: 'browser_dom_scan',
      guidance: expect.stringContaining('Do not reopen or navigate to about:blank before scanning'),
    })
  })
  it.each(['browser_open', 'browser_navigate'])('grounds %s local paths in the exact filesystem result', name => {
    const tool = browserTools.find(candidate => candidate.name === name)!
    expect(tool.description).toContain('workspace root')
    expect(tool.description).toContain('exact relative path returned by fs_write or fs_list once')
    expect(tool.description).toContain('Do not guess the root or duplicate path segments')
    expect(tool.parameters.properties).toMatchObject({
      project_path: {
        description: expect.stringContaining('Exact project-relative file path returned by fs_write or fs_list'),
      },
    })
  })
  it('does not offer project_path through the shared download URL description', () => {
    const tool = browserTools.find(candidate => candidate.name === 'browser_download')!
    expect(tool.parameters.properties).toMatchObject({
      url: { description: expect.not.stringContaining('project_path') },
    })
    expect(tool.parameters.properties).not.toHaveProperty('project_path')
  })
  it.each([
    [
      'E:/projekte/luczor_tests',
      'luczor_tooltest/browser_test.html',
      'file:///E:/projekte/luczor_tests/luczor_tooltest/browser_test.html',
    ],
    [
      'E:\\projekte\\Test Raum\\',
      '.\\Formulare\\Größe #1%.html',
      'file:///E:/projekte/Test%20Raum/Formulare/Gr%C3%B6%C3%9Fe%20%231%25.html',
    ],
    ['\\\\server\\share\\', 'forms/test.html', 'file://server/share/forms/test.html'],
    ['/tmp/project/', 'forms/test.html', 'file:///tmp/project/forms/test.html'],
  ])('resolves a project file exactly once against its frozen workspace: %s', async (root, path, target) => {
    workspace.rootPath = root
    await expect(execute('browser_open', { project_path: path })).resolves.toMatchObject({ ok: true, url: target })
    workspace.rootPath = 'E:/different-current-binding'
    await execute('browser_navigate', { project_path: path })
    const actions = native.invoke.mock.calls.filter(([, input]) =>
      ['open', 'navigate'].includes(input?.payload?.action)
    )
    expect(actions.map(([, input]) => input.payload.url)).toEqual([target, target])
    expect(actions.map(([, input]) => input.payload.scope.expectedRootPath)).toEqual([root, root])
  })
  it.each([
    ['browser_open', { project_path: '../private.html' }],
    ['browser_open', { project_path: 'E:\\outside.html' }],
    ['browser_open', { project_path: '/outside.html' }],
    ['browser_open', { project_path: 'https://example.test' }],
    ['browser_open', { project_path: '.' }],
    ['browser_open', { project_path: 'page.html', url: 'https://example.test' }],
    ['browser_navigate', {}],
  ] as const)('rejects invalid or conflicting project navigation before admission: %s %j', async (name, args) => {
    await expect(execute(name, args)).rejects.toMatchObject({
      code: 'tool_arguments_invalid',
    })
    expect(listToolSessions()).toEqual([])
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_action')).toBe(false)
  })
  it('returns a confirmed open with its observation without requiring another tool call', async () => {
    await expect(execute('browser_open', { url: 'https://example.test' })).resolves.toMatchObject({
      ok: true,
      observation: {
        status: 'ok',
        data: { elements: [{ ref: 'ref:current' }] },
      },
    })
    expect(
      native.invoke.mock.calls
        .filter(([command]) => command === 'wf_browser_action')
        .map(([, input]) => input.payload.action)
    ).toEqual(['open', 'scan'])
    expect(browserPanel.error).toBe('')
  })
  it('requires full refs with their suffix and still accepts semantic targets', () => {
    const tool = browserTools.find(candidate => candidate.name === 'browser_click')!
    expect(tool.description).toContain('entire ref including its suffix unchanged')
    expect(tool.parameters.properties).toMatchObject({
      selector: {
        description: expect.stringContaining('Never invent or shorten a ref'),
      },
    })
    expect(Reflect.get(tool.parameters.properties as object, 'selector').description).toContain('role=button[name=')
  })
  it('presses keys, submits after filling and answers a confirmation only on request', async () => {
    await execute('browser_open', {})
    await execute('browser_press', { key: 'Enter' })
    await execute('browser_press', { key: 'Escape', selector: 'ref:current' })
    await execute('browser_fill', { selector: 'ref:current', value: 'Stichsäge', submit: true })
    await execute('browser_fill', { selector: 'ref:current', value: 'Stichsäge' })
    await execute('browser_click', { selector: 'ref:current', accept_dialog: true })
    await execute('browser_click', { selector: 'ref:current' })
    const actions = native.invoke.mock.calls
      .filter(([command]) => command === 'wf_browser_action')
      .map(([, input]) => input.payload)
      .filter(payload => !['open', 'scan'].includes(payload.action))
    expect(
      actions.map(({ action, key, selector, submit, acceptDialog }) => [action, key, selector, submit, acceptDialog])
    ).toEqual([
      ['press', 'Enter', undefined, undefined, undefined],
      ['press', 'Escape', 'ref:current', undefined, undefined],
      ['fill', undefined, 'ref:current', true, undefined],
      ['fill', undefined, 'ref:current', undefined, undefined],
      ['click', undefined, 'ref:current', undefined, true],
      ['click', undefined, 'ref:current', undefined, undefined],
    ])
    // Text is entered with browser_fill; a key that is not on the list never reaches the page.
    const before = native.invoke.mock.calls.length
    await expect(execute('browser_press', { key: 'a' })).rejects.toThrow()
    await expect(execute('browser_press', {})).rejects.toThrow()
    expect(native.invoke.mock.calls.length).toBe(before)
  })
  it('gives the model the compact page list and keeps the checked envelope', async () => {
    const original = native.invoke.getMockImplementation()!
    native.invoke.mockImplementation(async (command, input) => {
      const result = await original(command, input)
      if (input?.payload?.action !== 'scan') return result
      return {
        ...result,
        data: {
          ...result.data,
          documentUrl: 'https://example.test',
          title: 'Example',
          elements: [
            {
              ref: 'ref:current',
              role: 'button',
              name: 'Next',
              tag: 'button',
              disabled: false,
              editable: false,
              selector: 'role=button[name="Next"]',
            },
          ],
          vision: { automatic: false, reason: null },
          limitations: ['closed_shadow_roots_not_exposed'],
        },
      }
    })
    const opened = (await execute('browser_open', {})) as { observation: { data: unknown } }
    expect(opened).toMatchObject({ ok: true, sessionId: 'native-session', tabId: 'luczor-browser' })
    expect(opened.observation).toMatchObject({ status: 'ok', sessionId: 'native-session', tabId: 'luczor-browser' })
    expect(opened.observation.data).toEqual({
      version: 1,
      title: 'Example',
      elements: [{ ref: 'ref:current', role: 'button', name: 'Next' }],
      offset: 0,
      nextOffset: null,
    })
    const scanned = (await execute('browser_dom_scan', {})) as { data: { elements: unknown } }
    expect(scanned.data.elements).toEqual([{ ref: 'ref:current', role: 'button', name: 'Next' }])
  })
  it('reads page text in parts that fit the context', async () => {
    await execute('browser_open', {})
    expect(await execute('browser_dom_read', {})).toEqual({
      ok: true,
      sessionId: 'native-session',
      tabId: 'luczor-browser',
      url: 'https://example.test',
      text: 'page',
      offset: 0,
      next_offset: null,
      truncated: false,
    })
    await execute('browser_dom_read', { selector: 'main', offset: 8000, max_chars: 2000 })
    const reads = native.invoke.mock.calls
      .map(([, input]) => input?.payload)
      .filter(payload => payload?.action === 'read')
    expect(reads.map(({ selector, offset, maxChars }) => [selector, offset, maxChars])).toEqual([
      [undefined, undefined, 8000],
      ['main', 8000, 2000],
    ])
  })
  it('keeps a successful first open and its session when the attached read fails', async () => {
    const original = native.invoke.getMockImplementation()!
    native.invoke.mockImplementation(async (command, input) => {
      if (input?.payload?.action === 'scan') throw { ...openTimeout, operation: 'scan' }
      return original(command, input)
    })
    await expect(execute('browser_open', {})).resolves.toMatchObject({
      ok: true,
      observation: { status: 'unavailable', next_tool: 'browser_dom_scan' },
    })
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(false)
    expect(listToolSessions()).toHaveLength(1)
    expect(browserPanel.error).toBe('')
  })
  it('holds the browser FIFO until the attached observation has completed', async () => {
    const original = native.invoke.getMockImplementation()!
    let finishScan!: (value: unknown) => void
    let markStarted!: () => void
    const started = new Promise<void>(resolve => {
      markStarted = resolve
    })
    const pendingScan = new Promise(resolve => {
      finishScan = resolve
    })
    let firstScan = true
    native.invoke.mockImplementation(async (command, input) => {
      if (input?.payload?.action === 'scan' && firstScan) {
        firstScan = false
        markStarted()
        return pendingScan
      }
      return original(command, input)
    })
    const opening = execute('browser_open', {})
    await Promise.race([
      started,
      opening.then(() => {
        throw new Error('Open returned before its DOM observation')
      }),
    ])
    const navigating = execute('browser_navigate', {
      url: 'https://example.test/next',
    })
    await Promise.resolve()
    const actions = () =>
      native.invoke.mock.calls
        .filter(([command]) => command === 'wf_browser_action')
        .map(([, input]) => input.payload.action)
    expect(actions()).toEqual(['open', 'scan'])
    finishScan(await original('wf_browser_action', { payload: { action: 'scan' } }))
    await Promise.all([opening, navigating])
    expect(actions()).toEqual(['open', 'scan', 'navigate', 'scan'])
  })
  it('rejects unrelated action arguments before creating a browser session', async () => {
    await expect(execute('browser_open', { selector: 'ref:invented' })).rejects.toThrow('Unbekanntes Feld')
    await expect(
      execute('browser_click', {
        selector: 'ref:observed',
        url: 'https://example.test',
      })
    ).rejects.toThrow('Unbekanntes Feld')
    expect(listToolSessions()).toEqual([])
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_action')).toBe(false)
  })
  it('queues competing owners fairly and skips an aborted waiter without blocking the current owner', async () => {
    const ownerContext = {
      projectId: 'project',
      execution: executionGate.capture(undefined, {
        projectId: 'project',
        runId: 'owner',
      }),
    }
    const owner = await acquireBrowserToolSession(ownerContext)
    const aborted = new AbortController()
    const cancelled = acquireBrowserToolSession({
      projectId: 'project',
      execution: executionGate.capture(aborted.signal, {
        projectId: 'project',
        runId: 'cancelled-waiter',
      }),
    })
    const next = acquireBrowserToolSession({
      projectId: 'project',
      execution: executionGate.capture(undefined, {
        projectId: 'project',
        runId: 'next-waiter',
      }),
    })
    aborted.abort()
    await expect(cancelled).rejects.toBeDefined()
    expect((await acquireBrowserToolSession(ownerContext)).meta.id).toBe(owner.meta.id)
    await closeToolSession(owner.meta.id)
    const acquired = await next
    expect(acquired.ticket.scope?.runId).toBe('next-waiter')
    expect(listToolSessions()).toHaveLength(1)
  })
  it('shares a registered research artifact scope across browser, terminal and vision without a project workspace', async () => {
    const { requireProjectWorkspace } = await import('@/services/projectWorkspace')
    vi.mocked(requireProjectWorkspace).mockClear()
    const researchScope = {
      principalId: 'owner',
      projectId: 'project',
      expectedRootPath: 'C:/Research/run',
      expectedWorkspaceUpdatedAt: 22,
      runId: 'research-id',
      researchId: 'research-id',
    }
    const ctx = {
      projectId: 'project',
      researchScope,
      execution: executionGate.capture(undefined, {
        projectId: 'project',
        conversationId: 'chat',
        runId: 'research-id',
      }),
    }
    const browser = await getToolSession(ctx, 'browser')
    const terminal = await getToolSession(ctx, 'terminal')
    const vision = await getToolSession(ctx, 'vision')
    expect(browser.scope).toEqual(researchScope)
    expect(terminal.scope).toEqual(researchScope)
    expect(vision.scope).toEqual(researchScope)
    expect(new Set([browser.meta.id, terminal.meta.id, vision.meta.id]).size).toBe(3)
    expect(requireProjectWorkspace).not.toHaveBeenCalled()
    await browser.browser!.open('https://example.com')
    expect(native.invoke).toHaveBeenCalledWith(
      'wf_browser_action',
      expect.objectContaining({
        payload: expect.objectContaining({
          scope: researchScope,
          execution: expect.objectContaining({
            workflowExecutionId: 'research-id',
          }),
        }),
      })
    )
    await expect(getToolSession({ ...ctx, researchScope: undefined }, 'terminal')).rejects.toThrow('scope_changed')
  })
  it('shares the docked and detached browser session for one chat and releases that owner only', async () => {
    const ownerToolSessionId = chatPlaygroundToolSessionId('project', 'chat')
    const mainContext = {
      projectId: 'project',
      toolSessionId: ownerToolSessionId,
      execution: executionGate.capture(undefined, { projectId: 'project', conversationId: 'chat' }, 'act'),
    }
    const detachedContext = {
      ...mainContext,
      execution: executionGate.capture(undefined, { projectId: 'project', conversationId: 'chat' }, 'act'),
    }
    const docked = await getToolSession(mainContext, 'browser')
    const detached = await getToolSession(detachedContext, 'browser')
    const otherChat = await getToolSession(
      {
        projectId: 'project',
        toolSessionId: chatPlaygroundToolSessionId('project', 'other-chat'),
        execution: executionGate.capture(undefined, { projectId: 'project', conversationId: 'other-chat' }, 'act'),
      },
      'terminal'
    )

    expect(detached.meta.id).toBe(docked.meta.id)
    await closeToolSessionsForOwner(ownerToolSessionId)

    expect(native.invoke).toHaveBeenCalledWith('wf_browser_cleanup', {
      payload: expect.objectContaining({ runId: docked.scope.runId }),
    })
    expect(listToolSessions().map(session => session.id)).toEqual([otherChat.meta.id])
  })
  it('cancels only the bound chat terminal workflow when its playground closes', async () => {
    const ownerToolSessionId = chatPlaygroundToolSessionId('project', 'chat')
    const terminal = await getToolSession(
      {
        projectId: 'project',
        toolSessionId: ownerToolSessionId,
        execution: executionGate.capture(undefined, { projectId: 'project', conversationId: 'chat' }, 'act'),
      },
      'terminal'
    )
    const other = await getToolSession(
      {
        projectId: 'project',
        toolSessionId: chatPlaygroundToolSessionId('project', 'other-chat'),
        execution: executionGate.capture(undefined, { projectId: 'project', conversationId: 'other-chat' }, 'act'),
      },
      'terminal'
    )

    await closeToolSessionsForOwner(ownerToolSessionId)

    expect(native.invoke).toHaveBeenCalledWith(
      'wf_execution_cancel',
      expect.objectContaining({
        payload: expect.objectContaining({ executionId: terminal.scope.runId }),
      })
    )
    expect(native.invoke).not.toHaveBeenCalledWith(
      'wf_execution_cancel',
      expect.objectContaining({
        payload: expect.objectContaining({ executionId: other.scope.runId }),
      })
    )
    expect(listToolSessions().map(session => session.id)).toEqual([other.meta.id])
  })
  it('rejects executable URLs before reserving a session and ignores legacy host lists', async () => {
    await expect(
      execute('browser_open', {
        url: 'javascript:alert(1)',
        allowed_hosts: ['wrong.test'],
      })
    ).rejects.toThrow('workflow_browser_url_invalid')
    expect(listToolSessions()).toEqual([])
    await execute('browser_open', {
      url: 'https://example.test',
      allowed_hosts: ['Example.TEST', 'example.test'],
    })
    expect(listToolSessions()[0]?.allowedHosts).toEqual([])
  })
  it('reports the owned boundary and closes without guessed hosts through native owner cleanup', async () => {
    await execute('browser_open', { allowed_hosts: ['example.test'] })
    const id = listToolSessions()[0]!.id
    await expect(execute('browser_status', {})).resolves.toMatchObject({
      session: { id, allowed_hosts: [] },
    })
    await expect(execute('browser_close', { allowed_hosts: ['wrong.test'] })).resolves.toEqual({
      ok: true,
      closed: true,
      already_closed: false,
    })
    expect(native.invoke).toHaveBeenCalledWith('wf_browser_cleanup', {
      payload: {
        principalId: 'owner',
        projectId: 'project',
        expectedRootPath: 'E:/workspace',
        expectedWorkspaceUpdatedAt: 10,
        runId: id,
      },
    })
    expect(listToolSessions()).toEqual([])
    await execute('browser_open', { allowed_hosts: ['other.test'] })
    expect(listToolSessions()[0]?.allowedHosts).toEqual([])
  })
  it('does not create sessions for reads, status or idempotent close', async () => {
    await expect(execute('browser_dom_read', {})).rejects.toThrow('browser_open')
    await expect(execute('browser_status', {})).resolves.toMatchObject({
      session: null,
    })
    await expect(execute('browser_close', {})).resolves.toMatchObject({
      closed: false,
      already_closed: true,
    })
    expect(listToolSessions()).toEqual([])
    expect(native.invoke.mock.calls.filter(([command]) => command.startsWith('wf_browser'))).toEqual([])
  })
  it('keeps a failed cleanup retryable and awaits cleanup before opening a replacement', async () => {
    await execute('browser_open', { allowed_hosts: ['example.test'] })
    const id = listToolSessions()[0]!.id
    native.invoke.mockRejectedValueOnce('workflow_browser_cleanup_pending')
    await expect(execute('browser_close', {})).rejects.toThrow('noch geschlossen')
    expect(listToolSessions()[0]?.id).toBe(id)
    await expect(execute('browser_close', {})).resolves.toMatchObject({
      closed: true,
    })
    expect(listToolSessions()).toEqual([])
  })
  it('does not expose or close another active run and frees completed run ownership for the next chat', async () => {
    const firstCtx = {
      ...context,
      execution: executionGate.capture(undefined, {
        projectId: 'project',
        runId: 'browser-first',
      }),
    }
    const secondCtx = {
      ...context,
      execution: executionGate.capture(undefined, {
        projectId: 'project',
        runId: 'browser-second',
      }),
    }
    const finish = retainToolSessionRun(firstCtx)
    const nestedFinish = retainToolSessionRun(firstCtx)
    const open = browserTools.find(tool => tool.name === 'browser_open')!
    await open.execute({ allowed_hosts: ['private.test'] }, firstCtx)
    await expect(
      browserTools.find(tool => tool.name === 'browser_status')!.execute({}, secondCtx)
    ).resolves.toMatchObject({ session: null })
    await expect(
      browserTools.find(tool => tool.name === 'browser_close')!.execute({}, secondCtx)
    ).resolves.toMatchObject({ closed: false })
    nestedFinish()
    expect(listToolSessions()[0]?.status).toBe('active')
    let secondOpened = false
    const waiting = open.execute({ allowed_hosts: ['other.test'] }, secondCtx).then(result => {
      secondOpened = true
      return result
    })
    await Promise.resolve()
    expect(secondOpened).toBe(false)
    finish()
    expect(listToolSessions()[0]?.status).toBe('expired')
    await waiting
    expect(listToolSessions()).toHaveLength(1)
    expect(listToolSessions()[0]?.allowedHosts).toEqual([])
    const commands = native.invoke.mock.calls.map(([command]) => command)
    expect(commands.indexOf('wf_browser_cleanup')).toBeLessThan(commands.lastIndexOf('wf_browser_action'))
  })
  it('shares an in-flight session creation and rejects admission revoked during preparation', async () => {
    const [first, second] = await Promise.all([
      getToolSession(context, 'browser', ['example.test']),
      getToolSession(context, 'browser', ['example.test']),
    ])
    expect(first.meta.id).toBe(second.meta.id)
    clearToolSessions()
    const controller = new AbortController()
    const pending = getToolSession({ ...context, signal: controller.signal }, 'browser', ['example.test'])
    controller.abort()
    await expect(pending).rejects.toThrow('Ausführung verworfen')
    expect(listToolSessions()).toEqual([])
  })
  it('never reuses another run’s execution permit inside the same project', async () => {
    const firstController = new AbortController()
    const firstTicket = executionGate.capture(firstController.signal, {
      projectId: 'project',
      runId: 'first-run',
    })
    const secondTicket = executionGate.capture(undefined, {
      projectId: 'project',
      runId: 'second-run',
    })
    const first = await getToolSession({ ...context, execution: firstTicket }, 'terminal')
    const second = await getToolSession({ ...context, execution: secondTicket }, 'terminal')
    expect(first.meta.id).not.toBe(second.meta.id)
    expect((await getToolSession({ ...context, execution: secondTicket }, 'terminal')).meta.id).toBe(second.meta.id)
    firstController.abort()
    await expect(first.invokeTask('wf_run_script', {})).rejects.toThrow('Ausführung verworfen')
    await expect(second.invokeTask('wf_run_script', {})).resolves.toBe(true)
    expect(secondTicket.signal.aborted).toBe(false)
  })
  it('sends a stable execution identity matching its artifact run for open and navigation', async () => {
    await execute('browser_open', {
      url: 'https://example.test/first',
      allowed_hosts: ['example.test'],
    })
    await execute('browser_navigate', { url: 'https://example.test/second' })
    const calls = native.invoke.mock.calls.filter(([, input]) => ['open', 'navigate'].includes(input?.payload?.action))
    expect(calls).toHaveLength(2)
    const first = calls[0]![1].payload
    const second = calls[1]![1].payload
    expect(first.execution.workflowExecutionId).toBe(first.scope.runId)
    expect(second.execution.workflowExecutionId).toBe(first.execution.workflowExecutionId)
    expect(second.allowedHosts).toBeUndefined()
    expect(second.expectedUrl).toBeUndefined()
    expect(second.sessionId).toBe('native-session')
    expect(browserPanel.expanded).toBe(true)
  })
  it('navigates between domains and files without closing the owned session', async () => {
    await execute('browser_open', {})
    const first = listToolSessions()[0]!.id
    for (const url of ['https://example.test:8443/a', 'https://other.test/a', 'file:///home/user/index.html']) {
      await expect(execute('browser_navigate', { url })).resolves.toMatchObject({ ok: true })
      expect(listToolSessions()[0]!.id).toBe(first)
    }
  })
  it('does not bind sessions to a host list', async () => {
    const first = await getToolSession(context, 'browser', ['example.test'])
    expect((await getToolSession(context, 'browser', ['other.test'])).meta.id).toBe(first.meta.id)
  })
  it('passes bounded scans as reads without requesting a screenshot', async () => {
    await execute('browser_open', { url: 'https://example.test' })
    await execute('browser_dom_scan', { query: 'Save', offset: 80, limit: 20 })
    expect(native.invoke).toHaveBeenLastCalledWith(
      'wf_browser_action',
      expect.objectContaining({
        payload: expect.objectContaining({
          action: 'scan',
          query: 'Save',
          offset: 80,
          limit: 20,
        }),
      })
    )
    expect(native.invoke.mock.calls.some(([, input]) => input?.payload?.action === 'screenshot')).toBe(false)
  })
  it('surfaces actionable native failures and allows explicit session closure', async () => {
    native.invoke.mockImplementation(async command => {
      if (command === 'wf_browser_action') throw 'workflow_browser_host_boundary_unavailable'
      return true
    })
    await expect(execute('browser_open', { allowed_hosts: ['example.test'] })).rejects.toThrow(
      'auf diesem System nicht verfügbar'
    )
    expect(browserPanel.error).toContain('workflow_browser_host_boundary_unavailable')
  })
  it('keeps structured native failures through presentation without replaying uncertain input', async () => {
    await execute('browser_open', { url: 'https://example.test' })
    const diagnostic = {
      version: 1,
      code: 'workflow_browser_action_failed_outcome_unknown',
      phase: 'dom_effect',
      operationId: 'e965c1c9-b415-41a7-b705-6e615a7351e5',
      operation: 'click',
      sessionId: 'native-session',
      navigationGeneration: 3,
      navigationId: 7,
      backend: 'webview2',
      backendCode: -2147467259,
      elapsedMs: 123,
      outcome: 'unknown',
    }
    native.invoke.mockRejectedValueOnce({
      ...diagnostic,
      url: 'https://private.test',
      value: 'PRIVATE',
    })
    await expect(execute('browser_click', { selector: 'ref:observed' })).rejects.toMatchObject({
      browserFailure: diagnostic,
      message: expect.stringContaining('nicht wiederholen'),
    })
    expect(browserPanel.error).not.toContain('[object Object]')
    expect(browserPanel.error).not.toContain('PRIVATE')
    expect(native.invoke.mock.calls.filter(([, input]) => input?.payload?.action === 'click')).toHaveLength(1)
  })
  it.each([
    openTimeout,
    { ...openTimeout, phase: 'validation', outcome: 'not_started' },
    { ...openTimeout, phase: 'admission', outcome: 'not_started' },
  ])('keeps a confirmed session observable after a later open failure: $phase/$outcome', async diagnostic => {
    await execute('browser_open', {})
    const id = listToolSessions()[0]!.id
    native.invoke.mockRejectedValueOnce(diagnostic)
    await expect(execute('browser_open', { url: 'about:blank' })).rejects.toMatchObject({
      browserFailure: diagnostic,
    })
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(false)
    expect(listToolSessions()[0]?.id).toBe(id)
    await expect(execute('browser_status', {})).resolves.toMatchObject({
      session: { id },
      next_tool: 'browser_dom_scan',
    })
    await execute('browser_dom_scan', {})
    expect(native.invoke).toHaveBeenLastCalledWith(
      'wf_browser_action',
      expect.objectContaining({
        payload: expect.objectContaining({
          action: 'scan',
          sessionId: 'native-session',
        }),
      })
    )
    expect(native.invoke.mock.calls.filter(([, input]) => input?.payload?.action === 'open')).toHaveLength(2)
  })
  it.each([
    openTimeout,
    { ...openTimeout, phase: 'navigation_start', outcome: 'not_started' },
    {
      ...openTimeout,
      phase: 'admission',
      operation: 'navigate',
      outcome: 'not_started',
    },
    'workflow_browser_navigation_failed',
  ])(
    'preserves first-open uncertainty for an own-scope observation without adopting error identity: %j',
    async diagnostic => {
      native.invoke.mockRejectedValueOnce(diagnostic)
      await expect(execute('browser_open', { url: 'about:blank' })).rejects.toThrow()
      expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(false)
      expect(listToolSessions()).toHaveLength(1)
      await execute('browser_dom_scan', {})
      const calls = native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_action')
      expect(calls.map(([, input]) => input.payload.action)).toEqual(['open', 'scan'])
      expect(calls[1]![1].payload.scope).toEqual(calls[0]![1].payload.scope)
      expect(calls[1]![1].payload.sessionId).toBeUndefined()
      await execute('browser_dom_read', {})
      expect(native.invoke).toHaveBeenLastCalledWith(
        'wf_browser_action',
        expect.objectContaining({
          payload: expect.objectContaining({
            action: 'read',
            sessionId: 'native-session',
          }),
        })
      )
    }
  )
  it.each(['validation', 'admission'])('cleans up a first open confirmed not started during %s', async phase => {
    const diagnostic = { ...openTimeout, phase, outcome: 'not_started' }
    native.invoke.mockRejectedValueOnce(diagnostic)
    await expect(execute('browser_open', {})).rejects.toMatchObject({
      browserFailure: diagnostic,
    })
    expect(native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_cleanup')).toHaveLength(1)
    expect(listToolSessions()).toEqual([])
  })
  it('does not discard an earlier uncertain open when a later explicit attempt is rejected before starting', async () => {
    native.invoke.mockRejectedValueOnce(openTimeout)
    await expect(execute('browser_open', {})).rejects.toMatchObject({
      browserFailure: openTimeout,
    })
    native.invoke.mockRejectedValueOnce({
      ...openTimeout,
      phase: 'validation',
      outcome: 'not_started',
    })
    await expect(execute('browser_open', {})).rejects.toThrow()
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(false)
    await execute('browser_dom_scan', {})
    const calls = native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_action')
    expect(calls.map(([, input]) => input.payload.action)).toEqual(['open', 'open', 'scan'])
    expect(calls[2]![1].payload.sessionId).toBeUndefined()
    expect(calls[2]![1].payload.scope).toEqual(calls[0]![1].payload.scope)
    expect(listToolSessions()).toHaveLength(1)
  })
  it.each(['cancel', 'revoke'] as const)('keeps an uncertain open inaccessible after %s', async change => {
    const controller = new AbortController()
    const ctx = {
      ...context,
      execution: executionGate.capture(controller.signal, {
        projectId: 'project',
        runId: 'cancelled-open',
      }),
    }
    native.invoke.mockImplementation(async command => {
      if (command === 'wf_browser_action') {
        if (change === 'cancel') controller.abort()
        else
          updateExecutionControls({
            mode: 'act',
            killSwitch: true,
            scope: 'project',
          })
        throw openTimeout
      }
      return true
    })
    await expect(browserTools.find(tool => tool.name === 'browser_open')!.execute({}, ctx)).rejects.toMatchObject({
      browserFailure: openTimeout,
    })
    await expect(browserTools.find(tool => tool.name === 'browser_dom_scan')!.execute({}, ctx)).rejects.toThrow()
    expect(native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_action')).toHaveLength(1)
    expect(native.invoke.mock.calls.some(([command]) => command === 'wf_browser_cleanup')).toBe(change === 'revoke')
    expect(listToolSessions()).toHaveLength(change === 'revoke' ? 0 : 1)
  })
  it('retains the original unstarted open failure even if cleanup also fails', async () => {
    const diagnostic = {
      ...openTimeout,
      code: 'workflow_browser_host_boundary_unavailable',
      phase: 'admission',
      outcome: 'not_started',
    }
    native.invoke.mockImplementation(async command => {
      if (command === 'wf_browser_action') throw diagnostic
      if (command === 'wf_browser_cleanup') throw 'workflow_browser_cleanup_failed'
      return true
    })
    await expect(execute('browser_open', { url: 'https://example.test' })).rejects.toMatchObject({
      browserFailure: diagnostic,
      cleanupFailure: { code: 'workflow_browser_cleanup_failed' },
    })
    expect(browserPanel.error).toContain('workflow_browser_host_boundary_unavailable')
  })
  it('does not execute after Not-Aus', async () => {
    await execute('browser_open', { allowed_hosts: ['example.test'] })
    updateExecutionControls({
      mode: 'act',
      killSwitch: true,
      scope: 'project',
    })
    const before = native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_action').length
    await expect(execute('browser_navigate', { url: 'https://example.test' })).rejects.toThrow('Not-Aus')
    expect(native.invoke.mock.calls.filter(([command]) => command === 'wf_browser_action')).toHaveLength(before)
  })
})
