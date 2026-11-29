import { computed, getCurrentScope, onScopeDispose, reactive, ref } from 'vue'
import {
  luczorMemory,
  type CandidatePage,
  type LuczorMemoryService,
  type MemoryRecord,
} from '@/services/memory/luczorMemory'
import { requestConfirmation, type ConfirmationResult } from '@/services/confirmation'
import { memoryActionError } from '@/services/memory/memoryUndo'

/**
 * Review inbox of one project's memory suggestions: the true number of open suggestions, filter by
 * author, paging, per-card and bulk accept/dismiss. The account's suggestions for all projects are
 * listed in every project's inbox and stay for all projects when accepted. The view holds copies of
 * the fields it shows, never the store's own records.
 */
export const CANDIDATE_PAGE_SIZE = 20
/** Bulk actions on more than this many suggestions ask first. */
export const CANDIDATE_BULK_CONFIRM_ABOVE = 5
/** The service serves at most 50 per call; a refresh keeps every page the user already loaded. */
const SERVICE_PAGE_LIMIT = 50
const REFRESH_DEBOUNCE_MS = 600
const GONE_NOTICE = 'Ein Vorschlag war nicht mehr offen. Die Liste wurde aktualisiert.'

export type CandidateFilter = 'all' | 'user' | 'assistant'
/** `project`: all chats of the project; `user`: all projects (private user scope). */
export type CandidateTarget = 'project' | 'user'

export type CandidateView = {
  id: string
  content: string
  fromUser: boolean
  /** A suggestion for all projects (user scope); accepting it keeps it there. */
  allProjects: boolean
  /** How often the same text was captured, at least 1. */
  observationCount: number
  updatedAt: number
}

type CandidateTotals = { user: number; assistant: number; allProjects: number }
const NO_TOTALS: Readonly<CandidateTotals> = { user: 0, assistant: 0, allProjects: 0 }

export type CandidateInboxService = Pick<
  LuczorMemoryService,
  'listCandidatePage' | 'acceptCandidate' | 'acceptCandidates' | 'rejectCandidate' | 'rejectCandidates'
>

export type CandidateInboxOptions = {
  projectId: () => string
  /** A standalone chat has no project beyond itself: accepting reuses the text in all chats. */
  standalone: () => boolean
  /** Runs after suggestions were accepted or dismissed (status counters). */
  changed?: () => void
  service?: CandidateInboxService
  confirm?: (message: string) => Promise<ConfirmationResult>
}

export function candidateView(record: MemoryRecord): CandidateView {
  const count = Number(record.provenance?.observation_count ?? 1)
  return {
    id: record.id,
    content: record.content,
    fromUser: record.source === 'user',
    allProjects: record.scope === 'user',
    observationCount: Number.isFinite(count) && count > 1 ? Math.floor(count) : 1,
    updatedAt: record.updatedAt,
  }
}

/** "Du · 3× gesagt · 14:03": author, repeats, last observation (with date when not today). */
export function candidateEvidence(candidate: CandidateView, now = Date.now()): string {
  const at = new Date(candidate.updatedAt)
  const time =
    at.toDateString() === new Date(now).toDateString()
      ? at.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
      : at.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  return [
    candidate.fromUser ? 'Du' : 'Assistent',
    ...(candidate.observationCount > 1 ? [`${candidate.observationCount}× gesagt`] : []),
    time,
  ].join(' · ')
}

/** Offset paging can repeat an entry when a repeat moved it up between two reads. */
function withoutDuplicates(records: readonly CandidateView[]): CandidateView[] {
  const seen = new Set<string>()
  return records.filter(record => {
    if (seen.has(record.id)) return false
    seen.add(record.id)
    return true
  })
}

export function createMemoryCandidateInbox(options: CandidateInboxOptions) {
  const service = options.service ?? luczorMemory
  const confirm = options.confirm ?? ((message: string) => requestConfirmation(message))
  const records = ref<CandidateView[]>([])
  /** Suggestions matching the filter, for paging. */
  const total = ref(0)
  /**
   * All open suggestions by author (the project's and those for all projects), independent of the
   * filter; `allProjects` counts those for all projects among them.
   */
  const totals = ref<CandidateTotals>({ ...NO_TOTALS })
  const filter = ref<CandidateFilter>('all')
  const loading = ref(false)
  const loadingMore = ref(false)
  const listError = ref('')
  const notice = ref('')
  const bulkBusy = ref(false)
  const bulkError = ref('')
  const busy = reactive(new Set<string>())
  const errors = reactive(new Map<string, string>())
  const selected = reactive(new Set<string>())
  /** Cards with an open edit: bulk actions leave them out, so the edit is never lost or bypassed. */
  const editing = reactive(new Set<string>())
  let epoch = 0
  let loadedProject = ''

  const openCount = computed(() => totals.value.user + totals.value.assistant)
  const hasMore = computed(() => records.value.length < total.value)
  // Read at action time: in a standalone chat "Übernehmen" reaches all chats.
  const defaultTarget = (): CandidateTarget => (options.standalone() ? 'user' : 'project')
  const selectable = computed(() => records.value.filter(record => !editing.has(record.id)))
  const allSelected = computed(
    () => selectable.value.length > 0 && selectable.value.every(record => selected.has(record.id))
  )
  const source = () => (filter.value === 'all' ? undefined : filter.value)

  function clearList() {
    records.value = []
    total.value = 0
    selected.clear()
    errors.clear()
    editing.clear()
    notice.value = ''
    bulkError.value = ''
  }

  function prune() {
    const ids = new Set(records.value.map(record => record.id))
    for (const id of [...selected]) if (!ids.has(id)) selected.delete(id)
    for (const id of [...errors.keys()]) if (!ids.has(id)) errors.delete(id)
    for (const id of [...editing]) if (!ids.has(id)) editing.delete(id)
  }

  function apply(page: CandidatePage) {
    total.value = page.total
    totals.value = {
      user: page.totals.user,
      assistant: page.totals.assistant,
      allProjects: page.totals.allProjects ?? 0,
    }
  }

  /** Reloads the list, keeping as many entries as were loaded; a project switch starts over. */
  async function refresh(): Promise<void> {
    const request = ++epoch
    const projectId = options.projectId().trim()
    if (projectId !== loadedProject) {
      clearList()
      totals.value = { ...NO_TOTALS }
      loadedProject = projectId
    }
    if (!projectId) {
      loading.value = false
      return
    }
    loading.value = true
    listError.value = ''
    try {
      const wanted = Math.max(CANDIDATE_PAGE_SIZE, records.value.length)
      const loaded: CandidateView[] = []
      let page: CandidatePage
      do {
        page = await service.listCandidatePage(projectId, {
          offset: loaded.length,
          limit: Math.min(SERVICE_PAGE_LIMIT, wanted - loaded.length),
          source: source(),
        })
        if (request !== epoch) return
        loaded.push(...page.records.map(candidateView))
      } while (page.records.length && loaded.length < wanted && loaded.length < page.total)
      records.value = withoutDuplicates(loaded)
      apply(page)
      prune()
    } catch {
      if (request !== epoch) return
      clearList()
      listError.value = 'Vorschläge konnten nicht geladen werden. Bitte später erneut versuchen.'
    } finally {
      if (request === epoch) loading.value = false
    }
  }

  async function loadMore(): Promise<void> {
    if (loading.value || loadingMore.value || !hasMore.value || !loadedProject) return
    const request = epoch
    loadingMore.value = true
    listError.value = ''
    try {
      const page = await service.listCandidatePage(loadedProject, {
        offset: records.value.length,
        limit: CANDIDATE_PAGE_SIZE,
        source: source(),
      })
      if (request !== epoch) return
      records.value = withoutDuplicates([...records.value, ...page.records.map(candidateView)])
      apply(page)
    } catch {
      if (request === epoch) listError.value = 'Weitere Vorschläge konnten nicht geladen werden.'
    } finally {
      loadingMore.value = false
    }
  }

  function setFilter(next: CandidateFilter) {
    if (filter.value === next) return
    filter.value = next
    clearList()
    void refresh()
  }

  /** Drops entries the store no longer lists and adjusts the counters without a reload. */
  function removeLocal(ids: Iterable<string>) {
    const gone = new Set(ids)
    const removed = records.value.filter(record => gone.has(record.id))
    for (const id of gone) {
      selected.delete(id)
      errors.delete(id)
      editing.delete(id)
    }
    if (!removed.length) return
    records.value = records.value.filter(record => !gone.has(record.id))
    const fromUser = removed.filter(record => record.fromUser).length
    const allProjects = removed.filter(record => record.allProjects).length
    total.value = Math.max(0, total.value - removed.length)
    totals.value = {
      user: Math.max(0, totals.value.user - fromUser),
      assistant: Math.max(0, totals.value.assistant - (removed.length - fromUser)),
      allProjects: Math.max(0, totals.value.allProjects - allProjects),
    }
  }

  async function single(id: string, action: () => Promise<boolean>) {
    if (busy.has(id) || bulkBusy.value) return
    busy.add(id)
    errors.delete(id)
    notice.value = ''
    try {
      const done = await action()
      removeLocal([id])
      if (done) options.changed?.()
      else {
        notice.value = GONE_NOTICE
        void refresh()
      }
    } catch (error) {
      errors.set(id, memoryActionError(error))
    } finally {
      busy.delete(id)
    }
  }

  /** Accepts one suggestion; `content` replaces its text first (privacy-checked by the store). */
  function accept(id: string, target: CandidateTarget = defaultTarget(), content?: string) {
    return single(
      id,
      async () => !!(await service.acceptCandidate(id, content === undefined ? { target } : { content, target }))
    )
  }

  /** Dismisses one suggestion; automatic capture does not suggest the same text again. */
  function reject(id: string) {
    return single(id, () => service.rejectCandidate(id))
  }

  /** Where accepted suggestions apply; those for all projects stay for all projects. */
  function acceptReach(ids: readonly string[], target: CandidateTarget): string {
    const wanted = new Set(ids)
    const forAllProjects = records.value.filter(record => wanted.has(record.id) && record.allProjects).length
    if (target === 'user' || forAllProjects === wanted.size) return 'in allen Projekten und Chats'
    if (!forAllProjects) return 'in allen Chats dieses Projekts'
    return `in allen Chats dieses Projekts (${forAllProjects} davon als Vorschläge für alle Projekte in allen Projekten)`
  }

  async function confirmBulk(kind: 'accept' | 'reject', ids: readonly string[], target: CandidateTarget) {
    const count = ids.length
    if (count <= CANDIDATE_BULK_CONFIRM_ABOVE) return true
    const decision = await confirm(
      kind === 'accept'
        ? `${count} markierte Vorschläge übernehmen?\n\nSie bleiben auf diesem Gerät und können ${acceptReach(ids, target)} genutzt werden.`
        : `${count} markierte Vorschläge verwerfen?\n\nSie werden gelöscht und nicht wieder vorgeschlagen.`
    )
    if (decision.error) bulkError.value = decision.error
    return decision.approved
  }

  async function bulk(kind: 'accept' | 'reject', target: CandidateTarget) {
    if (bulkBusy.value) return
    // A card with an open edit is never part of a bulk action: its draft would be lost unseen.
    const ids = records.value
      .filter(record => selected.has(record.id) && !busy.has(record.id) && !editing.has(record.id))
      .map(record => record.id)
    if (!ids.length) return
    bulkError.value = ''
    notice.value = ''
    // Busy already while the confirmation is open, so a second click cannot start a second run.
    bulkBusy.value = true
    if (!(await confirmBulk(kind, ids, target))) {
      bulkBusy.value = false
      return
    }
    for (const id of ids) busy.add(id)
    try {
      if (kind === 'accept') {
        const accepted = await service.acceptCandidates(ids, { target })
        removeLocal(accepted.map(record => record.id))
        if (accepted.length < ids.length)
          notice.value = `${accepted.length} von ${ids.length} übernommen. Die übrigen sind nicht mehr offen oder brauchen eine Serverprüfung – bitte einzeln übernehmen.`
        if (accepted.length) options.changed?.()
      } else {
        const rejected = await service.rejectCandidates(ids)
        removeLocal(ids)
        if (rejected < ids.length) notice.value = `${rejected} von ${ids.length} verworfen.`
        if (rejected) options.changed?.()
      }
    } catch (error) {
      bulkError.value = memoryActionError(error)
    } finally {
      for (const id of ids) busy.delete(id)
      bulkBusy.value = false
    }
    void refresh()
  }

  function acceptSelected(target: CandidateTarget = defaultTarget()) {
    return bulk('accept', target)
  }

  function rejectSelected() {
    return bulk('reject', defaultTarget())
  }

  function toggle(id: string) {
    if (selected.has(id)) selected.delete(id)
    else if (!editing.has(id)) selected.add(id)
  }

  function toggleAll() {
    if (allSelected.value) selected.clear()
    else for (const record of selectable.value) selected.add(record.id)
  }

  /** A card reports its open edit; it leaves the selection until the edit is saved or cancelled. */
  function setEditing(id: string, open: boolean) {
    if (!open) {
      editing.delete(id)
      return
    }
    editing.add(id)
    selected.delete(id)
  }

  // User actions elsewhere (knowledge space, context view) and idle care change the list. Chat
  // captures are refreshed by the chat turn itself, so they do not cost an extra read here.
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  const memoryChanged = (event: Event) => {
    if ((event as CustomEvent<{ origin?: string } | null>).detail?.origin === 'chat') return
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refresh()
    }, REFRESH_DEBOUNCE_MS)
  }
  const identityChanging = () => {
    epoch++
    loading.value = false
    loadedProject = ''
    clearList()
    totals.value = { ...NO_TOTALS }
  }
  const identityChanged = () => void refresh()
  if (typeof window !== 'undefined') {
    window.addEventListener('luczor:memory-changed', memoryChanged)
    window.addEventListener('luczor:api-identity-changing', identityChanging)
    window.addEventListener('luczor:api-identity-changed', identityChanged)
  }
  if (getCurrentScope())
    onScopeDispose(() => {
      if (refreshTimer) clearTimeout(refreshTimer)
      if (typeof window === 'undefined') return
      window.removeEventListener('luczor:memory-changed', memoryChanged)
      window.removeEventListener('luczor:api-identity-changing', identityChanging)
      window.removeEventListener('luczor:api-identity-changed', identityChanged)
    })

  return reactive({
    records,
    total,
    totals,
    filter,
    loading,
    loadingMore,
    listError,
    notice,
    bulkBusy,
    bulkError,
    busy,
    errors,
    selected,
    editing,
    openCount,
    hasMore,
    allSelected,
    refresh,
    loadMore,
    setFilter,
    accept,
    reject,
    acceptSelected,
    rejectSelected,
    toggle,
    toggleAll,
    setEditing,
  })
}

export type MemoryCandidateInbox = ReturnType<typeof createMemoryCandidateInbox>
