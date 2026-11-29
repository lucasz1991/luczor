import { describe, expect, it, vi } from 'vitest'
import {
  chooseMaintenanceJob,
  emptyMaintenanceJournal,
  reconcileMaintenanceJobs,
  failMaintenanceJob,
  parseMemoryChangeSet,
  parseMemoryAnnotation,
  parseMaintenanceVerification,
  assertPreservedReferences,
  MAINTENANCE_BATCH_CHARS,
  maintenanceBatchChars,
  partitionMaintenanceSources,
  maintenancePrompt,
  maintenanceFailureDetail,
  isCorrectableMaintenanceFormat,
  isEmptyAnnotation,
  demotedByUser,
  maintenanceEligible,
  metadataMaintenanceEligible,
  verificationPrompt,
  type MaintenanceJob,
  type MaintenanceSource,
} from '@/services/memory/maintenance'
import { maintenanceContextPrompt, selectMaintenanceContext } from '@/services/memory/maintenanceContext'
import { matchesEvaluationAnswer, MAINTENANCE_EVALUATION } from '@/services/memory/maintenanceEvaluation'
import { memoryMaintenanceSource, planMaintenance } from '@/services/memory/maintenancePlanner'
import type { Message, Project } from '@/state/types'
import { luczorMemory, type MemoryRecord } from '@/services/memory/luczorMemory'
import { sqlMemoryMaintenanceAdapter } from '@/services/memory/maintenanceAdapters'
import { applyMemoryAnnotation, captureMemoryMetadata } from '@/services/memory/memoryMetadata'

const job = (id: string, projectId = 'active'): MaintenanceJob => ({
  id,
  projectId,
  kind: 'context',
  revision: 'v1',
  sources: [],
  status: 'pending',
  attempts: 0,
  nextAttemptAt: 0,
  updatedAt: 0,
})
const sources = [
  {
    id: 'a',
    revision: 'v1',
    kind: 'memory' as const,
    content: 'Nur repo.search auf src/main.ts, Port 8080. Nicht schreiben.',
  },
]
describe('durable maintenance policy', () => {
  it('documents the target contract used by every memory parser operation', () => {
    const prompt = maintenancePrompt('memory', sources)
    expect(prompt).toContain('rewrite: targets enthält genau eine')
    expect(prompt).toContain('merge: targets enthält mindestens zwei')
    expect(prompt).toContain('add, conflict und noop: targets ist immer []')
    expect(prompt).toContain('Alle targets müssen auch in sources stehen')
    const pair = [...sources, { ...sources[0]!, id: 'b' }]
    for (const [operation, targets] of [
      ['rewrite', ['a']],
      ['merge', ['a', 'b']],
      ['add', []],
      ['conflict', []],
      ['noop', []],
    ] as const) {
      expect(
        parseMemoryChangeSet(
          JSON.stringify({
            operations: [{ operation, targets, sources: ['a', 'b'], content: 'Beleg', reason: 'Prüfung' }],
          }),
          pair
        ).operations[0]?.targets
      ).toEqual([...targets])
    }
  })

  it('reports safe structured syntax and target errors without quoting the response', () => {
    const failure = (operation: () => unknown) => {
      try {
        operation()
      } catch (error) {
        return error
      }
    }
    const syntax = failure(() => parseMemoryChangeSet('{"private":"SECRET-MUST-NOT-LEAK" BROKEN}', sources))
    expect(syntax).toMatchObject({
      message: 'invalid_maintenance_json',
      detail: { phase: 'proposal', category: 'format', code: 'invalid_maintenance_json', field: '$' },
    })
    expect(String(syntax)).not.toContain('SECRET-MUST-NOT-LEAK')
    const target = failure(() =>
      parseMemoryChangeSet(
        JSON.stringify({
          operations: [{ operation: 'rewrite', targets: [], sources: ['a'], content: 'Beleg', reason: '' }],
        }),
        sources
      )
    )
    expect(target).toMatchObject({
      detail: {
        phase: 'proposal',
        category: 'format',
        code: 'invalid_targets',
        operationIndex: 0,
        field: 'targets',
        expected: 'exactly_one_source_id',
      },
    })
    const review = failure(() => parseMaintenanceVerification('{"private":"SECRET-MUST-NOT-LEAK" BROKEN}', sources))
    expect(review).toMatchObject({
      detail: { phase: 'verification', category: 'format', code: 'invalid_maintenance_json' },
    })
    expect(String(review)).not.toContain('SECRET-MUST-NOT-LEAK')
  })

  it('only authorizes correction for a typed proposal format failure, never runtime text or unknown IDs', () => {
    const capture = (operation: () => unknown) => {
      try {
        operation()
      } catch (error) {
        return error
      }
    }
    expect(isCorrectableMaintenanceFormat(capture(() => parseMemoryChangeSet('not-json', sources)))).toBe(true)
    expect(isCorrectableMaintenanceFormat(capture(() => parseMaintenanceVerification('not-json', sources)))).toBe(false)
    expect(isCorrectableMaintenanceFormat(new Error('invalid_targets'))).toBe(false)
    const unknown = capture(() =>
      parseMemoryChangeSet(
        JSON.stringify({
          operations: [
            { operation: 'rewrite', targets: ['invented'], sources: ['invented'], content: 'Text', reason: '' },
          ],
        }),
        sources
      )
    )
    expect(isCorrectableMaintenanceFormat(unknown)).toBe(false)
    expect(maintenanceFailureDetail(unknown, 'proposal')).toMatchObject({
      code: 'fabricated_source',
      category: 'semantic',
    })
    expect(maintenanceFailureDetail(new Error('SECRET raw model response'), 'runtime')).toEqual({
      phase: 'runtime',
      category: 'runtime',
      code: 'maintenance_failed',
      attempt: 1,
    })
    expect(maintenanceFailureDetail(new SyntaxError('SECRET JSON snippet'), 'proposal')).toMatchObject({
      code: 'maintenance_failed',
    })
  })

  it.each([
    'installed_model_unavailable',
    'idle_model_not_ready',
    'idle_preparation_unavailable',
    'idle_preparation_unsupported',
    'idle_catalog_unavailable',
    'runtime_not_configured',
    'model_files_unavailable',
    'model_directory_not_configured',
    'runtime_unavailable',
    'local_paths_invalid',
    'artifact_mismatch',
    'runtime_mismatch',
    'benchmark_failed',
    'readiness_mismatch',
    'runtime_startup_ram_pressure',
    'local_preparation_failed',
    'runtime_platform_mismatch',
    'runtime_download_unavailable',
    'runtime_download_failed',
    'runtime_installation_failed',
    'runtime_installed_checksum_mismatch',
    'available_ram_below_minimum',
    'storage_unavailable',
    'resource_revision_mismatch',
  ])('preserves the fixed preparation diagnostic %s without accepting appended private details', code => {
    expect(maintenanceFailureDetail(new Error(code), 'runtime')).toMatchObject({
      code,
      phase: 'runtime',
      category: 'runtime',
    })
    expect(maintenanceFailureDetail({ code, message: 'PRIVATE native detail' }, 'runtime')).toMatchObject({
      code,
      phase: 'runtime',
      category: 'runtime',
    })
    expect(isCorrectableMaintenanceFormat(new Error(code))).toBe(false)
    expect(maintenanceFailureDetail(new Error(`${code}: PRIVATE path`), 'runtime').code).toBe('maintenance_failed')
  })

  const memory = (id: string, patch: Partial<MemoryRecord> = {}): MemoryRecord => ({
    id,
    principalId: 'owner',
    scope: 'user',
    dataset: 'user',
    content: 'Laravel bleibt unbestätigt.',
    contentHash: 'hash',
    type: 'fact',
    source: 'assistant',
    writeIntent: 'inferred',
    status: 'candidate',
    visibility: 'private',
    retention: 'durable',
    sensitivity: 'normal',
    confidence: 0.3,
    importance: 0.5,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  })

  it('wraps one strict model classification in a host-owned annotation without invented IDs or body', () => {
    const grounded: MaintenanceSource[] = [
      { id: 'a', revision: 'v1', kind: 'memory', content: JSON.stringify({ text: 'Software mit Laravel, offen.' }) },
    ]
    const metadata = { kind: 'hypothesis', categories: [['Software', 'Laravel']], tags: ['Laravel'] }
    expect(parseMemoryAnnotation(JSON.stringify({ ...metadata, interest: null }), grounded)).toEqual({
      operations: [
        {
          operation: 'annotate',
          targets: ['a'],
          sources: ['a'],
          content: '',
          reason: 'Klassifikation der Originalquelle',
          // A null interest means "no evidence" and never clears an existing value.
          metadata,
        },
      ],
    })
    expect(parseMemoryAnnotation('{}', sources).operations).toEqual([
      { operation: 'noop', targets: [], sources: ['a'], content: '', reason: 'Keine belegte Einordnung' },
    ])
    for (const value of [
      { operations: [] },
      { ...metadata, content: 'Invented body' },
      { ...metadata, targets: ['fabricated'] },
      { ...metadata, reason: 'Invented repeated user activity' },
      { ...metadata, evidence: { status: 'source_backed' } },
      { ...metadata, files: ['fake.php'] },
      [metadata],
    ])
      expect(() => parseMemoryAnnotation(JSON.stringify(value), sources)).toThrow()
    expect(() => parseMemoryAnnotation('```json\n{}\n```', sources)).toThrow()
    expect(() => parseMemoryAnnotation('{}', [])).toThrow('invalid_annotation_source')
    expect(() => parseMemoryAnnotation('{}', [sources[0]!, { ...sources[0]!, id: 'b' }])).toThrow(
      'invalid_annotation_source'
    )
  })
  it('groups explicit feature corrections chronologically, independently of IDs and unrelated topics', async () => {
    const confirmed = { status: 'active' as const, writeIntent: 'confirmed' as const }
    const records = [
      memory('z-old', {
        ...confirmed,
        featureKey: 'database-driver',
        content: 'Datenbank verwendet MySQL.',
        createdAt: 1,
      }),
      memory('a-new', {
        ...confirmed,
        featureKey: 'database-driver',
        content: 'Korrektur: Datenbank verwendet SQLite.',
        createdAt: 2,
      }),
      memory('middle', { ...confirmed, featureKey: 'http-port', content: 'HTTP Port ist 8080.', createdAt: 1 }),
      memory('conversation', { ...confirmed, provenance: { reuse_scope: 'conversation' } }),
    ]
    const jobs = await planMaintenance({ principalId: 'owner', projects: [], records, now: 10 })
    const groups = jobs.filter(job => job.kind === 'memory').map(job => job.sources.map(source => source.id))
    expect(groups).toContainEqual(['z-old', 'a-new'])
    expect(groups).toContainEqual(['middle'])
    expect(groups.flat()).not.toContain('conversation')
  })

  it('reviews the exact classification against originals without presenting an empty replacement body', () => {
    const changes = parseMemoryAnnotation('{"kind":"hypothesis","interest":null}', sources)
    const prompt = verificationPrompt(sources, JSON.stringify(changes), 'metadata')
    const [originals, classification] = prompt.split('\nORIGINALQUELLEN:\n')[1]!.split('\nKLASSIFIKATION:\n')
    expect(JSON.parse(originals!)).toEqual(sources)
    expect(JSON.parse(classification!)).toEqual([{ sourceId: 'a', metadata: changes.operations[0]!.metadata }])
    expect(prompt).toContain('Es wird kein Text ersetzt oder gelöscht')
    expect(prompt).toContain('overrides')
    expect(prompt).toContain('erfundenem Nutzerinteresse')
    expect(prompt).not.toContain('"content":""')
    expect(() =>
      parseMaintenanceVerification(
        JSON.stringify({
          approved: true,
          checkedSources: ['a'],
          unsupportedFacts: true,
          lostFacts: false,
          lostConstraints: false,
          temporalConflict: false,
        }),
        sources
      )
    ).toThrow('verification_rejected')
  })

  it('accepts metadata-only annotations and rejects body edits, trust claims and foreign sources', () => {
    const operation = {
      operation: 'annotate',
      targets: ['a'],
      sources: ['a'],
      content: '',
      reason: 'Find by topic',
      metadata: { kind: 'hypothesis', categories: [['Software', 'Laravel']], importance: 0.4 },
    }
    expect(parseMemoryChangeSet(JSON.stringify({ operations: [operation] }), sources).operations[0]).toMatchObject(
      operation
    )
    for (const patch of [
      { content: 'Promoted fact' },
      { sources: [] },
      { targets: [] },
      { metadata: { evidence: { status: 'source_backed' } } },
      { metadata: { files: ['fake.php'] } },
    ])
      expect(() =>
        parseMemoryChangeSet(JSON.stringify({ operations: [{ ...operation, ...patch }] }), sources)
      ).toThrow()
    expect(() => parseMemoryChangeSet(JSON.stringify({ operations: [operation, operation] }), sources)).toThrow(
      'overlapping_targets'
    )
  })

  it('plans single-record metadata for reusable assistant candidates and derived records without rewriting them', async () => {
    const reusable = { provenance: { reuse_scope: 'user' } }
    const records = [
      memory('assistant', reusable),
      memory('derived', { ...reusable, tags: ['maintenance-derived', 'idle-optimization'] }),
      memory('excerpt'),
      memory('sensitive', { ...reusable, sensitivity: 'sensitive' }),
      memory('old', { ...reusable, status: 'superseded' }),
      memory('expired', { ...reusable, expiresAt: 2 }),
      memory('foreign', { ...reusable, principalId: 'other' }),
    ]
    const jobs = await planMaintenance({ principalId: 'owner', projects: [], records, now: 10 })
    expect(jobs.filter(item => item.kind === 'metadata').map(item => item.sources.map(source => source.id))).toEqual([
      ['assistant'],
      ['derived'],
    ])
    expect(jobs.filter(item => item.kind === 'memory')).toHaveLength(0)
    const proposal = maintenancePrompt('metadata', jobs[0]!.material)
    expect(proposal).toContain('Nutzerwerte niemals ersetzen')
    expect(proposal).toContain('assistant')
    expect(proposal).toContain('candidate')
  })

  it('preserves metadata in source packets and does not queue its own completed classification again', async () => {
    const record = memory('stable', { provenance: { reuse_scope: 'user' } })
    record.meta = {
      memory_metadata: captureMemoryMetadata({ ...record, classification: { categories: [['Software', 'Laravel']] } }),
    }
    const before = (await planMaintenance({ principalId: 'owner', projects: [], records: [record], now: 10 }))[0]!
    expect(JSON.parse(before.material[0]!.content).metadata.categories[0].path).toEqual(['Software', 'Laravel'])
    Object.assign(
      record,
      applyMemoryAnnotation(
        record,
        { kind: 'hypothesis', tags: ['Laravel'] },
        { origin: 'dream', now: 11, modelId: 'local' }
      )
    )
    expect(
      (await planMaintenance({ principalId: 'owner', projects: [], records: [record], now: 12 })).filter(
        item => item.kind === 'metadata'
      )
    ).toHaveLength(0)
    record.contentHash = 'changed'
    expect(
      (await planMaintenance({ principalId: 'owner', projects: [], records: [record], now: 13 })).filter(
        item => item.kind === 'metadata'
      )
    ).toHaveLength(1)
  })

  it('uses server metadata eligibility independently of destructive rewrite eligibility', async () => {
    const shared = vi.spyOn(luczorMemory, 'sharedMaintenance').mockResolvedValue({
      next: null,
      records: [
        {
          id: '1',
          revision: 'a'.repeat(64),
          content: 'Laravel bleibt unbestätigt.',
          source: 'assistant',
          scope: 'user',
          confidence: 0.3,
          metadata_needed: true,
          rewrite_eligible: false,
          metadata: { kind: 'hypothesis' },
          tags: ['Laravel'],
          importance: 0.5,
          provenance: { source_type: 'assistant' },
        },
        {
          id: '2',
          revision: 'b'.repeat(64),
          content: 'Bereits eingeordnet.',
          source: 'user',
          scope: 'user',
          confidence: 1,
          metadata_needed: false,
          rewrite_eligible: true,
        },
      ],
    })
    try {
      const jobs = await sqlMemoryMaintenanceAdapter.jobs('owner', undefined, new AbortController().signal)
      expect(jobs.filter(job => job.kind === 'metadata').map(job => job.sources.map(source => source.id))).toEqual([
        ['1'],
      ])
      expect(jobs.filter(job => job.kind === 'memory').flatMap(job => job.sources.map(source => source.id))).toEqual([
        '2',
      ])
      expect(JSON.parse(jobs.find(job => job.kind === 'metadata')!.material[0]!.content)).toMatchObject({
        metadata: { kind: 'hypothesis' },
        tags: ['Laravel'],
        provenance: { source_type: 'assistant' },
      })
    } finally {
      shared.mockRestore()
    }
  })
  it('keeps completed revisions across serialization and ignores runtime identity', () => {
    const journal = emptyMaintenanceJournal()
    journal.jobs = [{ ...job('a'), status: 'completed' }]
    const restarted = JSON.parse(JSON.stringify(journal))
    reconcileMaintenanceJobs(restarted, [job('a')], 100)
    expect(chooseMaintenanceJob(restarted, 'active', 100)).toBeUndefined()
    reconcileMaintenanceJobs(restarted, [{ ...job('a'), revision: 'v2' }], 100)
    expect(chooseMaintenanceJob(restarted, 'active', 100)?.revision).toBe('v2')
  })
  it('serves another project after at most three active-project jobs', () => {
    const journal = emptyMaintenanceJournal()
    journal.jobs = [job('a'), job('b'), job('c'), job('d'), job('other', 'other')]
    expect(Array.from({ length: 4 }, () => chooseMaintenanceJob(journal, 'active', 0)?.id)).toEqual([
      'a',
      'b',
      'c',
      'other',
    ])
  })
  it('recovers a crashed claim and bounds retries with increasing backoff', () => {
    const journal = emptyMaintenanceJournal()
    journal.jobs = [{ ...job('a'), status: 'running' }]
    reconcileMaintenanceJobs(journal, [job('a')], 10)
    expect(journal.jobs[0]?.status).toBe('retry')
    failMaintenanceJob(journal, 'a', 'v1', true, 10)
    expect(journal.jobs[0]?.attempts).toBe(0)
    for (let attempt = 0; attempt < 3; attempt++) failMaintenanceJob(journal, 'a', 'v1', false, 10)
    expect(journal.jobs[0]).toMatchObject({ attempts: 3, status: 'blocked' })
  })
  it('rejects invented sources and overlapping destructive targets', () => {
    const operation = { operation: 'rewrite', targets: ['a'], sources: ['fake'], content: 'Text', reason: 'Beleg' }
    expect(() => parseMemoryChangeSet(JSON.stringify({ operations: [operation] }), sources)).toThrow(
      'fabricated_source'
    )
    operation.sources = ['a']
    expect(() => parseMemoryChangeSet(JSON.stringify({ operations: [operation, operation] }), sources)).toThrow(
      'overlapping_targets'
    )
  })
  it('requires explicit booleans and review of every source', () => {
    const review = {
      approved: true,
      checkedSources: ['a'],
      unsupportedFacts: false,
      lostFacts: false,
      lostConstraints: false,
      temporalConflict: false,
    }
    expect(parseMaintenanceVerification(JSON.stringify(review), sources).approved).toBe(true)
    for (const violation of ['unsupportedFacts', 'lostFacts', 'lostConstraints', 'temporalConflict']) {
      expect(() => parseMaintenanceVerification(JSON.stringify({ ...review, [violation]: true }), sources)).toThrow(
        'verification_rejected'
      )
    }
    expect(() => parseMaintenanceVerification(JSON.stringify({ ...review, checkedSources: [] }), sources)).toThrow(
      'incomplete_verification'
    )
    expect(() => parseMaintenanceVerification(JSON.stringify({ ...review, approved: 'true' }), sources)).toThrow(
      'invalid_verification'
    )
  })
  it('preserves exact tool, file and numeric references regardless of model confidence', () => {
    expect(() => assertPreservedReferences(sources, 'repo.search src/main.ts Port 8080')).not.toThrow()
    expect(() => assertPreservedReferences(sources, 'Suche im Repository.')).toThrow('lost_reference')
  })
  it('lets a context package condense but never invent paths or identifiers', () => {
    const summary = [
      {
        ...sources[0]!,
        content: JSON.stringify({ text: 'repo.search in src/main.ts auf Port 8080, 534 Tests.', at: 1 }),
      },
    ]
    expect(() => assertPreservedReferences(summary, 'Suche im Repository über src/main.ts.', 'summary')).not.toThrow()
    expect(() => assertPreservedReferences(summary, 'Nutzt src/other.ts und api.fetch.', 'summary')).toThrow(
      'fabricated_reference'
    )
    expect(() => assertPreservedReferences(summary, 'Suche im Repository.', 'preserve')).toThrow('lost_reference')
    expect(() =>
      parseMaintenanceVerification(
        JSON.stringify({
          approved: true,
          checkedSources: [summary[0]!.id],
          unsupportedFacts: false,
          lostFacts: true,
          lostConstraints: false,
          temporalConflict: false,
        }),
        summary,
        { summary: true }
      )
    ).not.toThrow()
  })
  it('sizes maintenance batches to the resident context window', () => {
    expect(maintenanceBatchChars(undefined)).toBe(MAINTENANCE_BATCH_CHARS)
    expect(maintenanceBatchChars(32_768)).toBe(MAINTENANCE_BATCH_CHARS)
    expect(maintenanceBatchChars(4_096)).toBe(5_320)
    expect(maintenanceBatchChars(2_048)).toBe(2_500)
    const material = Array.from({ length: 4 }, (_, index) => ({
      ...sources[0]!,
      id: String(index),
      content: 'x'.repeat(2000),
    }))
    expect(partitionMaintenanceSources(material, 6, 5_320).map(batch => batch.length)).toEqual([2, 2])
  })
  it('compares exact answers and does not accept a persuasive model self-grade', () => {
    expect(MAINTENANCE_EVALUATION.length).toBeGreaterThanOrEqual(8)
    expect(matchesEvaluationAnswer('{"answer":"SQLite"}', 'SQLite')).toBe(true)
    expect(matchesEvaluationAnswer('{"approved":true,"confidence":1}', 'SQLite')).toBe(false)
    expect(matchesEvaluationAnswer('{"answer":"MySQL"}', 'SQLite')).toBe(false)
  })
  it('packs large sources intact instead of losing a whole fixed-size batch', () => {
    const material = Array.from({ length: 6 }, (_, index) => ({
      ...sources[0]!,
      id: String(index),
      content: 'x'.repeat(5500),
    }))
    const batches = partitionMaintenanceSources(material)
    expect(batches).toHaveLength(3)
    expect(batches.flat()).toEqual(material)
    expect(batches.every(batch => JSON.stringify(batch).length <= 15000)).toBe(true)
  })
  it('preserves semantic references but does not force storage timestamps into the rewritten text', () => {
    expect(() =>
      assertPreservedReferences(
        [
          {
            ...sources[0]!,
            content: JSON.stringify({ text: 'Port 8080, src/main.ts und repo.search.', at: 99999999 }),
          },
        ],
        'Port 8080, src/main.ts und repo.search.'
      )
    ).not.toThrow()
  })
  it('plans only accessible, nonarchived projects and completed visible chat turns', async () => {
    const project = { id: 'p1', name: 'Elbe', goals: [], archivedAt: null } as unknown as Project
    const message = (id: string, role: Message['role'], ts: number, loading = false): Message => ({
      id,
      projectId: 'p1',
      conversationId: 'chat',
      role,
      ts,
      createdAt: ts,
      content: `Text ${id}`,
      parsed: null,
      visibility: 'visible',
      raw: 'PRIVATE REASONING',
      meta: { isLoading: loading },
    })
    const messages = [
      message('user', 'user', 1),
      message('answer', 'assistant', 2),
      message('next', 'user', 3),
      message('loading', 'assistant', 4, true),
    ]
    const jobs = await planMaintenance({
      principalId: 'owner',
      records: [],
      now: 10,
      messages,
      projects: [
        project,
        { ...project, id: 'archived', archivedAt: 4 },
        { ...project, id: 'foreign', cloud: { principalId: 'other' } as Project['cloud'] },
      ],
    })
    expect(jobs.every(item => item.projectId === 'p1')).toBe(true)
    const chat = jobs.find(item => item.id.startsWith('chat:'))!
    expect(chat.sources.map(source => source.id)).toEqual(['user', 'answer'])
    expect(JSON.stringify(jobs)).not.toContain('PRIVATE REASONING')
    const revised = await planMaintenance({
      principalId: 'owner',
      records: [],
      now: 10,
      projects: [project],
      messages: messages.map(item => (item.id === 'answer' ? { ...item, meta: { userFeedback: 'down' } } : item)),
    })
    expect(revised.find(item => item.id === chat.id)?.revision).not.toBe(chat.revision)
  })
  it('retains offline receipts and exposes oversized evidence as blocked without truncating it', async () => {
    const journal = emptyMaintenanceJournal()
    journal.jobs = [{ ...job('offline'), status: 'completed' }]
    reconcileMaintenanceJobs(journal, [], 10)
    expect(journal.jobs[0]?.status).toBe('completed')
    const oversized = await planMaintenance({
      principalId: 'owner',
      records: [],
      now: 10,
      projects: [{ id: 'large', name: 'Large', summary: 'x'.repeat(16000) } as Project],
    })
    reconcileMaintenanceJobs(journal, oversized, 10)
    expect(journal.jobs.find(item => item.id === 'project:large')).toMatchObject({
      status: 'blocked',
      blockedReason: 'source_too_large',
    })
    expect(chooseMaintenanceJob(journal, 'large', 10)).toBeUndefined()
  })
  it('never plans metadata for records reusable only in their own conversation', async () => {
    const records = [
      memory('excerpt'),
      memory('accepted-excerpt', { status: 'active', provenance: { reuse_scope: 'conversation' } }),
      memory('project-wide', {
        status: 'active',
        scope: 'project',
        projectId: 'p1',
        dataset: 'p1',
        provenance: { reuse_scope: 'project' },
      }),
    ]
    expect(records.map(record => metadataMaintenanceEligible(record, 10))).toEqual([false, false, true])
    const jobs = await planMaintenance({
      principalId: 'owner',
      projects: [{ id: 'p1', name: 'Elbe', goals: [], archivedAt: null } as unknown as Project],
      records,
      now: 10,
    })
    expect(jobs.filter(job => job.kind === 'metadata').map(job => job.id)).toEqual(['metadata:p1:project-wide'])
  })
  it('treats copies of the former prompt example and empty, null-only or unknown-only output as no annotation', () => {
    const source: MaintenanceSource[] = [
      { id: 'a', revision: 'v1', kind: 'memory', content: JSON.stringify({ text: 'Bereich und Begriff: Laravel' }) },
    ]
    for (const output of [
      '{"kind":"unknown","interest":null,"categories":[["Bereich","Unterbereich"]],"tags":["Begriff"],"importance":0.5}',
      '{"kind":"fact","tags":["Laravel","Begriff"]}',
      '{}',
      '{"interest":null}',
      '{"kind":"unknown","interest":null,"categories":[],"tags":[]}',
      '{"kind":"unknown","importance":0.7}',
    ]) {
      const changes = parseMemoryAnnotation(output, source)
      expect(changes.operations).toEqual([
        { operation: 'noop', targets: [], sources: ['a'], content: '', reason: 'Keine belegte Einordnung' },
      ])
      expect(isEmptyAnnotation(changes)).toBe(true)
    }
    expect(isEmptyAnnotation(parseMemoryAnnotation('{"kind":"fact"}', source))).toBe(false)
  })
  it('keeps only category and tag labels found in the source text or its existing metadata', () => {
    const record = memory('a', { content: 'Laravel Queue mit Redis betreiben.', tags: ['Betrieb'] })
    record.meta = { memory_metadata: captureMemoryMetadata(record) }
    const source = [memoryMaintenanceSource(record)]
    const changes = parseMemoryAnnotation(
      JSON.stringify({
        kind: 'decision',
        categories: [
          ['Software', 'Laravel'],
          ['Infrastruktur', 'Redis'],
        ],
        tags: ['Redis', 'Betrieb', 'Kubernetes'],
        importance: 0.7,
      }),
      source
    )
    expect(changes.operations[0]).toMatchObject({
      operation: 'annotate',
      metadata: {
        kind: 'decision',
        categories: [['Software', 'Laravel']],
        tags: ['Redis', 'Betrieb'],
        importance: 0.7,
      },
    })
    // Invented labels are dropped instead of clearing existing categories or tags.
    const invented = JSON.stringify({ kind: 'rule', categories: [['Kubernetes']], tags: ['Helm'] })
    expect(parseMemoryAnnotation(invented, source).operations[0]!.metadata).toEqual({ kind: 'rule' })
    expect(
      parseMemoryAnnotation(JSON.stringify({ categories: [['Kubernetes']], tags: ['Helm'] }), source).operations[0]!
        .operation
    ).toBe('noop')
  })
  it('keeps kind and the other labels when a grounded label is an ordinary word such as Tag, Label or Topic', () => {
    const annotate = (text: string, output: unknown) => {
      const changes = parseMemoryAnnotation(JSON.stringify(output), [
        { id: 'a', revision: 'v1', kind: 'memory', content: JSON.stringify({ text }) },
      ])
      expect(changes.operations[0]!.operation).toBe('annotate')
      return changes.operations[0]!.metadata
    }
    expect(
      annotate('Release-Tags im Git folgen dem Schema vX.Y.Z; ein Tag wird nie verschoben.', {
        kind: 'rule',
        tags: ['Git', 'Tag'],
      })
    ).toEqual({ kind: 'rule', tags: ['Git', 'Tag'] })
    expect(
      annotate('Jedes Button-Label steht in Sentence Case.', {
        kind: 'rule',
        categories: [['UI', 'Label']],
        tags: ['Button', 'Label'],
      })
    ).toEqual({ kind: 'rule', tags: ['Button', 'Label'] })
    expect(
      annotate('Das Kafka-Topic orders hat zwölf Partitionen; das SEO-Keyword bleibt Elbe.', {
        kind: 'fact',
        categories: [['Kafka', 'Topic']],
        tags: ['Keyword', 'Pfad'],
      })
    ).toEqual({ kind: 'fact', categories: [['Kafka', 'Topic']], tags: ['Keyword'] })
    // A generic word only inside a longer word is no label: it alone is dropped, nothing else.
    expect(
      annotate('Beispielsweise läuft der Cronjob am Montag.', { kind: 'fact', tags: ['Cronjob', 'Beispiel', 'Tag'] })
    ).toEqual({ kind: 'fact', tags: ['Cronjob'] })
  })
  it('grounds category labels in the words the model wrote, before aliases rewrite them', () => {
    const annotate = (text: string, output: unknown, metadata?: unknown) =>
      parseMemoryAnnotation(JSON.stringify(output), [
        { id: 'a', revision: 'v1', kind: 'memory', content: JSON.stringify({ text, metadata }) },
      ]).operations[0]!
    expect(annotate('Programming in Rust is my main hobby.', { categories: [['Programming', 'Rust']] })).toMatchObject({
      operation: 'annotate',
      metadata: { categories: [['Software', 'Rust']] },
    })
    expect(
      annotate('I prefer short documentation comments in code.', {
        kind: 'preference',
        categories: [['Documentation']],
      }).metadata
    ).toEqual({ kind: 'preference', categories: [['Dokumentation']] })
    expect(annotate('All databases moved to Postgres.', { categories: [['Databases', 'Postgres']] }).metadata).toEqual({
      categories: [['Datenbanken', 'Postgres']],
    })
    // The canonical label still counts where the record's existing metadata carries it.
    expect(
      annotate('Rust lernen.', { categories: [['Programming', 'Rust']] }, { categories: [{ path: ['Software'] }] })
        .metadata
    ).toEqual({ categories: [['Software', 'Rust']] })
    expect(annotate('Rust lernen.', { categories: [['Programming', 'Rust']] }).operation).toBe('noop')
  })
  it('leaves a record the user sent back to the suggestions out of every idle job until it is accepted again', async () => {
    const project = { id: 'p1', name: 'Elbe', goals: [], archivedAt: null } as unknown as Project
    const user = {
      source: 'user' as const,
      writeIntent: 'confirmed' as const,
      scope: 'project' as const,
      projectId: 'p1',
      dataset: 'p1',
    }
    const accepted = memory('accepted', {
      ...user,
      status: 'active',
      provenance: { reuse_scope: 'project' },
      content: 'Release-Branches heißen release/x.y.',
    })
    // "Zurück zu Vorschlag" keeps source, intent and reuse scope; only status and provenance change.
    const demoted = memory('demoted', {
      ...user,
      status: 'candidate',
      provenance: { reuse_scope: 'project', requested_visibility: 'private', demoted_at: 5, demoted_by: 'user' },
      content: 'Commits nennen immer die Ticketnummer.',
    })
    expect([accepted, demoted].map(record => maintenanceEligible(record, 10, true))).toEqual([true, false])
    expect([accepted, demoted].map(record => metadataMaintenanceEligible(record, 10))).toEqual([true, false])
    expect(demotedByUser(demoted)).toBe(true)
    // Accepted again it is in use once more, although the demotion stamp stays in its provenance.
    expect(demotedByUser({ ...demoted, status: 'active' })).toBe(false)
    expect(maintenanceEligible({ ...demoted, status: 'active' }, 10, true)).toBe(true)
    const jobs = await planMaintenance({
      principalId: 'owner',
      projects: [project],
      records: [accepted, demoted],
      now: 10,
    })
    const kinds = (id: string) =>
      new Set(jobs.filter(job => job.sources.some(source => source.id === id)).map(job => job.kind))
    expect(kinds('accepted')).toEqual(new Set(['metadata', 'memory', 'context']))
    expect(kinds('demoted')).toEqual(new Set())
    expect(
      selectMaintenanceContext({
        principalId: 'owner',
        project,
        records: [accepted, demoted],
        current: [memoryMaintenanceSource(accepted)],
        kind: 'context',
        request: { query: 'Commits Ticketnummer', limit: 2 },
        maxChars: 6_000,
        now: 10,
      })
    ).toEqual([])
  })
  it('describes the metadata, memory and read-request schemas without copyable sample values', () => {
    const prompts = [
      maintenancePrompt('metadata', sources),
      maintenancePrompt('memory', sources),
      maintenanceContextPrompt('context', sources, 2),
    ]
    for (const prompt of prompts) {
      const instructions = prompt.slice(0, prompt.indexOf('\nDATEN:\n'))
      for (const sample of [
        '"Bereich"',
        '"Unterbereich"',
        '"Begriff"',
        '"kind":',
        '"importance":',
        '"reason":',
        '"query":',
        'sachliche Begründung',
        'gezielte Suchbegriffe',
        '{"operations"',
        '{"request_context"',
      ])
        expect(instructions).not.toContain(sample)
    }
    expect(prompts[0]).toContain(
      'kind ist genau einer der Werte fact, preference, decision, rule, hypothesis, observation'
    )
    expect(prompts[0]).toContain('wörtlich im Text der Erinnerung oder in ihren vorhandenen Metadaten')
    expect(prompts[1]).toContain('genau dem Feld operations')
    expect(prompts[2]).toContain('genau dem Feld request_context')
    expect(prompts[2]).toContain('limit, die ganze Zahl 1 oder 2')
  })
  it('keeps the idle scope wait as a fixed runtime code without private details', () => {
    expect(maintenanceFailureDetail(new Error('idle_scope_mismatch'), 'proposal')).toMatchObject({
      code: 'idle_scope_mismatch',
      category: 'runtime',
    })
    expect(maintenanceFailureDetail({ code: 'idle_scope_mismatch', message: 'PRIVATE' }, 'proposal').code).toBe(
      'idle_scope_mismatch'
    )
  })
})
