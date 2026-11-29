import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getTool: vi.fn(),
  toOpenAITools: vi.fn(),
  awaitApproval: vi.fn(),
  loadExecutionPolicy: vi.fn(),
  queueToolCall: vi.fn(),
  updateToolCallStatus: vi.fn(),
  addHiddenToolMessage: vi.fn(),
  logAgentEvent: vi.fn(),
  hud: { killSwitch: false },
  memory: { recall: vi.fn(), recallLocal: vi.fn(), analyze: vi.fn(), remember: vi.fn() },
  getMemoryPrefs: vi.fn(),
  memoryUseServer: vi.fn(),
}))

vi.mock('@/services/inference/coordinator', () => ({
  resolveInferenceRouteForTurn: vi.fn(async () => {
    throw new Error('Every run in this file passes its gateway explicitly.')
  }),
  hashInferenceEgressRequest: vi.fn(),
}))
vi.mock('@/services/tools/registry', () => ({ getTool: mocks.getTool, toOpenAITools: mocks.toOpenAITools }))
vi.mock('@/services/approvals', () => ({ awaitApproval: mocks.awaitApproval }))
// The real auto-execution rule; only the persisted setting is replaced.
vi.mock('@/services/executionPolicy', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/executionPolicy')>()),
  loadExecutionPolicy: mocks.loadExecutionPolicy,
}))
vi.mock('@/state/store', () => ({
  mutations: {
    queueToolCall: mocks.queueToolCall,
    updateToolCallStatus: mocks.updateToolCallStatus,
    addHiddenToolMessage: mocks.addHiddenToolMessage,
  },
}))
vi.mock('@/state/hud', () => ({ hud: mocks.hud, setStatus: vi.fn(), pulse: vi.fn(), setLastTool: vi.fn() }))
vi.mock('@/services/api/sync', () => ({ logAgentEvent: mocks.logAgentEvent }))
vi.mock('@/services/debugTrace', () => ({
  recordTrace: vi.fn(),
  traceEnabled: vi.fn(async () => false),
  debugScope: vi.fn(async () => 'test-external-egress'),
}))
vi.mock('@/services/memory/luczorMemory', () => ({
  luczorMemory: mocks.memory,
  getMemoryPrefs: mocks.getMemoryPrefs,
  memoryUseServer: mocks.memoryUseServer,
}))

import { runAgent, type AgentToolSession, type RunAgentOptions } from '@/services/agent'
import { runClaudeLedTurn } from '@/services/agents/claudeTurn'
import { recordTrace, traceEnabled } from '@/services/debugTrace'
import { canAutoExecuteTool } from '@/services/executionPolicy'
import { executionGate } from '@/services/executionGate'
import type { InferenceGateway, InferenceRequest, InferenceResult } from '@/services/inference/types'
import type { MemoryRecord } from '@/services/memory/luczorMemory'
import {
  EXTERNAL_RESULT_NOTICE,
  EXTERNAL_RESULT_WITHHELD_NOTICE,
  LOCAL_RESULT_NOTICE,
  MEMORY_REMEMBER_NOTICE,
} from '@/services/tools/approvalNotice'
import { LOCAL_FAILURE_WITHHELD_MESSAGE, LOCAL_RESULT_WITHHELD_MESSAGE } from '@/services/tools/externalEgress'
import { memoryTools } from '@/services/tools/memory'
import type { ToolContext, ToolDef } from '@/services/tools/types'

const PRIVATE_TOOL_OUTPUT = 'PRIVATE-TOOL-OUTPUT-7f3a'
const PRIVATE_MEMORY = 'PRIVATE-AI-NOTE-2c91'
const PRIVATE_CONTEXT = 'PRIVATE-LOCAL-CONTEXT-5d04'
const SHARED_MEMORY = 'Antworten kurz halten.'
/** Claude's copy of a successful device-local call: the real status, no content. */
const WITHHELD = {
  ok: true,
  output: { code: 'local_result_withheld', executed: true, message: LOCAL_RESULT_WITHHELD_MESSAGE },
}
/** Claude's copy of a failed device-local call: the failure, no error text. */
const WITHHELD_FAILURE = { ok: false, error: LOCAL_FAILURE_WITHHELD_MESSAGE, output: { code: 'local_result_withheld' } }
const apiConfig = Object.freeze({ baseUrl: 'https://luczor.test', deviceKey: 'device-key', clientId: 'client-1' })

const recallTool = memoryTools.find(tool => tool.name === 'memory_recall')!
const rememberTool = memoryTools.find(tool => tool.name === 'memory_remember')!

function memoryRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'memory-1',
    principalId: 'principal',
    dataset: 'dataset',
    scope: 'project',
    content: SHARED_MEMORY,
    contentHash: 'hash',
    type: 'preference',
    source: 'user',
    tags: [],
    visibility: 'syncable',
    status: 'active',
    retention: 'durable',
    sensitivity: 'normal',
    writeIntent: 'explicit',
    importance: 0.7,
    confidence: 0.9,
    createdAt: 1,
    updatedAt: 1,
    projectId: 'p1',
    ...overrides,
  }
}

function probeTool(patch: Partial<ToolDef> = {}): ToolDef {
  return {
    name: 'private_probe',
    category: 'project',
    description: 'Synthetic tool fixture',
    parameters: { type: 'object', additionalProperties: true },
    mutating: false,
    requiresApproval: false,
    risk: 'low',
    scope: 'project',
    effects: ['read'],
    execute: vi.fn(async () => ({ text: PRIVATE_TOOL_OUTPUT })),
    ...patch,
  }
}

function offer(...tools: ToolDef[]) {
  mocks.getTool.mockImplementation((name: string) => tools.find(tool => tool.name === name))
  mocks.toOpenAITools.mockReturnValue(
    tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  )
}

function call(id: string, name: string, args: Record<string, unknown> = {}): InferenceResult {
  return {
    content: '',
    finishReason: 'tool_calls',
    toolCalls: [{ id, name, arguments: args, rawArguments: JSON.stringify(args) }],
    rawToolCalls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  }
}

function answer(content: string): InferenceResult {
  return { content, finishReason: 'stop', toolCalls: [], rawToolCalls: [] }
}

function gateway(target: InferenceGateway['target'], stream: InferenceGateway['streamChatWithTools']) {
  return { id: `test-${target}`, target, streamChatWithTools: stream }
}

/** Every tool message the model received for one tool, parsed. */
function feedback(request: InferenceRequest, toolName: string): unknown[] {
  return request.messages
    .filter(message => message.role === 'tool' && message.name === toolName)
    .map(message => JSON.parse(message.content))
}

function run(options: Partial<RunAgentOptions> & Pick<RunAgentOptions, 'inferenceGateway'>) {
  return runAgent({
    projectId: 'p1',
    mode: 'act',
    maxRounds: 3,
    baseMessages: [{ role: 'user', content: 'Lies die lokalen Daten.' }],
    ...options,
  })
}

function executedContext(tool: ToolDef): ToolContext {
  return vi.mocked(tool.execute).mock.calls[0]![1]
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const mock of [
    mocks.getTool,
    mocks.toOpenAITools,
    mocks.awaitApproval,
    mocks.loadExecutionPolicy,
    mocks.memory.recall,
    mocks.memory.recallLocal,
    mocks.memory.remember,
    mocks.getMemoryPrefs,
    mocks.memoryUseServer,
  ])
    mock.mockReset()
  mocks.hud.killSwitch = false
  vi.mocked(traceEnabled).mockResolvedValue(false)
  mocks.loadExecutionPolicy.mockResolvedValue({ autoExecuteMutatingTools: false })
  mocks.getMemoryPrefs.mockResolvedValue({ inject: true, injectCount: 5, autoRemember: true })
  mocks.memoryUseServer.mockResolvedValue(true)
  mocks.memory.recall.mockResolvedValue([memoryRecord()])
  mocks.memory.recallLocal.mockResolvedValue([
    memoryRecord({ id: 'private-1', content: PRIVATE_MEMORY, source: 'assistant', visibility: 'private' }),
  ])
})

describe('Claude-led send path', () => {
  it('sends Claude zero bytes of device-local context, tool output or private memory', async () => {
    const privateRead = probeTool({ name: 'private_read', retentionPolicy: 'local_only' })
    offer(privateRead, recallTool)
    const transport = vi
      .fn<InferenceGateway['streamChatWithTools']>()
      .mockResolvedValueOnce(call('c1', 'private_read'))
      .mockResolvedValueOnce(call('c2', 'memory_recall', { query: 'Antwortlänge' }))
      .mockResolvedValueOnce(answer('Fertig.'))
    const { result } = await runClaudeLedTurn({
      local: {
        projectId: 'p1',
        conversationId: 'chat-1',
        runId: 'run-1',
        triggerMessageId: 'user-message-1',
        mode: 'act',
        maxRounds: 4,
        baseMessages: [{ role: 'user', content: `Lokaler Kontext: ${PRIVATE_CONTEXT}` }],
      },
      externalBaseMessages: [{ role: 'user', content: 'Wie lang sollen Antworten sein?' }],
      plan: { mode: 'claude', modelProfile: 'claude-opus-5-5', effort: 'medium' },
      apiConfig,
      localAvailable: () => false,
      transport: { streamChatWithTools: transport },
      now: () => 1_000,
    })
    expect(result.finalText).toBe('Fertig.')
    expect(transport).toHaveBeenCalledTimes(3)
    // Tools learn which model receives their output, so their own egress guards apply.
    expect(executedContext(privateRead)).toMatchObject({
      inferenceTarget: 'external',
      conversationId: 'chat-1',
      triggerMessageId: 'user-message-1',
    })
    expect(mocks.memory.recallLocal).not.toHaveBeenCalled()
    expect(mocks.memory.recall).toHaveBeenCalledExactlyOnceWith({
      query: 'Antwortlänge',
      scope: 'project',
      projectId: 'p1',
      limit: 7,
    })
    const sent = JSON.stringify(transport.mock.calls.map(([request]) => request))
    for (const marker of [PRIVATE_TOOL_OUTPUT, PRIVATE_MEMORY, PRIVATE_CONTEXT]) expect(sent).not.toContain(marker)
    const lastRequest = transport.mock.calls[2]![0]
    expect(feedback(lastRequest, 'private_read')).toEqual([WITHHELD])
    expect(feedback(lastRequest, 'memory_recall')).toEqual([
      expect.objectContaining({
        ok: true,
        output: expect.objectContaining({ memories: [expect.objectContaining({ content: SHARED_MEMORY })] }),
      }),
    ])
    // The device keeps the real status of the call; only the copy for Claude is withheld.
    expect(mocks.updateToolCallStatus).toHaveBeenCalledWith('p1', expect.any(String), 'executed')
    expect(mocks.queueToolCall).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ name: 'private_read', inferenceTarget: 'laravel_proxy' })
    )
  })
})

describe('device-local tool results at the external model boundary', () => {
  async function externalRun(patch: Partial<ToolDef>) {
    const probe = probeTool(patch)
    offer(probe)
    const stream = vi.fn().mockResolvedValueOnce(call('c1', probe.name)).mockResolvedValueOnce(answer('Fertig.'))
    const result = await run({ inferenceGateway: gateway('laravel_proxy', stream) })
    expect(result.toolSuccesses).toBe(1)
    expect(executedContext(probe).inferenceTarget).toBe('external')
    return { received: feedback(stream.mock.calls[1]![0], probe.name), sent: JSON.stringify(stream.mock.calls) }
  }

  it.each([
    ['local_only retention', { retentionPolicy: 'local_only' as const }],
    ['volatile retention', { retentionPolicy: 'ephemeral' as const }],
    ['ephemeral egress flag', { dataHandling: 'ephemeral' as const }],
  ])('withholds an undeclared result with %s from the external model', async (_label, patch) => {
    const { received, sent } = await externalRun(patch)
    expect(received).toEqual([WITHHELD])
    expect(sent).not.toContain(PRIVATE_TOOL_OUTPUT)
  })

  it.each([
    ['a declared external branch', { retentionPolicy: 'local_only' as const, externalSafe: true }],
    ['a syncable result', {}],
  ])('sends the result of a tool with %s to the external model', async (_label, patch) => {
    const { received } = await externalRun(patch)
    expect(received).toEqual([{ ok: true, output: { text: PRIVATE_TOOL_OUTPUT } }])
  })

  it('keeps local runs unchanged: the local model receives the device-local result', async () => {
    const probe = probeTool({ retentionPolicy: 'local_only' })
    offer(probe)
    const stream = vi.fn().mockResolvedValueOnce(call('c1', probe.name)).mockResolvedValueOnce(answer('Fertig.'))
    await run({ inferenceGateway: gateway('local_llama_cpp', stream) })
    expect(executedContext(probe).inferenceTarget).toBe('local')
    expect(feedback(stream.mock.calls[1]![0], probe.name)).toEqual([
      { ok: true, output: { text: PRIVATE_TOOL_OUTPUT } },
    ])
    expect(mocks.queueToolCall).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ inferenceTarget: 'local_llama_cpp' })
    )
  })

  it('withholds a device-local tool error text, which can quote local data too', async () => {
    const failing = probeTool({
      retentionPolicy: 'local_only',
      execute: vi.fn(async () => {
        throw new Error(`Datei nicht lesbar: ${PRIVATE_TOOL_OUTPUT}`)
      }),
    })
    offer(failing)
    const external = vi.fn().mockResolvedValueOnce(call('c1', failing.name)).mockResolvedValueOnce(answer('Fertig.'))
    await run({ inferenceGateway: gateway('laravel_proxy', external) })
    expect(feedback(external.mock.calls[1]![0], failing.name)).toEqual([WITHHELD_FAILURE])
    expect(JSON.stringify(external.mock.calls)).not.toContain(PRIVATE_TOOL_OUTPUT)
    expect(mocks.updateToolCallStatus).toHaveBeenCalledWith('p1', expect.any(String), 'failed')

    const local = vi.fn().mockResolvedValueOnce(call('c1', failing.name)).mockResolvedValueOnce(answer('Fertig.'))
    await run({ inferenceGateway: gateway('local_llama_cpp', local) })
    expect(feedback(local.mock.calls[1]![0], failing.name)).toEqual([
      expect.objectContaining({ ok: false, error: expect.stringContaining(PRIVATE_TOOL_OUTPUT) }),
    ])
  })

  it('keeps only the structured code of a failed device-local call, never its text or exit details', async () => {
    const failing = probeTool({
      name: 'private_check',
      retentionPolicy: 'local_only',
      execute: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, code: 'permission_denied', error: `Kein Zugriff: ${PRIVATE_TOOL_OUTPUT}` })
        .mockResolvedValueOnce({ ok: false, code: 1, stderr: PRIVATE_TOOL_OUTPUT }),
    })
    offer(failing)
    const stream = vi
      .fn()
      .mockResolvedValueOnce(call('x1', failing.name, { attempt: 1 }))
      .mockResolvedValueOnce(call('x2', failing.name, { attempt: 2 }))
      .mockResolvedValueOnce(answer('Fertig.'))
    const result = await run({ inferenceGateway: gateway('laravel_proxy', stream) })
    expect(result.toolFailures).toBe(2)
    expect(feedback(stream.mock.calls[2]![0], failing.name)).toEqual([
      { ...WITHHELD_FAILURE, output: { ...WITHHELD_FAILURE.output, error_code: 'permission_denied' } },
      WITHHELD_FAILURE,
    ])
    expect(JSON.stringify(stream.mock.calls)).not.toContain(PRIVATE_TOOL_OUTPUT)
  })

  it('also withholds the replay of an earlier device-local write result, and says it already ran', async () => {
    const writer = probeTool({
      name: 'private_write',
      mutating: true,
      effects: ['write'],
      retentionPolicy: 'local_only',
      execute: vi.fn(async () => ({ written: PRIVATE_TOOL_OUTPUT })),
    })
    offer(writer)
    const stream = vi
      .fn()
      .mockResolvedValueOnce(call('w1', writer.name, { value: 1 }))
      .mockResolvedValueOnce(call('w2', writer.name, { value: 1 }))
      .mockResolvedValueOnce(answer('Fertig.'))
    const result = await run({ inferenceGateway: gateway('laravel_proxy', stream) })
    expect(writer.execute).toHaveBeenCalledOnce()
    expect(result.toolSuccesses).toBe(2)
    expect(feedback(stream.mock.calls[2]![0], writer.name)).toEqual([
      WITHHELD,
      { ...WITHHELD, output: { ...WITHHELD.output, alreadyCompleted: true } },
    ])
    expect(JSON.stringify(stream.mock.calls)).not.toContain(PRIVATE_TOOL_OUTPUT)
  })

  it('reports the real status, never failure, in the fallback after an empty Claude round', async () => {
    const writer = probeTool({
      name: 'private_write',
      mutating: true,
      effects: ['write'],
      retentionPolicy: 'local_only',
      execute: vi.fn(async () => ({ written: PRIVATE_TOOL_OUTPUT })),
    })
    offer(writer)
    const stream = vi.fn().mockResolvedValueOnce(call('w1', writer.name)).mockResolvedValueOnce(answer(''))
    const result = await run({ inferenceGateway: gateway('laravel_proxy', stream) })
    expect(result.interrupted?.code).toBe('runtime_empty_response')
    expect(result.toolSuccesses).toBe(1)
    expect(result.finalText).toContain(
      'Tool private_write wurde erfolgreich ausgeführt. Das Ergebnis bleibt auf diesem Gerät.'
    )
    expect(result.finalText).not.toContain('private_write fehlgeschlagen')
    expect(result.finalText).not.toContain(PRIVATE_TOOL_OUTPUT)

    const failing = probeTool({
      name: 'private_check',
      retentionPolicy: 'local_only',
      execute: vi.fn(async () => {
        throw new Error(`Datei nicht lesbar: ${PRIVATE_TOOL_OUTPUT}`)
      }),
    })
    offer(failing)
    const second = vi.fn().mockResolvedValueOnce(call('c1', failing.name)).mockResolvedValueOnce(answer(''))
    const failed = await run({ inferenceGateway: gateway('laravel_proxy', second) })
    expect(failed.finalText).toContain('Tool private_check fehlgeschlagen. Die Fehlerdetails bleiben auf diesem Gerät.')
    expect(failed.finalText).not.toContain(PRIVATE_TOOL_OUTPUT)
  })

  it('answers a repeated read of a withheld tool without quoting the stored observation', async () => {
    const workspace = probeTool({ name: 'workspace_get', retentionPolicy: 'local_only' })
    offer(workspace)
    const repeated = () => {
      const stream = vi.fn()
      for (let index = 1; index <= 4; index++) stream.mockResolvedValueOnce(call(`g${index}`, workspace.name))
      return stream.mockResolvedValueOnce(answer('Fertig.'))
    }
    const external = repeated()
    await run({ maxRounds: 6, inferenceGateway: gateway('laravel_proxy', external) })
    // The fourth identical read is answered by the recovery guard from the stored third result.
    expect(workspace.execute).toHaveBeenCalledTimes(3)
    const received = feedback(external.mock.calls[4]![0], workspace.name)
    expect(received.slice(0, 3)).toEqual([WITHHELD, WITHHELD, WITHHELD])
    expect(received[3]).toMatchObject({ ok: false, output: { code: 'tool_read_loop', executed: false } })
    expect(received[3]).not.toHaveProperty('output.previous_observation')
    expect(JSON.stringify(external.mock.calls)).not.toContain(PRIVATE_TOOL_OUTPUT)

    // The local model keeps the earlier observation it already saw.
    const local = repeated()
    await run({ maxRounds: 6, inferenceGateway: gateway('local_llama_cpp', local) })
    expect(feedback(local.mock.calls[4]![0], workspace.name)[3]).toMatchObject({
      ok: false,
      output: { code: 'tool_read_loop', previous_observation: { text: PRIVATE_TOOL_OUTPUT } },
    })
  })

  it('tells the person on the approval card what Claude still learns about a withheld call', () => {
    expect(EXTERNAL_RESULT_WITHHELD_NOTICE).toContain('bleibt auf diesem Gerät')
    expect(EXTERNAL_RESULT_WITHHELD_NOTICE).toContain('ob der Aufruf erfolgreich war')
  })
})

describe('approval notices for a tool session', () => {
  const session = (): AgentToolSession => ({
    queue: vi.fn(),
    update: vi.fn(),
    approve: vi.fn(async () => true),
    humanApproval: true,
  })

  it.each([
    [
      'a withheld result in a Claude-led run',
      { retentionPolicy: 'local_only' as const },
      'laravel_proxy' as const,
      EXTERNAL_RESULT_WITHHELD_NOTICE,
    ],
    [
      'a result with an external branch in a Claude-led run',
      { retentionPolicy: 'local_only' as const, externalSafe: true },
      'laravel_proxy' as const,
      EXTERNAL_RESULT_NOTICE,
    ],
    [
      'a device-local result in a local run',
      { dataHandling: 'ephemeral' as const },
      'local_llama_cpp' as const,
      LOCAL_RESULT_NOTICE,
    ],
    ['a shareable result in a local run', {}, 'local_llama_cpp' as const, ''],
  ])('hands the queued call the card notice for %s', async (_label, patch, target, notice) => {
    const tool = probeTool({ ...patch, requiresApproval: true })
    offer(tool)
    const toolSession = session()
    const stream = vi.fn().mockResolvedValueOnce(call('n1', tool.name)).mockResolvedValueOnce(answer('Fertig.'))
    await run({ toolSession, inferenceGateway: gateway(target, stream) })
    expect(toolSession.queue).toHaveBeenCalledWith(expect.objectContaining({ id: 'n1', name: tool.name, notice }))
    expect(toolSession.approve).toHaveBeenCalledOnce()
  })

  it('names the durable active memory before a person approves memory_remember', async () => {
    offer(rememberTool)
    mocks.memory.remember.mockResolvedValue(memoryRecord({ writeIntent: 'system', visibility: 'private' }))
    const toolSession = session()
    const stream = vi
      .fn()
      .mockResolvedValueOnce(call('m1', 'memory_remember', { content: 'Antworten kurz halten.', priority: 'normal' }))
      .mockResolvedValueOnce(answer('Gemerkt.'))
    await run({ toolSession, inferenceGateway: gateway('local_llama_cpp', stream) })
    expect(toolSession.queue).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'memory_remember', notice: MEMORY_REMEMBER_NOTICE })
    )
    expect(mocks.memory.remember).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ writeIntent: 'system' }))
  })
})

describe('trace events carry the data classification of the resolved tool', () => {
  it('lets the trace reduce per-run tools outside the registry', async () => {
    vi.mocked(traceEnabled).mockResolvedValue(true)
    const research = probeTool({ name: 'research_read', retentionPolicy: 'local_only' })
    const shared = probeTool({ name: 'shared_read' })
    offer(shared)
    const stream = vi
      .fn()
      .mockResolvedValueOnce(call('r1', research.name, { source: 'https://example.test' }))
      .mockResolvedValueOnce(call('s1', shared.name))
      .mockResolvedValueOnce(answer('Fertig.'))
    await run({ additionalTools: [research], inferenceGateway: gateway('laravel_proxy', stream) })
    const owner = 'test-external-egress'
    const events = vi
      .mocked(recordTrace)
      .mock.calls.filter(([kind]) => kind === 'tool.request' || kind === 'tool.response')
    expect(events).toEqual([
      [
        'tool.request',
        expect.objectContaining({
          callId: 'r1',
          tool: 'research_read',
          dataHandling: 'ephemeral',
          retentionPolicy: 'local_only',
        }),
        owner,
      ],
      [
        'tool.response',
        expect.objectContaining({
          callId: 'r1',
          tool: 'research_read',
          status: 'executed',
          dataHandling: 'ephemeral',
          retentionPolicy: 'local_only',
        }),
        owner,
      ],
      [
        'tool.request',
        expect.objectContaining({
          callId: 's1',
          tool: 'shared_read',
          dataHandling: 'syncable',
          retentionPolicy: undefined,
        }),
        owner,
      ],
      [
        'tool.response',
        expect.objectContaining({
          callId: 's1',
          tool: 'shared_read',
          dataHandling: 'syncable',
          retentionPolicy: undefined,
        }),
        owner,
      ],
    ])
  })
})

describe('host-owned approval and provenance in the tool context', () => {
  const approvalTool = () =>
    probeTool({
      name: 'project_note_write',
      mutating: true,
      requiresApproval: true,
      effects: ['write'],
      execute: vi.fn(async () => ({ ok: true })),
    })
  const session = (humanApproval?: boolean): AgentToolSession => ({
    queue: vi.fn(),
    update: vi.fn(),
    approve: vi.fn(async () => true),
    ...(humanApproval === undefined ? {} : { humanApproval }),
  })

  it.each([
    ['a person approving the card', { mode: 'act' as const }, false, true],
    ['auto execution', { mode: 'act' as const }, true, false],
    ['full access', { mode: 'unrestricted' as const }, false, false],
    ['an automatic tool session', { mode: 'act' as const, toolSession: session() }, false, false],
    ['a tool session that asks a person', { mode: 'act' as const, toolSession: session(true) }, false, true],
  ])('marks the call human-approved only for %s', async (_label, options, autoExecute, approved) => {
    const tool = approvalTool()
    offer(tool)
    mocks.loadExecutionPolicy.mockResolvedValue({ autoExecuteMutatingTools: autoExecute })
    mocks.awaitApproval.mockResolvedValue(true)
    const stream = vi
      .fn()
      .mockResolvedValueOnce(call('a1', tool.name, { note: 'x' }))
      .mockResolvedValueOnce(answer('Fertig.'))
    await run({
      ...options,
      conversationId: 'chat-option',
      triggerMessageId: 'user-message-1',
      execution: executionGate.capture(undefined, { projectId: 'p1', conversationId: 'chat-scope' }),
      inferenceGateway: gateway('local_llama_cpp', stream),
    })
    expect(tool.execute).toHaveBeenCalledOnce()
    expect(executedContext(tool)).toMatchObject({
      humanApproved: approved,
      triggerMessageId: 'user-message-1',
      // The bound execution scope wins over the option.
      conversationId: 'chat-scope',
    })
  })
})

describe('memory_remember in the agent loop', () => {
  const rememberCall = () => call('m1', 'memory_remember', { content: 'Antworten kurz halten.', priority: 'normal' })

  it('is never auto-executed, and a person-approved note stays an active record with chat provenance', async () => {
    offer(rememberTool)
    mocks.loadExecutionPolicy.mockResolvedValue({ autoExecuteMutatingTools: true })
    mocks.awaitApproval.mockResolvedValue(true)
    mocks.memory.remember.mockResolvedValue(memoryRecord({ writeIntent: 'system', visibility: 'private' }))
    const stream = vi.fn().mockResolvedValueOnce(rememberCall()).mockResolvedValueOnce(answer('Gemerkt.'))
    await run({
      conversationId: 'chat-1',
      runId: 'run-1',
      triggerMessageId: 'user-message-1',
      inferenceGateway: gateway('local_llama_cpp', stream),
    })
    expect(mocks.awaitApproval).toHaveBeenCalledOnce()
    expect(mocks.memory.remember).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        writeIntent: 'system',
        sessionId: 'chat-1',
        origin: { role: 'assistant', conversationId: 'chat-1', runId: 'run-1', messageId: 'user-message-1' },
      })
    )
  })

  it('opts out through its own flag, not through its risk or effects', () => {
    const candidate = {
      mode: 'act' as const,
      mutating: rememberTool.mutating,
      requiresApproval: rememberTool.requiresApproval,
      risk: rememberTool.risk,
      scope: rememberTool.scope,
      effects: rememberTool.effects,
    }
    const enabled = { autoExecuteMutatingTools: true }
    expect(canAutoExecuteTool(enabled, { ...candidate, autoExecute: rememberTool.autoExecute })).toBe(false)
    expect(canAutoExecuteTool(enabled, candidate)).toBe(true)
  })

  it('stores only a candidate under full access and nothing while automatic remembering is off', async () => {
    offer(rememberTool)
    mocks.memory.remember.mockResolvedValue(
      memoryRecord({ status: 'candidate', writeIntent: 'inferred', visibility: 'private' })
    )
    const first = vi.fn().mockResolvedValueOnce(rememberCall()).mockResolvedValueOnce(answer('Vorgeschlagen.'))
    await run({ mode: 'unrestricted', inferenceGateway: gateway('local_llama_cpp', first) })
    expect(mocks.awaitApproval).not.toHaveBeenCalled()
    expect(mocks.memory.remember).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ writeIntent: 'inferred' }))
    expect(feedback(first.mock.calls[1]![0], 'memory_remember')).toEqual([
      expect.objectContaining({ ok: true, output: expect.objectContaining({ status: 'candidate' }) }),
    ])

    mocks.memory.remember.mockClear()
    mocks.getMemoryPrefs.mockResolvedValue({ inject: true, injectCount: 5, autoRemember: false })
    const second = vi.fn().mockResolvedValueOnce(rememberCall()).mockResolvedValueOnce(answer('Nicht gespeichert.'))
    await run({ mode: 'unrestricted', inferenceGateway: gateway('local_llama_cpp', second) })
    expect(mocks.memory.remember).not.toHaveBeenCalled()
    expect(feedback(second.mock.calls[1]![0], 'memory_remember')).toEqual([
      expect.objectContaining({
        ok: true,
        output: expect.objectContaining({ status: 'skipped', saved_locally: false }),
      }),
    ])
  })
})
