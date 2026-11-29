import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('@/services/memory/luczorMemory', () => ({ luczorMemory: {} }))

import {
  CANDIDATE_PAGE_SIZE,
  candidateEvidence,
  createMemoryCandidateInbox,
  type CandidateInboxService,
} from '@/features/memory/candidateInbox'
import type { CandidatePageOptions, MemoryRecord } from '@/services/memory/luczorMemory'
import type { ConfirmationResult } from '@/services/confirmation'

function candidate(index: number, patch: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: `c${index}`,
    principalId: 'synthetic',
    scope: 'project',
    dataset: 'tenant:local:user:synthetic:project:p1',
    content: `Synthetischer Vorschlag ${index}`,
    contentHash: `hash-${index}`,
    type: 'note',
    visibility: 'private',
    status: 'candidate',
    retention: 'session',
    sensitivity: 'normal',
    writeIntent: 'automatic',
    importance: 0.4,
    confidence: 0.35,
    source: index % 3 === 0 ? 'user' : 'assistant',
    tags: [],
    createdAt: 1_000 + index,
    updatedAt: 1_000 + index,
    projectId: 'p1',
    ...patch,
  }
}

/**
 * In-memory stand-in with the store's paging contract (filter by author, totals by author, the
 * account's suggestions for all projects listed and counted with the project's).
 */
function fakeService(records: MemoryRecord[]) {
  const service = {
    listCandidatePage: vi.fn(async (_projectId: string, options: CandidatePageOptions = {}) => {
      const user = records.filter(record => record.source === 'user')
      const filtered =
        options.source === 'user'
          ? user
          : options.source === 'assistant'
            ? records.filter(record => record.source !== 'user')
            : [...records]
      const offset = options.offset ?? 0
      const limit = Math.max(1, Math.min(50, options.limit ?? 20))
      return {
        records: filtered.slice(offset, offset + limit),
        total: filtered.length,
        totals: {
          user: user.length,
          assistant: records.length - user.length,
          allProjects: records.filter(record => record.scope === 'user').length,
        },
      }
    }),
    acceptCandidate: vi.fn(async (id: string) => {
      const index = records.findIndex(record => record.id === id)
      if (index < 0) return null
      const [record] = records.splice(index, 1)
      return { ...record!, status: 'active' as const }
    }),
    acceptCandidates: vi.fn(async (ids: readonly string[]) => {
      const accepted = records.filter(record => ids.includes(record.id))
      records.splice(0, records.length, ...records.filter(record => !ids.includes(record.id)))
      return accepted.map(record => ({ ...record, status: 'active' as const }))
    }),
    rejectCandidate: vi.fn(async (id: string) => {
      const index = records.findIndex(record => record.id === id)
      if (index >= 0) records.splice(index, 1)
      return index >= 0
    }),
    rejectCandidates: vi.fn(async (ids: readonly string[]) => {
      const before = records.length
      records.splice(0, records.length, ...records.filter(record => !ids.includes(record.id)))
      return before - records.length
    }),
  }
  return service satisfies CandidateInboxService
}

describe('memory candidate inbox', () => {
  let scope: ReturnType<typeof effectScope>
  let records: MemoryRecord[]
  let service: ReturnType<typeof fakeService>
  let standalone: boolean
  let changed: Mock<() => void>
  let confirm: Mock<(message: string) => Promise<ConfirmationResult>>

  function create() {
    return scope.run(() =>
      createMemoryCandidateInbox({
        projectId: () => 'p1',
        standalone: () => standalone,
        changed,
        service,
        confirm,
      })
    )!
  }

  beforeEach(() => {
    scope = effectScope()
    records = Array.from({ length: 45 }, (_, index) => candidate(index + 1))
    service = fakeService(records)
    standalone = false
    changed = vi.fn<() => void>()
    confirm = vi.fn(async (_message: string): Promise<ConfirmationResult> => ({ approved: true }))
  })
  afterEach(() => {
    scope.stop()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('shows the true number of open suggestions with author counts and pages of twenty', async () => {
    const inbox = create()
    await inbox.refresh()
    expect(inbox.openCount).toBe(45)
    expect(inbox.totals).toEqual({ user: 15, assistant: 30, allProjects: 0 })
    expect(inbox.records).toHaveLength(CANDIDATE_PAGE_SIZE)
    expect(inbox.hasMore).toBe(true)
    await inbox.loadMore()
    expect(inbox.records).toHaveLength(40)
    await inbox.loadMore()
    expect(inbox.records).toHaveLength(45)
    expect(inbox.hasMore).toBe(false)
    // A refresh keeps everything the user already loaded instead of jumping back to page one.
    await inbox.refresh()
    expect(inbox.records).toHaveLength(45)
    expect(service.listCandidatePage).toHaveBeenLastCalledWith('p1', { offset: 0, limit: 45, source: undefined })
  })

  it('filters by author and clears the selection when the filter changes', async () => {
    const inbox = create()
    await inbox.refresh()
    inbox.toggle('c1')
    inbox.setFilter('user')
    await vi.waitFor(() => expect(inbox.loading).toBe(false))
    expect(service.listCandidatePage).toHaveBeenLastCalledWith('p1', { offset: 0, limit: 20, source: 'user' })
    expect(inbox.records.every(record => record.fromUser)).toBe(true)
    expect(inbox.total).toBe(15)
    expect(inbox.openCount).toBe(45)
    expect(inbox.selected.size).toBe(0)
  })

  it('accepts for the project, for all projects, with an edited text, and in a standalone chat', async () => {
    const inbox = create()
    await inbox.refresh()
    await inbox.accept('c1')
    expect(service.acceptCandidate).toHaveBeenLastCalledWith('c1', { target: 'project' })
    await inbox.accept('c2', 'user')
    expect(service.acceptCandidate).toHaveBeenLastCalledWith('c2', { target: 'user' })
    await inbox.accept('c3', 'project', 'Korrigierter Vorschlag')
    expect(service.acceptCandidate).toHaveBeenLastCalledWith('c3', {
      content: 'Korrigierter Vorschlag',
      target: 'project',
    })
    expect(inbox.records.map(record => record.id)).not.toContain('c1')
    expect(inbox.openCount).toBe(42)
    expect(inbox.totals).toEqual({ user: 14, assistant: 28, allProjects: 0 })
    expect(changed).toHaveBeenCalledTimes(3)

    standalone = true
    await inbox.accept('c4')
    expect(service.acceptCandidate).toHaveBeenLastCalledWith('c4', { target: 'user' })
  })

  it('shows a failed action inline on its card instead of swallowing it', async () => {
    const inbox = create()
    await inbox.refresh()
    service.acceptCandidate.mockRejectedValueOnce(new Error('Memory content failed the privacy policy.'))
    await inbox.accept('c1', 'project', 'Text mit Geheimnis')
    expect(inbox.errors.get('c1')).toBe('Der Text enthält vertrauliche Daten und kann so nicht gespeichert werden.')
    expect(inbox.busy.has('c1')).toBe(false)
    expect(inbox.records.map(record => record.id)).toContain('c1')
    expect(changed).not.toHaveBeenCalled()
  })

  it('dismisses through the rejection path so the text is not suggested again', async () => {
    const inbox = create()
    await inbox.refresh()
    await inbox.reject('c2')
    expect(service.rejectCandidate).toHaveBeenCalledWith('c2')
    expect(inbox.records.map(record => record.id)).not.toContain('c2')
    expect(inbox.openCount).toBe(44)

    // Gone in the meantime: the list refreshes and says so.
    await inbox.reject('c999')
    expect(inbox.notice).toBe('Ein Vorschlag war nicht mehr offen. Die Liste wurde aktualisiert.')
  })

  it('asks before bulk actions on more than five suggestions and reports partial results', async () => {
    const inbox = create()
    await inbox.refresh()
    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) inbox.toggle(id)
    confirm.mockResolvedValueOnce({ approved: false })
    await inbox.acceptSelected()
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('6 markierte Vorschläge übernehmen?'))
    expect(service.acceptCandidates).not.toHaveBeenCalled()
    expect(inbox.selected.size).toBe(6)

    // One of them was accepted elsewhere meanwhile.
    records.splice(
      records.findIndex(record => record.id === 'c6'),
      1
    )
    await inbox.acceptSelected()
    expect(service.acceptCandidates).toHaveBeenCalledWith(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], { target: 'project' })
    expect(inbox.notice).toContain('5 von 6 übernommen')
    expect(inbox.selected.size).toBe(0)

    confirm.mockClear()
    await vi.waitFor(() => expect(inbox.loading).toBe(false))
    for (const id of ['c7', 'c8']) inbox.toggle(id)
    await inbox.rejectSelected()
    expect(confirm).not.toHaveBeenCalled()
    expect(service.rejectCandidates).toHaveBeenCalledWith(['c7', 'c8'])
    expect(inbox.records.map(record => record.id)).not.toContain('c7')
  })

  it('lists suggestions for all projects in the project inbox, marked and counted, with truthful bulk text', async () => {
    // A demoted all-projects memory and an unapproved all-projects note: user scope, private dataset.
    for (const index of [2, 4])
      Object.assign(records[index - 1]!, {
        scope: 'user',
        dataset: 'tenant:local:user:synthetic:private',
        projectId: undefined,
      })
    const inbox = create()
    await inbox.refresh()
    expect(inbox.totals).toEqual({ user: 15, assistant: 30, allProjects: 2 })
    expect(inbox.records.filter(record => record.allProjects).map(record => record.id)).toEqual(['c2', 'c4'])
    expect(inbox.records.find(record => record.id === 'c1')?.allProjects).toBe(false)

    for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) inbox.toggle(id)
    await inbox.acceptSelected()
    const message = confirm.mock.calls[0]![0]
    expect(message).toContain('in allen Chats dieses Projekts')
    expect(message).toContain('2 davon als Vorschläge für alle Projekte in allen Projekten')
    // The store accepts them where they are; the inbox does not narrow them to the project.
    expect(service.acceptCandidates).toHaveBeenCalledWith(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'], { target: 'project' })
    expect(inbox.totals.allProjects).toBe(0)

    Object.assign(
      records.find(record => record.id === 'c7')!,
      {
        scope: 'user',
        dataset: 'tenant:local:user:synthetic:private',
      }
    )
    await inbox.refresh()
    expect(inbox.totals.allProjects).toBe(1)
    await inbox.reject('c7')
    expect(service.rejectCandidate).toHaveBeenCalledWith('c7')
    expect(inbox.totals.allProjects).toBe(0)
  })

  it('keeps a card with an open edit out of every bulk action', async () => {
    const inbox = create()
    await inbox.refresh()
    inbox.toggle('c1')
    inbox.setEditing('c1', true)
    // Opening the edit takes the card out of the selection, and it cannot be ticked meanwhile.
    expect(inbox.selected.has('c1')).toBe(false)
    inbox.toggle('c1')
    expect(inbox.selected.has('c1')).toBe(false)
    inbox.toggleAll()
    expect(inbox.selected.has('c1')).toBe(false)
    expect(inbox.selected.size).toBe(CANDIDATE_PAGE_SIZE - 1)
    expect(inbox.allSelected).toBe(true)

    confirm.mockClear()
    await inbox.acceptSelected()
    const [ids] = service.acceptCandidates.mock.calls[0]!
    expect(ids).toHaveLength(CANDIDATE_PAGE_SIZE - 1)
    expect(ids).not.toContain('c1')
    // The edited card stays open with its draft; it is accepted on its own, with the edited text.
    await vi.waitFor(() => expect(inbox.loading).toBe(false))
    expect(inbox.records.map(record => record.id)).toContain('c1')
    expect(inbox.editing.has('c1')).toBe(true)
    await inbox.accept('c1', 'project', 'Korrigierter Vorschlag')
    expect(service.acceptCandidate).toHaveBeenLastCalledWith('c1', {
      content: 'Korrigierter Vorschlag',
      target: 'project',
    })
    expect(inbox.editing.has('c1')).toBe(false)

    inbox.setEditing('c21', true)
    inbox.setEditing('c21', false)
    inbox.toggle('c21')
    expect(inbox.selected.has('c21')).toBe(true)
  })

  it('refreshes after changes made elsewhere but not after chat captures, and hides data on account change', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', new EventTarget())
    const inbox = create()
    await inbox.refresh()
    service.listCandidatePage.mockClear()
    window.dispatchEvent(new CustomEvent('luczor:memory-changed', { detail: { origin: 'chat' } }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(service.listCandidatePage).not.toHaveBeenCalled()
    window.dispatchEvent(new CustomEvent('luczor:memory-changed', { detail: { origin: 'user', kind: 'removed' } }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(service.listCandidatePage).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('luczor:api-identity-changing'))
    expect(inbox.records).toHaveLength(0)
    expect(inbox.openCount).toBe(0)
    window.dispatchEvent(new Event('luczor:api-identity-changed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(inbox.openCount).toBe(45)

    scope.stop()
    service.listCandidatePage.mockClear()
    window.dispatchEvent(new CustomEvent('luczor:memory-changed', { detail: { origin: 'user' } }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(service.listCandidatePage).not.toHaveBeenCalled()
  })

  it('ignores a page that arrives after the project changed', async () => {
    let project = 'p1'
    let release!: () => void
    const inbox = scope.run(() =>
      createMemoryCandidateInbox({ projectId: () => project, standalone: () => false, service, confirm })
    )!
    const original = service.listCandidatePage.getMockImplementation()!
    service.listCandidatePage.mockImplementationOnce(async (...args) => {
      await new Promise<void>(resolve => (release = resolve))
      return original(...args)
    })
    const stale = inbox.refresh()
    project = 'p2'
    service.listCandidatePage.mockResolvedValueOnce({
      records: [],
      total: 0,
      totals: { user: 0, assistant: 0, allProjects: 0 },
    })
    await inbox.refresh()
    release()
    await stale
    expect(inbox.records).toHaveLength(0)
    expect(inbox.openCount).toBe(0)
  })

  it('describes author, repeats and time of a suggestion', () => {
    const now = new Date(2026, 10, 29, 15, 0).getTime()
    const today = new Date(2026, 10, 29, 9, 5).getTime()
    const view = {
      id: 'x1',
      content: 'Text',
      fromUser: true,
      allProjects: false,
      observationCount: 3,
      updatedAt: today,
    }
    expect(candidateEvidence(view, now)).toMatch(/^Du · 3× gesagt · 09:05$/u)
    const older = candidateEvidence(
      { ...view, fromUser: false, observationCount: 1, updatedAt: now - 3 * 86_400_000 },
      now
    )
    expect(older.startsWith('Assistent · ')).toBe(true)
    expect(older).not.toContain('gesagt')
    expect(older).toContain('26.11.')
  })
})
