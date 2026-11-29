import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildMemoryContextQuery,
  captureAutomaticChatMemory,
  planAutomaticChatCapture,
  sessionCandidateFragments,
  type AutomaticChatCapture,
} from '@/services/memory/chatContext'
import { captureMemoryMetadata } from '@/services/memory/memoryMetadata'
import type { MemoryRecord, RememberInput } from '@/services/memory/luczorMemory'
import type { CaptureDescriptor } from '@/services/memory/memoryPolicy'

const mocks = vi.hoisted(() => ({ remember: vi.fn(), prefs: vi.fn(), descriptor: vi.fn() }))
vi.mock('@/services/memory/luczorMemory', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/memory/luczorMemory')>()),
  luczorMemory: {
    captureChatExcerpts: async (inputs: unknown[], assertCurrent?: () => void, descriptor?: unknown) => {
      mocks.descriptor(descriptor)
      for (const input of inputs) {
        assertCurrent?.()
        await mocks.remember(input)
      }
      return inputs.length
    },
  },
  getMemoryPrefs: mocks.prefs,
}))

const capture = (content: string, role: 'user' | 'assistant' = 'user'): AutomaticChatCapture => ({
  projectId: 'project-1',
  conversationId: 'chat-1',
  expectedPrincipalId: 'account-1',
  runId: 'run-1',
  phase: 'submitted',
  message: { id: 'real-message', role, content, ts: 100 },
})
/** The production path: what the capture hands to the store, and the coverage it reports. */
const captured = async (input: AutomaticChatCapture) => {
  await captureAutomaticChatMemory(input)
  return {
    contents: mocks.remember.mock.calls.map(([record]) => (record as RememberInput).content),
    descriptor: mocks.descriptor.mock.calls.at(-1)?.[0] as CaptureDescriptor,
  }
}

describe('automatic conversational memory capture', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.prefs.mockResolvedValue({ autoRemember: true, inject: true })
    mocks.remember.mockResolvedValue({})
  })

  it('captures useful original facts durably with exact offsets and actual user provenance', () => {
    const input = capture(
      'Ich bevorzuge Laravel für dieses Projekt.\n\nAlle Änderungen müssen separat getestet werden.'
    )
    const records = planAutomaticChatCapture(input)
    expect(records).toHaveLength(2)
    for (const record of records) {
      expect(record).toMatchObject({
        scope: 'project',
        projectId: 'project-1',
        sessionId: 'chat-1',
        expectedPrincipalId: 'account-1',
        source: 'user',
        sourceRef: 'real-message',
        writeIntent: 'automatic',
        retention: 'durable',
        visibility: 'private',
        origin: { messageId: 'real-message', conversationId: 'chat-1', runId: 'run-1', role: 'user', observedAt: 100 },
      })
      expect(
        input.message.content.slice(Number(record.provenance?.source_start), Number(record.provenance?.source_end))
      ).toBe(record.content)
    }
  })

  it('keeps assistant progress unconfirmed and does not import fenced tool/code payloads', () => {
    const input = capture(
      'Der Fehler im Parser wurde behoben.\n\n```json\n{"tool":"huge private source payload"}\n```\n\nDer Integrationstest bleibt noch offen.',
      'assistant'
    )
    const records = planAutomaticChatCapture(input)
    expect(records.map(record => record.content)).toEqual([
      'Der Fehler im Parser wurde behoben.',
      'Der Integrationstest bleibt noch offen.',
    ])
    expect(records.every(record => record.writeIntent === 'automatic' && record.source === 'assistant')).toBe(true)
  })

  it('does not turn assistant narration into memory, however long, but keeps its results and decisions', () => {
    const narration =
      'Zuerst schaue ich mir die Struktur der Anwendung genauer an und überlege dann in Ruhe, welche Stelle ich mir als Nächstes ansehe.'
    expect(narration.length).toBeGreaterThan(80)
    const records = planAutomaticChatCapture(
      capture(
        [
          narration,
          // A number or inline code alone no longer makes assistant prose a memory.
          'Der Dienst lauscht jetzt auf Port 8443.',
          'Ich sehe mir als Nächstes `src/main.ts` an.',
          'Die Ursache war ein fehlender Index.',
          'Der Port wurde auf 8443 gesetzt.',
        ].join('\n\n'),
        'assistant'
      )
    )
    expect(records.map(record => record.content).sort()).toEqual([
      'Der Port wurde auf 8443 gesetzt.',
      'Die Ursache war ein fehlender Index.',
    ])
    // The same sentences from the user are their own statements and stay candidates.
    expect(planAutomaticChatCapture(capture(narration)).map(record => record.content)).toEqual([narration])
    expect(planAutomaticChatCapture(capture('Der Dienst lauscht jetzt auf Port 8443.'))).toHaveLength(1)
  })

  it.each([
    'Wir haben Vitest als Werkzeug gewählt.',
    'Der Zeitplan ist jetzt verbindlich festgelegt.',
    'Die Sprache der Oberfläche ist auf Deutsch eingestellt.',
    'The backend framework was chosen after the review.',
    'Laravel was selected as the backend framework.',
    'The cache size is now set to two gigabytes.',
    'The proxy is configured for the staging server.',
  ])('keeps assistant prose with the outcome wording %j', content => {
    expect(planAutomaticChatCapture(capture(content, 'assistant')).map(record => record.content)).toEqual([content])
  })

  it('keeps only the sentences of a long assistant paragraph that carry a decision or outcome', () => {
    const filler = 'Danach habe ich mir die übrigen Dateien der Anwendung der Reihe nach angesehen. '.repeat(12)
    const content = `${filler}Die Ursache war ein fehlender Index in der Tabelle. ${filler}Mehr gibt es dazu nicht.`
    expect(content.length).toBeGreaterThan(900)
    expect(planAutomaticChatCapture(capture(content, 'assistant')).map(record => record.content)).toEqual([
      'Die Ursache war ein fehlender Index in der Tabelle.',
    ])
  })

  it('keeps only decision and outcome paragraphs during commentary rounds', () => {
    const content = 'Die Oberfläche zeigt jetzt drei Spalten nebeneinander.\n\nDas Ergebnis: alle Tests sind grün.'
    const progress = { ...capture(content), phase: 'progress' as const }
    expect(planAutomaticChatCapture(progress).map(record => record.content)).toEqual([
      'Das Ergebnis: alle Tests sind grün.',
    ])
    expect(planAutomaticChatCapture(capture(content))).toHaveLength(2)
  })

  it('marks only the user’s own excerpts for reuse before review', () => {
    const text = 'Ich bevorzuge Laravel für dieses Projekt.'
    expect(planAutomaticChatCapture(capture(text))[0]?.provenance).toMatchObject({
      capture_policy: 'chat-excerpts-v1',
      reuse_policy: 'user-stated-v1',
    })
    expect(planAutomaticChatCapture(capture(text, 'assistant'))[0]?.provenance).not.toHaveProperty('reuse_policy')
  })

  it('bounds facts atomically and keeps a concrete late decision ahead of low value introductory prose', () => {
    const input = capture(
      [
        ...Array.from(
          { length: 12 },
          (_, i) => `Einleitende allgemeine Information Nummer ${i} ohne besondere Priorität.`
        ),
        'Die Entscheidung lautet: Laravel ist das Backend.',
      ].join('\n\n')
    )
    const records = planAutomaticChatCapture(input)
    expect(records).toHaveLength(6)
    expect(records[0]?.content).toBe('Die Entscheidung lautet: Laravel ist das Backend.')
    expect(records.slice(1).map(record => record.content)).toEqual(
      Array.from({ length: 5 }, (_, i) => `Einleitende allgemeine Information Nummer ${i} ohne besondere Priorität.`)
    )
    expect(planAutomaticChatCapture(capture('a'.repeat(2000)))).toEqual([])
  })

  it('caps the production path at six user and four assistant excerpts and reports every dropped span', async () => {
    const paragraphs = Array.from(
      { length: 9 },
      (_, i) => `Anforderung ${i}: Der Import muss vollständig getestet werden.`
    )
    const user = await captured(capture(paragraphs.join('\n\n')))
    expect(user.contents).toEqual(paragraphs.slice(0, 6))
    expect(user.descriptor.spans.filter(span => span.reason === 'message_cap')).toHaveLength(3)

    mocks.remember.mockClear()
    const assistant = await captured(capture(paragraphs.join('\n\n'), 'assistant'))
    expect(assistant.contents).toEqual(paragraphs.slice(0, 4))
    expect(assistant.descriptor.spans.filter(span => span.reason === 'message_cap')).toHaveLength(5)
  })

  it('reports an oversized sentence as excluded instead of storing it', async () => {
    const text = `Die Datei src/Foo.ts enthält ${'ein langes Detail '.repeat(80)}und muss vollständig geprüft werden. Die Entscheidung ist noch offen.`
    const result = await captured(capture(text))
    expect(result.contents).toEqual(['Die Entscheidung ist noch offen.'])
    expect(result.descriptor.spans).toContainEqual(expect.objectContaining({ status: 'excluded', reason: 'too_long' }))
  })

  it('preserves exact file spelling and does not split a long sentence at a filename extension', () => {
    const inputs = planAutomaticChatCapture(
      capture('Die Datei `src/Foo.ts` muss geprüft werden.\n\nDie Datei `src/foo.ts` muss geprüft werden.')
    )
    expect(inputs).toHaveLength(2)
    const text = `Die Datei src/Foo.ts enthält ${'ein langes Detail '.repeat(80)}und muss vollständig geprüft werden. Die Entscheidung ist noch offen.`
    const excerpts = planAutomaticChatCapture(capture(text))
    expect(excerpts.map(record => record.content)).toEqual(['Die Entscheidung ist noch offen.'])
  })

  it.each([
    'Danke!',
    'weiterarbeiten',
    '[Fehler] Die Anfrage wurde abgebrochen.',
    'Mein API key ist ghp_abcdefghijklmnopqrstuvwxyz123456',
  ])('does not retain filler, failure or secret text: %s', content => {
    expect(planAutomaticChatCapture(capture(content))).toEqual([])
  })

  it('does not persist explicitly ephemeral chat data or a disabled auto-memory preference', async () => {
    const input = capture('Die Entscheidung lautet: Laravel ist das Backend.')
    expect(planAutomaticChatCapture({ ...input, message: { ...input.message, ephemeral: true } })).toEqual([])
    mocks.prefs.mockResolvedValue({ autoRemember: false })
    expect(await captureAutomaticChatMemory(input)).toBe(0)
    expect(mocks.remember).not.toHaveBeenCalled()
  })

  it('checks run ownership before every write and never continues after cancellation', async () => {
    const assertCurrent = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw new Error('stopped')
      })
    await expect(
      captureAutomaticChatMemory(
        capture('Die erste Regel bleibt unverändert.\n\nDie zweite Regel benötigt einen Test.'),
        { assertCurrent }
      )
    ).rejects.toThrow('stopped')
    expect(mocks.remember).toHaveBeenCalledTimes(1)
  })
})

describe('context-aware local memory queries', () => {
  it('resolves brief followups from real user history and the active goal', () => {
    const query = buildMemoryContextQuery({
      text: 'Bitte weiterarbeiten',
      objective: 'Laravel Queue Import reparieren',
      messages: [
        { role: 'user', content: 'Der Laravel Import schlägt mit einem Queue Timeout fehl.' },
        { role: 'assistant', content: 'Erfundene wiederholte Vorliebe Fußball.' },
        { role: 'tool', content: 'sensitive dump' },
      ],
    })
    expect(query).toContain('Queue Timeout')
    expect(query).toContain('Laravel Queue Import reparieren')
    expect(query).not.toContain('Fußball')
    expect(query).not.toContain('sensitive dump')
  })

  it('does not pull a previous unrelated topic into a substantial new task', () => {
    const query = buildMemoryContextQuery({
      text: 'Plane einen Urlaub nach Japan mit Bahnreisen und Hotels',
      messages: [{ role: 'user', content: 'Laravel Datenbank Migration reparieren' }],
    })
    expect(query).not.toContain('Laravel')
  })

  it('excludes ephemeral/secret sources and bounds query material', () => {
    const query = buildMemoryContextQuery({
      text: 'weiter',
      messages: [
        { role: 'user', content: 'Mein API key ist ghp_abcdefghijklmnopqrstuvwxyz123456' },
        { role: 'user', content: 'Dieser private Inhalt darf nicht bleiben.', ephemeral: true },
        { role: 'user', content: 'Laravel '.repeat(2000) },
      ],
    })
    expect(query).not.toContain('ghp_')
    expect(query).not.toContain('privat')
    expect(query.length).toBeLessThanOrEqual(3000)
  })
})

describe('unconfirmed conversation recollection', () => {
  it('retains candidate evidence and permits only local history from the same conversation', () => {
    const record: MemoryRecord = {
      id: 'candidate-1',
      principalId: 'account-1',
      scope: 'project',
      dataset: 'project-1',
      contentHash: 'test-hash',
      type: 'note',
      visibility: 'private',
      retention: 'durable',
      importance: 0.5,
      tags: [],
      createdAt: 100,
      updatedAt: 100,
      content: 'Die Queue wurde laut Modell repariert.',
      source: 'assistant',
      status: 'candidate',
      sensitivity: 'normal',
      writeIntent: 'automatic',
      confidence: 0.35,
      meta: {
        memory_metadata: captureMemoryMetadata({
          content: 'Die Queue wurde laut Modell repariert.',
          source: 'assistant',
          origin: { messageId: 'message-1', conversationId: 'chat-1', role: 'assistant' },
        }),
      },
    }
    const [fragment] = sessionCandidateFragments([record], 'chat-1')
    expect(fragment).toMatchObject({
      source: 'history',
      scope: 'session',
      trust: 'untrusted_data',
      egress: 'local_only',
    })
    expect(JSON.parse(fragment!.content)).toMatchObject({
      status: 'candidate',
      role: 'assistant',
      sources: [{ messageId: 'message-1', role: 'assistant' }],
    })
    expect(record.status).toBe('candidate')
    expect(sessionCandidateFragments([record], 'chat-2')).toEqual([])
    expect(sessionCandidateFragments([{ ...record, status: 'active' }], 'chat-1')).toEqual([])
  })
})
