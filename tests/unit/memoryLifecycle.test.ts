import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  files: new Map<string, Map<string, unknown>>(),
  account: vi.fn(),
  workspacePrincipal: vi.fn(),
  repository: vi.fn(),
  fetch: vi.fn(),
}))
vi.mock('@/services/memory/memoryStateFile', async importOriginal =>
  (await import('./support/memoryStateFileStoreBridge')).memoryStateFileStoreBridge(await importOriginal())
)
vi.mock('@tauri-apps/plugin-store', () => ({
  Store: {
    load: async (filename: string) => {
      let values = mocks.files.get(filename)
      if (!values) {
        values = new Map()
        mocks.files.set(filename, values)
      }
      return {
        get: async (key: string) => values.get(key),
        set: async (key: string, value: unknown) => values.set(key, value),
        delete: async (key: string) => values.delete(key),
        save: async () => undefined,
      }
    },
  },
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (command: string) => {
    if (command === 'memory_key_get_or_create') return '12'.repeat(32)
    throw new Error(`Unexpected command ${command}`)
  },
}))
vi.mock('@/services/accountPrincipal', () => ({ getVerifiedAccountSnapshot: mocks.account }))
vi.mock('@/services/projectWorkspace', () => ({ resolveWorkspacePrincipalId: mocks.workspacePrincipal }))
vi.mock('@/services/repositoryGraph', () => ({ buildLocalRepositoryContext: mocks.repository }))
vi.mock('@/services/memory/preparedContext', () => ({ preparedContextFragments: async () => [] }))

import { captureAutomaticChatMemory } from '@/services/memory/chatContext'
import { LuczorMemoryService, luczorMemory, type MemoryRecord } from '@/services/memory/luczorMemory'
import { captureMemoryMetadata, memoryMetadataOf } from '@/services/memory/memoryMetadata'
import { canReuseMemory } from '@/services/memory/memoryPolicy'
import { buildLocalPromptContextDetails } from '@/services/contextController'
import { memoryTools } from '@/services/tools/memory'
import { state as appState } from '@/state/store'
import type { Project } from '@/state/types'

const PROJECT = 'review-project'
const PRINCIPAL = 'device-local'
const DATASET = `tenant:local:user:${PRINCIPAL}:project:${PROJECT}`
const USER_DATASET = `tenant:local:user:${PRINCIPAL}:private`
const DAY = 24 * 60 * 60_000

type Loose<T> = Record<string, unknown> & T
type StoredState = {
  records: MemoryRecord[]
  outbox: Array<Loose<{ recordId: string; operation: string }>>
  tombstones: Array<Loose<{ recordId: string; serverId?: string; scope: string; projectId?: string }>>
  rejectedCaptures?: Array<Loose<{ contentHash: string }>>
  migrations?: string[]
  captureCoverage?: Array<
    Loose<{ messageId: string; spans: Array<Loose<{ status: string; reason?: string; recordId?: string }>> }>
  >
  maintenance?: Record<string, Loose<{ artifacts: Array<Loose<{ id: string }>> }>>
  synchronization?: Array<Loose<{ metadataConflicts: Array<Loose<{ recordId: string }>> }>>
  captureQueue?: MemoryRecord[]
}

// The encrypted envelope of the production store, with the test key the mocked keychain returns.
const keyBytes = Uint8Array.from('12'.repeat(32).match(/.{2}/gu)!, value => Number.parseInt(value, 16))
const additionalData = new TextEncoder().encode('luczor-memory-state-v3')
const memoryKey = (usage: KeyUsage) => crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, [usage])
const toBase64 = (bytes: Uint8Array) => {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}
const fromBase64 = (value: string) => Uint8Array.from(atob(value), character => character.charCodeAt(0))

/** Seeds the encrypted store with an earlier state, e.g. a backlog from before this version. */
async function seedState(state: Record<string, unknown>): Promise<void> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plaintext = new TextEncoder().encode(
    JSON.stringify({ version: 2, records: [], outbox: [], tombstones: [], ...state })
  )
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await memoryKey('encrypt'), plaintext)
  )
  mocks.files.set(
    'luczor.memory.json',
    new Map([
      [
        'state_v3_encrypted',
        JSON.stringify({ version: 1, algorithm: 'AES-256-GCM', iv: toBase64(iv), ciphertext: toBase64(ciphertext) }),
      ],
    ])
  )
}

/** The decrypted state of the memory file, or of the given encrypted envelope (e.g. one write's content). */
async function readState(
  encrypted = mocks.files.get('luczor.memory.json')!.get('state_v3_encrypted')
): Promise<StoredState> {
  const envelope = JSON.parse(String(encrypted)) as {
    iv: string
    ciphertext: string
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(envelope.iv), additionalData },
    await memoryKey('decrypt'),
    fromBase64(envelope.ciphertext)
  )
  return JSON.parse(new TextDecoder().decode(plaintext)) as StoredState
}

const storedEnvelope = () => mocks.files.get('luczor.memory.json')?.get('state_v3_encrypted')

describe('capture coverage', () => {
  it('drops coverage of old messages unless excerpts of them still wait in the queue', async () => {
    const day = 24 * 60 * 60_000
    const coverage = (messageId: string, updatedAt: number, queuedRecordId?: string) => ({
      principalId: PRINCIPAL,
      projectId: PROJECT,
      conversationId: 'c1',
      messageId,
      sourceLength: 10,
      spans: queuedRecordId
        ? [{ start: 0, end: 10, status: 'deferred' as const, reason: 'foreground_quota', recordId: queuedRecordId }]
        : [],
      updatedAt,
    })
    await seedState({
      captureCoverage: [
        coverage('old', Date.now() - 40 * day),
        coverage('old-queued', Date.now() - 40 * day, 'queued-1'),
        coverage('old-drained', Date.now() - 40 * day, 'already-drained'),
        coverage('recent', Date.now() - day),
      ],
      captureQueue: [
        stored(
          { id: 'queued-1', content: 'Wartender Auszug.', status: 'candidate' },
          { messageId: 'old-queued', conversationId: 'c1' }
        ),
      ],
    })
    await new LuczorMemoryService().remember({
      content: 'Eine neue Erinnerung schreibt den Zustand.',
      projectId: PROJECT,
      writeIntent: 'explicit',
      visibility: 'private',
    })
    const state = (await readState()) as { captureCoverage?: Array<{ messageId: string }> }
    const kept = (state.captureCoverage ?? []).map(item => item.messageId).sort()
    expect(kept).toEqual(['old-queued', 'recent'])
  })
})

async function hashOf(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text.replace(/\s+/gu, ' ')))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

let sequence = 0
/** The production capture path of a completed chat message. */
const say = (
  content: string,
  role: 'user' | 'assistant' = 'user',
  conversationId = 'chat-a',
  messageId = `message-${++sequence}`
) =>
  captureAutomaticChatMemory({
    projectId: PROJECT,
    conversationId,
    expectedPrincipalId: PRINCIPAL,
    message: { id: messageId, role, content, ts: Date.now() },
    phase: 'completed',
  })
const candidates = () => luczorMemory.listCandidates(PROJECT, 30)
const candidate = async (content: string) => (await candidates()).find(record => record.content === content)!
const saveActive = (content: string, patch: Record<string, unknown> = {}) =>
  luczorMemory.remember({ content, projectId: PROJECT, writeIntent: 'explicit', visibility: 'private', ...patch })

/** A stored record as earlier versions wrote it. */
const stored = (
  patch: Partial<MemoryRecord> & { id: string; content: string },
  origin: { messageId?: string; conversationId?: string } = {}
): MemoryRecord => {
  const source = patch.source ?? 'user'
  const role = source === 'user' ? 'user' : 'assistant'
  return {
    principalId: PRINCIPAL,
    scope: 'project',
    dataset: DATASET,
    projectId: PROJECT,
    contentHash: `hash:${patch.content}`,
    type: 'note',
    visibility: 'private',
    status: 'candidate',
    retention: 'durable',
    sensitivity: 'normal',
    writeIntent: 'automatic',
    importance: 0.5,
    confidence: 0.35,
    source,
    tags: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    synced: false,
    provenance: {
      capture_policy: 'chat-excerpts-v1',
      reuse_scope: role === 'user' ? 'project' : 'conversation',
      source_ref: origin.messageId ?? `m-${patch.id}`,
      conversation_id: origin.conversationId ?? 'chat-a',
    },
    meta: {
      memory_metadata: captureMemoryMetadata({
        content: patch.content,
        source,
        projectId: PROJECT,
        origin: {
          messageId: origin.messageId ?? `m-${patch.id}`,
          conversationId: origin.conversationId ?? 'chat-a',
          role,
        },
        now: 1_000,
      }),
    },
    ...patch,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.files.clear()
  mocks.account.mockResolvedValue(null)
  mocks.workspacePrincipal.mockResolvedValue('device:v1:workspace-key-hash')
  mocks.repository.mockResolvedValue(null)
  vi.stubGlobal('fetch', mocks.fetch)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('clean automatic capture', () => {
  it('counts a repeat from another message or chat as one more observation of the stored excerpt', async () => {
    const statement = 'Die Laravel Queue benötigt einen Neustart nach jedem Release.'
    expect(await say(statement, 'user', 'chat-a')).toBe(1)
    expect(await say(statement, 'user', 'chat-b')).toBe(0)
    const all = await candidates()
    expect(all).toHaveLength(1)
    expect(all[0]!.provenance).toMatchObject({ observation_count: 2 })
    expect((await luczorMemory.inspectLocal()).records).toEqual([
      expect.objectContaining({ id: all[0]!.id, observationCount: 2 }),
    ])
    expect(memoryMetadataOf(all[0]!)?.evidence.sources.map(source => source.conversationId)).toEqual([
      'chat-a',
      'chat-b',
    ])
    // Coverage of both messages points at the one record.
    const { coverage } = await luczorMemory.captureStatus(PRINCIPAL)
    expect(coverage).toHaveLength(2)
    for (const item of coverage)
      expect(item.spans).toEqual([expect.objectContaining({ status: 'stored', recordId: all[0]!.id })])
  })

  it('does not count the same message twice when it is captured in another phase', async () => {
    const statement = 'Die Laravel Queue benötigt einen Neustart nach jedem Release.'
    await say(statement, 'user', 'chat-a', 'same-message')
    expect(await say(statement, 'user', 'chat-a', 'same-message')).toBe(0)
    const all = await candidates()
    expect(all).toHaveLength(1)
    expect(all[0]!.provenance?.observation_count ?? 1).toBe(1)
  })

  it('keeps a user statement and an identical assistant suggestion apart', async () => {
    const text = 'Der Cache muss beim Start der Anwendung neu aufgebaut werden.'
    await say(text, 'user')
    await say(text, 'assistant')
    expect((await candidates()).map(record => record.source).sort()).toEqual(['assistant', 'user'])
  })

  it('folds a repeat of an accepted memory into it instead of suggesting the text again', async () => {
    const statement = 'Die Laravel Queue benötigt einen Neustart nach jedem Release.'
    await say(statement)
    await luczorMemory.acceptCandidate((await candidate(statement)).id)
    expect(await say(statement, 'user', 'chat-b')).toBe(0)
    expect(await candidates()).toEqual([])
    const [active] = await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Laravel Queue Neustart' })
    expect(active).toMatchObject({ status: 'active', provenance: expect.objectContaining({ observation_count: 2 }) })

    // Also an accepted memory for all projects covers the repeat in a project chat.
    const preference = 'Ich bevorzuge kurze Antworten mit Beispielen.'
    await say(preference)
    await luczorMemory.acceptCandidate((await candidate(preference)).id, { target: 'user' })
    expect(await say(preference, 'user', 'chat-c')).toBe(0)
    expect(await candidates()).toEqual([])
  })

  it('merges a deferred excerpt into a stored repeat and skips a dismissed one while draining', async () => {
    const text = 'Gespeicherter Auszug: die Queue muss laufen.'
    const coverage = (messageId: string, recordId: string) => ({
      principalId: PRINCIPAL,
      projectId: PROJECT,
      conversationId: 'chat-b',
      messageId,
      sourceLength: 60,
      updatedAt: 1,
      spans: [{ start: 0, end: 40, status: 'deferred', reason: 'foreground_quota', recordId }],
    })
    await seedState({
      records: [
        stored({ id: 'kept', content: text, contentHash: 'h-kept' }, { messageId: 'm-1', conversationId: 'chat-a' }),
      ],
      captureQueue: [
        stored({ id: 'queued', content: text, contentHash: 'h-kept' }, { messageId: 'm-2', conversationId: 'chat-b' }),
        stored({ id: 'dismissed', content: 'Verworfener Auszug.', contentHash: 'h-dismissed' }, { messageId: 'm-3' }),
      ],
      captureCoverage: [coverage('m-2', 'queued'), coverage('m-3', 'dismissed')],
      rejectedCaptures: [{ principalId: PRINCIPAL, dataset: DATASET, contentHash: 'h-dismissed', at: Date.now() }],
    })
    expect(await luczorMemory.processDeferredCapture(PRINCIPAL)).toBe(2)
    const all = await candidates()
    expect(all.map(record => record.id)).toEqual(['kept'])
    expect(all[0]!.provenance).toMatchObject({ observation_count: 2 })
    expect(memoryMetadataOf(all[0]!)?.evidence.sources.map(source => source.id)).toEqual(['m-1', 'm-2'])
    const status = await luczorMemory.captureStatus(PRINCIPAL)
    expect(status.deferred).toBe(0)
    expect(status.coverage.find(item => item.messageId === 'm-2')!.spans).toEqual([
      expect.objectContaining({ status: 'stored', recordId: 'kept' }),
    ])
    expect(status.coverage.find(item => item.messageId === 'm-3')!.spans).toEqual([
      expect.objectContaining({ status: 'excluded', reason: 'rejected_by_user' }),
    ])
  })
})

describe('dismissed suggestions', () => {
  it('forgets a dismissed candidate and never suggests its text again, while explicit writes still work', async () => {
    const text = 'Die Staging-Umgebung muss jeden Montag neu aufgesetzt werden.'
    await say(text)
    expect(await luczorMemory.rejectCandidate((await candidate(text)).id)).toBe(true)
    expect(await candidates()).toEqual([])
    expect(await say(text, 'user', 'chat-b', 'repeated-message')).toBe(0)
    expect(await candidates()).toEqual([])
    const { coverage } = await luczorMemory.captureStatus(PRINCIPAL)
    expect(coverage.find(item => item.messageId === 'repeated-message')!.spans).toEqual([
      expect.objectContaining({ status: 'excluded', reason: 'rejected_by_user' }),
    ])
    // memory_remember writes are not governed by the capture block list.
    const written = await luczorMemory.remember({ content: text, projectId: PROJECT, writeIntent: 'automatic' })
    expect((await candidates()).map(record => record.id)).toEqual([written.id])
  })

  it('dismisses several candidates at once but never an active memory', async () => {
    const texts = [
      'Erster Vorschlag: die Queue muss neu starten.',
      'Zweiter Vorschlag: der Cache muss geleert werden.',
      'Dritter Vorschlag: der Index muss neu aufgebaut werden.',
    ]
    for (const text of texts) await say(text)
    const [first, second, third] = await Promise.all(texts.map(candidate))
    await luczorMemory.acceptCandidate(third!.id)
    expect(await luczorMemory.rejectCandidates([first!.id, second!.id, third!.id, 'missing'])).toBe(2)
    expect(await candidates()).toEqual([])
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Index' })).toHaveLength(1)
  })

  it('keeps at most 1000 dismissed texts of the last 365 days', async () => {
    const now = Date.now()
    const kept = 'Dieser verworfene Text muss draußen bleiben.'
    const expired = 'Dieser vor über einem Jahr verworfene Text muss wieder erscheinen.'
    const overflow = 'Dieser aus der vollen Liste gefallene Text muss wieder erscheinen.'
    const entry = (contentHash: string, at: number) => ({ principalId: PRINCIPAL, dataset: DATASET, contentHash, at })
    await seedState({
      rejectedCaptures: [
        entry(await hashOf(expired), now - 400 * DAY),
        entry(await hashOf(overflow), now - 10 * DAY),
        ...Array.from({ length: 999 }, (_, index) => entry(`other-${index}`, now - 5 * DAY + index)),
        entry(await hashOf(kept), now - DAY),
      ],
    })
    expect(await say(kept)).toBe(0)
    expect(await say(expired)).toBe(1)
    expect(await say(overflow)).toBe(1)
    expect((await readState()).rejectedCaptures).toHaveLength(1000)
  })
})

describe('review expiry', () => {
  it('lets unreviewed assistant excerpts expire after 14 days, never user statements, and accepting clears it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'))
    await say('Die Ursache war ein fehlender Index in der Tabelle.', 'assistant')
    await say('Die zweite Ursache war ein fehlendes Limit im Worker.', 'assistant')
    await say('Ich bevorzuge kurze Antworten in diesem Projekt.')
    const all = await candidates()
    const assistant = all.filter(record => record.source === 'assistant')
    const user = all.find(record => record.source === 'user')!
    expect(assistant).toHaveLength(2)
    for (const record of assistant) {
      expect(record.expiresAt).toBe(record.createdAt + 14 * DAY)
      expect(record).toMatchObject({
        retention: 'durable',
        provenance: expect.objectContaining({ requested_retention: 'durable' }),
      })
    }
    expect(user.expiresAt).toBeUndefined()

    const accepted = await luczorMemory.acceptCandidate(assistant[0]!.id)
    expect(accepted).toMatchObject({ status: 'active', retention: 'durable' })
    expect(accepted!.expiresAt).toBeUndefined()

    vi.setSystemTime(new Date('2026-11-16T10:00:00Z'))
    expect((await candidates()).map(record => record.id)).toEqual([user.id])
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: accepted!.content })).toEqual([
      expect.objectContaining({ id: accepted!.id }),
    ])
  })
})

describe('local prompt context', () => {
  it('does not repeat unconfirmed excerpts of the current conversation but adds hints from other chats', async () => {
    const statement = 'Die Laravel Queue benötigt einen Neustart nach dem Release.'
    await say(statement, 'user', 'chat-a')
    await say('Der Laravel Queue Fehler wurde laut Analyse behoben.', 'assistant', 'chat-a')
    const query = { projectId: PROJECT, sessionId: 'chat-a', query: 'Laravel Queue' }
    expect(await luczorMemory.recallSessionCandidates(query)).toHaveLength(2)
    expect(await luczorMemory.recallSessionCandidates({ ...query, excludeCurrentConversation: true })).toEqual([])

    const same = await buildLocalPromptContextDetails(PROJECT, 'Laravel Queue', 5, 'chat.general', 'chat', {
      conversationId: 'chat-a',
    })
    expect(same.fragments?.some(fragment => fragment.id.startsWith('session-memory-candidate:'))).toBe(false)
    expect(same.memoryDiagnostics?.conversationExcerpts).toBe(0)

    const other = await buildLocalPromptContextDetails(PROJECT, 'Laravel Queue', 5, 'chat.general', 'chat', {
      conversationId: 'chat-b',
    })
    const hints = other.fragments?.filter(fragment => fragment.id.startsWith('session-memory-candidate:')) ?? []
    expect(hints).toHaveLength(1)
    expect(JSON.parse(hints[0]!.content)).toMatchObject({ role: 'user', content: statement })
    expect(hints[0]).toMatchObject({ egress: 'local_only', trust: 'untrusted_data' })
  })
})

describe('one-time migrations', () => {
  const text = 'Wiederholte Nutzeraussage zur Queue.'
  const backlog = () => [
    stored(
      { id: 'oldest', content: text, createdAt: 1_000, updatedAt: 1_000 },
      { messageId: 'm-1', conversationId: 'chat-a' }
    ),
    stored(
      {
        id: 'copy-1',
        content: text,
        createdAt: 2_000,
        updatedAt: 5_000,
        provenance: { capture_policy: 'chat-excerpts-v1', reuse_scope: 'project', observation_count: 2 },
      },
      { messageId: 'm-2', conversationId: 'chat-b' }
    ),
    stored(
      { id: 'copy-2', content: text, createdAt: 3_000, updatedAt: 3_000 },
      { messageId: 'm-3', conversationId: 'chat-b' }
    ),
  ]

  it('collapses copies of unreviewed chat excerpts into the oldest and starts the assistant review expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-29T10:00:00Z'))
    const now = Date.now()
    await seedState({
      records: [
        ...backlog(),
        stored({ id: 'assistant', content: 'Der Fehler wurde laut Assistent behoben.', source: 'assistant' }),
        stored({ id: 'active', content: text, status: 'active', writeIntent: 'confirmed', createdAt: 500 }),
        stored({ id: 'synced', content: text, synced: true, serverId: 'server-1', createdAt: 600 }),
        stored({ id: 'sensitive', content: text, sensitivity: 'sensitive', createdAt: 700 }),
        stored({ id: 'other-project', content: text, dataset: `${DATASET}-other`, projectId: `${PROJECT}-other` }),
      ],
      captureCoverage: [
        {
          principalId: PRINCIPAL,
          projectId: PROJECT,
          conversationId: 'chat-b',
          messageId: 'm-2',
          sourceLength: 40,
          // recent: coverage of settled messages is dropped after 30 days
          updatedAt: now - DAY,
          spans: [{ start: 0, end: 36, status: 'stored', recordId: 'copy-1' }],
        },
      ],
      maintenance: {
        [PRINCIPAL]: { jobs: [], receipts: [], artifacts: [{ id: 'artifact', sources: [{ id: 'copy-2' }] }] },
      },
    })
    const page = await luczorMemory.listCandidatePage(PROJECT)
    expect(page.records.map(record => record.id).sort()).toEqual(['assistant', 'oldest', 'sensitive', 'synced'])
    const oldest = page.records.find(record => record.id === 'oldest')!
    expect(oldest.provenance).toMatchObject({ observation_count: 4 })
    expect(oldest.content).toBe(text)
    expect(oldest.updatedAt).toBe(5_000)
    expect(memoryMetadataOf(oldest)?.evidence.sources.map(source => source.id)).toEqual(['m-1', 'm-2', 'm-3'])
    expect(page.records.find(record => record.id === 'assistant')!.expiresAt).toBe(now + 14 * DAY)
    for (const id of ['synced', 'sensitive'])
      expect(page.records.find(record => record.id === id)).toMatchObject({
        provenance: expect.not.objectContaining({ observation_count: expect.anything() }),
      })

    await say('Ein neuer Auszug: die Queue muss laufen.')
    const state = await readState()
    expect(state.migrations).toEqual(['capture-cleanup-v1', 'accepted-reuse-v1'])
    // Private, never synchronized copies need no erasure marker or server delete.
    expect(state.outbox).toEqual([])
    expect(state.tombstones).toEqual([])
    expect(state.records.find(record => record.id === 'active')).toEqual(
      expect.objectContaining({
        status: 'active',
        provenance: expect.not.objectContaining({ observation_count: expect.anything() }),
      })
    )
    expect(state.records.find(record => record.id === 'other-project')).toBeDefined()
    expect(state.captureCoverage?.find(item => item.messageId === 'm-2')?.spans[0]?.recordId).toBe('oldest')
    expect(state.maintenance?.['device-local']?.artifacts).toEqual([])
  })

  it('keeps loading when an older journal or coverage entry has an unexpected shape', async () => {
    await seedState({
      records: backlog(),
      captureCoverage: [{ principalId: PRINCIPAL, projectId: PROJECT, messageId: 'm-2', updatedAt: 1 }],
      maintenance: { [PRINCIPAL]: { jobs: [] } },
    })
    expect((await luczorMemory.listCandidatePage(PROJECT)).records.map(record => record.id)).toEqual(['oldest'])
  })

  it('applies on load, persists with the next write and never runs again once recorded', async () => {
    await seedState({ records: backlog() })
    const before = storedEnvelope()
    expect((await luczorMemory.listCandidatePage(PROJECT)).total).toBe(1)
    // Reading does not write; the next state write persists the migration.
    expect(storedEnvelope()).toBe(before)
    await say('Ein neuer Auszug: der Cache muss leer sein.')
    const state = await readState()
    expect(state.migrations).toEqual(['capture-cleanup-v1', 'accepted-reuse-v1'])
    expect(state.records.map(record => record.id)).not.toContain('copy-2')

    await seedState({ ...state, records: [...state.records, backlog()[2]!] })
    expect((await luczorMemory.listCandidatePage(PROJECT)).total).toBe(3)
  })

  it('widens chat excerpts accepted before the fix to the project, except standalone chats', async () => {
    appState.projects.push({
      id: 'standalone',
      name: 'Chat ohne Projekt',
      kind: 'standalone-chat',
    } as unknown as Project)
    try {
      const accepted = (patch: Partial<MemoryRecord> & { id: string; content: string }) =>
        stored({
          status: 'active',
          writeIntent: 'confirmed',
          source: 'assistant',
          ...patch,
          provenance: { capture_policy: 'chat-excerpts-v1', reuse_scope: 'conversation' },
        })
      await seedState({
        records: [
          accepted({ id: 'assistant', content: 'Angenommen: der Cache wurde geleert.' }),
          accepted({ id: 'standalone-user', content: 'Nutzerauszug aus einem Einzelchat.', source: 'user' }),
          accepted({
            id: 'standalone-assistant',
            content: 'Im Einzelchat wurde der Index gesetzt.',
            projectId: 'standalone',
            dataset: `tenant:local:user:${PRINCIPAL}:project:standalone`,
          }),
          accepted({ id: 'synced', content: 'Synchronisiert: der Port wurde gesetzt.', synced: true, serverId: 's-1' }),
          stored({ id: 'candidate', content: 'Noch offener Auszug wurde geprüft.', source: 'assistant' }),
        ],
      })
      expect(
        await luczorMemory.recallLocal({ projectId: PROJECT, sessionId: 'chat-z', query: 'Cache geleert' })
      ).toHaveLength(1)
      await say('Ein neuer Auszug: der Worker muss laufen.')
      const reuse = Object.fromEntries(
        (await readState()).records.map(record => [record.id, record.provenance?.reuse_scope])
      )
      expect(reuse).toMatchObject({
        assistant: 'project',
        'standalone-user': 'conversation',
        'standalone-assistant': 'conversation',
        synced: 'conversation',
        candidate: 'conversation',
      })
    } finally {
      appState.projects.splice(
        appState.projects.findIndex(project => project.id === 'standalone'),
        1
      )
    }
  })
})

describe('memory lifecycle', () => {
  it('forgets active, candidate, superseded and user-scope records by id and announces each erasure', async () => {
    vi.stubGlobal('window', new EventTarget())
    const forgotten: string[][] = []
    window.addEventListener('luczor:memory-forgotten', event =>
      forgotten.push([...(event as CustomEvent<{ ids: string[] }>).detail.ids])
    )
    const active = await saveActive('Aktive Erinnerung zum Löschen.')
    const user = await saveActive('Kontoweite Erinnerung zum Löschen.', { scope: 'user', projectId: undefined })
    await say('Ein Vorschlag, der vergessen werden muss.')
    const suggestion = await candidate('Ein Vorschlag, der vergessen werden muss.')
    const retired = await luczorMemory.retireRecord((await saveActive('Ungültige Erinnerung.')).id)
    for (const id of [active.id, user.id, suggestion.id, retired.id]) await luczorMemory.forgetRecord(id)
    expect((await luczorMemory.inspectLocal()).total).toBe(0)
    expect(forgotten).toEqual([[active.id], [user.id], [suggestion.id], [retired.id]])
    expect(await luczorMemory.pendingSyncCount()).toBe(0)
  })

  it('announces erased ids from the existing forget and from dismissing', async () => {
    vi.stubGlobal('window', new EventTarget())
    const forgotten: string[][] = []
    window.addEventListener('luczor:memory-forgotten', event =>
      forgotten.push([...(event as CustomEvent<{ ids: string[] }>).detail.ids])
    )
    await say('Erster Auszug: die Queue muss laufen.')
    await say('Zweiter Auszug: der Cache muss leer sein.')
    const first = await candidate('Erster Auszug: die Queue muss laufen.')
    const second = await candidate('Zweiter Auszug: der Cache muss leer sein.')
    await luczorMemory.forget('project', first.id, { projectId: PROJECT })
    await luczorMemory.rejectCandidates([second.id])
    expect(forgotten).toEqual([[first.id], [second.id]])
  })

  it('refreshes the file backup with the state write that erases a memory', async () => {
    const stateFile = await import('@/services/memory/memoryStateFile')
    const write = vi.spyOn(stateFile, 'writeMemoryStateFile')
    const memory = new LuczorMemoryService()
    const pending = () =>
      (memory as unknown as { offline: { backupRefreshPending: boolean } }).offline.backupRefreshPending
    const saved = await memory.remember({
      content: 'Erinnerung für die Sicherung.',
      projectId: PROJECT,
      writeIntent: 'explicit',
      visibility: 'private',
    })
    await memory.retireRecord(saved.id)
    expect(write).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ refreshBackup: false }))
    await memory.forgetRecord(saved.id)
    expect(write).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ refreshBackup: true }))
    // The intent is cleared only after the write that refreshed the backup succeeded.
    expect(pending()).toBe(false)
    write.mockRestore()
  })

  it('queues the server erasure of a forgotten synchronized record in its own scope', async () => {
    await seedState({
      records: [
        stored({
          id: 'synced',
          content: 'Synchronisierte Erinnerung.',
          status: 'active',
          writeIntent: 'confirmed',
          visibility: 'syncable',
          synced: true,
          serverId: 'server-7',
        }),
      ],
    })
    await luczorMemory.forgetRecord('synced')
    expect(await luczorMemory.pendingSyncCount()).toBe(1)
    expect((await readState()).tombstones).toEqual([
      expect.objectContaining({ recordId: 'synced', serverId: 'server-7', scope: 'project', projectId: PROJECT }),
    ])
  })

  it('drops the pending upload of a forgotten memory, so neither the file nor its backup keeps the text', async () => {
    const stateFile = await import('@/services/memory/memoryStateFile')
    const write = vi.spyOn(stateFile, 'writeMemoryStateFile')
    try {
      // No account: nothing is ever uploaded, so a pending upload would keep its snapshot for good.
      const forgotten = await luczorMemory.remember({
        content: 'Der Staging-Server antwortet nur über den Port 8443.',
        projectId: PROJECT,
        writeIntent: 'explicit',
        visibility: 'syncable',
      })
      const other = await luczorMemory.remember({
        content: 'Der Build läuft mit Node 22.',
        projectId: PROJECT,
        writeIntent: 'explicit',
        visibility: 'syncable',
      })
      expect((await readState()).outbox).toEqual([
        expect.objectContaining({
          recordId: forgotten.id,
          operation: 'upsert',
          writeSnapshot: expect.objectContaining({ content: forgotten.content }),
        }),
        expect.objectContaining({ recordId: other.id, operation: 'upsert' }),
      ])
      await luczorMemory.forgetRecord(forgotten.id)
      // The write that also replaces the backup generation holds no copy of the text.
      const [content, options] = write.mock.calls.at(-1)!
      expect(options).toMatchObject({ refreshBackup: true })
      const persisted = await readState((JSON.parse(content) as Record<string, unknown>).state_v3_encrypted)
      expect(JSON.stringify(persisted)).not.toContain('Port 8443')
      // A copy may already be on its way to the server: the erasure is queued with ids only.
      expect(persisted.outbox.map(event => [event.recordId, event.operation])).toEqual([
        [other.id, 'upsert'],
        [forgotten.id, 'delete'],
      ])
      expect(persisted.tombstones).toEqual([expect.objectContaining({ recordId: forgotten.id })])
    } finally {
      write.mockRestore()
    }
  })

  it('drops metadata versions and sync conflicts of a forgotten memory, keeping those of others', async () => {
    const synced = (id: string, content: string) =>
      stored({
        id,
        content,
        status: 'active',
        writeIntent: 'confirmed',
        visibility: 'syncable',
        synced: true,
        serverId: `server-${id}`,
        serverVersionId: 5,
      })
    const forgotten = synced('forgotten', 'Die Kundendatenbank liegt auf dem Host alpha-db.')
    const other = synced('other', 'Die Warteschlange läuft auf dem Host beta-queue.')
    const annotate = (record: MemoryRecord) => ({
      id: `annotate-${record.id}`,
      principalId: PRINCIPAL,
      recordId: record.id,
      operation: 'annotate',
      annotation: record,
      writeSnapshot: record,
      attempts: 0,
      nextAttemptAt: 0,
      createdAt: 1,
    })
    await seedState({
      records: [forgotten, other],
      outbox: [annotate(forgotten), annotate(other)],
      synchronization: [
        {
          identity: {
            expectedPrincipalId: PRINCIPAL,
            serverInstance: 'server-test',
            scope: 'project',
            projectId: PROJECT,
          },
          cursor: 'cursor-1',
          sequence: 1,
          capabilities: null,
          lastError: null,
          deletionReceipts: [],
          metadataConflicts: [
            {
              recordId: 'forgotten',
              kind: 'remote_update',
              local: forgotten,
              remote: { ...forgotten, content: 'Die Kundendatenbank liegt jetzt auf alpha-db-2.' },
              serverVersionId: 6,
              at: 1,
            },
            { recordId: 'other', kind: 'remote_delete', local: other, at: 1 },
          ],
          updatedAt: 1,
        },
      ],
    })
    await luczorMemory.forgetRecord('forgotten')
    const state = await readState()
    expect(JSON.stringify(state)).not.toContain('alpha-db')
    expect(state.outbox.map(event => [event.recordId, event.operation])).toEqual([
      ['other', 'annotate'],
      ['forgotten', 'delete'],
    ])
    expect(state.synchronization?.[0]?.metadataConflicts.map(conflict => conflict.recordId)).toEqual(['other'])
    expect(state.tombstones).toEqual([expect.objectContaining({ recordId: 'forgotten', serverId: 'server-forgotten' })])
  })

  it('retires a memory out of recall and restores it', async () => {
    const saved = await saveActive('Der Testserver heißt alpha.')
    const retired = await luczorMemory.retireRecord(saved.id)
    expect(retired).toMatchObject({
      id: saved.id,
      status: 'superseded',
      provenance: expect.objectContaining({ retired_by: 'user', retired_at: expect.any(Number) }),
    })
    expect(canReuseMemory(retired, { conversationId: 'chat-a' })).toBe(false)
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Testserver' })).toEqual([])
    expect(await luczorMemory.pendingSyncCount()).toBe(0)
    expect((await luczorMemory.inspectLocal()).records).toEqual([
      expect.objectContaining({ id: saved.id, status: 'superseded', restorable: true }),
    ])

    const restored = await luczorMemory.restoreRecord(saved.id)
    expect(restored).toMatchObject({
      id: saved.id,
      status: 'active',
      provenance: expect.objectContaining({ restored_at: expect.any(Number) }),
    })
    expect(restored.provenance).not.toHaveProperty('retired_by')
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Testserver' })).toHaveLength(1)
  })

  it('restores only what the user superseded', async () => {
    const first = await saveActive('Erste Fassung der Regel.', { featureKey: 'rule' })
    await saveActive('Zweite Fassung der Regel.', { featureKey: 'rule' })
    await expect(luczorMemory.restoreRecord(first.id)).rejects.toThrow('cannot be restored')
    await expect(luczorMemory.retireRecord('missing')).rejects.toThrow('no longer available')
  })

  it('erases the server copy of a retired synchronized memory and restores it under a local identity', async () => {
    await seedState({
      records: [
        stored({
          id: 'synced',
          content: 'Synchronisierte Regel zum Zurücknehmen.',
          status: 'active',
          writeIntent: 'confirmed',
          visibility: 'syncable',
          synced: true,
          serverId: 'server-9',
        }),
      ],
    })
    expect(await luczorMemory.retireRecord('synced')).toMatchObject({ id: 'synced', status: 'superseded' })
    expect(await luczorMemory.pendingSyncCount()).toBe(1)
    const restored = await luczorMemory.restoreRecord('synced')
    expect(restored.id).not.toBe('synced')
    expect(restored).toMatchObject({
      status: 'active',
      visibility: 'private',
      synced: false,
      provenance: expect.objectContaining({ detached_from: 'synced' }),
    })
    expect(restored.serverId).toBeUndefined()
    expect((await readState()).records.map(record => record.id)).toEqual([restored.id])
  })

  it('turns an active memory back into a private suggestion', async () => {
    const saved = await saveActive('Antworte immer mit einer kurzen Zusammenfassung.')
    const demoted = await luczorMemory.demoteRecord(saved.id)
    expect(demoted).toMatchObject({
      id: saved.id,
      status: 'candidate',
      visibility: 'private',
      provenance: expect.objectContaining({ demoted_by: 'user' }),
    })
    expect((await luczorMemory.listCandidatePage(PROJECT)).records.map(record => record.id)).toEqual([saved.id])
    expect(
      await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Zusammenfassung', includeUserStated: true })
    ).toEqual([])
    expect(await luczorMemory.pendingSyncCount()).toBe(0)
  })

  it('erases the server copy of a demoted synchronized memory and keeps the suggestion under a new id', async () => {
    await seedState({
      records: [
        stored({
          id: 'synced',
          content: 'Synchronisierte Erinnerung zum Zurückstufen.',
          status: 'active',
          writeIntent: 'confirmed',
          visibility: 'syncable',
          synced: true,
          serverId: 'server-3',
        }),
      ],
    })
    const demoted = await luczorMemory.demoteRecord('synced')
    expect(demoted.id).not.toBe('synced')
    expect(demoted).toMatchObject({ status: 'candidate', visibility: 'private', synced: false })
    expect(await luczorMemory.pendingSyncCount()).toBe(1)
    expect((await readState()).tombstones).toEqual([
      expect.objectContaining({ recordId: 'synced', serverId: 'server-3' }),
    ])
    expect((await luczorMemory.listCandidatePage(PROJECT)).records.map(record => record.id)).toEqual([demoted.id])
  })

  it('replaces a memory with the corrected text and undoes the correction', async () => {
    const saved = await saveActive('Der Testserver heißt alpha.', { tags: ['Server'] })
    const corrected = await luczorMemory.correctRecord(saved.id, 'Der Testserver heißt beta.')
    expect(corrected).toMatchObject({
      content: 'Der Testserver heißt beta.',
      status: 'active',
      source: 'user',
      writeIntent: 'explicit',
      scope: 'project',
      dataset: saved.dataset,
      projectId: saved.projectId,
      tags: ['Server'],
      provenance: expect.objectContaining({ replaces: saved.id }),
    })
    expect(
      (await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Testserver' })).map(record => record.content)
    ).toEqual(['Der Testserver heißt beta.'])
    expect((await readState()).records.find(record => record.id === saved.id)).toMatchObject({
      status: 'superseded',
      provenance: expect.objectContaining({ superseded_by: corrected.id, retired_by: 'user' }),
    })

    await expect(luczorMemory.correctRecord(corrected.id, 'Das Passwort ist hunter2.')).rejects.toThrow(
      'privacy policy'
    )
    await expect(luczorMemory.correctRecord(corrected.id, '   ')).rejects.toThrow('must not be empty')

    expect(await luczorMemory.restoreRecord(saved.id)).toMatchObject({ id: saved.id, status: 'active' })
    expect(
      (await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Testserver' })).map(record => record.content)
    ).toEqual(['Der Testserver heißt alpha.'])
  })

  const activeIds = async () =>
    (await readState()).records.filter(record => record.status === 'active').map(record => record.id)

  it('keeps one active version when an older version of a correction chain is restored, and reports the undo', async () => {
    const original = await saveActive('Der Testserver nutzt den Port 8080.')
    const second = await luczorMemory.correctRecord(original.id, 'Der Testserver nutzt den Port 9090.')
    const third = await luczorMemory.correctRecord(second.id, 'Der Testserver nutzt den Port 7070.')
    // The active head is the correction of the correction, not the original's direct successor.
    expect(await luczorMemory.restoreRecordDetailed(original.id)).toMatchObject({
      record: { id: original.id, status: 'active' },
      superseded: [third.id],
    })
    expect(await activeIds()).toEqual([original.id])
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Testserver Port' })).toEqual([
      expect.objectContaining({ id: original.id }),
    ])
    // The reported version is the exact undo: restoring it steps the original back again.
    expect(await luczorMemory.restoreRecordDetailed(third.id)).toMatchObject({
      record: { id: third.id, status: 'active' },
      superseded: [original.id],
    })
    expect(await activeIds()).toEqual([third.id])
  })

  it('steps the original back when a stepped-back correction is restored, also on another branch', async () => {
    const original = await saveActive('Der Build nutzt Node 18.')
    const first = await luczorMemory.correctRecord(original.id, 'Der Build nutzt Node 20.')
    await luczorMemory.restoreRecord(original.id)
    expect((await luczorMemory.restoreRecordDetailed(first.id)).superseded).toEqual([original.id])
    expect(await activeIds()).toEqual([first.id])
    // The original returns and is corrected differently; restoring the first correction steps that branch back.
    await luczorMemory.restoreRecord(original.id)
    const branch = await luczorMemory.correctRecord(original.id, 'Der Build nutzt Node 22.')
    expect((await luczorMemory.restoreRecordDetailed(first.id)).superseded).toEqual([branch.id])
    expect(await activeIds()).toEqual([first.id])
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Build Node' })).toHaveLength(1)
  })

  it('reports nothing stepped back for a plain retirement', async () => {
    const saved = await saveActive('Der Mailserver heißt gamma.')
    await luczorMemory.retireRecord(saved.id)
    expect(await luczorMemory.restoreRecordDetailed(saved.id)).toMatchObject({
      record: { id: saved.id, status: 'active' },
      superseded: [],
    })
  })

  it('erases the old server copy when a keyed correction is undone before its upload', async () => {
    await seedState({
      records: [
        stored({
          id: 'imported',
          content: 'Importierte Agentenregel: Tests vor jedem Commit ausführen.',
          status: 'active',
          writeIntent: 'confirmed',
          visibility: 'syncable',
          synced: true,
          serverId: 'srv-a',
          serverVersionId: 4,
          featureKey: 'agent-import:rule-1',
        }),
      ],
    })
    await luczorMemory.correctRecord('imported', 'Importierte Agentenregel: Tests vor jedem Push ausführen.')
    // A keyed correction replaces the server copy by its own upload (CAS); nothing is erased yet.
    expect((await readState()).tombstones).toEqual([])
    // Offline, the upload has not happened when the user undoes the correction.
    const restored = await luczorMemory.restoreRecord('imported')
    expect(restored.id).not.toBe('imported')
    expect(restored).toMatchObject({ status: 'active', visibility: 'private', synced: false })
    const erasure = async () => {
      const state = await readState()
      expect(state.tombstones).toEqual(
        expect.arrayContaining([expect.objectContaining({ recordId: 'imported', serverId: 'srv-a' })])
      )
      expect(state.outbox).toEqual(
        expect.arrayContaining([expect.objectContaining({ recordId: 'imported', operation: 'delete' })])
      )
    }
    await erasure()
    // Forgetting the device-local copy later leaves that erasure in place.
    await luczorMemory.forgetRecord(restored.id)
    await erasure()
  })

  it('commits nothing when the account changes during a lifecycle operation', async () => {
    const saved = await saveActive('Kontogebundene Erinnerung.')
    const before = storedEnvelope()
    mocks.account.mockResolvedValueOnce(null).mockResolvedValueOnce({ principalId: 'account:v2:other' })
    await expect(luczorMemory.retireRecord(saved.id)).rejects.toThrow('scope_changed')
    expect(storedEnvelope()).toBe(before)
  })
})

describe('review list', () => {
  it('pages candidates said more often first, then the user’s own words, then the newest', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let at = Date.parse('2026-11-01T10:00:00Z')
    const later = () => vi.setSystemTime((at += 60_000))
    later()
    await say('Älterer Nutzervorschlag: die Queue muss laufen.', 'user', 'chat-a')
    later()
    await say('Assistent: der Index wurde neu gesetzt.', 'assistant', 'chat-a')
    later()
    await say('Neuerer Nutzervorschlag: der Cache muss leer sein.', 'user', 'chat-a')
    later()
    await say('Assistent: die Ursache war ein Timeout.', 'assistant', 'chat-a')
    later()
    await say('Assistent: die Ursache war ein Timeout.', 'assistant', 'chat-b')

    const page = await luczorMemory.listCandidatePage(PROJECT)
    expect(page.records.map(record => record.content)).toEqual([
      'Assistent: die Ursache war ein Timeout.',
      'Neuerer Nutzervorschlag: der Cache muss leer sein.',
      'Älterer Nutzervorschlag: die Queue muss laufen.',
      'Assistent: der Index wurde neu gesetzt.',
    ])
    expect(page).toMatchObject({ total: 4, totals: { user: 2, assistant: 2 } })
    const assistant = await luczorMemory.listCandidatePage(PROJECT, { source: 'assistant', offset: 1, limit: 1 })
    expect(assistant.records.map(record => record.content)).toEqual(['Assistent: der Index wurde neu gesetzt.'])
    expect(assistant).toMatchObject({ total: 2, totals: { user: 2, assistant: 2 } })
    expect((await luczorMemory.listCandidatePage(PROJECT, { source: 'user' })).total).toBe(2)
    expect(await luczorMemory.listCandidates(PROJECT)).toHaveLength(4)
  })

  it('limits a page to 50 records', async () => {
    await seedState({
      records: Array.from({ length: 60 }, (_, index) =>
        stored({ id: `c-${index}`, content: `Vorschlag Nummer ${index}`, contentHash: `h-${index}` })
      ),
    })
    expect((await luczorMemory.listCandidatePage(PROJECT, { limit: 500 })).records).toHaveLength(50)
    expect((await luczorMemory.listCandidatePage(PROJECT, { offset: 50, limit: 50 })).records).toHaveLength(10)
    expect((await luczorMemory.listCandidatePage(PROJECT)).records).toHaveLength(20)
  })
})

describe('accepting suggestions', () => {
  it('makes an accepted assistant excerpt reusable in the project’s other chats and in memory_recall', async () => {
    await say('Der Queue Fehler wurde durch ein fehlendes Limit verursacht und behoben.', 'assistant', 'chat-a')
    const [suggestion] = await candidates()
    expect(await luczorMemory.acceptCandidate(suggestion!.id)).toMatchObject({
      status: 'active',
      writeIntent: 'confirmed',
      provenance: expect.objectContaining({ reuse_scope: 'project' }),
    })
    expect(
      await luczorMemory.recallLocal({ projectId: PROJECT, sessionId: 'chat-b', query: 'Queue Fehler' })
    ).toHaveLength(1)
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'Queue Fehler' })).toHaveLength(1)
  })

  it('applies the same reuse to the existing promote path', async () => {
    await say('Die Ursache war ein Tippfehler im Worker.', 'assistant', 'chat-a')
    const [suggestion] = await candidates()
    expect(await luczorMemory.promote(suggestion!.id)).toMatchObject({
      provenance: expect.objectContaining({ reuse_scope: 'project' }),
    })
    expect(
      await luczorMemory.recallLocal({ projectId: PROJECT, sessionId: 'chat-b', query: 'Tippfehler' })
    ).toHaveLength(1)
  })

  it('accepts an edited text with a new hash and the original source offsets, but never private text', async () => {
    await say('Die Queue muss nach jedem Release neu starten.')
    const [suggestion] = await candidates()
    await expect(
      luczorMemory.acceptCandidate(suggestion!.id, { content: 'Das Passwort der Queue ist hunter2.' })
    ).rejects.toThrow('privacy policy')
    expect(await candidates()).toEqual([expect.objectContaining({ id: suggestion!.id, content: suggestion!.content })])

    const edited = 'Die Queue muss nach jedem Deployment neu starten.'
    const accepted = await luczorMemory.acceptCandidate(suggestion!.id, { content: edited })
    expect(accepted).toMatchObject({
      content: edited,
      status: 'active',
      contentHash: await hashOf(edited),
      provenance: expect.objectContaining({
        user_edited: true,
        source_start: suggestion!.provenance?.source_start,
        source_end: suggestion!.provenance?.source_end,
      }),
    })
  })

  it('moves an accepted suggestion to all projects as a private user memory', async () => {
    await say('Ich bevorzuge kurze Antworten mit Beispielen.')
    const [suggestion] = await candidates()
    const accepted = await luczorMemory.acceptCandidate(suggestion!.id, { target: 'user' })
    expect(accepted).toMatchObject({
      status: 'active',
      scope: 'user',
      dataset: USER_DATASET,
      visibility: 'private',
      provenance: expect.objectContaining({ reuse_scope: 'user' }),
    })
    expect(accepted!.projectId).toBeUndefined()
    expect(await luczorMemory.recallLocal({ scope: 'user', query: 'kurze Antworten' })).toHaveLength(1)
    expect(await luczorMemory.recallLocal({ projectId: PROJECT, query: 'kurze Antworten' })).toEqual([])
    expect(await luczorMemory.pendingSyncCount()).toBe(0)
  })

  it('accepts several suggestions for the project at once', async () => {
    await say('Erster Punkt: die Queue muss laufen.')
    await say('Die Ursache war ein Timeout im Worker.', 'assistant')
    const ids = (await candidates()).map(record => record.id)
    const accepted = await luczorMemory.acceptCandidates([...ids, 'missing'], { target: 'project' })
    expect(accepted.map(record => record.id).sort()).toEqual([...ids].sort())
    expect(accepted.every(record => record.status === 'active' && record.provenance?.reuse_scope === 'project')).toBe(
      true
    )
    expect(await candidates()).toEqual([])
  })
})

describe('candidates for all projects', () => {
  const preference = 'Ich bevorzuge kurze Antworten mit Beispielen.'
  const queueRule = 'Die Queue muss nach jedem Release neu starten.'

  it('lists a demoted all-projects memory in every project’s review list and accepts it there again', async () => {
    await say(preference)
    const accepted = await luczorMemory.acceptCandidate((await candidate(preference)).id, { target: 'user' })
    await say(queueRule)
    // "Zurück zu Vorschlag" keeps the record in the user scope.
    const demoted = await luczorMemory.demoteRecord(accepted!.id)
    expect(demoted).toMatchObject({ status: 'candidate', scope: 'user', dataset: USER_DATASET })

    const page = await luczorMemory.listCandidatePage(PROJECT)
    expect(page.records.map(record => [record.content, record.scope]).sort()).toEqual([
      [queueRule, 'project'],
      [preference, 'user'],
    ])
    expect(page).toMatchObject({ total: 2, totals: { user: 2, assistant: 0, allProjects: 1 } })
    const allProjects = await luczorMemory.listCandidatePage(PROJECT, { scope: 'user' })
    expect(allProjects).toMatchObject({ total: 1, totals: { user: 2, assistant: 0, allProjects: 1 } })
    expect(allProjects.records.map(record => record.id)).toEqual([demoted.id])
    const projectOnly = await luczorMemory.listCandidatePage(PROJECT, { scope: 'project' })
    expect(projectOnly.records.map(record => record.content)).toEqual([queueRule])
    // It belongs to no single project, so every project lists it.
    expect((await luczorMemory.listCandidatePage('other-project')).records.map(record => record.id)).toEqual([
      demoted.id,
    ])

    // A project's list accepts with its own target; the memory returns to all projects.
    expect(await luczorMemory.acceptCandidate(demoted.id, { target: 'project' })).toMatchObject({
      id: demoted.id,
      status: 'active',
      scope: 'user',
      dataset: USER_DATASET,
      provenance: expect.objectContaining({ reuse_scope: 'user' }),
    })
    expect(await luczorMemory.recallLocal({ scope: 'user', query: 'kurze Antworten' })).toHaveLength(1)
    expect((await luczorMemory.listCandidatePage(PROJECT)).totals).toMatchObject({ allProjects: 0 })
  })

  it('accepts all-projects candidates in a bulk action with the project target and dismisses them', async () => {
    // Unapproved notes for all projects, as memory_remember stores them without the user's approval.
    const note = await luczorMemory.remember({
      content: 'Der Nutzer arbeitet am liebsten mit TypeScript.',
      scope: 'user',
      source: 'assistant',
      writeIntent: 'inferred',
      retention: 'durable',
    })
    const dismissed = await luczorMemory.remember({
      content: 'Der Nutzer mag keine langen Einleitungen.',
      scope: 'user',
      source: 'assistant',
      writeIntent: 'inferred',
      retention: 'durable',
    })
    await say(queueRule)
    const project = await candidate(queueRule)
    expect((await luczorMemory.listCandidatePage(PROJECT)).totals).toEqual({ user: 1, assistant: 2, allProjects: 2 })

    const accepted = await luczorMemory.acceptCandidates([note.id, project.id], { target: 'project' })
    expect(accepted.map(record => [record.id, record.scope, record.status]).sort()).toEqual(
      [
        [note.id, 'user', 'active'],
        [project.id, 'project', 'active'],
      ].sort()
    )
    expect(await luczorMemory.rejectCandidate(dismissed.id)).toBe(true)
    expect(await luczorMemory.listCandidatePage(PROJECT)).toMatchObject({
      total: 0,
      totals: { user: 0, assistant: 0, allProjects: 0 },
    })
    expect((await luczorMemory.inspectLocal()).records.map(record => record.id)).not.toContain(dismissed.id)
  })
})

describe('per-message capture cap', () => {
  const capture = (content: string, phase: 'progress' | 'completed', segmentId?: string) =>
    captureAutomaticChatMemory({
      projectId: PROJECT,
      conversationId: 'chat-a',
      expectedPrincipalId: PRINCIPAL,
      message: { id: 'answer-1', role: 'assistant', content, ts: Date.now(), segmentId },
      phase,
    })
  const paragraphs = (round: string) =>
    Array.from({ length: 5 }, (_, index) => `${round} ${index}: Der Test der Queue wurde erfolgreich geprüft.`).join(
      '\n\n'
    )

  it('caps one assistant message across commentary rounds and the final answer, keeping room for the answer', async () => {
    expect(await capture(paragraphs('Runde A'), 'progress', 'commentary-1')).toBe(2)
    expect(await capture(paragraphs('Runde B'), 'progress', 'commentary-2')).toBe(0)
    expect(await capture(paragraphs('Runde C'), 'progress', 'commentary-3')).toBe(0)
    expect(await capture(paragraphs('Antwort'), 'completed')).toBe(2)
    expect(await capture(paragraphs('Nachtrag'), 'completed')).toBe(0)
    const all = await candidates()
    expect(all).toHaveLength(4)
    expect(all.filter(record => record.provenance?.capture_phase === 'completed')).toHaveLength(2)
    const { coverage } = await luczorMemory.captureStatus(PRINCIPAL)
    // Per call the planner drops the fifth paragraph; the store drops what exceeds the message's cap.
    expect(coverage.flatMap(item => item.spans).filter(span => span.reason === 'message_cap')).toHaveLength(21)
  })

  it('drains a queue from an earlier version only up to the message’s cap', async () => {
    const excerpt = (id: string) =>
      stored(
        { id, content: `Auszug ${id}: der Index wurde gesetzt.`, contentHash: `h-${id}`, source: 'assistant' },
        { messageId: 'answer-9', conversationId: 'chat-a' }
      )
    await seedState({
      records: ['s1', 's2', 's3'].map(excerpt),
      captureQueue: ['q1', 'q2', 'q3'].map(excerpt),
      captureCoverage: [
        {
          principalId: PRINCIPAL,
          projectId: PROJECT,
          conversationId: 'chat-a',
          messageId: 'answer-9',
          sourceLength: 300,
          updatedAt: 1,
          spans: ['q1', 'q2', 'q3'].map((recordId, index) => ({
            start: index * 40,
            end: index * 40 + 30,
            status: 'deferred',
            reason: 'foreground_quota',
            recordId,
          })),
        },
      ],
    })
    expect(await luczorMemory.processDeferredCapture(PRINCIPAL)).toBe(3)
    expect((await candidates()).map(record => record.id).sort()).toEqual(['q1', 's1', 's2', 's3'])
    const status = await luczorMemory.captureStatus(PRINCIPAL)
    expect(status.deferred).toBe(0)
    expect(status.coverage[0]!.spans.map(span => [span.recordId, span.status, span.reason])).toEqual([
      ['q1', 'stored', undefined],
      ['q2', 'excluded', 'message_cap'],
      ['q3', 'excluded', 'message_cap'],
    ])
  })
})

describe('restated user statements', () => {
  const statement = 'Ab sofort bitte alle Commit-Nachrichten auf Englisch schreiben.'
  const recallStatements = () =>
    luczorMemory.recallLocal({ projectId: PROJECT, query: 'Commit-Nachrichten Englisch', includeUserStated: true })

  it('recalls a restatement of a statement captured before the user-stated policy', async () => {
    // Captured before the policy existed: no stamp, so it is not recalled as the user's statement.
    await seedState({
      records: [
        stored(
          { id: 'legacy', content: statement, contentHash: await hashOf(statement) },
          { messageId: 'old-message', conversationId: 'chat-a' }
        ),
      ],
    })
    expect(await recallStatements()).toEqual([])
    // Said again in another chat, it folds into the stored excerpt and hands over its stamp.
    expect(await say(statement, 'user', 'chat-b')).toBe(0)
    expect(await recallStatements()).toEqual([
      expect.objectContaining({
        id: 'legacy',
        provenance: expect.objectContaining({ reuse_policy: 'user-stated-v1', observation_count: 2 }),
      }),
    ])
  })

  it('keeps the stamp and the latest date when the one-time cleanup folds a stamped copy into an older one', async () => {
    await seedState({
      records: [
        stored({ id: 'oldest', content: statement, createdAt: 1_000, updatedAt: 1_000 }, { messageId: 'm-1' }),
        stored(
          {
            id: 'stamped',
            content: statement,
            createdAt: 2_000,
            updatedAt: 2_000,
            provenance: {
              capture_policy: 'chat-excerpts-v1',
              reuse_policy: 'user-stated-v1',
              reuse_scope: 'project',
              source_ref: 'm-2',
              conversation_id: 'chat-b',
            },
          },
          { messageId: 'm-2', conversationId: 'chat-b' }
        ),
      ],
    })
    expect(await recallStatements()).toEqual([
      expect.objectContaining({
        id: 'oldest',
        provenance: expect.objectContaining({
          reuse_policy: 'user-stated-v1',
          observation_count: 2,
          last_observed_at: 2_000,
        }),
      }),
    ])
  })

  it('dates a restated rule by its latest statement, so it wins over an older contradicting rule', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const german = 'Ab sofort antworte bitte immer auf Deutsch.'
    const english = 'Ab sofort antworte bitte immer auf Englisch.'
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'))
    await say(german, 'user', 'chat-a')
    vi.setSystemTime(new Date('2026-11-06T10:00:00Z'))
    await say(english, 'user', 'chat-b')
    vi.setSystemTime(new Date('2026-11-21T10:00:00Z'))
    expect(await say(german, 'user', 'chat-c')).toBe(0)
    const context = await buildLocalPromptContextDetails(PROJECT, 'antworte', 5, 'chat.general', 'chat', {
      conversationId: 'chat-d',
    })
    const stated = (context.fragments ?? [])
      .filter(fragment => fragment.id.startsWith('query-memory-'))
      .map(fragment => JSON.parse(fragment.content) as { content: string; statedAt: string })
    expect(stated.map(item => [item.content, item.statedAt])).toEqual([
      [german, '2026-11-21'],
      [english, '2026-11-06'],
    ])
  })
})

describe('memory_recall through the real store', () => {
  const recallTool = memoryTools.find(tool => tool.name === 'memory_recall')!
  const rememberShared = (count: number) =>
    Promise.all(
      Array.from({ length: count }, (_, index) =>
        luczorMemory.remember({
          content: `Port ${8000 + index} offen.`,
          projectId: PROJECT,
          writeIntent: 'explicit',
          visibility: 'syncable',
          tags: [],
        })
      )
    )
  const recall = async () =>
    (await recallTool.execute({ query: 'Port', limit: 20 }, { projectId: PROJECT })) as {
      memories: Array<{ id: string }>
      truncated: boolean
    }

  it('reports further matches at the maximum limit on the provider-safe shared path', async () => {
    const records = await rememberShared(21)
    const more = await recall()
    expect(more.memories).toHaveLength(20)
    expect(more.truncated).toBe(true)
    // Exactly as many matches as requested is a complete list.
    await luczorMemory.forgetRecord(records[0]!.id)
    const complete = await recall()
    expect(complete.memories).toHaveLength(20)
    expect(complete.truncated).toBe(false)
  })

  it('asks the server for at most its maximum of 20 records', async () => {
    mocks.account.mockResolvedValue({
      principalId: 'account:v2:recall-test',
      serverInstance: 'server-test',
      serverOrigin: 'https://memory.example.test',
      accountId: 7,
      config: { baseUrl: 'https://memory.example.test', deviceKey: 'device-key-test', clientId: 'desktop-1' },
    })
    mocks.fetch.mockImplementation(
      async () => new Response(JSON.stringify({ data: [] }), { headers: { 'Content-Type': 'application/json' } })
    )
    await luczorMemory.recall({ projectId: PROJECT, query: 'Port', limit: 21 })
    const request = mocks.fetch.mock.calls.find(([url]) => String(url).includes('/memory/recall'))
    expect(request).toBeDefined()
    expect(JSON.parse(String((request![1] as RequestInit).body))).toMatchObject({ limit: 20 })
  })
})
