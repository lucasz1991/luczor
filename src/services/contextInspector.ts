import type { ContextPackage } from '@/services/inference/contextBroker'
import type { PromptFragment, PromptFragmentSource } from '@/services/prompt/promptContextAssembler'
import type { PromptContextDetails } from '@/services/contextController'
import type { ContextPlanDiagnostics } from '@/services/contextPlanner'

/** One assembled start context: either a live preview of the current draft or what a run received. */
export type ContextSnapshot = {
  kind: 'preview' | 'run'
  at: number
  projectId: string
  conversationId: string
  messageId?: string
  taskType: string
  prompt: string
  /** Source fragments before the broker applied scope/egress/budget rules. */
  fragments: PromptFragment[]
  local: ContextPackage
  external: ContextPackage
  retrieval?: Pick<PromptContextDetails, 'repositoryDiagnostics' | 'memoryDiagnostics'>
  planning?: ContextPlanDiagnostics
}

export const CONTEXT_SOURCE_LABELS: Record<PromptFragmentSource, string> = {
  runtime: 'Laufzeit',
  project: 'Projekt',
  memory: 'Erinnerungen',
  repository: 'Repository',
  tool: 'Werkzeug-Ergebnisse',
  history: 'Verlauf',
}

export const CONTEXT_SOURCE_ORDER: PromptFragmentSource[] = [
  'runtime',
  'project',
  'memory',
  'repository',
  'tool',
  'history',
]

export const CONTEXT_EGRESS_LABELS = {
  allowed: 'lokal + extern',
  approval_required: 'extern nur nach Freigabe',
  local_only: 'nur lokal',
} as const

export const CONTEXT_TRUST_LABELS = {
  policy: 'Regel',
  user_confirmed: 'bestätigt',
  untrusted_data: 'Daten',
} as const

/** Age classes of recalled memories (`projectStartContext`, server context). */
const CONTEXT_STALENESS_LABELS = new Map([
  ['current', 'aktuell'],
  ['aging', 'älter'],
  ['stale', 'veraltet'],
  ['unknown', 'Alter unbekannt'],
])

export function stalenessLabel(staleness: string): string {
  return CONTEXT_STALENESS_LABELS.get(staleness) ?? staleness
}

/** Task classes of `inferTaskType`; a server-assigned class stays visible as it is. */
const CONTEXT_TASK_LABELS = new Map([
  ['chat.general', 'Chat'],
  ['coding.fix_bug', 'Code · Fehler beheben'],
  ['coding.refactor', 'Code · Umbau'],
  ['coding.review', 'Code · Prüfung'],
  ['planning.architecture', 'Planung · Architektur'],
  ['browser.automation', 'Browser-Automatisierung'],
  ['admin.server_debug', 'Server-Diagnose'],
])

export function taskTypeLabel(taskType: string): string {
  return CONTEXT_TASK_LABELS.get(taskType) ?? taskType
}

const CONFIRMED_WRITE_INTENTS = new Set(['explicit', 'confirmed'])

/** Id of the stored memory behind a fragment (recalled memory or unconfirmed chat hint). */
export function memoryFragmentRecordId(fragment: PromptFragment): string | undefined {
  const recordId = fragment.provenance?.recordId
  if (!recordId) return undefined
  return fragment.source === 'memory' || fragment.id.startsWith('session-memory-candidate:') ? recordId : undefined
}

/**
 * A suggestion the user has not confirmed yet, so "Übernehmen" can work. Unconfirmed hints from
 * the project's other chats always are. For a recalled memory the record's status decides where its
 * producer passes one along; otherwise its write intent: recall serves active records plus the
 * user's own stated candidates, which are always automatic captures. An 'inferred' memory (an idle
 * consolidation, a pulled server memory) reaches the context only as an active record.
 */
export function isCandidateMemoryFragment(fragment: PromptFragment): boolean {
  if (!memoryFragmentRecordId(fragment)) return false
  if (fragment.id.startsWith('session-memory-candidate:')) return true
  const status = (fragment.provenance as { status?: unknown } | undefined)?.status
  if (typeof status === 'string') return status === 'candidate'
  return fragment.provenance?.writeIntent === 'automatic'
}

/**
 * Trust column of the inspector. Every memory reaches the model framed as data; a memory the user
 * wrote or confirmed is still shown as such ("bestätigt") instead of the generic "Daten".
 */
export function fragmentTrustLabel(fragment: PromptFragment): string {
  if (memoryFragmentRecordId(fragment) && CONFIRMED_WRITE_INTENTS.has(fragment.provenance?.writeIntent ?? ''))
    return 'bestätigt'
  return CONTEXT_TRUST_LABELS[fragment.trust]
}

export const CONTEXT_OMISSION_LABELS: Record<string, string> = {
  scope_mismatch: 'anderer Geltungsbereich',
  inactive: 'nicht mehr aktiv',
  audience_mismatch: 'nicht für dieses Ziel',
  secret: 'Geheimnis · zurückgehalten',
  approval_required: 'Freigabe fehlt',
  local_only: 'nur lokal',
  fragment_limit: 'Fragmentlimit',
  budget: 'Zeichenbudget',
  empty: 'leer',
  duplicate: 'doppelt',
}

/** Human-readable name for a fragment id such as `memory-project-42` or `active-plan`. */
export function fragmentTitle(fragment: PromptFragment): string {
  const known: Record<string, string> = {
    'project-identity': 'Projektidentität',
    'project-goal': 'Projektziel',
    'project-goals': 'Projektziele',
    'project-summary': 'Projektzusammenfassung',
    'project-workspace': 'Projektordner',
    'active-plan': 'Aktiver Plan',
    'recent-tool-outcomes': 'Letzte Werkzeug-Ergebnisse',
    'query-context': 'Treffer zur Anfrage',
    'local-workspace-path': 'Lokaler Projektpfad',
  }
  if (known[fragment.id]) return known[fragment.id]!
  // Excerpts of the current chat are already in its history; only the user's hints from the
  // project's other chats are added.
  if (fragment.id.startsWith('session-memory-candidate:')) return 'Unbestätigter Hinweis aus einem anderen Chat'
  // Locally an automatic capture is always still a candidate: the user's own unconfirmed statement.
  const unconfirmed = fragment.provenance?.writeIntent === 'automatic'
  if (fragment.id.startsWith('query-memory-'))
    return unconfirmed ? 'Eigene unbestätigte Vorgabe' : 'Passende aktive Erinnerung'
  if (fragment.id.startsWith('memory-')) {
    if (unconfirmed) return 'Eigene unbestätigte Vorgabe'
    const type = fragment.provenance?.type
    return type ? `Erinnerung · ${type}` : 'Erinnerung'
  }
  return fragment.id.replace(/[-_]+/g, ' ')
}
