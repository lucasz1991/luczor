import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemoryRecord } from '@/services/memory/luczorMemory'

const mocks = vi.hoisted(() => ({ recall: vi.fn(), recallLocal: vi.fn(), analyze: vi.fn(), remember: vi.fn() }))
const prefs = vi.hoisted(() => ({ getMemoryPrefs: vi.fn(), memoryUseServer: vi.fn() }))
vi.mock('@/services/memory/luczorMemory', () => ({
  luczorMemory: mocks,
  getMemoryPrefs: prefs.getMemoryPrefs,
  memoryUseServer: prefs.memoryUseServer,
}))

import {
  memoryTools,
  RECALL_INJECT_OFF_NOTE,
  RECALL_SERVER_OFF_NOTE,
  REMEMBER_CANDIDATE_NOTE,
  REMEMBER_SWITCHED_OFF_NOTE,
} from '@/services/tools/memory'
import { validateToolArguments } from '@/services/tools/validateArguments'

const tool = memoryTools[0]!
const CONTEXT = { projectId: 'project-1' }

// The real write planner, loaded once outside every test's own time budget: transforming the real
// luczorMemory graph takes seconds while the complete suite transforms many dependencies concurrently.
let planMemoryWrite: (typeof import('@/services/memory/luczorMemory'))['planMemoryWrite']
let containsSensitiveMemoryData: (typeof import('@/services/memory/luczorMemory'))['containsSensitiveMemoryData']
beforeAll(async () => {
  ;({ planMemoryWrite, containsSensitiveMemoryData } = await vi.importActual<
    typeof import('@/services/memory/luczorMemory')
  >('@/services/memory/luczorMemory'))
}, 30_000)

function memory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: 'remembered-rule',
    principalId: 'account-private',
    dataset: 'internal-dataset',
    scope: 'project',
    content: 'Antworten kurz halten.',
    contentHash: 'internal-hash',
    type: 'preference',
    source: 'user',
    tags: ['Stil'],
    featureKey: 'answer.length',
    visibility: 'syncable',
    status: 'active',
    retention: 'durable',
    sensitivity: 'normal',
    writeIntent: 'explicit',
    importance: 0.9,
    confidence: 0.9,
    createdAt: 1,
    updatedAt: 1,
    projectId: 'project-1',
    provenance: { source_ref: 'private-source-reference' },
    meta: { path: 'E:\\private\\notes.md', internal: 'private-metadata' },
    ...overrides,
  }
}

describe('provider-safe explicit memory recall tool', () => {
  it('accepts bounded model classifications but rejects asserted evidence and ownership', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    mocks.remember.mockResolvedValue(memory())
    const classification = {
      kind: 'decision',
      categories: [['Software', 'Backend']],
      tags: ['migration'],
      interest: 0.4,
    }
    expect(() =>
      validateToolArguments(remember.parameters, {
        content: 'Die Migration bleibt reversibel.',
        priority: 'normal',
        classification,
      })
    ).not.toThrow()
    await remember.execute(
      { content: 'Die Migration bleibt reversibel.', priority: 'normal', classification },
      { ...CONTEXT, toolSessionId: 'run-a' }
    )
    expect(mocks.remember).toHaveBeenCalledWith(
      expect.objectContaining({ classification, sourceRef: 'run-a', source: 'assistant', writeIntent: 'inferred' })
    )
    for (const forbidden of [
      { evidence: { status: 'source_backed' } },
      { projectId: 'foreign' },
      { confirmed: true },
    ]) {
      await expect(
        remember.execute({ content: 'Claim', priority: 'normal', classification: forbidden }, CONTEXT)
      ).rejects.toThrow('invalid_memory_classification')
    }
    expect(mocks.remember).toHaveBeenCalledTimes(1)
  })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.recall.mockResolvedValue([memory()])
    mocks.recallLocal.mockResolvedValue([
      memory({ source: 'assistant', writeIntent: 'system', confidence: 0.35, visibility: 'private' }),
    ])
    prefs.getMemoryPrefs.mockResolvedValue({ inject: true, injectCount: 5, autoRemember: true })
    prefs.memoryUseServer.mockResolvedValue(true)
  })

  it('exposes one read-only ephemeral search without model-selected project or account identifiers', () => {
    expect(memoryTools).toHaveLength(3)
    expect(tool).toMatchObject({
      name: 'memory_recall',
      mutating: false,
      requiresApproval: false,
      dataHandling: 'ephemeral',
      effects: ['read'],
      // Its external branch reads only provider-safe shared memory.
      externalSafe: true,
    })
    expect(tool.parameters).toMatchObject({ additionalProperties: false, required: ['query'] })
    expect(JSON.stringify(tool.parameters)).not.toMatch(/project_id|projectId|principal|dataset|user_id/u)
  })

  it('uses the active project and returns only compact public evidence fields', async () => {
    const result = await tool.execute({ query: '  Antwortlänge  ' }, CONTEXT)
    expect(mocks.recall).toHaveBeenCalledExactlyOnceWith({
      query: 'Antwortlänge',
      scope: 'project',
      projectId: 'project-1',
      limit: 7,
    })
    expect(result).toEqual({
      scope: 'project',
      truncated: false,
      memories: [
        {
          id: 'remembered-rule',
          content: 'Antworten kurz halten.',
          type: 'preference',
          source: 'user',
          confidence: 0.9,
          write_intent: 'explicit',
          priority: 'high',
          priority_label: 'Wichtig',
          tags: ['Stil'],
          feature_key: 'answer.length',
        },
      ],
    })
    expect(JSON.stringify(result)).not.toMatch(/principal|dataset|contentHash|provenance|private|meta|projectId/u)
  })

  it('retrieves user preferences without leaking or attaching the current project partition', async () => {
    await tool.execute({ query: 'Sprache', scope: 'user', limit: 20 }, CONTEXT)
    expect(mocks.recall).toHaveBeenCalledExactlyOnceWith({ query: 'Sprache', scope: 'user', limit: 21 })
  })

  it('retrieves private AI notes only for a host-selected local target and never forwards its query', async () => {
    const result = await tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget: 'local' })
    expect(mocks.recallLocal).toHaveBeenCalledExactlyOnceWith({
      query: 'Antwort',
      scope: 'project',
      projectId: 'project-1',
      limit: 7,
    })
    expect(mocks.recall).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      memories: [expect.objectContaining({ source: 'assistant', confidence: 0.35, write_intent: 'system' })],
    })
    mocks.recallLocal.mockClear()
    await tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget: 'external' })
    expect(mocks.recallLocal).not.toHaveBeenCalled()
    expect(mocks.recall).toHaveBeenCalledOnce()
  })

  it('passes the run conversation as session only to device-local recall', async () => {
    await tool.execute(
      { query: 'Antwort' },
      { ...CONTEXT, inferenceTarget: 'local', conversationId: 'chat-1', toolSessionId: 'run-1' }
    )
    expect(mocks.recallLocal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ query: 'Antwort', projectId: 'project-1', sessionId: 'chat-1' })
    )
    // A run that only carries its execution ticket still recalls its own chat.
    mocks.recallLocal.mockClear()
    const execution = {
      sessionId: 'gate',
      generation: 1,
      signal: new AbortController().signal,
      scope: { projectId: 'project-1', conversationId: 'chat-2', runId: 'run-2' },
    }
    await tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget: 'local', execution })
    expect(mocks.recallLocal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'chat-2' }))
    // Shared recall keeps its unscoped partition: a session would also change its tombstone matching.
    await tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget: 'external', conversationId: 'chat-1' })
    expect(mocks.recall).toHaveBeenCalledExactlyOnceWith({
      query: 'Antwort',
      scope: 'project',
      projectId: 'project-1',
      limit: 7,
    })
  })

  it.each(['local', 'external'] as const)(
    'returns no memories while memory injection is switched off: %s',
    async inferenceTarget => {
      prefs.getMemoryPrefs.mockResolvedValue({ inject: false, injectCount: 5, autoRemember: true })
      await expect(tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget })).resolves.toEqual({
        scope: 'project',
        memories: [],
        truncated: false,
        note: RECALL_INJECT_OFF_NOTE,
      })
      expect(mocks.recall).not.toHaveBeenCalled()
      expect(mocks.recallLocal).not.toHaveBeenCalled()
    }
  )

  it('keeps memories away from an external model while server memory is switched off', async () => {
    prefs.memoryUseServer.mockResolvedValue(false)
    await expect(
      tool.execute({ query: 'Antwort', scope: 'user' }, { ...CONTEXT, inferenceTarget: 'external' })
    ).resolves.toEqual({ scope: 'user', memories: [], truncated: false, note: RECALL_SERVER_OFF_NOTE })
    expect(mocks.recall).not.toHaveBeenCalled()
    // Device-local recall does not depend on the server switch.
    await tool.execute({ query: 'Antwort' }, { ...CONTEXT, inferenceTarget: 'local' })
    expect(mocks.recallLocal).toHaveBeenCalledOnce()
  })

  it('requests one record more than the limit to report further matches', async () => {
    mocks.recall.mockResolvedValueOnce([
      memory({ id: 'a', content: 'Erste Regel.' }),
      memory({ id: 'b', content: 'Zweite Regel.' }),
      memory({ id: 'c', content: 'Dritte Regel.' }),
    ])
    const more = (await tool.execute({ query: 'Regel', limit: 2 }, CONTEXT)) as {
      memories: Array<{ id: string }>
      truncated: boolean
    }
    expect(mocks.recall).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }))
    expect(more.memories.map(item => item.id)).toEqual(['a', 'b'])
    expect(more.truncated).toBe(true)
    mocks.recall.mockResolvedValueOnce([
      memory({ id: 'a', content: 'Erste Regel.' }),
      memory({ id: 'b', content: 'Zweite Regel.' }),
    ])
    await expect(tool.execute({ query: 'Regel', limit: 2 }, CONTEXT)).resolves.toMatchObject({ truncated: false })
  })

  it('accepts the grammar-compatible search boundary in both schema and execution', async () => {
    const args = { query: 'a'.repeat(1999) }
    expect(tool.parameters).toMatchObject({ properties: { query: { minLength: 1, maxLength: 1999 } } })
    expect(() => validateToolArguments(tool.parameters, args)).not.toThrow()
    await tool.execute(args, CONTEXT)
    expect(mocks.recall).toHaveBeenCalledExactlyOnceWith({
      ...args,
      scope: 'project',
      projectId: 'project-1',
      limit: 7,
    })
  })

  it('rejects the b10809 grammar boundary before schema dispatch or memory I/O', async () => {
    const args = { query: 'a'.repeat(2000) }
    expect(() => validateToolArguments(tool.parameters, args)).toThrow('Textlänge')
    await expect(tool.execute(args, CONTEXT)).rejects.toThrow('between 1 and 1999 characters')
    expect(mocks.recall).not.toHaveBeenCalled()
  })

  it.each([
    {},
    { query: null },
    { query: 7 },
    { query: '' },
    { query: '   ' },
    { query: '!!!' },
    { query: 'a'.repeat(2001) },
    { query: 'Text\u0000' },
    { query: 'Text', scope: 'private' },
    { query: 'Text', scope: null },
    { query: 'Text', scope: 'global' },
    { query: 'Text', limit: 0 },
    { query: 'Text', limit: 21 },
    { query: 'Text', limit: 1.5 },
    { query: 'Text', limit: '6' },
    { query: 'Text', limit: Number.NaN },
    { query: 'Text', limit: Infinity },
    { query: 'Text', project_id: 'other-project' },
    { query: 'Text', principalId: 'other-account' },
    { query: 'Text', include_private: true },
    { query: 'Text', sessionId: 'model-chosen-chat' },
  ])('rejects invalid arguments before any memory or network I/O: %j', async args => {
    await expect(tool.execute(args, CONTEXT)).rejects.toThrow()
    expect(mocks.recall).not.toHaveBeenCalled()
    expect(prefs.getMemoryPrefs).not.toHaveBeenCalled()
  })

  it('requires an active project for project scope', async () => {
    await expect(tool.execute({ query: 'Navigation' }, { projectId: '' })).rejects.toThrow('active project')
    expect(mocks.recall).not.toHaveBeenCalled()
  })

  it('redacts absolute paths inside otherwise eligible content and tags', async () => {
    mocks.recall.mockResolvedValue([
      memory({
        content: 'Der Ordner liegt in E:\\private\\reports.',
        tags: ['E:\\private\\reports'],
      }),
    ])
    const result = await tool.execute({ query: 'Ordner' }, CONTEXT)
    expect(JSON.stringify(result)).not.toContain('private')
    expect(JSON.stringify(result)).not.toContain('E:')
  })

  it('bounds the complete response and reports truncation instead of cutting JSON in the agent loop', async () => {
    mocks.recall.mockResolvedValue(
      Array.from({ length: 20 }, (_, index) => memory({ id: `memory-${index}`, content: 'Antwort '.repeat(500) }))
    )
    const result = await tool.execute({ query: 'Antwort', limit: 20 }, CONTEXT)
    expect(result).toMatchObject({ truncated: true })
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(7000)
    expect(JSON.parse(JSON.stringify(result)).memories.length).toBeGreaterThan(0)
  })

  it('returns explicit empty evidence and propagates a failed principal check', async () => {
    mocks.recall.mockResolvedValueOnce([])
    await expect(tool.execute({ query: 'Unbekannt' }, CONTEXT)).resolves.toEqual({
      scope: 'project',
      memories: [],
      truncated: false,
    })
    mocks.recall.mockRejectedValueOnce(new Error('verified account unavailable'))
    await expect(tool.execute({ query: 'Navigation' }, CONTEXT)).rejects.toThrow('verified account unavailable')
  })

  it('analyzes only the selected personal scope without a model-selected account or project', async () => {
    const analyze = memoryTools.find(item => item.name === 'memory_analyze')!
    mocks.analyze.mockResolvedValue({
      local: {
        scope: 'user',
        analyzed: 0,
        truncated: false,
        priorities: {},
        duplicates: [],
        possible_conflicts: [],
        candidate_count: 0,
        expired_count: 0,
        review_count: 0,
        recommendations: [],
      },
      server: null,
    })
    await analyze.execute({ scope: 'user' }, CONTEXT)
    expect(mocks.analyze).toHaveBeenCalledExactlyOnceWith('user', {})
    await expect(analyze.execute({ scope: 'user', user_id: 2 }, CONTEXT)).rejects.toThrow()
    // No external branch: the agent loop keeps its result away from an external model.
    expect(analyze.externalSafe).toBeUndefined()
  })

  it('stores an unapproved note as a candidate without inventing user confirmation', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    expect(remember).toMatchObject({
      mutating: true,
      requiresApproval: true,
      dataHandling: 'ephemeral',
      autoExecute: false,
      externalSafe: true,
    })
    mocks.remember.mockResolvedValue(memory({ status: 'candidate', writeIntent: 'inferred', visibility: 'private' }))
    const result = await remember.execute({ content: 'Antworten kurz halten.', priority: 'high' }, CONTEXT)
    expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: 'project-1',
        scope: 'project',
        priority: 'high',
        writeIntent: 'inferred',
        source: 'assistant',
        confidence: 0.35,
        visibility: 'private',
        retention: 'durable',
        provenance: expect.objectContaining({ storage_basis: 'awaiting_review' }),
      })
    )
    expect(result).toMatchObject({ status: 'candidate', message: REMEMBER_CANDIDATE_NOTE })
    await expect(
      remember.execute({ content: 'Andere Daten', priority: 'critical', projectId: 'p2' }, CONTEXT)
    ).rejects.toThrow()
  })

  it('keeps an approved note an active private record with host-supplied chat provenance', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    mocks.remember.mockResolvedValue(memory({ status: 'active', writeIntent: 'system', visibility: 'private' }))
    const execution = {
      sessionId: 'gate',
      generation: 1,
      signal: new AbortController().signal,
      scope: { projectId: 'project-1', conversationId: 'chat-1', runId: 'run-1' },
    }
    const result = await remember.execute(
      { content: 'Antworten kurz halten.', priority: 'normal' },
      {
        ...CONTEXT,
        inferenceTarget: 'local',
        execution,
        conversationId: 'chat-1',
        triggerMessageId: 'user-message-1',
        toolSessionId: 'run-1',
        humanApproved: true,
      }
    )
    expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        writeIntent: 'system',
        visibility: 'private',
        retention: 'durable',
        source: 'assistant',
        sessionId: 'chat-1',
        sourceRef: 'run-1',
        provenance: { generated_locally: true, storage_basis: 'user_approval' },
        origin: { role: 'assistant', conversationId: 'chat-1', runId: 'run-1', messageId: 'user-message-1' },
      })
    )
    expect(result).toMatchObject({ id: 'remembered-rule', status: 'active', saved_locally: true })
    expect(result).not.toHaveProperty('message')
  })

  it('never takes provenance or approval from model arguments', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    for (const extra of [{ messageId: 'forged' }, { conversation_id: 'other-chat' }, { approved: true }]) {
      await expect(remember.execute({ content: 'Regel', priority: 'normal', ...extra }, CONTEXT)).rejects.toThrow()
    }
    expect(mocks.remember).not.toHaveBeenCalled()
  })

  it('skips an unapproved note entirely while automatic remembering is switched off', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    prefs.getMemoryPrefs.mockResolvedValue({ inject: true, injectCount: 5, autoRemember: false })
    await expect(remember.execute({ content: 'Regel', priority: 'normal' }, CONTEXT)).resolves.toEqual({
      status: 'skipped',
      saved_locally: false,
      message: REMEMBER_SWITCHED_OFF_NOTE,
    })
    expect(mocks.remember).not.toHaveBeenCalled()
    // The person's own approval of this exact call is not automatic remembering.
    mocks.remember.mockResolvedValue(memory({ status: 'active', writeIntent: 'system', visibility: 'private' }))
    await remember.execute({ content: 'Regel', priority: 'normal' }, { ...CONTEXT, humanApproved: true })
    expect(mocks.remember).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ writeIntent: 'system' }))
  })

  it('gives an external model the status receipt without the local record id', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    mocks.remember.mockResolvedValue(memory({ status: 'active', writeIntent: 'system', visibility: 'private' }))
    const result = await remember.execute(
      { content: 'Regel', priority: 'normal' },
      { ...CONTEXT, inferenceTarget: 'external', humanApproved: true }
    )
    expect(result).toEqual({
      priority: 'normal',
      priority_label: expect.any(String),
      status: 'active',
      saved_locally: true,
      server_sync: 'local_only',
    })
    expect(mocks.remember).toHaveBeenCalledWith(
      expect.objectContaining({ provenance: expect.objectContaining({ generated_locally: false }) })
    )
  })

  it('chooses write intents that the real write planner turns into candidate and active records', async () => {
    const remember = memoryTools.find(item => item.name === 'memory_remember')!
    mocks.remember.mockResolvedValue(memory())
    await remember.execute({ content: 'Die Migration bleibt reversibel.', priority: 'normal' }, CONTEXT)
    await remember.execute(
      { content: 'Die Migration bleibt reversibel.', priority: 'normal' },
      { ...CONTEXT, humanApproved: true }
    )
    const [unapproved, approved] = mocks.remember.mock.calls.map(([input]) => planMemoryWrite(input))
    expect(unapproved).toMatchObject({ status: 'candidate', visibility: 'private', retention: 'durable' })
    expect(approved).toMatchObject({ status: 'active', visibility: 'private', retention: 'durable', localOnly: true })
    // The store scans provenance keys for secret terms; a key like "storage_authorization" made every
    // memory_remember write secret and session-only, so the note was never kept.
    for (const [input] of mocks.remember.mock.calls) {
      expect(containsSensitiveMemoryData({ content: input.content, provenance: input.provenance })).toBe(false)
    }
  })
})
