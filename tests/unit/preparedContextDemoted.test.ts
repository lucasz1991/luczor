import { expect, it, vi } from 'vitest'
import type { Project } from '@/state/types'
import { emptyMaintenanceJournal, maintenanceHash, type MaintenanceJournal } from '@/services/memory/maintenance'
import type { MemoryRecord } from '@/services/memory/luczorMemory'
import { memoryMaintenanceSource, planMaintenance } from '@/services/memory/maintenancePlanner'
const fixture = vi.hoisted(() => ({
  projects: [] as Project[],
  messages: [],
  records: [] as MemoryRecord[],
  journal: null as MaintenanceJournal | null,
  account: vi.fn(),
}))
vi.mock('@/state/store', () => ({ state: fixture }))
vi.mock('@/services/accountPrincipal', () => ({ getVerifiedAccountSnapshot: fixture.account }))
vi.mock('@/services/memory/luczorMemory', () => ({
  // Unfiltered on purpose: the planner itself must keep the demoted record out.
  luczorMemory: { maintenanceSnapshot: async () => ({ journal: fixture.journal, records: fixture.records }) },
}))
vi.mock('@/services/repositoryGraph', () => ({
  inspectRepositoryGraph: vi.fn(),
  readRepositorySnippets: vi.fn(),
  repositoryGraphStatus: vi.fn(),
}))
import { preparedContextFragments } from '@/services/memory/preparedContext'

const statement = (id: string, patch: Partial<MemoryRecord>): MemoryRecord => ({
  id,
  principalId: 'owner',
  projectId: 'p1',
  scope: 'project',
  dataset: 'p1',
  content: 'Release-Branches heißen release/x.y.',
  contentHash: `hash-${id}`,
  type: 'fact',
  visibility: 'private',
  status: 'active',
  retention: 'durable',
  sensitivity: 'normal',
  writeIntent: 'confirmed',
  importance: 0.5,
  confidence: 1,
  source: 'user',
  tags: [],
  createdAt: 1,
  updatedAt: 1,
  provenance: { reuse_scope: 'project' },
  ...patch,
})

it('never delivers prepared project context built from a statement the user sent back to the suggestions', async () => {
  fixture.account.mockResolvedValue({ principalId: 'owner', serverInstance: 'server' })
  fixture.projects = [{ id: 'p1', name: 'Elbe', summary: '', goals: [], archivedAt: null } as unknown as Project]
  const accepted = statement('accepted', {})
  // "Zurück zu Vorschlag": tooltip promises the record is no longer used.
  const demoted = statement('demoted', {
    status: 'candidate',
    content: 'Commits nennen immer die Ticketnummer.',
    provenance: { reuse_scope: 'project', requested_visibility: 'private', demoted_at: 2, demoted_by: 'user' },
  })
  fixture.records = [accepted, demoted]
  const jobs = await planMaintenance({
    principalId: 'owner',
    projects: fixture.projects,
    records: fixture.records,
    now: 3,
  })
  expect(jobs.some(job => job.sources.some(source => source.id === 'demoted'))).toBe(false)
  const current = jobs.find(job => job.kind === 'context' && job.sources.some(source => source.id === 'accepted'))!
  // An artifact the idle worker built from the demoted record must not reach later chats either.
  const { content: _content, ...stale } = memoryMaintenanceSource(demoted)
  fixture.journal = emptyMaintenanceJournal()
  fixture.journal.artifacts = [
    {
      id: current.id,
      projectId: 'p1',
      kind: 'context',
      content: 'Release-Branches heißen release/x.y. Quelle accepted.',
      sources: current.sources,
      revision: current.revision,
      createdAt: 3,
      modelId: 'local',
      localOnly: true,
    },
    {
      id: 'context:p1:p1:demoted',
      projectId: 'p1',
      kind: 'context',
      content: 'Commits nennen immer die Ticketnummer. Quelle demoted.',
      sources: [stale],
      revision: await maintenanceHash([stale]),
      createdAt: 3,
      modelId: 'local',
      localOnly: true,
    },
  ]
  const fragments = await preparedContextFragments('p1', 'Commits Ticketnummer Release-Branches')
  expect(fragments.map(fragment => fragment.id)).toEqual([`prepared:${current.id}`])
  expect(JSON.stringify(fragments)).not.toContain('Ticketnummer')
})
