// Unified desktop memory facade. The device is the privacy gate; Laravel is
// the canonical shared store and Cognee is only a rebuildable server index.

import { invoke } from '@tauri-apps/api/core'
// Only luczor.settings.json goes through plugin-store; the memory file uses the native store.
import { Store } from '@tauri-apps/plugin-store'
import {
  emitMemoryStateSaved,
  readMemoryStateBackup,
  readMemoryStateFile,
  setMemoryStateAside,
  startOverAfterMemoryKeyLoss,
  writeMemoryStateFile,
  type MemoryStateFileStatus,
  type MemoryStateWriteResult,
} from './memoryStateFile'
import { getVerifiedAccountSnapshot, type VerifiedAccountSnapshot } from '@/services/accountPrincipal'
import { projectExternalIdForServer } from '@/services/cloudProjectAccess'
import { memoryImportance, memoryPriority, MEMORY_PRIORITIES, type MemoryPriority } from './memoryPriority'
import { analyzeMemoryRecords, type MemoryAnalysis } from './memoryAnalysis'
import { trackMemoryActivity } from './activity'
import { trackMemoryUsage, type MemoryUsageOrigin } from './usage'
import { recordMemoryLinks } from './modelActivity'
import { getMemoryServerCapabilities } from './memoryServerCapabilities'
import { safeDisjointMetadataMerge } from './metadataConflictMerge'
import {
  canReuseMemory,
  lastObservedAt,
  memoryReuse,
  MESSAGE_EXCERPT_CAP,
  progressExcerptCap,
  type CaptureCoverage,
  type CaptureDescriptor,
} from './memoryPolicy'
import {
  emptyMemorySyncState,
  memorySyncIdentityKey,
  type MemorySyncIdentity,
  type MemorySyncState,
  type MemoryChangePage,
  type MemoryServerCapabilities,
  type MemoryDeletionReceipt,
} from './memorySyncState'
import { redactAbsoluteFilesystemPaths } from '@/services/prompt/promptContextAssembler'
import { state as appState } from '@/state/store'
import {
  applyMemoryAnnotation,
  captureMemoryMetadata,
  memoryMetadataOf,
  memoryMetadataInputRevision,
  memoryMetadataSearchText,
  mergeMemoryMetadata,
  parseMemoryClassification,
  type MemoryClassification,
  type MemoryEvidenceSource,
  type MemoryOriginContext,
} from './memoryMetadata'

/** Lets passive views (knowledge space) refresh after a write; ids only, never content. */
function notifyMemoryChanged(origin: 'chat' | 'user', ids: string[], kind: 'written' | 'updated' | 'removed') {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('luczor:memory-changed', { detail: { origin, ids, kind } }))
}

/** Forget paths announce the erased ids so caches holding memory text can drop it; ids only. */
function notifyMemoryForgotten(ids: string[]) {
  if (typeof window === 'undefined' || !ids.length) return
  window.dispatchEvent(new CustomEvent('luczor:memory-forgotten', { detail: { ids } }))
}
import {
  emptyMaintenanceJournal,
  maintenanceEligible,
  metadataMaintenanceEligible,
  memoryRevision,
  MAINTENANCE_POLICY,
  type MaintenanceJournal,
  type MaintenanceSource,
  type MemoryChangeSet,
  type PreparedContextArtifact,
} from './maintenance'
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  fetchBoundedResponseWithTimeout,
  fetchWithTimeout,
  type LuczorApiConfigSnapshot,
} from '@/services/api/luczorApi'

const SETTINGS_FILE = 'luczor.settings.json'
const ENCRYPTED_STATE_KEY = 'state_v3_encrypted'
const PLAINTEXT_STATE_KEY = 'state_v2'
const LEGACY_KEY = 'records_v1'
const MAX_RECORDS = 5_000
const MAX_MEMORY_RESPONSE_BYTES = 1024 * 1024
const DAY_MS = 24 * 60 * 60_000
const CHAT_CAPTURE_POLICY = 'chat-excerpts-v1'
/** An unreviewed assistant excerpt expires; accepting it clears the expiry. */
const ASSISTANT_CANDIDATE_TTL_MS = 14 * DAY_MS
const MAX_REJECTED_CAPTURES = 1_000
/** Coverage only matters while a message can still be captured or has queued excerpts. */
const CAPTURE_COVERAGE_TTL_MS = 30 * DAY_MS
const MAX_CAPTURE_COVERAGE = 2_000
const REJECTED_CAPTURE_TTL_MS = 365 * DAY_MS
const MAX_EVIDENCE_SOURCES = 32
const MIGRATION_CAPTURE_CLEANUP = 'capture-cleanup-v1'
const MIGRATION_ACCEPTED_REUSE = 'accepted-reuse-v1'
/** Lineage tags of derived records; a user's correction is not derived. */
const INTERNAL_LINEAGE_TAGS: readonly string[] = ['checkpoint', 'maintenance-derived', 'idle-optimization']

/**
 * A problem with the local memory file that the user has to see. It never carries memory
 * content: `restored` means the backup generation replaced a missing, damaged or undecryptable
 * file (that file is kept under `preserved`), `corrupt` means the file is damaged without a
 * usable backup, `undecryptable` means neither the file nor its backup can be decrypted with
 * this device's key (another key, or a damaged envelope), `key_missing` means the OS credential
 * store lost the key of an existing encrypted memory file, and `too_large` means a save hit the
 * size limit of the memory file (`unreadable`: the file is too large to load at all). With
 * `corrupt`, `undecryptable` and `key_missing` the memory stays unavailable until the user starts
 * over or the cause is fixed; nothing is ever deleted.
 */
export type MemoryStorageProblem =
  | { kind: 'restored'; preserved?: string }
  | { kind: 'corrupt' }
  | { kind: 'undecryptable' }
  | { kind: 'key_missing' }
  | { kind: 'too_large'; unreadable?: boolean }
/** Problems a confirmed fresh start resolves. */
export type MemoryFreshStartKind = 'corrupt' | 'undecryptable' | 'key_missing'
/** What a confirmed fresh start did: `preserved` names the files kept in the app data folder. */
export type MemoryFreshStart = { kind: MemoryFreshStartKind; preserved: string[] }
export const MEMORY_STORAGE_PROBLEM_EVENT = 'luczor:memory-storage-problem'
let memoryStorageProblemState: MemoryStorageProblem | null = null
export function currentMemoryStorageProblem(): MemoryStorageProblem | null {
  return memoryStorageProblemState
}
function reportMemoryStorageProblem(problem: MemoryStorageProblem | null): void {
  memoryStorageProblemState = problem
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<MemoryStorageProblem | null>(MEMORY_STORAGE_PROBLEM_EVENT, { detail: problem }))
}
/** Announces a problem once; repeated loads do not announce the same problem again. */
function noteMemoryStorageProblem(problem: MemoryStorageProblem): void {
  if (JSON.stringify(memoryStorageProblemState) !== JSON.stringify(problem)) reportMemoryStorageProblem(problem)
}
/** Withdraws the reported problem once its cause is gone. */
function resolveMemoryStorageProblem(resolved: (problem: MemoryStorageProblem) => boolean): void {
  if (memoryStorageProblemState && resolved(memoryStorageProblemState)) reportMemoryStorageProblem(null)
}
function isStorageError(error: unknown, code: string): boolean {
  return String(error instanceof Error ? error.message : error).includes(code)
}
function isFreshStartKind(kind: MemoryStorageProblem['kind']): kind is MemoryFreshStartKind {
  return kind === 'corrupt' || kind === 'undecryptable' || kind === 'key_missing'
}
/** The encrypted state envelope a memory file holds, if any. */
function encryptedStateEnvelope(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const envelope = new Map<string, unknown>(Object.entries(parsed)).get(ENCRYPTED_STATE_KEY)
    return typeof envelope === 'string' && envelope ? envelope : undefined
  } catch {
    return undefined
  }
}

export type MemoryScope =
  'device' | 'private' | 'user' | 'project' | 'workspace' | 'skill' | 'agent' | 'session' | 'global'
export type MemoryVisibility = 'private' | 'syncable' | 'public'
export type MemoryStatus = 'candidate' | 'active' | 'superseded'
export type MemoryRetention = 'session' | 'durable' | 'permanent'
export type MemoryWriteIntent = 'explicit' | 'confirmed' | 'automatic' | 'inferred' | 'system'
export type MemorySensitivity = 'normal' | 'sensitive' | 'secret'

export type MemoryRecord = {
  id: string
  principalId: string
  serverId?: string
  /** Canonical logical identity for feed imports with a distinct, scoped local id. */
  serverExternalId?: string
  serverVersionId?: number
  expectedPreviousServerVersionId?: number | null
  requiresServerVersionRefresh?: boolean
  scope: MemoryScope
  dataset: string
  content: string
  contentHash: string
  type: string
  visibility: MemoryVisibility
  status: MemoryStatus
  retention: MemoryRetention
  sensitivity: MemorySensitivity
  writeIntent: MemoryWriteIntent
  importance: number
  priority?: MemoryPriority
  confidence: number
  source: string
  tags: string[]
  createdAt: number
  updatedAt: number
  expiresAt?: number
  projectId?: string
  agentId?: string
  sessionId?: string
  featureKey?: string
  provenance?: Record<string, unknown>
  meta?: Record<string, unknown>
  synced?: boolean
  syncError?: string
  retrievalScore?: number
}

export type RememberInput = {
  content: string
  /** Bind reviewed imports to the account selected before asynchronous preparation. */
  expectedPrincipalId?: string
  scope?: MemoryScope
  projectId?: string
  agentId?: string
  sessionId?: string
  userId?: string
  featureKey?: string
  memoryKey?: string
  type?: string
  source?: string
  sourceRef?: string
  tags?: string[]
  meta?: Record<string, unknown>
  provenance?: Record<string, unknown>
  visibility?: MemoryVisibility
  importance?: number
  priority?: MemoryPriority
  confidence?: number
  writeIntent?: MemoryWriteIntent
  retention?: MemoryRetention
  sensitivity?: MemorySensitivity
  /** Captured by the host; model classification never supplies source authority. */
  origin?: MemoryOriginContext
  classification?: MemoryClassification
}

export type RecallQuery = {
  origin?: MemoryUsageOrigin
  query: string
  scope?: MemoryScope
  projectId?: string
  agentId?: string
  sessionId?: string
  userId?: string
  limit?: number
  /**
   * Device-local prompt context only: also return the user's own stated candidates. Never set
   * for tool results, which a Claude-led run forwards to the provider.
   */
  includeUserStated?: boolean
}

export type SessionCandidateQuery = RecallQuery & {
  projectId: string
  sessionId: string
  expectedPrincipalId?: string
  /** Leave out excerpts observed in this conversation: its own history already carries them. */
  excludeCurrentConversation?: boolean
}

/**
 * Review list page of one project's candidates, most often observed first. It also lists the
 * account's candidates for all projects (`record.scope === 'user'`, e.g. a demoted all-projects
 * memory or an unapproved user-scope note): they belong to no single project, so every project's
 * list shows them.
 */
export type CandidatePageOptions = {
  offset?: number
  /** 1 to 50, default 20. */
  limit?: number
  /** `user`: written by the user; `assistant`: every other source. */
  source?: 'user' | 'assistant'
  /** `project`: only this project's candidates; `user`: only those for all projects; both when omitted. */
  scope?: 'project' | 'user'
}

export type CandidatePage = {
  /** Candidates for all projects are marked by `scope === 'user'`. */
  records: MemoryRecord[]
  /** Candidates matching `source` and `scope` (all when omitted), for paging. */
  total: number
  /**
   * All open candidates by author (project and all-projects together), independent of the filters.
   * `allProjects` counts those for all projects among them; the service always sets it (optional
   * only so stand-ins of the earlier shape stay valid).
   */
  totals: { user: number; assistant: number; allProjects?: number }
}

export type AcceptCandidateOptions = {
  /** Replaces the text before accepting; it must pass the privacy policy. */
  content?: string
  /**
   * `project`: reusable in every chat of the project; `user`: in all projects (private, user scope).
   * A candidate that already belongs to all projects (user scope) is accepted there for either target.
   */
  target?: 'project' | 'user'
}

/** Result of `restoreRecordDetailed`: what became active and which versions stepped back for it. */
export type MemoryRestoreResult = {
  /** The active record; a new, device-local id when the record's server copy was erased. */
  record: MemoryRecord
  /**
   * Ids of the versions of the same correction chain that were active and are superseded now,
   * usually the correction that had replaced the restored record; empty for a plain retirement.
   * Exact undo: `restoreRecord(superseded[0])` when present (it steps the restored record back
   * again), otherwise `retireRecord(record.id)`.
   */
  superseded: string[]
}

type MemoryContext = {
  principalId: string
  scope: MemoryScope
  dataset: string
  projectId?: string
  agentId?: string
  sessionId?: string
  userId?: string
}

type MemoryOutboxEvent = {
  id: string
  principalId: string
  recordId: string
  operation: 'upsert' | 'delete' | 'annotate'
  /** Immutable original write payload while metadata changes independently. */
  writeSnapshot?: MemoryRecord
  annotation?: MemoryRecord
  attempts: number
  automaticRebases?: number
  nextAttemptAt: number
  createdAt: number
}

type MemoryTombstone = {
  principalId: string
  recordId: string
  serverId?: string
  scope: MemoryScope
  projectId?: string
  agentId?: string
  sessionId?: string
  createdAt: number
  /** Feed revocations may be superseded by a newer server event; user erasure may not. */
  serverSequence?: number
}

/** A chat excerpt the user dismissed; automatic capture does not suggest that text again. */
type RejectedCapture = {
  principalId: string
  dataset: string
  contentHash: string
  at: number
}

type MemoryState = {
  version: 2
  records: MemoryRecord[]
  outbox: MemoryOutboxEvent[]
  tombstones: MemoryTombstone[]
  maintenance?: Record<string, MaintenanceJournal>
  captureCoverage?: CaptureCoverage[]
  captureQueue?: MemoryRecord[]
  synchronization?: MemorySyncState[]
  /** Bounded to the newest 1000 entries of the last 365 days. */
  rejectedCaptures?: RejectedCapture[]
  /** Ids of the one-time data migrations already applied to this state. */
  migrations?: string[]
}

type WritePlan = {
  status: MemoryStatus
  visibility: MemoryVisibility
  retention: MemoryRetention
  sensitivity: MemorySensitivity
  writeIntent: MemoryWriteIntent
  confidence: number
  localOnly: boolean
  reason: string
}

type ServerWriteResult = {
  decision?: 'accepted' | 'candidate' | 'local_only'
  id?: string
  status?: MemoryStatus
  projection_status?: string
  memory_link_id?: number
  persisted?: boolean
}

class MemoryHttpError extends Error {
  constructor(
    readonly status: number,
    readonly responseBody?: unknown
  ) {
    super(`Memory HTTP ${status}`)
  }
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** Accept only explicit server-version fields from a structured 409 response. */
function conflictVersionFromResponse(value: unknown, depth = 0): number | undefined {
  if (depth > 3 || !value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  for (const candidate of [
    body.current_version_id,
    body.current_memory_id,
    body.current_memory_link_id,
    body.source_record_id,
  ]) {
    const version = positiveInteger(candidate)
    if (version) return version
  }
  for (const nested of [
    body.metadata_conflict,
    body.current_memory,
    body.current,
    body.conflict,
    body.data,
    body.error,
  ]) {
    const version = conflictVersionFromResponse(nested, depth + 1)
    if (version) return version
  }
  return undefined
}

type ServerForgetResult = {
  forgotten: boolean
  already_absent: boolean
  deletion_receipt?: MemoryDeletionReceipt
}

type MemoryOperationSnapshot = Readonly<{
  principalId: string
  config: LuczorApiConfigSnapshot | null
  serverInstance?: string
}>

const SECRET_TERMS = [
  'password',
  'passwort',
  'api key',
  'access token',
  'secret',
  'geheim',
  'kennwort',
  'private key',
  'authorization',
  'auth token',
  'iban',
  'kreditkart',
]
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{16,}\b/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/u,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/iu,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=_-]{12,}\b/iu,
]
const SECRET_KEY_ALIASES = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'apikey',
  'accesskey',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'authorization',
  'privatekey',
  'clientsecret',
  'dbpassword',
  'databasepassword',
  'credential',
]
const DLP_MAX_DEPTH = 8
const DLP_MAX_NODES = 1_024
const DLP_MAX_STRING_BYTES = 65_536
const EXPLICIT_MEMORY_PHRASES = ['merke', 'merk dir', 'remember', 'ab jetzt', 'künftig', 'zukünftig']
const LOCAL_SOURCE_TYPES = new Set(['repository', 'repository_graph', 'code_graph', 'raw_code', 'screen_secret'])

function normalizeForPolicy(content: string): string {
  return content.toLocaleLowerCase().split('_').join(' ').split('-').join(' ').split(/\s+/u).join(' ')
}

function containsSecretTerm(content: string): boolean {
  const normalized = normalizeForPolicy(content)
  return (
    SECRET_TERMS.some(term => normalized.includes(term)) || SECRET_VALUE_PATTERNS.some(pattern => pattern.test(content))
  )
}

function canonicalPolicyKey(key: string): { words: string; compact: string } {
  const words = key
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
  return { words, compact: words.replace(/[^\p{L}\p{N}]/gu, '') }
}

function containsSecretKey(key: string): boolean {
  const { words, compact } = canonicalPolicyKey(key)
  return SECRET_TERMS.some(term => words.includes(term)) || SECRET_KEY_ALIASES.some(alias => compact.includes(alias))
}

/**
 * Inspect JSON-like memory data without allowing hostile depth, size or cycles
 * to turn a privacy decision into an unbounded traversal. Unsupported values
 * and exhausted limits are sensitive by default (fail closed).
 */
export function containsSensitiveMemoryData(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  const seen = new WeakSet<object>()
  let nodes = 0
  let stringBytes = 0
  const encoder = new TextEncoder()

  try {
    while (stack.length > 0) {
      const current = stack.pop()!
      nodes += 1
      if (nodes > DLP_MAX_NODES || current.depth > DLP_MAX_DEPTH) return true

      if (current.value == null || typeof current.value === 'boolean' || typeof current.value === 'number') continue
      if (typeof current.value === 'string') {
        stringBytes += encoder.encode(current.value).byteLength
        if (stringBytes > DLP_MAX_STRING_BYTES || containsSecretTerm(current.value)) return true
        continue
      }
      if (typeof current.value !== 'object') return true
      if (seen.has(current.value)) return true
      seen.add(current.value)

      const isArray = Array.isArray(current.value)
      const prototype = Object.getPrototypeOf(current.value)
      if (!isArray && prototype !== Object.prototype && prototype !== null) return true

      const entries = Object.entries(current.value)
      if (current.depth >= DLP_MAX_DEPTH && entries.length > 0) return true
      for (const [key, child] of entries) {
        if (containsSecretKey(key)) return true
        stack.push({ value: child, depth: current.depth + 1 })
        stack.push({ value: key, depth: current.depth + 1 })
      }
    }
  } catch {
    return true
  }

  return false
}

/**
 * Repository provenance is a privacy boundary, even when it is nested in
 * metadata and the top-level source was accidentally or maliciously set to
 * `user`. Complexity failures are local-only by default.
 */
function containsLocalRepositorySource(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  const seen = new WeakSet<object>()
  let nodes = 0

  try {
    while (stack.length > 0) {
      const current = stack.pop()!
      nodes += 1
      if (nodes > DLP_MAX_NODES || current.depth > DLP_MAX_DEPTH) return true
      if (
        typeof current.value === 'string' &&
        redactAbsoluteFilesystemPaths(current.value) !== current.value.replace(/\r\n?/g, '\n').replace(/\0/g, '')
      )
        return true
      if (current.value === null || typeof current.value !== 'object') continue
      if (seen.has(current.value)) return true
      seen.add(current.value)

      const isArray = Array.isArray(current.value)
      const prototype = Object.getPrototypeOf(current.value)
      if (!isArray && prototype !== Object.prototype && prototype !== null) return true

      const entries = Object.entries(current.value)
      if (current.depth >= DLP_MAX_DEPTH && entries.length > 0) return true
      for (const [key, child] of entries) {
        const normalizedKey = canonicalPolicyKey(key).compact
        if (
          (normalizedKey === 'source' || normalizedKey === 'sourcetype' || normalizedKey === 'origintype') &&
          typeof child === 'string' &&
          LOCAL_SOURCE_TYPES.has(child.trim().toLocaleLowerCase())
        ) {
          return true
        }
        stack.push({ value: child, depth: current.depth + 1 })
      }
    }
  } catch {
    return true
  }

  return false
}

function rememberInputDlpPayload(input: RememberInput): Record<string, unknown> {
  return {
    content: input.content,
    project_id: input.projectId,
    agent_id: input.agentId,
    session_id: input.sessionId,
    feature_key: input.featureKey ?? input.memoryKey,
    type: input.type,
    source_type: input.source,
    source_ref: input.sourceRef,
    tags: input.tags,
    provenance: input.provenance,
    meta: input.meta,
    origin: input.origin,
    classification: input.classification,
  }
}

function memoryRecordDlpPayload(record: MemoryRecord): Record<string, unknown> {
  return {
    content: record.content,
    external_id: record.id,
    project_id: record.projectId,
    agent_id: record.agentId,
    session_id: record.sessionId,
    feature_key: record.featureKey,
    type: record.type,
    source_type: record.source,
    source_ref: record.provenance?.source_ref,
    tags: record.tags,
    provenance: record.provenance,
    meta: record.meta,
  }
}

/** Only records that may safely cross a provider boundary enter normal recall. */
function isProviderSafeMemoryRecord(record: MemoryRecord): boolean {
  return (
    record.sensitivity !== 'secret' &&
    !containsSensitiveMemoryData(memoryRecordDlpPayload(record)) &&
    !recordWritePlan(record).localOnly
  )
}

/** Stamped on user excerpts captured from now on; older candidates never gain this reuse in bulk. */
export const USER_STATED_REUSE_POLICY = 'user-stated-v1'
const USER_STATED_KINDS: readonly string[] = ['preference', 'decision', 'rule']
/**
 * Explicit standing wording at capture time. The capture-time kind is only a keyword hint ("Bitte
 * prüfe, warum der Build immer fehlschlägt" reads as a rule), so the wording must OPEN a clause:
 * "Wie besprochen: ab sofort …" counts, "Ich weiß nicht, ob wir ab sofort …" does not. Without
 * such wording a statement waits for the idle classifier or the user before it counts.
 */
const STATEMENT_OPENER =
  /^(?:ab jetzt|ab sofort|von jetzt an|von nun an|künftig|zukünftig|in zukunft|ich bevorzuge|ich präferiere|(?:bitte )?merke? dir|bitte merken|from now on|going forward|i prefer|i['’]d prefer|i would prefer|we['’]ve decided|we decided|we have decided|remember (?:that|to))(?=$|[^\p{L}\p{N}_])/iu
const STATEMENT_DECISION =
  /^(?:ich|wir) (?:habe|haben)(?: uns| mich)? (.{0,80}?)(?:entschieden|beschlossen|festgelegt|geeinigt)(?=$|[^\p{L}\p{N}_])/iu
const STATEMENT_PROJECT_RULE =
  /(?:^|[^\p{L}\p{N}_])in diesem projekt (?:bitte )?(?:immer|nie|niemals|stets|grundsätzlich|ausschließlich)(?=$|[^\p{L}\p{N}_])/iu
const STATEMENT_NEGATION = /(?:^|[^\p{L}\p{N}_])(?:nicht|nie|niemals|kein\p{L}*|not|never)(?=$|[^\p{L}\p{N}_])/iu
const STATEMENT_INDIRECT = /(?:^|[^\p{L}\p{N}_])(?:ob|warum|wieso|weshalb|whether)(?=$|[^\p{L}\p{N}_])/iu
/** Quoted text, questions without a question mark (W-word or inverted verb first). */
const NOT_A_STATEMENT_CLAUSE =
  /^(?:[>"'„“‚‘»«]|(?:wie|was|warum|wieso|weshalb|wann|wo|wer|welche[mnrs]?|ob|what|how|why|when|where|which|who|whether)(?=$|[^\p{L}\p{N}_])|(?:haben|hast|habt|hat|sollen|soll|sollten|können|kann|kannst|müssen|muss|ist|sind|gibt|werden|wird|have|has|had|did|do|does|should|shall|can|could|would|will|is|are) (?:wir|du|ihr|ich|es|man|we|you|i|it|they)(?=$|[^\p{L}\p{N}_]))/iu
/** A request NOT to remember ("Merk dir das bitte nicht", "don't remember that"). */
const NEGATED_MEMORY_REQUEST =
  /(?:^|[^\p{L}\p{N}_])(?:(?:merke? dir|merken|remember)(?: (?:das|dies|es|that|this|it))?(?: (?:bitte|aber|lieber|besser|please))* (?:nicht|not)(?! to(?=$|[^\p{L}\p{N}_]))(?=$|[^\p{L}\p{N}_])|(?:nicht|don't|don’t|dont|do not|never) (?:merken|remember))/iu

/** Whether the user's own text states a preference, decision or rule in explicit standing wording. */
export function statesStandingRule(content: string): boolean {
  const text = content.replace(/\s+/gu, ' ').trim()
  if (!text || text.endsWith('?') || NEGATED_MEMORY_REQUEST.test(text)) return false
  return text
    .split(/[.;:!?,]/u)
    .map(clause => clause.trim())
    .some(clause => {
      if (!clause || NOT_A_STATEMENT_CLAUSE.test(clause)) return false
      if (STATEMENT_OPENER.test(clause)) return true
      const decision = STATEMENT_DECISION.exec(clause)
      if (decision) return !STATEMENT_NEGATION.test(decision[1] ?? '')
      return STATEMENT_PROJECT_RULE.test(clause) && !STATEMENT_INDIRECT.test(clause)
    })
}

/**
 * A preference, decision or rule the user wrote in a project chat. Device-local recall may use it
 * before review so it is remembered in the project's other chats. Nothing is changed on the record:
 * it stays a private, unconfirmed candidate the user can still accept or dismiss, and provider-safe
 * recall never sees candidates at all.
 */
export function isUserStatedMemory(record: MemoryRecord): boolean {
  // Field checks first: recall evaluates this for every candidate of the project on each turn.
  if (
    record.status !== 'candidate' ||
    record.provenance?.reuse_policy !== USER_STATED_REUSE_POLICY ||
    record.provenance?.capture_policy !== 'chat-excerpts-v1' ||
    record.source !== 'user' ||
    record.writeIntent !== 'automatic' ||
    record.sensitivity !== 'normal' ||
    record.visibility !== 'private' ||
    record.retention === 'session' ||
    record.expiresAt ||
    record.featureKey ||
    record.serverId ||
    record.serverVersionId ||
    record.synced ||
    record.content.trim().endsWith('?') ||
    record.tags.some(tag => ['checkpoint', 'maintenance-derived', 'idle-optimization'].includes(tag)) ||
    memoryReuse(record) !== 'project'
  )
    return false
  const metadata = memoryMetadataOf(record)
  if (metadata?.evidence.status !== 'user_stated' || metadata.kind === 'hypothesis') return false
  const classified = metadata.classification.origin !== 'capture' && USER_STATED_KINDS.includes(metadata.kind)
  return (
    (classified || statesStandingRule(record.content)) && !containsSensitiveMemoryData(memoryRecordDlpPayload(record))
  )
}

function isExplicitMemory(content: string): boolean {
  const normalized = normalizeForPolicy(content)
  const words = new Set(normalized.split(' '))
  return (
    EXPLICIT_MEMORY_PHRASES.some(phrase => normalized.includes(phrase)) ||
    words.has('immer') ||
    words.has('nie') ||
    words.has('niemals')
  )
}

export function datasetFor(
  scope: MemoryScope,
  ids: { userId?: string; projectId?: string; agentId?: string; sessionId?: string }
): string {
  const user = ids.userId || 'local'
  switch (scope) {
    case 'device':
      return 'device:private'
    case 'private':
      return `device:private:${ids.projectId || 'global'}`
    case 'project':
      return `tenant:local:user:${user}:project:${ids.projectId || 'default'}`
    case 'workspace':
      return 'tenant:local:workspace'
    case 'skill':
      return `tenant:local:user:${user}:skills`
    case 'agent':
      return `tenant:local:user:${user}:agent:${ids.agentId || 'default'}:runs`
    case 'session':
      return `tenant:local:user:${user}:session:${ids.sessionId || 'default'}`
    case 'global':
      return 'global:curated'
    case 'user':
    default:
      return `tenant:local:user:${user}:private`
  }
}

export function classify(content: string): { visibility: MemoryVisibility; type: string } {
  const text = content.trim()
  if (containsSecretTerm(text)) return { visibility: 'private', type: 'fact' }
  if (/\b(fehler|error|exception|stack ?trace|bug)\b/i.test(text)) return { visibility: 'syncable', type: 'error' }
  if (/\b(skill|workflow|ablauf|vorgehen|anleitung)\b/i.test(text)) return { visibility: 'syncable', type: 'skill' }
  if (/\b(bevorzug|präferenz|preference|immer|nie)\b/i.test(text)) return { visibility: 'syncable', type: 'preference' }
  return { visibility: 'syncable', type: 'note' }
}

export function score(content: string): number {
  const text = content.trim()
  let value = 0.3
  if (text.length > 80) value += 0.2
  if (text.length > 240) value += 0.1
  if (/\b(wichtig|immer|nie|merke|regel|bevorzug|prefer)\b/i.test(text)) value += 0.25
  if (containsSecretTerm(text)) value += 0.1
  return clamp(value)
}

export function planMemoryWrite(input: RememberInput): WritePlan {
  const source = input.source ?? 'user'
  const classified = classify(input.content)
  const detectedSecret = containsSensitiveMemoryData(rememberInputDlpPayload(input))
  const sensitivity = detectedSecret ? 'secret' : (input.sensitivity ?? 'normal')
  let writeIntent = input.writeIntent ?? (source === 'assistant' || source === 'chat' ? 'automatic' : 'inferred')
  // Heuristics may classify an otherwise unspecified user command, but they
  // must never upgrade an explicit `automatic` capture from the chat loop.
  if (input.writeIntent === undefined && isExplicitMemory(input.content) && source === 'user') {
    writeIntent = 'explicit'
  }

  const repositoryDerived =
    LOCAL_SOURCE_TYPES.has(source.trim().toLocaleLowerCase()) ||
    containsLocalRepositorySource({
      meta: input.meta,
      provenance: input.provenance,
      tags: input.tags,
      classification: input.classification,
    }) ||
    (memoryMetadataOf(input)?.files.length ?? 0) > 0 ||
    (input.origin?.files?.length ?? 0) > 0
  const privateScope = input.scope === 'device' || input.scope === 'private'
  const localOnly = privateScope || repositoryDerived || sensitivity === 'secret' || input.visibility === 'private'
  const candidate = writeIntent === 'automatic' || writeIntent === 'inferred'
  const status: MemoryStatus = candidate ? 'candidate' : 'active'
  const retention = input.retention ?? (candidate || input.scope === 'session' ? 'session' : 'durable')
  const visibility = localOnly || candidate ? 'private' : (input.visibility ?? classified.visibility)

  return {
    status,
    visibility,
    retention,
    sensitivity,
    writeIntent,
    confidence: clamp(input.confidence ?? (candidate ? 0.35 : 0.9)),
    localOnly: localOnly || candidate || retention === 'session',
    reason: repositoryDerived
      ? 'repository_local_only'
      : sensitivity === 'secret'
        ? 'secret_local_only'
        : candidate
          ? 'awaiting_confirmation'
          : 'confirmed_memory',
  }
}

function recordWritePlan(record: MemoryRecord, promoteCandidate = false): WritePlan {
  const requestedVisibility = promoteCandidate ? record.provenance?.requested_visibility : record.visibility
  const requestedRetention = promoteCandidate ? record.provenance?.requested_retention : record.retention
  const visibility =
    requestedVisibility === 'private' || requestedVisibility === 'syncable' || requestedVisibility === 'public'
      ? requestedVisibility
      : undefined
  const retention =
    requestedRetention === 'session' || requestedRetention === 'durable' || requestedRetention === 'permanent'
      ? requestedRetention
      : promoteCandidate && record.scope === 'session'
        ? 'session'
        : undefined

  return planMemoryWrite({
    content: record.content,
    scope: record.scope,
    projectId: record.projectId,
    agentId: record.agentId,
    sessionId: record.sessionId,
    featureKey: record.featureKey,
    type: record.type,
    source: record.source,
    sourceRef: typeof record.provenance?.source_ref === 'string' ? record.provenance.source_ref : undefined,
    tags: record.tags,
    meta: record.meta,
    provenance: record.provenance,
    visibility,
    importance: record.importance,
    confidence: record.confidence,
    writeIntent: promoteCandidate ? 'confirmed' : record.writeIntent,
    retention,
    sensitivity: record.sensitivity,
  })
}

class OfflineMemoryStore {
  private writes: Promise<unknown> = Promise.resolve()
  private encryptionKey: Promise<CryptoKey> | null = null

  /**
   * Reads and decrypts the memory file. Memory that cannot be read (damaged without a usable
   * backup, undecryptable, key missing, too large) fails closed and reports the problem. Only the
   * confirmed fresh start passes `freshStart`, which reads a damaged file as empty for its write.
   */
  private async load(options: { freshStart?: boolean } = {}): Promise<MemoryState> {
    try {
      const file = await readMemoryStateFile()
      if (file.status === 'corrupt') {
        // A damaged file without a usable backup is never read as an empty memory.
        if (!options.freshStart) {
          noteMemoryStorageProblem({ kind: 'corrupt' })
          throw new Error('memory_state_corrupt')
        }
        return normalizeState({ version: 2, records: [], outbox: [], tombstones: [] })
      }
      const content = file.content ?? ''
      const values = new Map<string, unknown>(
        content ? Object.entries(JSON.parse(content) as Record<string, unknown>) : []
      )
      const encrypted = values.get(ENCRYPTED_STATE_KEY)
      if (typeof encrypted === 'string' && encrypted) {
        const key = await this.key()
        const state = await decryptMemoryState(encrypted, key).catch(() => null)
        if (!state) return normalizeState(await this.recoverUndecryptable(file.status, content, key))
        this.readable()
        if (file.status === 'restored') await this.adoptRestored(content, file.preserved)
        return normalizeState(state)
      }
      this.readable()
      if (file.status === 'restored') await this.adoptRestored(content, file.preserved)

      // One-time migration from the former plaintext store. The rewrite keeps only the
      // encrypted state and refreshes the backup, so no plaintext copy remains.
      const current = values.get(PLAINTEXT_STATE_KEY) as MemoryState | undefined
      if (current?.version === 2) {
        const migrated = normalizeState(current)
        await this.write(migrated, { refreshBackup: true })
        return migrated
      }
      const legacyValue = values.get(LEGACY_KEY)
      const legacy = Array.isArray(legacyValue) ? (legacyValue as Array<Partial<MemoryRecord>>) : []
      const migrated = normalizeState({
        version: 2,
        records: legacy.map(migrateLegacyRecord),
        outbox: [],
        tombstones: [],
      })
      if (legacy.length) await this.write(migrated, { refreshBackup: true })
      return migrated
    } catch (error) {
      if (isStorageError(error, 'memory_key_missing')) noteMemoryStorageProblem({ kind: 'key_missing' })
      else if (isStorageError(error, 'memory_state_too_large'))
        noteMemoryStorageProblem({ kind: 'too_large', unreadable: true })
      throw new Error('Local memory storage is unavailable; refusing to overwrite it.')
    }
  }

  /** The memory file reads again: problems that kept the memory unavailable are over. */
  private readable(): void {
    resolveMemoryStorageProblem(
      problem =>
        problem.kind === 'corrupt' ||
        problem.kind === 'undecryptable' ||
        problem.kind === 'key_missing' ||
        (problem.kind === 'too_large' && problem.unreadable === true)
    )
  }

  /** Reports a restored generation and makes it the main file again; the next read is then ordinary. */
  private async adoptRestored(content: string, preserved?: string): Promise<void> {
    noteMemoryStorageProblem({ kind: 'restored', preserved })
    await writeMemoryStateFile(content).catch(() => undefined)
  }

  /**
   * This device's key cannot decrypt the memory file (another key, a damaged envelope or
   * ciphertext). An intact backup generation takes over once the unreadable file is renamed
   * aside; otherwise the memory stays unavailable until the user starts over. Nothing is
   * overwritten or deleted, and a save made in between is never moved away (native compares).
   */
  private async recoverUndecryptable(
    status: MemoryStateFileStatus,
    content: string,
    key: CryptoKey
  ): Promise<MemoryState> {
    // A restored read already returned the backup; there is no further generation to try.
    if (status === 'ok') {
      const backup = await readMemoryStateBackup()
      const envelope = backup && backup !== content ? encryptedStateEnvelope(backup) : undefined
      const state = envelope ? await decryptMemoryState(envelope, key).catch(() => null) : null
      if (backup && state) {
        const [preserved] = await setMemoryStateAside(content, { includeBackup: false })
        await this.adoptRestored(backup, preserved)
        return state
      }
    }
    noteMemoryStorageProblem({ kind: 'undecryptable' })
    throw new Error('memory_state_undecryptable')
  }

  private async save(
    state: MemoryState,
    maintenance = false,
    preserveDamaged = false
  ): Promise<MemoryStateWriteResult> {
    const refreshBackup = this.backupRefreshPending
    const result = await this.write(normalizeState(state), { maintenance, refreshBackup, preserveDamaged })
    // The erasure intent ends only with a write that actually replaced or removed the backup.
    if (refreshBackup && !result.backupStale) this.backupRefreshPending = false
    return result
  }

  /**
   * Encrypts and atomically replaces the memory file (native temp file, fsync, rename, one
   * backup generation). Only the encrypted state is written, so former plaintext keys vanish.
   * `preserveDamaged` belongs to the confirmed fresh start alone. When the backup could not be
   * refreshed after an erasure, the save itself still succeeded: it is announced, and the refresh
   * stays pending for the next write.
   */
  private async write(
    state: MemoryState,
    options: { maintenance?: boolean; refreshBackup?: boolean; preserveDamaged?: boolean } = {}
  ): Promise<MemoryStateWriteResult> {
    const encrypted = await encryptMemoryState(state, await this.key())
    const answer = await writeMemoryStateFile(JSON.stringify({ [ENCRYPTED_STATE_KEY]: encrypted }), {
      refreshBackup: options.refreshBackup === true,
      preserveDamaged: options.preserveDamaged === true,
    }).catch((error: unknown) => {
      if (isStorageError(error, 'memory_state_too_large')) noteMemoryStorageProblem({ kind: 'too_large' })
      throw error
    })
    // A test double may resolve without a result; that is an ordinary completed save.
    const result: MemoryStateWriteResult = { backupStale: answer?.backupStale === true }
    if (answer?.preserved) result.preserved = answer.preserved
    if (result.backupStale) this.backupRefreshPending = true
    // A save fits the size limit again; after a fresh start the damaged file is kept aside.
    resolveMemoryStorageProblem(
      problem => problem.kind === 'too_large' || (options.preserveDamaged === true && problem.kind === 'corrupt')
    )
    emitMemoryStateSaved({ maintenance: options.maintenance === true })
    return result
  }

  /**
   * Starts over after the user confirmed it for memory that cannot be read. A damaged file is
   * renamed aside by the write of an empty memory; an undecryptable file and its backup are
   * renamed aside; after a lost key the native store renames the encrypted files aside and keeps
   * a copy of each entry keyed by the lost key before clearing it, so a new key can be created.
   * Nothing is deleted. The one-time permission to read a damaged file as empty belongs to this
   * call alone, so a failed attempt leaves every later read and write failing closed.
   */
  async startFreshAfterDamage(): Promise<MemoryFreshStart | null> {
    const kind = memoryStorageProblemState?.kind
    if (!kind || !isFreshStartKind(kind)) return null
    const step = this.writes.then(async (): Promise<MemoryFreshStart> => {
      if (kind === 'corrupt') {
        const state = await this.load({ freshStart: true })
        const { preserved } = await this.save(state, false, true)
        return { kind, preserved: preserved ? [preserved] : [] }
      }
      if (kind === 'key_missing') {
        const preserved = await startOverAfterMemoryKeyLoss().catch(async (error: unknown) => {
          // The key is back: reading again shows whether it fits the file.
          if (isStorageError(error, 'memory_key_present')) await this.load().catch(() => undefined)
          throw error
        })
        // The next key request creates the new key.
        this.encryptionKey = null
        resolveMemoryStorageProblem(problem => problem.kind === 'key_missing')
        return { kind, preserved }
      }
      // Only what still fails to decrypt is set aside; a file that reads again stays in use.
      const file = await readMemoryStateFile()
      const envelope = file.content ? encryptedStateEnvelope(file.content) : undefined
      const key = await this.key()
      const decrypts = envelope
        ? await decryptMemoryState(envelope, key).then(
            () => true,
            () => false
          )
        : false
      if (!file.content || !envelope || decrypts) {
        await this.load().catch(() => undefined)
        throw new Error('memory_state_changed')
      }
      const preserved = await setMemoryStateAside(file.content, { includeBackup: true })
      resolveMemoryStorageProblem(problem => problem.kind === 'undecryptable')
      return { kind, preserved }
    })
    this.writes = step.then(
      () => undefined,
      () => undefined
    )
    return step
  }

  private key(): Promise<CryptoKey> {
    this.encryptionKey ??= invoke<string>('memory_key_get_or_create')
      .then(seed => importMemoryKey(seed))
      .catch((error: unknown) => {
        // A missing key must not stick for the whole session once it becomes available again.
        this.encryptionKey = null
        throw error
      })
    return this.encryptionKey
  }

  /**
   * Refresh intent for the file backup generation. User erasure (forget, reject) sets it before the
   * state write that removes the text; the write path must then also replace the backup, so the
   * erased text does not survive in it, and reset this flag only after that write succeeded.
   */
  private backupRefreshPending = false

  private mutate<T>(
    operation: (state: MemoryState) => T | Promise<T>,
    maintenance = false,
    skipUnchanged = false,
    refreshBackup = false
  ): Promise<T> {
    const next = this.writes.then(async () => {
      const state = await this.load()
      // A one-time migration applied while loading is persisted by the next write.
      const migrated = migratedStates.has(state)
      const before = skipUnchanged && !migrated ? JSON.stringify(state) : undefined
      const result = await operation(state)
      if (migrated || !skipUnchanged || JSON.stringify(state) !== before) {
        if (refreshBackup) this.backupRefreshPending = true
        await this.save(state, maintenance)
      }
      return result
    })
    this.writes = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async maintenanceSnapshot(principalId: string) {
    await this.writes
    const state = await this.load()
    return {
      journal:
        (state.maintenance && Object.hasOwn(state.maintenance, principalId)
          ? (Reflect.get(state.maintenance, principalId) as MaintenanceJournal)
          : undefined) ?? emptyMaintenanceJournal(),
      // A record the commit would reject as sensitive is never planned: no model pass, no blocked job.
      records: state.records.filter(
        record =>
          record.principalId === principalId &&
          (maintenanceEligible(record, Date.now(), true) || metadataMaintenanceEligible(record, Date.now())) &&
          !containsSensitiveMemoryData(memoryRecordDlpPayload(record))
      ),
    }
  }

  async maintenanceTransaction<T>(
    principalId: string,
    operation: (journal: MaintenanceJournal, state: MemoryState) => Promise<T>
  ): Promise<T> {
    return this.mutate(async state => {
      state.maintenance ??= {}
      const journal =
        (Object.hasOwn(state.maintenance, principalId)
          ? (Reflect.get(state.maintenance, principalId) as MaintenanceJournal)
          : undefined) ?? emptyMaintenanceJournal()
      Object.defineProperty(state.maintenance, principalId, {
        value: journal,
        writable: true,
        enumerable: true,
        configurable: true,
      })
      return operation(journal, state)
    }, true)
  }

  async remember(record: MemoryRecord, enqueueServer: boolean): Promise<MemoryRecord> {
    const automaticExcerpt = record.provenance?.capture_policy === 'chat-excerpts-v1'
    return this.mutate(
      state => {
        enqueueServer = enqueueServer && !containsSensitiveMemoryData(memoryRecordDlpPayload(record))
        let duplicate = state.records
          .slice()
          .reverse()
          .find(
            item =>
              item.principalId === record.principalId &&
              item.contentHash === record.contentHash &&
              item.dataset === record.dataset &&
              item.status === record.status &&
              item.source === record.source &&
              item.writeIntent === record.writeIntent &&
              item.visibility === record.visibility &&
              item.retention === record.retention &&
              item.featureKey === record.featureKey &&
              (!enqueueServer || sameSyncedWrite(item, record))
          )
        let mergedMetadata: ReturnType<typeof mergeMemoryMetadata> | undefined
        if (duplicate && automaticExcerpt && !enqueueServer) {
          const observed = memoryMetadataOf(duplicate)?.evidence.sources ?? []
          const incoming = memoryMetadataOf(record)?.evidence.sources ?? []
          if (
            incoming.length > 0 &&
            incoming.every(source =>
              observed.some(
                previous =>
                  previous.kind === source.kind &&
                  previous.id === source.id &&
                  previous.role === source.role &&
                  previous.conversationId === source.conversationId
              )
            )
          )
            return duplicate
        }
        if (duplicate && !enqueueServer) {
          try {
            mergedMetadata = mergeMemoryMetadata([duplicate, record], record.updatedAt)
            if (new Set([...duplicate.tags, ...record.tags]).size > 32) duplicate = undefined
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !['memory_metadata_merge_too_large', 'memory_metadata_override_conflict'].includes(error.message)
            )
              throw error
            // Keep both complete observations when their identities or protected
            // annotations cannot safely fit in one bounded record.
            duplicate = undefined
          }
        }
        if (duplicate) {
          // A persisted write ID is immutable. Repeated capture must not mutate
          // provenance/priority and replay a different fingerprint under that ID.
          if (enqueueServer) return duplicate
          duplicate.content = record.content
          duplicate.updatedAt = record.updatedAt
          duplicate.expiresAt = record.expiresAt
          // Repetition is an observation, not independent confirmation or authority.
          duplicate.source = record.source
          if (!memoryMetadataOf(duplicate)?.overrides.includes('tags'))
            duplicate.tags = [...new Set([...duplicate.tags, ...record.tags])]
          duplicate.provenance = {
            ...(record.provenance ?? {}),
            ...(duplicate.provenance ?? {}),
            captured_at: record.provenance?.captured_at,
            observation_count: Math.max(1, Number(duplicate.provenance?.observation_count ?? 1)) + 1,
          }
          const previousMetadata = memoryMetadataOf(duplicate)
          duplicate.meta = {
            ...(duplicate.meta ?? {}),
            ...(record.meta ?? {}),
            memory_metadata: mergedMetadata!,
          }
          if (previousMetadata && mergedMetadata) {
            mergedMetadata.evidence.status = previousMetadata.evidence.status
            mergedMetadata.evidence.verifiedAt = previousMetadata.evidence.verifiedAt
            duplicate.meta.memory_metadata = mergedMetadata
          }
          if (enqueueServer) {
            duplicate.synced = false
            if (
              !state.outbox.some(
                event =>
                  event.operation === 'upsert' &&
                  event.recordId === duplicate.id &&
                  event.principalId === duplicate.principalId
              )
            ) {
              state.outbox.push(newOutboxEvent(duplicate.id, 'upsert', duplicate.principalId))
            }
          }
          return duplicate
        }

        if (record.status === 'active' && record.featureKey) {
          const previous = state.records
            .filter(
              item =>
                item.principalId === record.principalId &&
                item.dataset === record.dataset &&
                item.featureKey === record.featureKey &&
                item.status === 'active'
            )
            .sort((left, right) => right.updatedAt - left.updatedAt)[0]
          if (record.expectedPreviousServerVersionId === undefined) {
            // CAS is explicit even for a first local write. Unknown remote state
            // therefore conflicts instead of being silently overwritten.
            record.expectedPreviousServerVersionId = previous?.serverVersionId ?? null
          }
          for (const item of state.records) {
            if (
              item.principalId === record.principalId &&
              item.dataset === record.dataset &&
              item.featureKey === record.featureKey &&
              item.status === 'active'
            ) {
              item.status = 'superseded'
              item.updatedAt = Date.now()
            }
          }
        }
        state.records.push(record)
        if (enqueueServer)
          state.outbox.push({
            ...newOutboxEvent(record.id, 'upsert', record.principalId),
            writeSnapshot: structuredClone(record),
          })
        pruneState(state)
        return record
      },
      false,
      automaticExcerpt
    )
  }

  async recall(
    context: MemoryContext,
    query: string,
    limit: number,
    includePrivate = false,
    /** Device-local recall only: the user's own stated candidates count before review. */
    includeUserStated = false
  ): Promise<MemoryRecord[]> {
    const state = await this.load()
    const now = Date.now()
    const terms = queryTerms(query)
    return state.records
      .filter(
        record =>
          record.principalId === context.principalId &&
          record.dataset === context.dataset &&
          (record.status === 'active' || (includePrivate && includeUserStated && isUserStatedMemory(record)))
      )
      .filter(
        record =>
          record.provenance?.reuse_scope !== 'conversation' ||
          canReuseMemory(record, { conversationId: context.sessionId })
      )
      .filter(record => !record.expiresAt || record.expiresAt > now)
      .filter(record => !state.tombstones.some(tombstone => tombstone.recordId === record.id))
      .filter(record =>
        includePrivate
          ? record.sensitivity !== 'secret' && !containsSensitiveMemoryData(memoryRecordDlpPayload(record))
          : isProviderSafeMemoryRecord(record)
      )
      .filter(record => matchesRecallQuery(record, query, terms))
      .map(record => ({ record, rank: memoryRank(record, terms) }))
      .sort(compareRankedMemories)
      .slice(0, limit)
      .map(item => ({ ...item.record, retrievalScore: item.rank }))
  }

  /** Pending local erasure and privacy decisions also govern remote recall. */
  async reconcileRecall(
    context: MemoryContext,
    local: MemoryRecord[],
    remote: MemoryRecord[]
  ): Promise<{ local: MemoryRecord[]; remote: MemoryRecord[] }> {
    await this.writes
    const state = await this.load()
    const scopedRecords = state.records.filter(
      record => record.principalId === context.principalId && record.dataset === context.dataset
    )
    const blockedIds = new Set<string>()
    const privateContent = new Set<string>()
    for (const tombstone of state.tombstones) {
      if (
        tombstone.principalId === context.principalId &&
        tombstone.scope === context.scope &&
        tombstone.projectId === context.projectId &&
        tombstone.agentId === context.agentId &&
        tombstone.sessionId === context.sessionId
      ) {
        blockedIds.add(tombstone.recordId)
        if (tombstone.serverId) blockedIds.add(tombstone.serverId)
      }
    }
    for (const record of scopedRecords) {
      if (record.status === 'superseded' || (record.status === 'active' && !isProviderSafeMemoryRecord(record))) {
        blockedIds.add(record.id)
        if (record.serverId) blockedIds.add(record.serverId)
      }
      if (record.status === 'active' && !isProviderSafeMemoryRecord(record)) {
        privateContent.add(normalizeRecallContent(record.content))
      }
    }
    const pendingFeatures = new Set(
      scopedRecords
        .filter(record => record.status === 'active' && !record.synced && record.featureKey)
        .map(record => record.featureKey)
    )
    const recalledLocalIds = new Set(local.map(record => record.id))
    const recalledContent = new Set(local.map(record => normalizeRecallContent(record.content)))
    const currentLocal = scopedRecords.filter(
      record =>
        (recalledLocalIds.has(record.id) || recalledContent.has(normalizeRecallContent(record.content))) &&
        record.status === 'active' &&
        (!record.expiresAt || record.expiresAt > Date.now()) &&
        !blockedIds.has(record.id) &&
        isProviderSafeMemoryRecord(record)
    )
    const eligibleRemote = remote.filter(
      record =>
        !blockedIds.has(record.id) &&
        !(record.serverId && blockedIds.has(record.serverId)) &&
        !privateContent.has(normalizeRecallContent(record.content)) &&
        !(record.featureKey && pendingFeatures.has(record.featureKey))
    )
    return {
      local: currentLocal,
      remote: eligibleRemote,
    }
  }

  async candidates(context: MemoryContext, limit: number): Promise<MemoryRecord[]> {
    const state = await this.load()
    const now = Date.now()
    return state.records
      .filter(
        record =>
          record.principalId === context.principalId &&
          record.dataset === context.dataset &&
          record.status === 'candidate'
      )
      .filter(record => !record.expiresAt || record.expiresAt > now)
      .filter(record => !state.tombstones.some(tombstone => tombstone.recordId === record.id))
      .filter(record => !containsSensitiveMemoryData(memoryRecordDlpPayload(record)))
      .sort((left, right) => right.updatedAt - left.updatedAt)
      .slice(0, limit)
  }

  /** Unconfirmed observations can only reconstruct their own conversation on this device. */
  async sessionCandidates(
    context: MemoryContext,
    query: string,
    limit: number,
    excludeCurrentConversation = false
  ): Promise<MemoryRecord[]> {
    await this.writes
    const state = await this.load()
    const now = Date.now()
    const terms = queryTerms(query)
    return state.records
      .filter(
        record =>
          record.principalId === context.principalId &&
          record.dataset === context.dataset &&
          record.status === 'candidate' &&
          record.sensitivity === 'normal' &&
          ['automatic', 'inferred'].includes(record.writeIntent) &&
          (!record.expiresAt || record.expiresAt > now) &&
          !state.tombstones.some(tombstone => tombstone.recordId === record.id) &&
          !containsSensitiveMemoryData(memoryRecordDlpPayload(record)) &&
          canReuseMemory(record, { conversationId: context.sessionId, allowProjectHints: true }) &&
          !(excludeCurrentConversation && observedInConversation(record, context.sessionId)) &&
          matchesRecallQuery(record, query, terms)
      )
      .map(record => ({ record, rank: memoryRank(record, terms) }))
      .sort(compareRankedMemories)
      .slice(0, limit)
      .map(item => ({ ...item.record, retrievalScore: item.rank }))
  }

  async captureBatch(
    records: MemoryRecord[],
    descriptor: CaptureDescriptor,
    assertCurrent?: () => void | Promise<void>
  ): Promise<number> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        state.captureQueue ??= []
        state.captureCoverage ??= []
        const existingCoverage = state.captureCoverage.find(
          item =>
            item.principalId === descriptor.expectedPrincipalId &&
            item.projectId === descriptor.projectId &&
            item.conversationId === descriptor.conversationId &&
            item.messageId === descriptor.messageId &&
            item.segmentId === descriptor.segmentId &&
            item.sourceLength === descriptor.sourceLength
        )
        const coverage: CaptureCoverage = {
          ...descriptor,
          principalId: descriptor.expectedPrincipalId,
          updatedAt: Date.now(),
          spans: [...descriptor.spans],
        }
        // What this message already contributed, stored or waiting in the queue, from every segment
        // and phase: the per-message cap applies once per message, not once per capture call.
        const ofMessage = (item: MemoryRecord) =>
          isExcerptOfMessage(item, descriptor.expectedPrincipalId, descriptor.conversationId, descriptor.messageId)
        const tally = messageExcerptTally([...state.records.filter(ofMessage), ...state.captureQueue.filter(ofMessage)])
        let captured = 0
        const now = Date.now()
        for (const record of records) {
          const start = Number(record.provenance?.source_start ?? 0)
          const end = Number(record.provenance?.source_end ?? record.content.length)
          if (isRejectedCapture(state, record)) {
            coverage.spans.push({ start, end, status: 'excluded', reason: 'rejected_by_user' })
            continue
          }
          // A repeat of a stored excerpt or memory, from any message, counts as one more
          // observation of that record instead of becoming a copy.
          const repeated = findCaptureDuplicate(state, record, now)
          if (repeated) {
            recordCaptureObservation(state, repeated, record)
            coverage.spans.push({ start, end, status: 'stored', recordId: repeated.id })
            continue
          }
          const same = (item: MemoryRecord) =>
            item.principalId === record.principalId &&
            item.dataset === record.dataset &&
            item.contentHash === record.contentHash &&
            item.source === record.source &&
            item.provenance?.source_ref === descriptor.messageId &&
            item.provenance?.conversation_id === descriptor.conversationId
          // The same message captured again (e.g. after the user retired its excerpt) is not new.
          const previous = state.records.find(same)
          const queued: MemoryRecord | undefined = state.captureQueue.find(same)
          if (previous) {
            coverage.spans.push({ start, end, status: 'stored', recordId: previous.id })
            continue
          }
          if (
            queued &&
            !(record.provenance?.capture_phase === 'completed' && queued.provenance?.capture_phase === 'progress')
          ) {
            coverage.spans.push({ start, end, status: 'deferred', reason: 'foreground_quota', recordId: queued.id })
            continue
          }
          // A queued excerpt of this message is already counted; a new one needs room in the cap.
          if (!queued && !tally.admits(record)) {
            coverage.spans.push({ start, end, status: 'excluded', reason: 'message_cap' })
            continue
          }
          if (captured < 8) {
            const stored = queued ?? record
            state.records.push(stored)
            if (queued) {
              state.captureQueue = state.captureQueue.filter(item => item.id !== queued.id)
              for (const prior of state.captureCoverage)
                for (const span of prior.spans)
                  if (span.recordId === queued.id && prior.principalId === descriptor.expectedPrincipalId) {
                    span.status = 'stored'
                    delete span.reason
                  }
            } else tally.add(record)
            coverage.spans.push({ start, end, status: 'stored', recordId: stored.id })
            captured++
          } else {
            if (!queued) {
              state.captureQueue.push(record)
              tally.add(record)
            }
            coverage.spans.push({
              start,
              end,
              status: 'deferred',
              reason: 'foreground_quota',
              recordId: queued?.id ?? record.id,
            })
          }
        }
        coverage.spans.sort((left, right) => left.start - right.start || left.end - right.end)
        if (existingCoverage) {
          const before = JSON.stringify({ ...existingCoverage, updatedAt: 0 })
          if (before !== JSON.stringify({ ...coverage, updatedAt: 0 })) Object.assign(existingCoverage, coverage)
        } else state.captureCoverage.push(coverage)
        await assertCurrent?.()
        return captured
      },
      false,
      true
    )
  }

  async drainCapture(principalId: string, limit: number, assertCurrent?: () => void | Promise<void>): Promise<number> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const selected = (state.captureQueue ?? []).filter(record => record.principalId === principalId).slice(0, limit)
        for (const record of selected) {
          const rejected = isRejectedCapture(state, record)
          const allowed =
            !rejected &&
            !containsSensitiveMemoryData(memoryRecordDlpPayload(record)) &&
            !state.tombstones.some(item => item.recordId === record.id)
          let storedId = record.id
          let reason = rejected ? 'rejected_by_user' : 'erased_or_restricted'
          let stored = false
          if (allowed) {
            const repeated = findCaptureDuplicate(state, record, Date.now())
            if (repeated) {
              recordCaptureObservation(state, repeated, record)
              storedId = repeated.id
              stored = true
            } else {
              // A queue from an earlier version may hold more than the message's cap allows.
              const messageId = String(record.provenance?.source_ref ?? '')
              const conversationId = String(record.provenance?.conversation_id ?? '')
              const admitted = messageExcerptTally(
                state.records.filter(item => isExcerptOfMessage(item, principalId, conversationId, messageId))
              ).admits(record)
              if (admitted) {
                state.records.push(record)
                stored = true
              } else reason = 'message_cap'
            }
          }
          for (const coverage of state.captureCoverage ?? [])
            for (const span of coverage.spans)
              if (coverage.principalId === principalId && span.recordId === record.id) {
                span.status = stored ? 'stored' : 'excluded'
                if (stored) {
                  delete span.reason
                  span.recordId = storedId
                } else span.reason = reason
                coverage.updatedAt = Date.now()
              }
        }
        const ids = new Set(selected.map(record => record.id))
        state.captureQueue = (state.captureQueue ?? []).filter(record => !ids.has(record.id))
        await assertCurrent?.()
        return selected.length
      },
      false,
      true
    )
  }

  async captureStatus(principalId: string) {
    await this.writes
    const state = await this.load()
    const records = state.records.filter(record => record.principalId === principalId)
    return {
      records: records.length,
      softLimit: MAX_RECORDS,
      storageWarning: records.length > MAX_RECORDS,
      deferred: (state.captureQueue ?? []).filter(record => record.principalId === principalId).length,
      coverage: (state.captureCoverage ?? []).filter(item => item.principalId === principalId),
    }
  }

  async syncSnapshot(identity: MemorySyncIdentity): Promise<MemorySyncState> {
    await this.writes
    const state = await this.load()
    return (
      (state.synchronization ?? []).find(
        item => memorySyncIdentityKey(item.identity) === memorySyncIdentityKey(identity)
      ) ?? emptyMemorySyncState(identity)
    )
  }

  async updateSynchronization(
    identity: MemorySyncIdentity,
    update: (value: MemorySyncState, state: MemoryState) => void | Promise<void>
  ) {
    return this.mutate(
      async state => {
        state.synchronization ??= []
        let value = state.synchronization.find(
          item => memorySyncIdentityKey(item.identity) === memorySyncIdentityKey(identity)
        )
        if (!value) {
          value = emptyMemorySyncState(identity)
          state.synchronization.push(value)
        }
        await update(value, state)
        return value
      },
      false,
      true
    )
  }

  async promote(recordId: string, principalId: string): Promise<MemoryRecord | null> {
    return this.mutate(state => {
      const record = state.records.find(
        item => item.id === recordId && item.principalId === principalId && item.status === 'candidate'
      )
      if (!record) return null
      promoteCandidate(state, record, principalId)
      return record
    })
  }

  /**
   * Accepts candidates in one transaction, optionally with an edited text or a wider reuse target.
   * A keyed candidate that still needs its server version check stays a candidate (the single
   * accept runs that check first).
   */
  async accept(
    principalId: string,
    ids: readonly string[],
    options: AcceptCandidateOptions,
    assertCurrent?: () => Promise<void>
  ): Promise<MemoryRecord[]> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const accepted: MemoryRecord[] = []
        for (const id of new Set(ids)) {
          const record = state.records.find(
            item =>
              item.id === id &&
              item.principalId === principalId &&
              item.status === 'candidate' &&
              !(item.featureKey && item.requiresServerVersionRefresh) &&
              !isTombstoned(state, item)
          )
          if (!record) continue
          // A candidate for all projects is listed in every project's review list; it is accepted
          // where it is, never narrowed to the project the list belongs to.
          const allProjects = record.scope === 'user'
          if (options.target === 'project' && record.scope !== 'project' && !allProjects)
            throw new Error('Only project memories can be accepted for the project.')
          if (options.content !== undefined) {
            const content = options.content.trim()
            if (!content) throw new Error('Memory content must not be empty.')
            if (content !== record.content) {
              if (containsSensitiveMemoryData(memoryRecordDlpPayload({ ...record, content })))
                throw new Error('Memory content failed the privacy policy.')
              // The source offsets keep pointing at the original excerpt in the transcript.
              record.content = content
              record.contentHash = await sha256(content.replace(/\s+/g, ' '))
              record.provenance = { ...(record.provenance ?? {}), user_edited: true }
            }
          }
          if (options.target === 'user' && !allProjects) {
            if (record.serverId || record.serverVersionId || record.synced || record.featureKey)
              throw new Error('This memory cannot move to all projects.')
            record.scope = 'user'
            record.dataset = datasetFor('user', { userId: principalId })
            delete record.projectId
            record.visibility = 'private'
            record.provenance = { ...(record.provenance ?? {}), requested_visibility: 'private', reuse_scope: 'user' }
          } else if (options.target === 'project' && !allProjects)
            record.provenance = { ...(record.provenance ?? {}), reuse_scope: 'project' }
          promoteCandidate(state, record, principalId)
          accepted.push(structuredClone(record))
        }
        await assertCurrent?.()
        return accepted
      },
      false,
      true
    )
  }

  async forget(context: MemoryContext, recordId: string): Promise<void> {
    await this.mutate(
      state => {
        forgetInState(state, context, recordId)
        pruneState(state)
      },
      false,
      false,
      true
    )
  }

  /** Erases one record found by id in its own scope (active, candidate or superseded). */
  async forgetById(principalId: string, recordId: string, assertCurrent?: () => Promise<void>): Promise<boolean> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const record = state.records.find(item => item.id === recordId && item.principalId === principalId)
        if (!record) return false
        forgetInState(state, recordContext(record), record.id)
        pruneState(state)
        await assertCurrent?.()
        return true
      },
      false,
      true,
      true
    )
  }

  /** Erases candidates and remembers their text so automatic capture does not suggest it again. */
  async reject(principalId: string, ids: readonly string[], assertCurrent?: () => Promise<void>): Promise<string[]> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const rejected: string[] = []
        for (const id of new Set(ids)) {
          const record = state.records.find(
            item => item.id === id && item.principalId === principalId && item.status === 'candidate'
          )
          if (!record) continue
          forgetInState(state, recordContext(record), record.id)
          state.rejectedCaptures = [
            ...(state.rejectedCaptures ?? []).filter(item => !sameRejectedCapture(item, record)),
            {
              principalId: record.principalId,
              dataset: record.dataset,
              contentHash: record.contentHash,
              at: Date.now(),
            },
          ]
          rejected.push(record.id)
        }
        if (rejected.length) pruneState(state)
        await assertCurrent?.()
        return rejected
      },
      false,
      true,
      true
    )
  }

  /** "No longer valid": the record stays restorable but is never recalled or synchronized again. */
  async retire(principalId: string, recordId: string, assertCurrent?: () => Promise<void>): Promise<MemoryRecord> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const record = activeRecord(state, principalId, recordId)
        supersedeByUser(state, record, Date.now())
        await assertCurrent?.()
        return structuredClone(record)
      },
      false,
      true
    )
  }

  /**
   * Undoes a retirement or a correction. Every other active version of the record's correction chain
   * steps back (reported in `superseded`), so exactly one version is active afterwards. A record
   * with a server identity returns under a fresh, device-local identity; its server copy is erased.
   */
  async restore(
    principalId: string,
    recordId: string,
    assertCurrent?: () => Promise<void>
  ): Promise<MemoryRestoreResult> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const record = state.records.find(
          item => item.id === recordId && item.principalId === principalId && item.status === 'superseded'
        )
        if (!record || record.provenance?.retired_by !== 'user') throw new Error('Memory cannot be restored.')
        const now = Date.now()
        // The active head may be a later correction of a correction, or a branch made after an
        // earlier restore; the whole chain is searched, not only the direct successor.
        const superseded: string[] = []
        for (const version of correctionLineage(state, record))
          if (version !== record && version.status === 'active') {
            supersedeByUser(state, version, now)
            superseded.push(version.id)
          }
        if (
          record.featureKey &&
          state.records.some(
            item =>
              item !== record &&
              item.principalId === principalId &&
              item.dataset === record.dataset &&
              item.featureKey === record.featureKey &&
              item.status === 'active'
          )
        )
          throw new Error('A newer version of this memory is active.')
        let restored = record
        if (isTombstoned(state, record) || record.serverId || record.serverVersionId || record.synced) {
          // A keyed correction leaves the old server copy to its replacement's upload. Undone before
          // that upload, nothing would ever erase it, and the detached copy below no longer tracks it.
          if (!isTombstoned(state, record)) queueRemoteErasure(state, record)
          restored = replaceWithDetachedCopy(state, record)
        }
        const {
          retired_at: _retiredAt,
          retired_by: _retiredBy,
          superseded_by: _supersededBy,
          ...provenance
        } = restored.provenance ?? {}
        restored.status = 'active'
        restored.updatedAt = Math.max(now, restored.updatedAt + 1)
        restored.provenance = { ...provenance, restored_at: now }
        await assertCurrent?.()
        return { record: structuredClone(restored), superseded }
      },
      false,
      true
    )
  }

  /** "Back to suggestion": an active memory becomes a private candidate the user reviews again. */
  async demote(principalId: string, recordId: string, assertCurrent?: () => Promise<void>): Promise<MemoryRecord> {
    return this.mutate(
      async state => {
        await assertCurrent?.()
        const record = activeRecord(state, principalId, recordId)
        const now = Date.now()
        let candidate = record
        if (mayExistRemotely(state, record)) {
          queueRemoteErasure(state, record)
          candidate = replaceWithDetachedCopy(state, record)
        }
        candidate.status = 'candidate'
        candidate.visibility = 'private'
        candidate.updatedAt = Math.max(now, candidate.updatedAt + 1)
        candidate.provenance = {
          ...(candidate.provenance ?? {}),
          requested_visibility: 'private',
          demoted_at: now,
          demoted_by: 'user',
        }
        await assertCurrent?.()
        return structuredClone(candidate)
      },
      false,
      true
    )
  }

  /** The user's corrected text replaces an active memory; the old version stays restorable. */
  async correct(
    principalId: string,
    recordId: string,
    replacement: MemoryRecord,
    assertCurrent?: () => Promise<void>
  ): Promise<MemoryRecord> {
    return this.mutate(async state => {
      await assertCurrent?.()
      const old = activeRecord(state, principalId, recordId)
      Object.assign(replacement, {
        scope: old.scope,
        dataset: old.dataset,
        projectId: old.projectId,
        agentId: old.agentId,
        sessionId: old.sessionId,
      })
      replacement.provenance = { ...(replacement.provenance ?? {}), replaces: old.id }
      const enqueue =
        !recordWritePlan(replacement).localOnly && !containsSensitiveMemoryData(memoryRecordDlpPayload(replacement))
      if (!enqueue) replacement.visibility = 'private'
      // A keyed memory is replaced on the server by its next version (CAS); otherwise the old copy
      // is erased there, so the outdated text is not served again.
      if (old.featureKey) {
        replacement.featureKey = old.featureKey
        replacement.expectedPreviousServerVersionId = old.serverVersionId ?? null
      }
      supersedeByUser(state, old, Date.now(), { superseded_by: replacement.id }, !(old.featureKey && enqueue))
      state.records.push(replacement)
      if (enqueue)
        state.outbox.push({
          ...newOutboxEvent(replacement.id, 'upsert', principalId),
          writeSnapshot: structuredClone(replacement),
        })
      await assertCurrent?.()
      return structuredClone(replacement)
    })
  }

  /** Candidates of the project's dataset and of the account's all-projects dataset (`allProjects`). */
  async candidatePage(
    context: MemoryContext,
    allProjects: MemoryContext,
    options: CandidatePageOptions
  ): Promise<CandidatePage> {
    await this.writes
    const state = await this.load()
    const now = Date.now()
    const forAllProjects = (record: MemoryRecord) => record.dataset === allProjects.dataset
    const all = state.records.filter(
      record =>
        record.principalId === context.principalId &&
        (record.dataset === context.dataset || forAllProjects(record)) &&
        record.status === 'candidate' &&
        (!record.expiresAt || record.expiresAt > now) &&
        !isTombstoned(state, record) &&
        !containsSensitiveMemoryData(memoryRecordDlpPayload(record))
    )
    const byUser = (record: MemoryRecord) => record.source === 'user'
    const user = all.filter(byUser).length
    const filtered = all
      .filter(record =>
        options.source === 'user' ? byUser(record) : options.source === 'assistant' ? !byUser(record) : true
      )
      .filter(record =>
        options.scope === 'user' ? forAllProjects(record) : options.scope === 'project' ? !forAllProjects(record) : true
      )
    // Said more often first, then the user's own words, then the newest observation.
    filtered.sort(
      (left, right) =>
        observationCount(right) - observationCount(left) ||
        Number(byUser(right)) - Number(byUser(left)) ||
        right.updatedAt - left.updatedAt ||
        left.id.localeCompare(right.id)
    )
    const offset = Math.max(0, Math.floor(Number(options.offset ?? 0)) || 0)
    const limit = Math.max(1, Math.min(50, Math.floor(Number(options.limit ?? 20)) || 20))
    return {
      records: filtered.slice(offset, offset + limit),
      total: filtered.length,
      totals: { user, assistant: all.length - user, allProjects: all.filter(forAllProjects).length },
    }
  }

  async dueOutbox(principalId: string, limit = 20, force = false): Promise<MemoryOutboxEvent[]> {
    const state = await this.load()
    const now = Date.now()
    const importance = new Map(state.records.map(record => [record.id, record.importance]))
    return state.outbox
      .filter(event => event.principalId === principalId && (force || event.nextAttemptAt <= now))
      .sort(
        (left, right) =>
          Number(right.operation === 'delete') - Number(left.operation === 'delete') ||
          (importance.get(right.recordId) ?? 0) - (importance.get(left.recordId) ?? 0) ||
          left.createdAt - right.createdAt
      )
      .slice(0, limit)
  }

  async analyze(context: MemoryContext): Promise<MemoryAnalysis> {
    const state = await this.load()
    return analyzeMemoryRecords(
      state.records.filter(
        record =>
          record.principalId === context.principalId &&
          record.dataset === context.dataset &&
          record.sensitivity !== 'secret' &&
          !containsSensitiveMemoryData(memoryRecordDlpPayload(record)) &&
          !state.tombstones.some(
            tombstone => tombstone.principalId === context.principalId && tombstone.recordId === record.id
          )
      ),
      context.scope as 'user' | 'project'
    )
  }

  async recordForOutbox(recordId: string, principalId: string): Promise<MemoryRecord | undefined> {
    return (await this.load()).records.find(record => record.id === recordId && record.principalId === principalId)
  }

  async updateMetadata(
    principalId: string,
    id: string,
    patch: MemoryClassification,
    expectedRevision: string
  ): Promise<MemoryRecord> {
    return this.mutate(async state => {
      const record = state.records.find(item => item.id === id && item.principalId === principalId)
      if (!record || state.tombstones.some(item => item.recordId === id && item.principalId === principalId))
        throw new Error('Memory is no longer available.')
      if (memoryRevision(record) !== expectedRevision)
        throw new Error('Memory changed. Refresh before editing its metadata.')
      const annotation = applyMemoryAnnotation(record, patch, { origin: 'user' })
      const updated = { ...record, ...annotation }
      if (containsSensitiveMemoryData(memoryRecordDlpPayload(updated)))
        throw new Error('Metadata failed the privacy policy.')
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== principalId)
        throw new Error('scope_changed')
      Object.assign(record, annotation, {
        priority: memoryPriority(annotation.importance),
        updatedAt: Math.max(Date.now(), record.updatedAt + 1),
      })
      queueMetadataAnnotation(state, record)
      return structuredClone(record)
    })
  }

  async prepareAnnotation(eventId: string, principalId: string): Promise<MemoryRecord | undefined> {
    return this.mutate(state => {
      const event = state.outbox.find(item => item.id === eventId && item.principalId === principalId)
      const record = state.records.find(item => item.id === event?.recordId && item.principalId === principalId)
      if (!event?.annotation || !record || record.status !== 'active') return undefined
      const index = state.outbox.indexOf(event)
      if (state.outbox.slice(0, index).some(item => item.recordId === record.id && item.principalId === principalId))
        throw new Error('Metadata synchronization is waiting for an earlier memory write.')
      if (event.writeSnapshot) return event.writeSnapshot
      if (!record.serverVersionId)
        throw new Error('Metadata synchronization is waiting for the original server version.')
      event.writeSnapshot = { ...structuredClone(event.annotation), serverVersionId: record.serverVersionId }
      return event.writeSnapshot
    })
  }

  async tombstoneForOutbox(recordId: string, principalId: string): Promise<MemoryTombstone | undefined> {
    return (await this.load()).tombstones.find(
      tombstone => tombstone.recordId === recordId && tombstone.principalId === principalId
    )
  }

  async acknowledge(eventId: string, serverId?: string, serverVersionId?: number): Promise<void> {
    await this.mutate(state => {
      const event = state.outbox.find(item => item.id === eventId)
      if (!event) return
      const record = state.records.find(item => item.id === event.recordId && item.principalId === event.principalId)
      if (record) {
        record.synced = !state.outbox.some(
          item => item.id !== eventId && item.recordId === record.id && item.operation !== 'delete'
        )
        record.syncError = undefined
        if (serverId) record.serverId = serverId
        if (serverVersionId) record.serverVersionId = serverVersionId
        record.requiresServerVersionRefresh = false
      }
      // Retain the bounded erasure marker after acknowledgement: an older
      // in-flight recall can still deliver the pre-deletion SQL snapshot.
      // normalizeState expires acknowledged markers after 90 days.
      state.outbox = state.outbox.filter(item => item.id !== eventId)
    })
  }

  async quarantineSensitiveUpsert(eventId: string, recordId: string, principalId: string): Promise<void> {
    await this.mutate(state => {
      const record = state.records.find(item => item.id === recordId && item.principalId === principalId)
      if (record) {
        record.visibility = 'private'
        record.sensitivity = 'secret'
        record.retention = 'session'
        record.expiresAt = Date.now() + 24 * 60 * 60_000
        record.synced = false
        record.syncError = undefined
      }
      state.outbox = state.outbox.filter(item => item.id !== eventId)
    })
  }

  async quarantineLocalOnlyUpsert(
    eventId: string,
    recordId: string,
    principalId: string,
    plan: WritePlan
  ): Promise<void> {
    await this.mutate(state => {
      const record = state.records.find(item => item.id === recordId && item.principalId === principalId)
      if (record) {
        record.visibility = 'private'
        record.sensitivity = plan.sensitivity
        record.retention = plan.sensitivity === 'secret' ? 'session' : plan.retention
        record.expiresAt = record.retention === 'session' ? Date.now() + 24 * 60 * 60_000 : undefined
        record.synced = false
        record.syncError = undefined
        record.provenance = { ...(record.provenance ?? {}), write_reason: plan.reason }
      }
      state.outbox = state.outbox.filter(item => item.id !== eventId)
    })
  }

  async fail(eventId: string, error: unknown): Promise<void> {
    await this.mutate(state => {
      const event = state.outbox.find(item => item.id === eventId)
      if (!event) return
      event.attempts += 1
      event.nextAttemptAt = Date.now() + Math.min(60 * 60_000, 5_000 * 2 ** Math.min(event.attempts, 8))
      const record = state.records.find(item => item.id === event.recordId && item.principalId === event.principalId)
      if (record) record.syncError = String(error).slice(0, 500)
    })
  }

  async markVersionConflict(eventId: string, currentServerVersionId?: number): Promise<void> {
    await this.mutate(state => {
      const event = state.outbox.find(item => item.id === eventId)
      if (!event) return
      const record = state.records.find(item => item.id === event.recordId && item.principalId === event.principalId)
      if (record) {
        record.status = 'candidate'
        record.synced = false
        record.expectedPreviousServerVersionId = currentServerVersionId
        record.requiresServerVersionRefresh = currentServerVersionId === undefined
        record.syncError = 'Server memory changed; review this local version before promoting it.'
      }
      state.outbox = state.outbox.filter(item => item.id !== eventId)
    })
  }

  async confirmServerVersion(recordId: string, principalId: string, currentServerVersionId: number): Promise<void> {
    await this.mutate(state => {
      const record = state.records.find(
        item => item.id === recordId && item.principalId === principalId && item.status === 'candidate'
      )
      if (!record) return
      record.expectedPreviousServerVersionId = currentServerVersionId
      record.requiresServerVersionRefresh = false
      record.syncError = 'Server memory changed; this local version is ready for an explicit reviewed promotion.'
      record.updatedAt = Date.now()
    })
  }

  async pending(principalId: string): Promise<number> {
    return (await this.load()).outbox.filter(event => event.principalId === principalId).length
  }

  async inspect(principalId: string): Promise<MemoryRecord[]> {
    return (await this.load()).records.filter(record => record.principalId === principalId)
  }

  /**
   * One safe upgrade path for pre-v2 partitions: only the principal derived
   * from the currently authenticated Device Key may be moved. Unknown legacy
   * partitions stay quarantined instead of being guessed into an account.
   */
  async migrateVerifiedLegacyPrincipal(legacyPrincipalId: string, principalId: string): Promise<void> {
    if (!legacyPrincipalId || legacyPrincipalId === principalId) return
    await this.mutate(state => {
      for (const record of state.records) {
        if (record.principalId !== legacyPrincipalId) continue
        record.principalId = principalId
        record.dataset = datasetFor(record.scope, {
          userId: principalId,
          projectId: record.projectId,
          agentId: record.agentId,
          sessionId: record.sessionId,
        })
      }
      for (const event of state.outbox) {
        if (event.principalId === legacyPrincipalId) event.principalId = principalId
      }
      for (const tombstone of state.tombstones) {
        if (tombstone.principalId === legacyPrincipalId) tombstone.principalId = principalId
      }
      pruneState(state)
    })
  }
}

class ServerMemoryBackend {
  constructor(
    private baseUrl: string,
    private deviceKey: string,
    private clientId: string
  ) {}

  private async call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const { response, text } = await fetchBoundedResponseWithTimeout(
      `${this.baseUrl}/api/v1${path}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.deviceKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      },
      DEFAULT_FETCH_TIMEOUT_MS,
      MAX_MEMORY_RESPONSE_BYTES
    )
    if (!response.ok) {
      let responseBody: unknown = text
      if (text) {
        try {
          responseBody = JSON.parse(text)
        } catch {
          // Keep a non-JSON error body opaque; it is never copied into local memory.
        }
      }
      throw new MemoryHttpError(response.status, responseBody)
    }
    if (!text) return {} as T
    try {
      return JSON.parse(text) as T
    } catch {
      return {} as T
    }
  }

  remember(record: MemoryRecord, annotationWriteId?: string): Promise<ServerWriteResult> {
    const plan = recordWritePlan(record)
    if (plan.localOnly || containsSensitiveMemoryData(memoryRecordDlpPayload(record))) {
      return Promise.reject(new Error('Memory payload failed the local privacy policy.'))
    }

    return this.call('/memory/remember', {
      content: record.content,
      scope: record.scope,
      project_id: record.projectId,
      agent_id: record.agentId,
      session_id: record.sessionId,
      feature_key: record.featureKey,
      type: record.type,
      visibility: record.visibility,
      importance: record.importance,
      // Keep the exact numeric weight for older writes and stable fingerprints.
      // Named priorities are encoded in this same canonical importance value.
      priority:
        record.priority && MEMORY_PRIORITIES[record.priority].importance === record.importance
          ? record.priority
          : undefined,
      confidence: record.confidence,
      retention: record.retention,
      sensitivity: record.sensitivity,
      write_intent: record.writeIntent,
      source_type: record.source,
      source_ref: record.provenance?.source_ref,
      provenance: record.provenance,
      external_id: record.serverExternalId ?? record.id,
      write_id: annotationWriteId ?? record.id,
      expected_previous_id: annotationWriteId
        ? record.serverVersionId
        : record.featureKey
          ? (record.expectedPreviousServerVersionId ?? null)
          : undefined,
      client_id: this.clientId,
      tags: record.tags,
      meta: record.meta,
    })
  }

  async supportsMetadata(context: MemoryContext): Promise<boolean> {
    const account = await getVerifiedAccountSnapshot()
    if (
      !account ||
      account.principalId !== context.principalId ||
      account.config.baseUrl !== this.baseUrl ||
      account.config.deviceKey !== this.deviceKey
    )
      return false
    const capabilities = await getMemoryServerCapabilities(account)
    return (
      capabilities.memory_metadata_cas === true &&
      capabilities.memory_metadata_versions?.includes(1) === true &&
      (!capabilities.memory_metadata_scopes || capabilities.memory_metadata_scopes.includes(context.scope))
    )
  }

  async recall(context: MemoryContext, query: string, limit: number): Promise<MemoryRecord[]> {
    const result = await this.call<{ data?: unknown }>('/memory/recall', {
      query,
      scope: context.scope,
      project_id: context.projectId,
      agent_id: context.agentId,
      session_id: context.sessionId,
      // The server validates 1 to 20 (MemoryController::recall); a larger request would be refused.
      limit: Math.max(1, Math.min(20, Math.floor(limit))),
    })
    if (!Array.isArray(result.data)) return []
    return result.data.flatMap((value): MemoryRecord[] => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return []
      const item = value as Record<string, unknown>
      if (
        typeof item.content !== 'string' ||
        !item.content.trim() ||
        !['string', 'number'].includes(typeof item.id) ||
        !String(item.id).trim() ||
        (item.scope != null && item.scope !== context.scope) ||
        (item.project_id != null && item.project_id !== context.projectId) ||
        (item.agent_id != null && item.agent_id !== context.agentId) ||
        (item.session_id != null && item.session_id !== context.sessionId) ||
        (item.status != null && item.status !== 'active') ||
        (item.visibility != null && item.visibility !== 'syncable' && item.visibility !== 'public') ||
        (item.retention != null && item.retention !== 'durable' && item.retention !== 'permanent') ||
        (item.sensitivity != null && item.sensitivity !== 'normal' && item.sensitivity !== 'sensitive') ||
        (item.expires_at != null && (parseDate(item.expires_at) ?? 0) <= Date.now()) ||
        (item.valid_until != null && (parseDate(item.valid_until) ?? 0) <= Date.now()) ||
        (item.valid_from != null && (parseDate(item.valid_from) ?? Infinity) > Date.now()) ||
        containsSensitiveMemoryData(item) ||
        containsLocalRepositorySource(item)
      ) {
        return []
      }
      const record: MemoryRecord = {
        id: String(item.id),
        principalId: context.principalId,
        serverId: String(item.id),
        serverVersionId: positiveInteger(item.source_record_id),
        scope: context.scope,
        dataset: context.dataset,
        content: item.content.trim(),
        contentHash: String(item.content_hash ?? ''),
        type: String(item.type ?? 'note'),
        visibility: 'syncable' as MemoryVisibility,
        status: 'active' as MemoryStatus,
        retention: 'durable' as MemoryRetention,
        sensitivity: 'normal' as MemorySensitivity,
        writeIntent: 'confirmed' as MemoryWriteIntent,
        importance: clamp(Number(item.importance ?? 0.5)),
        priority: memoryPriority(Number(item.importance ?? 0.5)),
        confidence: clamp(Number(item.confidence ?? 0.5)),
        source: String(
          (item.provenance as Record<string, unknown> | undefined)?.source_type ?? item.source ?? 'server'
        ),
        tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        createdAt: parseDate(item.recorded_at) ?? Date.now(),
        updatedAt: parseDate(item.recorded_at) ?? Date.now(),
        projectId: context.projectId,
        agentId: context.agentId,
        sessionId: context.sessionId,
        featureKey: typeof item.feature_key === 'string' ? item.feature_key : undefined,
        provenance: item.provenance as Record<string, unknown> | undefined,
        meta: item.meta as Record<string, unknown> | undefined,
        expiresAt: parseDate(item.expires_at) ?? parseDate(item.valid_until),
        retrievalScore: typeof item.retrieval_score === 'number' ? clamp(item.retrieval_score) : undefined,
        synced: true,
      }
      const metadata = memoryMetadataOf(record)
      if (metadata?.classification.origin === 'dream') {
        // The SQL adapter has revalidated this source. Its scheduler stamp is
        // not a local queue identity; adoption never changes evidence authority.
        metadata.classification.inputRevision = memoryMetadataInputRevision(record)
        record.meta = { ...record.meta, memory_metadata: metadata }
      }
      return [record]
    })
  }

  /**
   * Refresh the active version through the canonical, authorized SQL-backed
   * recall endpoint. Exact feature-key matching prevents a semantically
   * similar memory from being accepted as the CAS predecessor.
   */
  async refreshFeatureVersion(context: MemoryContext, record: MemoryRecord): Promise<number | undefined> {
    if (!record.featureKey) return undefined
    for (const query of [record.content, '']) {
      const result = await this.call<{ data?: Array<Record<string, unknown>> }>('/memory/recall', {
        query,
        scope: context.scope,
        project_id: context.projectId,
        agent_id: context.agentId,
        session_id: context.sessionId,
        limit: 20,
      })
      const versions = (result.data ?? [])
        .filter(item => item.feature_key === record.featureKey)
        .map(item => positiveInteger(item.source_record_id))
        .filter((version): version is number => version !== undefined)
      if (versions.length > 0) return Math.max(...versions)
    }
    return undefined
  }

  forget(context: MemoryContext, id: string): Promise<ServerForgetResult> {
    return this.call('/memory/forget', {
      external_id: id,
      scope: context.scope,
      project_id: context.projectId,
      agent_id: context.agentId,
      session_id: context.sessionId,
      client_id: this.clientId,
    })
  }

  improve(context: MemoryContext): Promise<unknown> {
    return this.call('/memory/improve', {
      scope: context.scope,
      project_id: context.projectId,
      agent_id: context.agentId,
      session_id: context.sessionId,
    })
  }

  maintenance<T>(
    context: MemoryContext,
    action: 'status' | 'sources' | 'apply' | 'receipt',
    data: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ data: T }> {
    return this.call(
      `/memory/maintenance/${action}`,
      { ...data, scope: context.scope, project_id: context.projectId },
      signal
    )
  }

  analyze(context: MemoryContext): Promise<{ data: MemoryAnalysis }> {
    return this.call('/memory/analyze', {
      scope: context.scope,
      project_id: context.scope === 'project' ? context.projectId : undefined,
    })
  }
}

export class LuczorMemoryService {
  private offline = new OfflineMemoryStore()
  private flushing: Promise<number> | null = null
  private sessionSecrets: MemoryRecord[] = []
  private migratedLegacyPrincipals = new Set<string>()
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private syncRequestedDuringFlush = false
  private checkpoints = new Map<string, { content: string; at: number }>()
  private chatCaptureWrites: Promise<unknown> = Promise.resolve()

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => void this.flushPendingSync())
    }
  }

  /** Main-view worker only. Private source text never enters the settings store or detached windows. */
  async maintenanceSnapshot(expectedPrincipalId: string) {
    if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== expectedPrincipalId)
      throw new Error('scope_changed')
    const result = await this.offline.maintenanceSnapshot(expectedPrincipalId)
    if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== expectedPrincipalId)
      throw new Error('scope_changed')
    return result
  }

  async sharedMaintenance<T>(
    principalId: string,
    scope: 'user' | 'project',
    projectId: string | undefined,
    action: 'status' | 'sources' | 'apply' | 'receipt',
    data: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<T> {
    signal.throwIfAborted()
    const snapshot = await this.operationSnapshot()
    if (snapshot.principalId !== principalId) throw new Error('scope_changed')
    const backend = await this.server(snapshot)
    if (!backend) throw new Error('server_disabled')
    if (action === 'apply') {
      const { journal } = await this.maintenanceSnapshot(principalId)
      const annotationsOnly =
        Array.isArray(data.operations) &&
        data.operations.length > 0 &&
        data.operations.every(
          operation => operation && typeof operation === 'object' && ['annotate', 'noop'].includes(operation.operation)
        )
      if (containsSensitiveMemoryData(data)) throw new Error('shared_write_gate')
      if (annotationsOnly) {
        if (journal.consent?.metadataAnnotations === false) throw new Error('metadata_annotations_disabled')
        if (!(await backend.supportsMetadata(this.context(scope, { projectId }, principalId))))
          throw new Error('metadata_adapter_unsupported')
        for (const operation of data.operations as Array<{ operation: string; metadata?: unknown }>)
          if (operation.operation === 'annotate') parseMemoryClassification(operation.metadata)
        data = { ...data, consent: false, quality: undefined }
      } else {
        if (
          !journal.consent?.automaticRewrite ||
          !journal.quality?.passed ||
          journal.quality.modelId !== data.model_id ||
          journal.quality.policy !== MAINTENANCE_POLICY
        )
          throw new Error('shared_write_gate')
        data = {
          ...data,
          consent: true,
          quality: { passed: true, policy: journal.quality.policy, model_id: journal.quality.modelId },
        }
      }
    }
    signal.throwIfAborted()
    if (action === 'apply' && (await this.operationSnapshot()).principalId !== principalId)
      throw new Error('scope_changed')
    const result = await backend.maintenance<T>(this.context(scope, { projectId }, principalId), action, data, signal)
    signal.throwIfAborted()
    if ((await this.operationSnapshot()).principalId !== principalId) throw new Error('scope_changed')
    return result.data
  }

  async updateMaintenance<T>(principalId: string, update: (journal: MaintenanceJournal) => T | Promise<T>): Promise<T> {
    return this.offline.maintenanceTransaction(principalId, async journal => {
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== principalId)
        throw new Error('scope_changed')
      const result = await update(journal)
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== principalId)
        throw new Error('scope_changed')
      return result
    })
  }

  async acknowledgeSharedMaintenance(
    principalId: string,
    retired: Array<{ external_id: string; version_id: number }>
  ): Promise<void> {
    await this.offline.maintenanceTransaction(principalId, async (journal, state) => {
      if ((await getVerifiedAccountSnapshot())?.principalId !== principalId) throw new Error('scope_changed')
      const removed = new Set<string>()
      for (const record of state.records) {
        if (
          record.principalId !== principalId ||
          !record.synced ||
          state.outbox.some(event => event.recordId === record.id)
        )
          continue
        if (
          !retired.some(
            item =>
              item.version_id === record.serverVersionId &&
              (item.external_id === record.id || item.external_id === record.serverId)
          )
        )
          continue
        removed.add(record.id)
        state.tombstones.push({
          principalId,
          recordId: record.id,
          serverId: record.serverId,
          scope: record.scope,
          projectId: record.projectId,
          createdAt: Date.now(),
        })
      }
      state.records = state.records.filter(record => record.principalId !== principalId || !removed.has(record.id))
      journal.artifacts = journal.artifacts.filter(artifact => !artifact.sources.some(source => removed.has(source.id)))
    })
  }

  /** One encrypted store commit includes results, source-CAS, receipts and completion; no old-text archive. */
  async applyMaintenance(input: {
    principalId: string
    jobId: string
    revision: string
    modelId: string
    catalogHash: string
    sources: MaintenanceSource[]
    artifact?: PreparedContextArtifact
    changes?: MemoryChangeSet
    signal: AbortSignal
    validate(): Promise<void>
  }): Promise<void> {
    await this.offline.maintenanceTransaction(input.principalId, async (journal, state) => {
      input.signal.throwIfAborted()
      await input.validate()
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== input.principalId)
        throw new Error('scope_changed')
      const job = journal.jobs.find(item => item.id === input.jobId && item.revision === input.revision)
      if (!job || job.status !== 'running') throw new Error('stale_job')
      const records = state.records.filter(record => record.principalId === input.principalId)
      for (const source of input.sources.filter(item => item.kind === 'memory')) {
        const record = records.find(item => item.id === source.id)
        if (
          !record ||
          !(job.kind === 'metadata'
            ? record.sensitivity === 'normal' &&
              ['active', 'candidate'].includes(record.status) &&
              (!record.expiresAt || record.expiresAt > Date.now())
            : maintenanceEligible(record, Date.now(), !!input.artifact)) ||
          memoryRevision(record) !== source.revision ||
          state.tombstones.some(item => item.principalId === input.principalId && item.recordId === source.id)
        )
          throw new Error('stale_source')
      }
      let changed = 0
      let conflicts = 0
      for (const operation of input.changes?.operations ?? []) {
        if (operation.operation === 'noop') continue
        if (operation.operation === 'annotate') {
          if (journal.consent?.metadataAnnotations === false) throw new Error('metadata_annotations_disabled')
          if (
            job.kind !== 'metadata' ||
            operation.targets.length !== 1 ||
            operation.sources.length !== 1 ||
            operation.targets[0] !== operation.sources[0] ||
            !operation.metadata ||
            !input.sources.some(source => source.kind === 'memory' && source.id === operation.targets[0])
          )
            throw new Error('invalid_metadata_annotation')
          const record = records.find(item => item.id === operation.targets[0])!
          const annotation = applyMemoryAnnotation(record, operation.metadata, {
            origin: 'dream',
            modelId: input.modelId,
            inputRevision: memoryMetadataInputRevision(record),
          })
          if (containsSensitiveMemoryData(memoryRecordDlpPayload({ ...record, ...annotation })))
            throw new Error('sensitive_candidate')
          Object.assign(record, annotation, {
            priority: memoryPriority(annotation.importance),
            updatedAt: Math.max(Date.now(), record.updatedAt + 1),
          })
          queueMetadataAnnotation(state, record)
          changed++
          continue
        }
        if (job.kind === 'metadata') throw new Error('invalid_metadata_annotation')
        // New authority is account-local and model/policy-bound, never migrated from the old idle toggle.
        if (
          !journal.consent?.automaticRewrite ||
          !journal.quality?.passed ||
          journal.quality.modelId !== input.modelId ||
          journal.quality.catalogHash !== input.catalogHash ||
          journal.quality.policy !== MAINTENANCE_POLICY
        )
          throw new Error('quality_gate_required')
        if (containsSensitiveMemoryData(operation.content)) throw new Error('sensitive_candidate')
        const sources = operation.sources.map(id => records.find(record => record.id === id))
        if (sources.some(record => !record)) throw new Error('invalid_source')
        const original = sources[0]!
        if (sources.some(record => record!.dataset !== original.dataset || record!.scope !== original.scope))
          throw new Error('scope_merge_forbidden')
        const targets = operation.targets.map(id => records.find(record => record.id === id))
        if (
          targets.some(
            record =>
              !record ||
              record.visibility !== 'private' ||
              record.serverId ||
              record.serverVersionId ||
              record.synced ||
              state.outbox.some(event => event.recordId === record.id)
          )
        )
          throw new Error('adapter_write_unsupported')
        const now = Date.now()
        const id = uid()
        const mergedMetadata = mergeMemoryMetadata(
          sources.map(source => source!),
          now
        )
        const protectedTags = sources.find(source => memoryMetadataOf(source!)?.overrides.includes('tags'))
        const protectedImportance = sources.find(source => memoryMetadataOf(source!)?.overrides.includes('importance'))
        const derivedImportance =
          protectedImportance?.importance ?? Math.max(...sources.map(source => source!.importance))
        const derivedTags = [
          ...new Set([...(protectedTags?.tags ?? sources.flatMap(source => source!.tags)), 'maintenance-derived']),
        ]
        const derived: MemoryRecord = {
          ...original,
          id,
          content: operation.content,
          contentHash: await sha256(operation.content.replace(/\s+/g, ' ')),
          serverId: undefined,
          serverVersionId: undefined,
          expectedPreviousServerVersionId: undefined,
          requiresServerVersionRefresh: undefined,
          synced: false,
          syncError: undefined,
          visibility: 'private',
          source: 'assistant',
          writeIntent: 'inferred',
          status: 'active',
          confidence: Math.min(0.35, ...sources.map(source => source!.confidence)),
          expiresAt: sources.some(source => source!.expiresAt)
            ? Math.min(...sources.map(source => source!.expiresAt ?? Infinity))
            : undefined,
          retention: sources.some(source => source!.retention === 'session') ? 'session' : 'durable',
          type: operation.operation === 'conflict' ? 'memory_conflict' : 'memory_consolidation',
          importance: derivedImportance,
          priority: memoryPriority(derivedImportance),
          tags: derivedTags,
          createdAt: now,
          updatedAt: now,
          featureKey: undefined,
          provenance: {
            generated_locally: true,
            maintenance_policy: MAINTENANCE_POLICY,
            reviewed_locally: true,
            source_memory_ids: operation.sources,
            source_revisions: input.sources.map(({ content: _content, ...ref }) => ref),
            reason: operation.reason,
            model_id: input.modelId,
          },
          meta: { memory_metadata: mergedMetadata },
        }
        for (const target of targets) {
          state.records = state.records.filter(
            record => record.principalId !== input.principalId || record.id !== target!.id
          )
          journal.artifacts = journal.artifacts.filter(
            artifact => !artifact.sources.some(source => source.id === target!.id)
          )
          state.tombstones.push({
            principalId: input.principalId,
            recordId: target!.id,
            scope: target!.scope,
            projectId: target!.projectId,
            createdAt: now,
          })
        }
        state.records.push(derived)
        changed += targets.length || 1
        if (operation.operation === 'conflict') conflicts++
      }
      if (input.artifact) {
        if (containsSensitiveMemoryData(input.artifact.content)) throw new Error('sensitive_candidate')
        journal.artifacts = [...journal.artifacts.filter(item => item.id !== input.artifact!.id), input.artifact]
      }
      input.signal.throwIfAborted()
      await input.validate()
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== input.principalId)
        throw new Error('scope_changed')
      job.status = 'completed'
      job.updatedAt = Date.now()
      journal.receipts = [
        ...journal.receipts,
        { id: job.id, revision: job.revision, at: Date.now(), modelId: input.modelId, changed, conflicts },
      ].slice(-2000)
    })
    this.scheduleSync()
  }

  private async operationSnapshot(): Promise<MemoryOperationSnapshot> {
    const verified = await getVerifiedAccountSnapshot()
    if (!verified) return Object.freeze({ principalId: 'device-local', config: null })
    await this.migrateLegacyPrincipal(verified)
    return verified
  }

  private async migrateLegacyPrincipal(snapshot: VerifiedAccountSnapshot): Promise<void> {
    const legacyPrincipalId = `account:${await sha256(`${snapshot.config.baseUrl}\u0000${snapshot.config.deviceKey}`)}`
    if (this.migratedLegacyPrincipals.has(legacyPrincipalId)) return
    await this.offline.migrateVerifiedLegacyPrincipal(legacyPrincipalId, snapshot.principalId)
    this.migratedLegacyPrincipals.add(legacyPrincipalId)
  }

  private async server(snapshot: MemoryOperationSnapshot): Promise<ServerMemoryBackend | null> {
    if (!(await memoryUseServer())) return null
    const config = snapshot.config
    if (!config) return null
    return new ServerMemoryBackend(config.baseUrl, config.deviceKey, config.clientId)
  }

  private context(
    scope: MemoryScope,
    input: { projectId?: string; agentId?: string; sessionId?: string; userId?: string },
    principalId: string
  ): MemoryContext {
    const projectId = projectExternalIdForServer(input.projectId, principalId)
    return {
      principalId,
      scope,
      dataset: datasetFor(scope, { ...input, projectId, userId: principalId }),
      projectId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      userId: input.userId,
    }
  }

  async remember(input: RememberInput): Promise<MemoryRecord> {
    const record = await trackMemoryUsage('save', () =>
      trackMemoryActivity('write', () => this.rememberOperation(input))
    )
    // memory_remember always passes a host origin; only the idle optimizer writes 'system' without one.
    recordMemoryLinks([record.id], 'written', input.writeIntent === 'system' && !input.origin ? 'idle' : 'chat')
    notifyMemoryChanged('chat', [record.id], 'written')
    return record
  }

  /** Persisted per-message quotas survive restarts; final results retain room after long progress runs. */
  captureChatExcerpts(
    inputs: readonly RememberInput[],
    assertCurrent?: () => void,
    descriptor?: CaptureDescriptor
  ): Promise<number> {
    const next = this.chatCaptureWrites.then(async () => {
      if (!(await getMemoryPrefs()).autoRemember) return 0
      const first = inputs[0]
      const capture =
        descriptor ??
        (first?.projectId && first.sessionId && first.origin?.messageId && first.expectedPrincipalId
          ? {
              expectedPrincipalId: first.expectedPrincipalId,
              projectId: first.projectId,
              conversationId: first.sessionId,
              messageId: first.origin.messageId,
              segmentId: first.provenance?.source_segment_id as string | undefined,
              sourceLength: Number(first.provenance?.source_length ?? first.content.length),
              spans: [],
            }
          : undefined)
      if (!capture) return 0
      const snapshot = await this.operationSnapshot()
      if (snapshot.principalId !== capture.expectedPrincipalId) throw new Error('scope_changed')
      const records: MemoryRecord[] = []
      for (const input of inputs) {
        assertCurrent?.()
        if (
          input.projectId !== capture.projectId ||
          input.sessionId !== capture.conversationId ||
          input.origin?.messageId !== capture.messageId ||
          input.expectedPrincipalId !== snapshot.principalId ||
          input.provenance?.capture_policy !== 'chat-excerpts-v1' ||
          containsSensitiveMemoryData(rememberInputDlpPayload(input))
        )
          continue
        const record = await this.buildRecord(
          { ...input, writeIntent: 'automatic', visibility: 'private', retention: 'durable' },
          snapshot
        )
        // An unreviewed assistant excerpt expires; its requested retention stays durable, so
        // accepting it clears the expiry. The user's own statements do not expire unreviewed.
        if (record.source === 'assistant') record.expiresAt = record.createdAt + ASSISTANT_CANDIDATE_TTL_MS
        records.push(record)
      }
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== snapshot.principalId)
        throw new Error('scope_changed')
      return this.offline.captureBatch(records, capture, async () => {
        assertCurrent?.()
        if (!(await getMemoryPrefs()).autoRemember) throw new Error('memory_capture_disabled')
        if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== snapshot.principalId)
          throw new Error('scope_changed')
        assertCurrent?.()
      })
    })
    this.chatCaptureWrites = next.catch(() => undefined)
    return next
  }

  async captureStatus(expectedPrincipalId?: string) {
    const snapshot = await this.operationSnapshot()
    if (expectedPrincipalId && snapshot.principalId !== expectedPrincipalId) throw new Error('scope_changed')
    const status = await this.offline.captureStatus(snapshot.principalId)
    if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== snapshot.principalId)
      throw new Error('scope_changed')
    return status
  }

  private async assertSyncIdentity(identity: MemorySyncIdentity) {
    const account = await getVerifiedAccountSnapshot()
    if (
      !account ||
      account.principalId !== identity.expectedPrincipalId ||
      account.serverInstance !== identity.serverInstance ||
      (identity.scope === 'project' && !identity.projectId?.trim())
    )
      throw new Error('scope_changed')
    return account
  }

  async syncState(identity: MemorySyncIdentity) {
    await this.assertSyncIdentity(identity)
    const result = await this.offline.syncSnapshot(identity)
    await this.assertSyncIdentity(identity)
    return result
  }

  async updateSyncState(
    input: MemorySyncIdentity & {
      capabilities?: MemoryServerCapabilities
      lastError?: string | null
      deletionReceipt?: MemoryDeletionReceipt
    }
  ) {
    await this.assertSyncIdentity(input)
    return this.offline.updateSynchronization(input, async value => {
      await this.assertSyncIdentity(input)
      const before = JSON.stringify({ ...value, updatedAt: 0 })
      if (input.capabilities) value.capabilities = structuredClone(input.capabilities)
      if (input.lastError !== undefined)
        value.lastError = input.lastError
          ? containsSensitiveMemoryData(input.lastError)
            ? 'memory_sync_failed'
            : redactAbsoluteFilesystemPaths(input.lastError).slice(0, 200)
          : null
      if (input.deletionReceipt) {
        value.deletionReceipts = [
          ...value.deletionReceipts.filter(item => item.id !== input.deletionReceipt!.id),
          structuredClone(input.deletionReceipt),
        ]
      }
      if (JSON.stringify({ ...value, updatedAt: 0 }) !== before) value.updatedAt = Date.now()
      await this.assertSyncIdentity(input)
    })
  }

  private async remoteMemoryRecord(
    context: MemoryContext,
    item: Record<string, unknown> | undefined,
    recordId: string,
    versionId: number
  ): Promise<MemoryRecord> {
    if (
      !item ||
      typeof item.content !== 'string' ||
      !item.content.trim() ||
      item.status !== 'active' ||
      !['syncable', 'public'].includes(String(item.visibility)) ||
      !['durable', 'permanent'].includes(String(item.retention)) ||
      !['normal', 'sensitive'].includes(String(item.sensitivity)) ||
      item.scope !== context.scope ||
      (context.scope === 'project' && item.project_id !== context.projectId) ||
      containsSensitiveMemoryData(item) ||
      containsLocalRepositorySource(item)
    )
      throw new Error('invalid_memory_change_scope')
    return {
      id: `remote:${await sha256(JSON.stringify([context.dataset, recordId]))}`,
      serverId: recordId,
      serverExternalId: recordId,
      serverVersionId: positiveInteger(versionId),
      principalId: context.principalId,
      dataset: context.dataset,
      scope: context.scope,
      projectId: context.projectId,
      content: item.content.trim(),
      contentHash: await sha256(item.content.trim().replace(/\s+/gu, ' ')),
      type: String(item.type ?? 'note'),
      visibility: item.visibility as MemoryVisibility,
      retention: item.retention as MemoryRetention,
      sensitivity: item.sensitivity as MemorySensitivity,
      status: 'active',
      source: String((item.provenance as Record<string, unknown> | undefined)?.source_type ?? item.source ?? 'server'),
      writeIntent: ['automatic', 'inferred', 'system', 'explicit', 'confirmed'].includes(String(item.write_intent))
        ? (item.write_intent as MemoryWriteIntent)
        : 'confirmed',
      importance: clamp(Number(item.importance ?? 0.5)),
      confidence: clamp(Number(item.confidence ?? 0.5)),
      tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      meta: item.meta as Record<string, unknown> | undefined,
      provenance: item.provenance as Record<string, unknown> | undefined,
      createdAt: parseDate(item.recorded_at) ?? Date.now(),
      updatedAt: parseDate(item.updated_at) ?? parseDate(item.recorded_at) ?? Date.now(),
      expiresAt: parseDate(item.expires_at),
      featureKey: typeof item.feature_key === 'string' ? item.feature_key : undefined,
      synced: true,
    }
  }

  async applyChangeBatch(
    input: MemorySyncIdentity & {
      page: MemoryChangePage
      capabilities?: MemoryServerCapabilities
      expectedCursor?: string | null
    }
  ) {
    await this.assertSyncIdentity(input)
    const context = this.context(input.scope, input, input.expectedPrincipalId)
    if (
      input.page.version !== 1 ||
      typeof input.page.cursor !== 'string' ||
      typeof input.page.reset !== 'boolean' ||
      !Array.isArray(input.page.changes) ||
      input.page.changes.length > 100
    )
      throw new Error('invalid_memory_change_page')
    const changes: Array<MemoryChangePage['changes'][number] & { record?: MemoryRecord }> = []
    for (const change of input.page.changes) {
      if (
        !Number.isSafeInteger(change.sequence) ||
        change.sequence < 0 ||
        !['upsert', 'delete'].includes(change.operation) ||
        !change.record_id ||
        !positiveInteger(change.source_record_id)
      )
        throw new Error('invalid_memory_change')
      let record: MemoryRecord | undefined
      if (change.operation === 'upsert') {
        record = await this.remoteMemoryRecord(
          context,
          change.memory,
          change.record_id,
          Number(change.source_record_id)
        )
      }
      changes.push({ ...change, record })
    }
    return this.offline.updateSynchronization(input, async (sync, state) => {
      await this.assertSyncIdentity(input)
      if (
        input.expectedCursor !== undefined &&
        sync.cursor !== input.expectedCursor &&
        sync.cursor !== input.page.cursor
      )
        throw new Error('stale_memory_cursor')
      if (sync.cursor === input.page.cursor) return
      if (input.page.reset) {
        if (input.expectedCursor !== null) throw new Error('invalid_memory_baseline')
        // The first page starts a new server baseline. Only disposable, synchronized
        // mirrors are reset; pending writes and local/private observations survive.
        const removed = new Set(
          state.records
            .filter(
              record =>
                record.principalId === context.principalId &&
                record.dataset === context.dataset &&
                record.synced &&
                record.serverId &&
                isProviderSafeMemoryRecord(record) &&
                !state.outbox.some(event => event.principalId === context.principalId && event.recordId === record.id)
            )
            .map(record => record.id)
        )
        state.records = state.records.filter(record => !removed.has(record.id))
        state.tombstones = state.tombstones.filter(
          item =>
            !(
              item.principalId === context.principalId &&
              item.scope === context.scope &&
              item.projectId === context.projectId &&
              item.serverSequence !== undefined
            )
        )
        const journal = state.maintenance?.[context.principalId]
        if (journal)
          journal.artifacts = journal.artifacts.filter(
            artifact => !artifact.sources.some(source => removed.has(source.id))
          )
      }
      for (const change of changes) {
        const local = state.records.find(
          record =>
            record.principalId === context.principalId &&
            record.dataset === context.dataset &&
            (record.serverId === change.record_id || record.id === change.record_id)
        )
        if (local?.serverVersionId && local.serverVersionId > Number(change.source_record_id)) continue
        if (
          state.tombstones.some(
            item =>
              item.principalId === context.principalId &&
              item.scope === context.scope &&
              item.projectId === context.projectId &&
              (item.serverId === change.record_id || item.recordId === change.record_id) &&
              (item.serverSequence === undefined || item.serverSequence >= change.sequence)
          )
        )
          continue
        state.tombstones = state.tombstones.filter(
          item =>
            !(
              item.principalId === context.principalId &&
              item.scope === context.scope &&
              item.projectId === context.projectId &&
              (item.serverId === change.record_id || item.recordId === change.record_id) &&
              item.serverSequence !== undefined &&
              item.serverSequence < change.sequence
            )
        )
        if (
          local &&
          (state.outbox.some(event => event.recordId === local.id && event.principalId === context.principalId) ||
            !isProviderSafeMemoryRecord(local))
        ) {
          sync.metadataConflicts = [
            ...sync.metadataConflicts.filter(item => item.recordId !== local.id),
            {
              recordId: local.id,
              kind: change.operation === 'delete' ? 'remote_delete' : 'remote_update',
              local: structuredClone(local),
              remote: change.record,
              serverVersionId: Number(change.source_record_id),
              at: Date.now(),
            },
          ]
          continue
        }
        if (local) state.records = state.records.filter(record => record !== local)
        if (change.record) state.records.push({ ...change.record, id: local?.id ?? change.record.id })
        else {
          const recordId = local?.id ?? change.record_id
          state.tombstones.push({
            principalId: context.principalId,
            scope: context.scope,
            projectId: context.projectId,
            recordId,
            serverId: change.record_id,
            serverSequence: change.sequence,
            createdAt: Date.now(),
          })
          const journal = state.maintenance?.[context.principalId]
          if (journal)
            journal.artifacts = journal.artifacts.filter(
              artifact => !artifact.sources.some(source => source.id === recordId)
            )
        }
      }
      if (input.capabilities) sync.capabilities = structuredClone(input.capabilities)
      sync.cursor = input.page.cursor
      sync.sequence = Math.max(sync.sequence, ...changes.map(change => change.sequence))
      sync.lastError = null
      sync.updatedAt = Date.now()
      await this.assertSyncIdentity(input)
    })
  }

  async processDeferredCapture(expectedPrincipalId: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted()
    if (!(await getMemoryPrefs()).autoRemember) return 0
    const snapshot = await this.operationSnapshot()
    if (snapshot.principalId !== expectedPrincipalId) throw new Error('scope_changed')
    return this.offline.drainCapture(snapshot.principalId, 8, async () => {
      signal?.throwIfAborted()
      if (!(await getMemoryPrefs()).autoRemember) throw new Error('memory_capture_disabled')
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== expectedPrincipalId)
        throw new Error('scope_changed')
      signal?.throwIfAborted()
    })
  }

  async resolveSyncConflict(
    identity: MemorySyncIdentity,
    recordId: string,
    resolution: 'keep_local' | 'use_server' | 'keep_both'
  ): Promise<MemorySyncState> {
    await this.assertSyncIdentity(identity)
    return this.offline.updateSynchronization(identity, async (sync, state) => {
      await this.assertSyncIdentity(identity)
      const conflict = sync.metadataConflicts.find(item => item.recordId === recordId)
      const local = state.records.find(
        item => item.id === recordId && item.principalId === identity.expectedPrincipalId
      )
      if (!conflict || !local || memoryRevision(local) !== memoryRevision(conflict.local))
        throw new Error('memory_conflict_changed')
      if (resolution !== 'keep_local' && conflict.kind !== 'remote_delete' && !conflict.remote)
        throw new Error('memory_conflict_refresh_required')
      state.outbox = state.outbox.filter(
        event => event.recordId !== recordId || event.principalId !== identity.expectedPrincipalId
      )
      if (resolution === 'keep_local' && conflict.kind === 'remote_update') {
        if (!conflict.serverVersionId) throw new Error('memory_conflict_refresh_required')
        if (!isProviderSafeMemoryRecord(local)) throw new Error('memory_conflict_local_only')
        local.serverVersionId = conflict.serverVersionId
        local.synced = false
        state.outbox.push({
          ...newOutboxEvent(local.id, 'annotate', local.principalId),
          annotation: structuredClone(local),
          writeSnapshot: structuredClone(local),
        })
      } else {
        if (resolution === 'keep_both' || resolution === 'keep_local') {
          const copy = {
            ...structuredClone(local),
            id: uid(),
            serverId: undefined,
            serverExternalId: undefined,
            serverVersionId: undefined,
            expectedPreviousServerVersionId: undefined,
            featureKey: undefined,
            visibility: 'private' as const,
            synced: false,
            provenance: { ...local.provenance, conflict_copy_of: recordId },
            updatedAt: Date.now(),
          }
          state.records.push(copy)
        }
        state.records = state.records.filter(record => record !== local)
        if (conflict.remote) state.records.push({ ...structuredClone(conflict.remote), id: local.id })
        else
          state.tombstones.push({
            principalId: local.principalId,
            scope: local.scope,
            projectId: local.projectId,
            recordId: local.id,
            serverId: local.serverId,
            createdAt: Date.now(),
          })
      }
      const journal = state.maintenance?.[identity.expectedPrincipalId]
      if (journal)
        journal.artifacts = journal.artifacts.filter(
          artifact => !artifact.sources.some(source => source.id === recordId)
        )
      sync.metadataConflicts = sync.metadataConflicts.filter(item => item !== conflict)
      sync.updatedAt = Date.now()
      await this.assertSyncIdentity(identity)
    })
  }

  private async buildRecord(input: RememberInput, snapshot: MemoryOperationSnapshot): Promise<MemoryRecord> {
    const content = input.content.trim()
    if (!content) throw new Error('Memory content must not be empty.')
    const scope = input.scope ?? 'project'
    const classified = classify(content)
    const plan = planMemoryWrite({ ...input, scope })
    const principalId = snapshot.principalId
    if (input.expectedPrincipalId !== undefined && input.expectedPrincipalId !== principalId) {
      throw new Error('The selected memory account changed before the write. Please review the import again.')
    }
    const context = this.context(scope, input, principalId)
    const now = Date.now()
    const classification = input.classification ? parseMemoryClassification(input.classification) : undefined
    const metadata = captureMemoryMetadata({
      content,
      source: input.source ?? 'user',
      writeIntent: plan.writeIntent,
      projectId: context.projectId,
      origin: input.origin
        ? {
            ...input.origin,
            files: input.origin.files?.map(file => ({
              ...file,
              projectId: file.projectId ? projectExternalIdForServer(file.projectId, principalId) : context.projectId,
            })),
          }
        : undefined,
      classification,
      now,
    })
    const importance = memoryImportance(
      input.priority,
      input.importance ?? classification?.importance ?? score(content)
    )
    if (input.priority && input.source === 'user' && ['explicit', 'confirmed'].includes(plan.writeIntent))
      metadata.overrides.push('importance')
    const record: MemoryRecord = {
      id: uid(),
      principalId,
      scope,
      dataset: context.dataset,
      content,
      contentHash: await sha256(content.replace(/\s+/g, ' ')),
      type: input.type ?? classified.type,
      visibility: plan.visibility,
      status: plan.status,
      retention: plan.retention,
      sensitivity: plan.sensitivity,
      writeIntent: plan.writeIntent,
      importance,
      priority: input.priority ?? memoryPriority(importance),
      confidence: plan.confidence,
      source: input.source ?? 'user',
      tags:
        input.tags ??
        classification?.tags ??
        [...new Set(metadata.categories.flatMap(category => category.path.slice(-1)))].slice(0, 8),
      createdAt: now,
      updatedAt: now,
      expiresAt: plan.retention === 'session' ? now + 24 * 60 * 60_000 : undefined,
      projectId: context.projectId,
      agentId: input.agentId,
      sessionId: input.sessionId,
      featureKey: input.memoryKey ?? input.featureKey,
      provenance: {
        ...(input.provenance ?? {}),
        source_type: input.source ?? 'user',
        source_ref: input.sourceRef,
        chat_run_id: input.origin?.runId,
        conversation_id: input.origin?.conversationId,
        author_role: input.origin?.role,
        captured_at: new Date(now).toISOString(),
        policy_version: 'desktop-memory-policy.v2',
        write_reason: plan.reason,
        requested_visibility: input.visibility,
        requested_retention: input.retention,
      },
      meta: { ...(input.meta ?? {}), memory_metadata: metadata },
      synced: false,
    }
    return record
  }

  private async rememberOperation(input: RememberInput): Promise<MemoryRecord> {
    const snapshot = await this.operationSnapshot()
    const record = await this.buildRecord(input, snapshot)
    if (record.sensitivity === 'secret' || containsSensitiveMemoryData(memoryRecordDlpPayload(record))) {
      // Secrets are usable for this process only. Even though the ordinary
      // store is encrypted, credentials must not become durable AI memory.
      record.retention = 'session'
      record.visibility = 'private'
      record.expiresAt = Date.now() + 24 * 60 * 60_000
      this.sessionSecrets.push(record)
      return record
    }
    const finalPlan = recordWritePlan(record)
    if (finalPlan.localOnly) record.visibility = 'private'
    const stored = await this.offline.remember(record, !finalPlan.localOnly)
    if (!finalPlan.localOnly && snapshot.config && (await memoryUseServer()))
      this.scheduleSync(stored.importance >= 0.95)
    return stored
  }

  /** Public intermediate text only, bound to the originally admitted account. */
  async captureCheckpoint(input: {
    content: string
    scope: 'user' | 'project'
    projectId?: string
    sessionId: string
    expectedPrincipalId: string
    final?: boolean
    origin?: MemoryOriginContext
  }): Promise<MemoryRecord | null> {
    if (!(await getMemoryPrefs()).autoRemember) return null
    if (input.scope === 'project' && !input.projectId?.trim())
      throw new Error('A project is required for its checkpoint.')
    const snapshot = await this.operationSnapshot()
    if (snapshot.principalId !== input.expectedPrincipalId)
      throw new Error('The selected memory account changed before the checkpoint.')
    const content = input.content.trim().slice(0, 1500)
    if (content.length < 40) return null
    const key = JSON.stringify([snapshot.principalId, input.scope, input.projectId ?? null, input.sessionId])
    const previous = this.checkpoints.get(key)
    if (previous?.content === content || (!input.final && previous && Date.now() - previous.at < 15_000)) return null
    this.checkpoints.set(key, { content, at: Date.now() })
    if (this.checkpoints.size > 100) this.checkpoints.delete(this.checkpoints.keys().next().value!)
    try {
      return await this.remember({
        ...input,
        content,
        source: 'assistant',
        writeIntent: 'automatic',
        priority: 'normal',
        retention: 'session',
        tags: ['checkpoint'],
        sourceRef: input.sessionId,
      })
    } catch (error) {
      this.checkpoints.delete(key)
      throw error
    }
  }

  private scheduleSync(immediate = false): void {
    if (immediate) {
      void this.flushPendingSync()
      return
    }
    // Coalesce bursts; local encryption and durable outbox are already saved.
    if (this.syncTimer !== null) return
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      void this.flushPendingSync()
    }, 250)
  }

  async analyze(
    scope: 'user' | 'project',
    ids: { projectId?: string } = {}
  ): Promise<{ local: MemoryAnalysis; server: MemoryAnalysis | null; serverUnavailable?: boolean }> {
    return trackMemoryActivity('read', markFailed => this.analyzeOperation(scope, ids, markFailed))
  }

  /** Schedule canonical Cognee maintenance without transferring any local source content. */
  async scheduleImprovement(
    scope: 'user' | 'project',
    options: { projectId?: string; expectedPrincipalId: string; signal: AbortSignal }
  ): Promise<'scheduled' | 'not_scheduled' | 'unavailable'> {
    options.signal.throwIfAborted()
    const snapshot = await this.operationSnapshot()
    if (snapshot.principalId !== options.expectedPrincipalId) throw new Error('Memory account changed.')
    if (scope === 'project' && !options.projectId?.trim()) throw new Error('A project is required.')
    const backend = await this.server(snapshot)
    options.signal.throwIfAborted()
    if (!backend) return 'unavailable'
    const current = await getVerifiedAccountSnapshot()
    if (current?.principalId !== snapshot.principalId) throw new Error('Memory account changed.')
    options.signal.throwIfAborted()
    const result = await backend.improve(this.context(scope, options, snapshot.principalId))
    options.signal.throwIfAborted()
    if ((await getVerifiedAccountSnapshot())?.principalId !== snapshot.principalId)
      throw new Error('Memory account changed.')
    return result && typeof result === 'object' && 'scheduled' in result && result.scheduled === true
      ? 'scheduled'
      : 'not_scheduled'
  }

  private async analyzeOperation(
    scope: 'user' | 'project',
    ids: { projectId?: string },
    markFailed: () => void
  ): Promise<{ local: MemoryAnalysis; server: MemoryAnalysis | null; serverUnavailable?: boolean }> {
    if (scope === 'project' && !ids.projectId?.trim()) throw new Error('A project is required for memory analysis.')
    const snapshot = await this.operationSnapshot()
    const context = this.context(scope, scope === 'project' ? ids : {}, snapshot.principalId)
    const local = await this.offline.analyze(context)
    const backend = await this.server(snapshot)
    let server: MemoryAnalysis | null = null
    let serverUnavailable = false
    if (backend) {
      try {
        const response = await backend.analyze(context)
        server = response.data ?? null
        serverUnavailable = !server
      } catch {
        // Older backends and offline devices still have useful local analysis.
        // The account boundary below applies equally to this fallback.
        serverUnavailable = true
      }
    }
    const current = await getVerifiedAccountSnapshot()
    if ((current?.principalId ?? 'device-local') !== snapshot.principalId)
      throw new Error('The selected memory account changed during analysis.')
    if (serverUnavailable) markFailed()
    return { local, server, ...(serverUnavailable ? { serverUnavailable: true } : {}) }
  }

  async recall(query: RecallQuery): Promise<MemoryRecord[]> {
    const records = await trackMemoryUsage(
      'sharedRecall',
      markUsageFailed =>
        trackMemoryActivity('read', markFailed =>
          this.recallOperation(query, () => {
            markFailed()
            markUsageFailed()
          })
        ),
      query.origin
    )
    recordMemoryLinks(
      records.map(record => record.id),
      'recalled',
      query.origin ?? 'chat'
    )
    return records
  }

  private async recallOperation(query: RecallQuery, markFailed: () => void): Promise<MemoryRecord[]> {
    const scope = query.scope ?? 'project'
    const snapshot = await this.operationSnapshot()
    const principalId = snapshot.principalId
    const context = this.context(scope, query, principalId)
    // 21 lets memory_recall over-fetch one record past its maximum of 20 to report truncation, like
    // device-local recall. The server request itself stays within the server's maximum of 20.
    const limit = Number.isFinite(query.limit) ? Math.max(1, Math.min(21, Math.floor(query.limit!))) : 6
    const localPromise = this.offline.recall(context, query.query, limit * 2).catch(error => {
      markFailed()
      console.warn('[memory] encrypted local store unavailable:', error)
      return []
    })
    const serverPromise = this.server(snapshot)
      .then(server => (server ? server.recall(context, query.query, limit * 2) : []))
      .catch(error => {
        markFailed()
        console.warn('[memory] server recall failed, keeping local evidence:', error)
        return []
      })
    const [local, server] = await Promise.all([localPromise, serverPromise])
    const reconciled = await this.offline.reconcileRecall(context, local, server).catch(error => {
      markFailed()
      console.warn('[memory] local recall policy unavailable:', error)
      return { local: [], remote: [] }
    })
    // The verified request snapshot keeps reads partitioned, but its result
    // must not be delivered into an account selected while I/O was pending.
    const currentAccount = await getVerifiedAccountSnapshot()
    if ((currentAccount?.principalId ?? 'device-local') !== principalId) {
      markFailed()
      return []
    }
    return fuseMemories(
      reconciled.local.filter(isProviderSafeMemoryRecord),
      reconciled.remote.filter(isProviderSafeMemoryRecord),
      query.query,
      limit
    )
  }

  /** Device-only retrieval. No query, private record or result is sent to the context server. */
  async recallLocal(query: RecallQuery): Promise<MemoryRecord[]> {
    const records = await this.recallLocalTracked(query)
    recordMemoryLinks(
      records.map(record => record.id),
      'recalled',
      query.origin ?? 'chat'
    )
    return records
  }

  private async recallLocalTracked(query: RecallQuery): Promise<MemoryRecord[]> {
    return trackMemoryUsage(
      'localRecall',
      markUsageFailed =>
        trackMemoryActivity('read', markFailed =>
          this.recallLocalOperation(query, () => {
            markFailed()
            markUsageFailed()
          })
        ),
      query.origin
    )
  }

  private async recallLocalOperation(query: RecallQuery, markFailed: () => void): Promise<MemoryRecord[]> {
    const snapshot = await this.operationSnapshot()
    const context = this.context(query.scope ?? 'project', query, snapshot.principalId)
    // 21 lets memory_recall over-fetch one record past its maximum of 20 to report truncation.
    const limit = Number.isFinite(query.limit) ? Math.max(1, Math.min(21, Math.floor(query.limit!))) : 6
    // Over-fetch like shared recall: a repeated statement exists once per message and only the
    // fusion below collapses equal text, so copies must not use up the requested slots.
    const records = await this.offline.recall(
      context,
      query.query,
      limit * 2,
      true,
      query.includeUserStated === true && (await memoryUseUserStatements())
    )
    const current = await getVerifiedAccountSnapshot()
    if ((current?.principalId ?? 'device-local') !== snapshot.principalId) {
      markFailed()
      return []
    }
    return fuseMemories(records, [], query.query, limit)
  }

  /** No candidate, query or private source is ever sent to the server by this path. */
  async recallSessionCandidates(query: SessionCandidateQuery): Promise<MemoryRecord[]> {
    if (!query.projectId.trim() || !query.sessionId.trim() || !query.query.trim()) return []
    if (!(await getMemoryPrefs()).inject) return []
    return trackMemoryUsage(
      'localRecall',
      markUsageFailed =>
        trackMemoryActivity('read', async markFailed => {
          const snapshot = await this.operationSnapshot()
          if (query.expectedPrincipalId && query.expectedPrincipalId !== snapshot.principalId) return []
          const context = this.context('project', query, snapshot.principalId)
          const limit = Number.isFinite(query.limit) ? Math.max(1, Math.min(4, Math.floor(query.limit!))) : 2
          const records = await this.offline.sessionCandidates(
            context,
            query.query,
            limit,
            query.excludeCurrentConversation === true
          )
          const current = await getVerifiedAccountSnapshot()
          if ((current?.principalId ?? 'device-local') !== snapshot.principalId) {
            markFailed()
            markUsageFailed()
            return []
          }
          recordMemoryLinks(
            records.map(record => record.id),
            'recalled',
            query.origin ?? 'chat'
          )
          return records
        }),
      query.origin
    )
  }

  async promote(recordId: string): Promise<MemoryRecord | null> {
    const record = await trackMemoryActivity('write', () => this.promoteOperation(recordId))
    if (record) {
      recordMemoryLinks([record.id], 'updated', 'user')
      notifyMemoryChanged('user', [record.id], 'updated')
    }
    return record
  }

  private async promoteOperation(recordId: string): Promise<MemoryRecord | null> {
    const snapshot = await this.operationSnapshot()
    await this.refreshCandidateServerVersion(recordId, snapshot)
    const record = await this.offline.promote(recordId, snapshot.principalId)
    if (record && !recordWritePlan(record).localOnly) void this.flushPendingSync()
    return record
  }

  /** A conflicted keyed candidate first learns the current server version (its CAS predecessor). */
  private async refreshCandidateServerVersion(recordId: string, snapshot: MemoryOperationSnapshot): Promise<void> {
    const candidate = await this.offline.recordForOutbox(recordId, snapshot.principalId)
    if (candidate?.status !== 'candidate' || !candidate.featureKey || !candidate.requiresServerVersionRefresh) return
    const server = await this.server(snapshot)
    if (!server) {
      throw new Error(
        'The current server memory version could not be verified; keeping the local memory as a candidate.'
      )
    }
    const currentServerVersionId = await server.refreshFeatureVersion(
      this.context(candidate.scope, candidate, snapshot.principalId),
      candidate
    )
    if (!currentServerVersionId) {
      throw new Error(
        'The current server memory version could not be verified; keeping the local memory as a candidate.'
      )
    }
    await this.offline.confirmServerVersion(recordId, snapshot.principalId, currentServerVersionId)
  }

  /** Guard for a commit bound to `principalId`: throws `scope_changed` once another account is active. */
  private principalGuard(principalId: string): () => Promise<void> {
    return async () => {
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== principalId)
        throw new Error('scope_changed')
    }
  }

  /** User changes of existing records, for passive views and the knowledge space; ids only. */
  private announceUserUpdate(ids: Iterable<string>) {
    const unique = [...new Set(ids)]
    recordMemoryLinks(unique, 'updated', 'user')
    notifyMemoryChanged('user', unique, 'updated')
  }

  /** User erasure: views, the knowledge space and caches holding memory text drop these ids. */
  private announceUserErasure(ids: readonly string[]) {
    if (!ids.length) return
    recordMemoryLinks(ids, 'removed', 'user')
    notifyMemoryChanged('user', [...ids], 'removed')
    notifyMemoryForgotten([...ids])
  }

  /**
   * Accepts one candidate. `content` replaces its text first (privacy-checked, marked
   * `provenance.user_edited`); `target` `project` makes it reusable in every chat of the project,
   * `user` moves it to the private user scope for all projects. Without a target an accepted chat
   * excerpt is reused project-wide. Resolves `null` when the candidate no longer exists.
   */
  async acceptCandidate(recordId: string, options: AcceptCandidateOptions = {}): Promise<MemoryRecord | null> {
    const [record] = await trackMemoryActivity('write', () => this.acceptOperation([recordId], options, true))
    if (record) this.announceUserUpdate([record.id])
    return record ?? null
  }

  /** Accepts several candidates in one transaction; resolves the records actually accepted. */
  async acceptCandidates(
    ids: readonly string[],
    options: Pick<AcceptCandidateOptions, 'target'> = {}
  ): Promise<MemoryRecord[]> {
    const records = await trackMemoryActivity('write', () =>
      this.acceptOperation(ids, { target: options.target }, false)
    )
    if (records.length) this.announceUserUpdate(records.map(record => record.id))
    return records
  }

  private async acceptOperation(
    ids: readonly string[],
    options: AcceptCandidateOptions,
    single: boolean
  ): Promise<MemoryRecord[]> {
    const snapshot = await this.operationSnapshot()
    const principalId = snapshot.principalId
    if (single && ids[0]) await this.refreshCandidateServerVersion(ids[0], snapshot)
    const records = await this.offline.accept(principalId, ids, options, this.principalGuard(principalId))
    if (records.some(record => !recordWritePlan(record).localOnly)) void this.flushPendingSync()
    return records
  }

  /** Dismisses one candidate and stops automatic capture from suggesting its text again. */
  async rejectCandidate(recordId: string): Promise<boolean> {
    return (await this.rejectCandidates([recordId])) > 0
  }

  /** Dismisses candidates ("nicht mehr vorschlagen"); resolves how many were dismissed. */
  async rejectCandidates(ids: readonly string[]): Promise<number> {
    const rejected = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      const removed = await this.offline.reject(snapshot.principalId, ids, this.principalGuard(snapshot.principalId))
      if (removed.length) void this.flushPendingSync()
      return removed
    })
    this.announceUserErasure(rejected)
    return rejected.length
  }

  /** Erases one record in its own scope, whatever its status (active, candidate or superseded). */
  /** Resolves false when nothing was found to erase (already gone, or another account). */
  async forgetRecord(recordId: string): Promise<boolean> {
    const forgotten = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      const principalId = snapshot.principalId
      const secretIndex = this.sessionSecrets.findIndex(
        record => record.id === recordId && record.principalId === principalId
      )
      if (secretIndex >= 0) {
        this.sessionSecrets.splice(secretIndex, 1)
        return true
      }
      const removed = await this.offline.forgetById(principalId, recordId, this.principalGuard(principalId))
      if (removed) void this.flushPendingSync()
      return removed
    })
    if (forgotten) this.announceUserErasure([recordId])
    return forgotten
  }

  /**
   * "No longer valid": the active record becomes superseded (`provenance.retired_at`, `retired_by`
   * `user`); recall skips it and a server copy is erased. Resolves the retired record.
   */
  async retireRecord(recordId: string): Promise<MemoryRecord> {
    const record = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      return this.offline.retire(snapshot.principalId, recordId, this.principalGuard(snapshot.principalId))
    })
    this.announceUserUpdate([record.id])
    void this.flushPendingSync()
    return record
  }

  /**
   * Undoes `retireRecord` or `correctRecord` (pass the superseded original's id): the record is
   * active again and every other active version of its correction chain steps back. A record with a
   * server identity returns under a new, device-local id (its server copy is erased), so use the id
   * of the resolved record afterwards. `restoreRecordDetailed` also reports what stepped back.
   */
  async restoreRecord(recordId: string): Promise<MemoryRecord> {
    return (await this.restoreRecordDetailed(recordId)).record
  }

  /**
   * `restoreRecord` that also reports the versions it superseded, so an undo can reinstate the
   * previous state exactly: `restoreRecord(result.superseded[0])` when one stepped back, otherwise
   * `retireRecord(result.record.id)`.
   */
  async restoreRecordDetailed(recordId: string): Promise<MemoryRestoreResult> {
    const result = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      return this.offline.restore(snapshot.principalId, recordId, this.principalGuard(snapshot.principalId))
    })
    this.announceUserUpdate([recordId, result.record.id, ...result.superseded])
    void this.flushPendingSync()
    return result
  }

  /**
   * "Back to suggestion": the active record becomes a private candidate. A synchronized record is
   * erased on the server and continues under a new id; use the id of the resolved candidate.
   */
  async demoteRecord(recordId: string): Promise<MemoryRecord> {
    const record = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      return this.offline.demote(snapshot.principalId, recordId, this.principalGuard(snapshot.principalId))
    })
    this.announceUserUpdate([recordId, record.id])
    void this.flushPendingSync()
    return record
  }

  /**
   * Replaces an active memory's text: a new active record (source `user`, write intent `explicit`,
   * `provenance.replaces` = old id) in the same scope, dataset and project; the old one becomes
   * superseded (`provenance.superseded_by`) and `restoreRecord(oldId)` undoes the correction.
   * Rejects text that fails the privacy policy.
   */
  async correctRecord(recordId: string, content: string): Promise<MemoryRecord> {
    const record = await trackMemoryActivity('write', async () => {
      const snapshot = await this.operationSnapshot()
      const principalId = snapshot.principalId
      const old = await this.offline.recordForOutbox(recordId, principalId)
      if (!old || old.status !== 'active') throw new Error('Memory is no longer available.')
      const replacement = await this.buildRecord(
        {
          content,
          scope: old.scope,
          projectId: old.projectId,
          agentId: old.agentId,
          sessionId: old.sessionId,
          type: old.type,
          source: 'user',
          writeIntent: 'explicit',
          visibility: old.visibility,
          retention: old.retention,
          importance: old.importance,
          tags: old.tags.filter(tag => !INTERNAL_LINEAGE_TAGS.includes(tag)),
          provenance: { replaces: old.id },
        },
        snapshot
      )
      if (replacement.sensitivity === 'secret' || containsSensitiveMemoryData(memoryRecordDlpPayload(replacement)))
        throw new Error('Memory content failed the privacy policy.')
      return this.offline.correct(principalId, recordId, replacement, this.principalGuard(principalId))
    })
    this.announceUserUpdate([recordId, record.id])
    void this.flushPendingSync()
    return record
  }

  /**
   * One page of a project's review list: said more often first (`provenance.observation_count`),
   * then the user's own words, then the newest. `limit` is 1 to 50 (default 20). The account's
   * candidates for all projects (`scope === 'user'`) are listed in every project's list, counted
   * in `totals.allProjects`, and `acceptCandidate`/`rejectCandidate` act on them like on the others.
   */
  async listCandidatePage(projectId: string, options: CandidatePageOptions = {}): Promise<CandidatePage> {
    return trackMemoryActivity('read', async () => {
      if (!projectId.trim()) throw new Error('A project is required for memory candidates.')
      const snapshot = await this.operationSnapshot()
      const principalId = snapshot.principalId
      const page = await this.offline.candidatePage(
        this.context('project', { projectId }, principalId),
        this.context('user', {}, principalId),
        options
      )
      if (((await getVerifiedAccountSnapshot())?.principalId ?? 'device-local') !== principalId)
        return { records: [], total: 0, totals: { user: 0, assistant: 0, allProjects: 0 } }
      return page
    })
  }

  async listCandidates(projectId: string, limit = 8): Promise<MemoryRecord[]> {
    return trackMemoryActivity('read', () => this.listCandidatesOperation(projectId, limit))
  }

  private async listCandidatesOperation(projectId: string, limit: number): Promise<MemoryRecord[]> {
    if (!projectId.trim()) throw new Error('A project is required for memory candidates.')
    const snapshot = await this.operationSnapshot()
    const principalId = snapshot.principalId
    const records = await this.offline.candidates(
      this.context('project', { projectId }, principalId),
      Math.max(1, Math.min(30, limit))
    )
    const current = await getVerifiedAccountSnapshot()
    if ((current?.principalId ?? 'device-local') !== principalId) return []
    return records
  }

  async forget(
    scope: MemoryScope,
    id: string,
    ids: { userId?: string; projectId?: string; agentId?: string; sessionId?: string } = {}
  ): Promise<void> {
    await trackMemoryActivity('write', () => this.forgetOperation(scope, id, ids))
    this.announceUserErasure([id])
  }

  private async forgetOperation(
    scope: MemoryScope,
    id: string,
    ids: { userId?: string; projectId?: string; agentId?: string; sessionId?: string }
  ): Promise<void> {
    const snapshot = await this.operationSnapshot()
    const principalId = snapshot.principalId
    const secretIndex = this.sessionSecrets.findIndex(record => record.id === id && record.principalId === principalId)
    if (secretIndex >= 0) {
      this.sessionSecrets.splice(secretIndex, 1)
      return
    }
    await this.offline.forget(this.context(scope, ids, principalId), id)
    void this.flushPendingSync()
  }

  async improve(
    scope: MemoryScope,
    ids: { userId?: string; projectId?: string; agentId?: string; sessionId?: string } = {}
  ): Promise<void> {
    if (scope === 'device' || scope === 'private' || scope === 'session') return
    const snapshot = await this.operationSnapshot()
    try {
      const server = await this.server(snapshot)
      if (server) await server.improve(this.context(scope, ids, snapshot.principalId))
    } catch (error) {
      console.warn('[memory] improve failed:', error)
    }
  }

  async flushPendingSync(options: { force?: boolean } = {}): Promise<number> {
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer)
      this.syncTimer = null
    }
    if (this.flushing) {
      if (options.force) {
        await this.flushing
        return this.flushPendingSync(options)
      }
      this.syncRequestedDuringFlush = true
      return this.flushing
    }
    this.flushing = this.flushOutbox(options.force).finally(() => {
      this.flushing = null
      if (this.syncRequestedDuringFlush) {
        this.syncRequestedDuringFlush = false
        this.scheduleSync()
      }
    })
    return this.flushing
  }

  private async flushOutbox(force = false): Promise<number> {
    const snapshot = await this.operationSnapshot()
    const server = await this.server(snapshot)
    if (!server) return 0
    const principalId = snapshot.principalId
    let acknowledged = 0
    for (const event of await this.offline.dueOutbox(principalId, 20, force)) {
      let submitted: MemoryRecord | undefined
      try {
        if (event.operation === 'upsert') {
          const currentRecord = await this.offline.recordForOutbox(event.recordId, principalId)
          if (!currentRecord || currentRecord.status !== 'active') {
            await this.offline.acknowledge(event.id)
            continue
          }
          const record = event.writeSnapshot ?? currentRecord
          if (containsSensitiveMemoryData(memoryRecordDlpPayload(record))) {
            await this.offline.quarantineSensitiveUpsert(event.id, record.id, principalId)
            continue
          }
          const plan = recordWritePlan(record)
          if (plan.localOnly) {
            await this.offline.quarantineLocalOnlyUpsert(event.id, record.id, principalId, plan)
            continue
          }
          const result = await server.remember(record)
          if (result.decision === 'local_only' || result.persisted === false) {
            await this.offline.quarantineLocalOnlyUpsert(event.id, record.id, principalId, {
              ...plan,
              localOnly: true,
              visibility: 'private',
              reason: 'server_local_only',
            })
            continue
          }
          await this.offline.acknowledge(event.id, result.id, result.memory_link_id)
          acknowledged++
        } else if (event.operation === 'annotate') {
          const record = await this.offline.prepareAnnotation(event.id, principalId)
          if (!record) {
            await this.offline.acknowledge(event.id)
            continue
          }
          if (recordWritePlan(record).localOnly || containsSensitiveMemoryData(memoryRecordDlpPayload(record))) {
            throw new Error('Metadata is retained locally by the privacy policy.')
          }
          if (!(await server.supportsMetadata(this.context(record.scope, record, principalId)))) {
            throw new Error('Server metadata support is unavailable; annotations remain saved locally and pending.')
          }
          submitted = structuredClone(record)
          const result = await server.remember(record, event.id)
          if (result.persisted === false || !result.memory_link_id || result.decision === 'local_only')
            throw new Error('Server did not acknowledge the metadata version; annotations remain pending.')
          await this.offline.acknowledge(event.id, result.id, result.memory_link_id)
          acknowledged++
        } else {
          const tombstone = await this.offline.tombstoneForOutbox(event.recordId, principalId)
          if (!tombstone) {
            throw new Error('Delete tombstone is missing; refusing to acknowledge remote erasure.')
          }
          const context = this.context(tombstone.scope, tombstone, principalId)
          const result = await server.forget(context, tombstone.serverId ?? tombstone.recordId)
          if (result.forgotten !== true && result.already_absent !== true) {
            throw new Error('Server did not confirm that the memory was erased or already absent.')
          }
          if (result.deletion_receipt && ['user', 'project'].includes(context.scope)) {
            const account = await getVerifiedAccountSnapshot()
            if (!account || account.principalId !== principalId || account.serverInstance !== snapshot.serverInstance)
              throw new Error('scope_changed')
            await this.updateSyncState({
              expectedPrincipalId: principalId,
              serverInstance: account.serverInstance,
              scope: context.scope as 'user' | 'project',
              projectId: context.projectId,
              deletionReceipt: result.deletion_receipt,
            })
          }
          await this.offline.acknowledge(event.id)
          acknowledged++
        }
      } catch (error) {
        if (
          (event.operation === 'annotate' || event.operation === 'upsert') &&
          error instanceof MemoryHttpError &&
          error.status === 409
        ) {
          const local = await this.offline.recordForOutbox(event.recordId, principalId)
          const account = await getVerifiedAccountSnapshot()
          if (
            local &&
            account?.principalId === principalId &&
            account.serverInstance === snapshot.serverInstance &&
            ['project', 'user'].includes(local.scope)
          ) {
            const conflictBody = (
              error.responseBody as {
                metadata_conflict?: {
                  current_memory?: Record<string, unknown>
                  can_rebase?: boolean
                  base_version_id?: number
                  base_metadata?: unknown
                  current_metadata?: unknown
                  base_tags?: string[]
                  base_importance?: number
                }
              }
            )?.metadata_conflict
            const version = conflictVersionFromResponse(error.responseBody)
            const remote =
              conflictBody?.current_memory && version
                ? await this.remoteMemoryRecord(
                    this.context(local.scope, local, principalId),
                    conflictBody.current_memory,
                    local.serverId ?? local.id,
                    version
                  ).catch(() => undefined)
                : undefined
            let rebased = false
            await this.offline.updateSynchronization(
              {
                expectedPrincipalId: principalId,
                serverInstance: account.serverInstance,
                scope: local.scope as 'project' | 'user',
                projectId: local.projectId,
              },
              async (sync, state) => {
                const currentAccount = await getVerifiedAccountSnapshot()
                if (
                  currentAccount?.principalId !== principalId ||
                  currentAccount.serverInstance !== snapshot.serverInstance
                )
                  throw new Error('scope_changed')
                const current = state.records.find(
                  record => record.id === local.id && record.principalId === principalId
                )
                if (
                  event.operation === 'annotate' &&
                  !event.automaticRebases &&
                  submitted &&
                  remote &&
                  version &&
                  conflictBody?.can_rebase === true &&
                  conflictBody.base_version_id === submitted.serverVersionId &&
                  current &&
                  memoryRevision(current) === memoryRevision(submitted) &&
                  local.contentHash === remote.contentHash &&
                  JSON.stringify(conflictBody.base_tags) === JSON.stringify(remote.tags) &&
                  conflictBody.base_importance === remote.importance
                ) {
                  const outer = (value: MemoryRecord) =>
                    JSON.stringify(
                      Object.fromEntries(
                        Object.entries(value.meta ?? {})
                          .filter(([key]) => key !== 'memory_metadata')
                          .sort(([left], [right]) => left.localeCompare(right))
                      )
                    )
                  const metadata = safeDisjointMetadataMerge(
                    conflictBody.base_metadata,
                    memoryMetadataOf(current),
                    memoryMetadataOf(remote)
                  )
                  if (metadata && outer(current) === outer(remote)) {
                    const merged = {
                      ...current,
                      meta: { ...current.meta, memory_metadata: metadata },
                      serverVersionId: version,
                      updatedAt: Math.max(Date.now(), current.updatedAt + 1),
                      synced: false,
                      syncError: undefined,
                    }
                    if (memoryMetadataOf(merged) && !containsSensitiveMemoryData(memoryRecordDlpPayload(merged))) {
                      Object.assign(current, merged)
                      state.outbox = state.outbox.filter(item => item.id !== event.id)
                      state.outbox.push({
                        ...newOutboxEvent(current.id, 'annotate', principalId),
                        automaticRebases: 1,
                        annotation: structuredClone(current),
                        writeSnapshot: structuredClone(current),
                      })
                      sync.metadataConflicts = sync.metadataConflicts.filter(item => item.recordId !== current.id)
                      rebased = true
                      return
                    }
                  }
                }
                sync.metadataConflicts = [
                  ...sync.metadataConflicts.filter(item => item.recordId !== local.id),
                  {
                    recordId: local.id,
                    kind: 'remote_update',
                    local: structuredClone(local),
                    remote,
                    serverVersionId: version,
                    at: Date.now(),
                  },
                ]
              }
            )
            if (rebased) {
              this.scheduleSync()
              continue
            }
          }
        }
        if (event.operation === 'annotate' && error instanceof MemoryHttpError && error.status === 409) {
          await this.offline.fail(
            event.id,
            new Error('Server metadata changed; local annotations are retained for review.')
          )
          continue
        }
        if (event.operation === 'upsert' && error instanceof MemoryHttpError && error.status === 409) {
          const record = await this.offline.recordForOutbox(event.recordId, principalId)
          let currentServerVersionId = conflictVersionFromResponse(error.responseBody)
          if (!currentServerVersionId && record?.featureKey) {
            currentServerVersionId = await server
              .refreshFeatureVersion(this.context(record.scope, record, principalId), record)
              .catch(() => undefined)
          }
          await this.offline.markVersionConflict(event.id, currentServerVersionId)
          continue
        }
        await this.offline.fail(event.id, error)
      }
    }
    return acknowledged
  }

  classify = classify
  score = score
  planWrite = planMemoryWrite

  async getContextForPrompt(projectId: string, query: string, limit = 5): Promise<string> {
    const hits = await this.recall({ scope: 'project', projectId, query, limit })
    if (!hits.length) return ''
    return `Relevante bestätigte Erinnerungen:\n${hits.map(hit => `- ${hit.content}`).join('\n')}`
  }

  async pendingSyncCount(): Promise<number> {
    const snapshot = await this.operationSnapshot()
    return this.offline.pending(snapshot.principalId)
  }

  /** User edits change annotations only; source text and retention authority stay intact. */
  async updateMetadata(id: string, patch: MemoryClassification, expectedRevision: string): Promise<MemoryRecord> {
    const normalized = parseMemoryClassification(patch)
    const snapshot = await this.operationSnapshot()
    const record = await trackMemoryActivity('write', () =>
      this.offline.updateMetadata(snapshot.principalId, id, normalized, expectedRevision)
    )
    notifyMemoryChanged('user', [id], 'updated')
    recordMemoryLinks([id], 'written', 'user')
    this.scheduleSync()
    return record
  }

  /** Read-only, account-bound inventory. Inspector reads never count as AI retrieval. */
  async inspectLocal(options: { projectId?: string; query?: string; offset?: number; limit?: number } = {}) {
    const snapshot = await this.operationSnapshot()
    const all = await this.offline.inspect(snapshot.principalId)
    const projectId = options.projectId
      ? projectExternalIdForServer(options.projectId, snapshot.principalId)
      : undefined
    const query = (options.query ?? '').slice(0, 256).toLocaleLowerCase('de')
    const records = all
      .filter(
        record =>
          (!projectId || record.projectId === projectId) &&
          (!query ||
            `${record.sensitivity === 'normal' ? `${record.content} ${memoryMetadataSearchText(record)}` : ''} ${record.type} ${record.scope}`
              .toLocaleLowerCase('de')
              .includes(query))
      )
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
    const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0)
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 120) || 120))
    const pending = await this.offline.pending(snapshot.principalId)
    const current = await getVerifiedAccountSnapshot()
    if ((current?.principalId ?? 'device-local') !== snapshot.principalId) throw new Error('Account changed')
    const knownIds = new Set(all.map(record => record.id))
    return {
      total: all.length,
      filtered: records.length,
      offset,
      pending,
      active: all.filter(record => record.status === 'active').length,
      candidates: all.filter(record => record.status === 'candidate').length,
      synced: all.filter(record => record.synced).length,
      records: records.slice(offset, offset + limit).map(record => ({
        id: record.id,
        content:
          record.sensitivity === 'normal' && !containsSensitiveMemoryData(record.content)
            ? record.content.slice(0, 4000)
            : '[Geschützter Inhalt]',
        ...(record.content.length > 4000 ? { truncated: true } : {}),
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        // Lifecycle hints for the explorer: repeats seen, and whether restoreRecord can undo a supersession.
        ...(observationCount(record) > 1 ? { observationCount: observationCount(record) } : {}),
        ...(record.status === 'superseded' && record.provenance?.retired_by === 'user' ? { restorable: true } : {}),
        ...(Array.isArray(record.provenance?.source_memory_ids)
          ? {
              sourceIds: record.provenance.source_memory_ids
                .filter((id): id is string => typeof id === 'string' && knownIds.has(id) && id !== record.id)
                .slice(0, 64),
            }
          : {}),
        scope: record.scope,
        type: record.type,
        status: record.status,
        source: record.source,
        projectId: record.projectId,
        visibility: record.visibility,
        retention: record.retention,
        confidence: record.confidence,
        importance: record.importance,
        tags: record.tags,
        metadata: memoryMetadataOf(record),
        metadataRevision: memoryRevision(record),
        syncError: record.syncError,
        updatedAt: record.updatedAt,
        synced: !!record.synced,
      })),
    }
  }

  /**
   * The user chose to start over from memory that cannot be read (damaged, undecryptable or
   * without its key). Every unreadable file is kept aside; `null` when no such problem is reported.
   */
  async startFreshAfterDamage(): Promise<MemoryFreshStart | null> {
    const result = await trackMemoryActivity('write', () => this.offline.startFreshAfterDamage())
    if (result) notifyMemoryChanged('user', [], 'updated')
    return result
  }

  async memoryHealth(): Promise<boolean | null> {
    if (!(await memoryUseServer())) return null
    try {
      const snapshot = await this.operationSnapshot()
      const config = snapshot.config
      if (!config) return null
      const response = await fetchWithTimeout(`${config.baseUrl}/api/v1/health`)
      return response.ok
    } catch {
      return false
    }
  }
}

export const luczorMemory = new LuczorMemoryService()

export async function getMemoryPrefs(): Promise<{
  inject: boolean
  injectCount: number
  autoRemember: boolean
}> {
  try {
    const store = await Store.load(SETTINGS_FILE)
    return {
      inject: (await store.get<boolean>('memory_inject')) ?? true,
      injectCount: (await store.get<number>('memory_inject_count')) ?? 5,
      autoRemember: (await store.get<boolean>('memory_auto_remember')) ?? true,
    }
  } catch {
    return { inject: true, injectCount: 5, autoRemember: true }
  }
}

/** On unless switched off: device-local recall may use the user's own statements before review. */
export async function memoryUseUserStatements(): Promise<boolean> {
  try {
    return (await (await Store.load(SETTINGS_FILE)).get<boolean>('memory_use_user_statements')) ?? true
  } catch {
    return true
  }
}

export async function memoryUseServer(): Promise<boolean> {
  try {
    const store = await Store.load(SETTINGS_FILE)
    return (await store.get<boolean>('memory_use_server')) ?? true
  } catch {
    return true
  }
}

function normalizeState(state: MemoryState): MemoryState {
  const now = Date.now()
  const records = (state.records ?? []).map(record => ({
    ...record,
    principalId: record.principalId || 'legacy-quarantine',
  }))
  const principalByRecord = new Map(records.map(record => [record.id, record.principalId]))
  const outbox = (state.outbox ?? []).map(event => ({
    ...event,
    principalId: event.principalId || principalByRecord.get(event.recordId) || 'legacy-quarantine',
  }))
  const protectedRecordIds = new Set(outbox.filter(event => event.operation !== 'delete').map(event => event.recordId))
  const eligibleRecords = records
    .filter(record => record.status !== 'superseded' || record.updatedAt > now - 90 * 24 * 60 * 60_000)
    .filter(record => !record.expiresAt || record.expiresAt > now - 7 * 24 * 60 * 60_000)
  const protectedRecords = eligibleRecords.filter(record => protectedRecordIds.has(record.id))
  const recentRecords = eligibleRecords.filter(record => !protectedRecordIds.has(record.id))
  const pendingDeletes = new Set(
    outbox.filter(event => event.operation === 'delete').map(event => `${event.principalId}:${event.recordId}`)
  )
  const tombstones = (state.tombstones ?? []).map(item => ({
    ...item,
    principalId: item.principalId || principalByRecord.get(item.recordId) || 'legacy-quarantine',
  }))
  const protectedTombstones = tombstones.filter(item => pendingDeletes.has(`${item.principalId}:${item.recordId}`))
  const recentTombstones = tombstones
    .filter(item => !pendingDeletes.has(`${item.principalId}:${item.recordId}`))
    .filter(item => item.createdAt > now - 90 * 24 * 60 * 60_000)
    .slice(-MAX_RECORDS)
  const rejectedCaptures = (Array.isArray(state.rejectedCaptures) ? state.rejectedCaptures : [])
    .filter(
      item =>
        typeof item?.principalId === 'string' &&
        typeof item.dataset === 'string' &&
        typeof item.contentHash === 'string' &&
        Number.isFinite(item.at) &&
        item.at > now - REJECTED_CAPTURE_TTL_MS
    )
    .sort((left, right) => left.at - right.at)
    .slice(-MAX_REJECTED_CAPTURES)

  // Coverage guards against capturing a message twice and remaps queued spans. Entries of old
  // messages without queued excerpts are dead weight that grew the encrypted file without bound.
  // Deferred spans point at their queued excerpt by id; draining updates them the same way.
  const queuedIds = new Set((state.captureQueue ?? []).map(record => record.id))
  const captureCoverage = (state.captureCoverage ?? [])
    .filter(
      item =>
        !!item &&
        ((Number.isFinite(item.updatedAt) && item.updatedAt > now - CAPTURE_COVERAGE_TTL_MS) ||
          (Array.isArray(item.spans) && item.spans.some(span => !!span?.recordId && queuedIds.has(span.recordId))))
    )
    .sort((left, right) => (left.updatedAt || 0) - (right.updatedAt || 0))
    .slice(-MAX_CAPTURE_COVERAGE)

  const normalized: MemoryState = {
    version: 2,
    maintenance: state.maintenance ?? {},
    captureCoverage,
    captureQueue: state.captureQueue ?? [],
    synchronization: state.synchronization ?? [],
    rejectedCaptures,
    migrations: Array.isArray(state.migrations) ? state.migrations.filter(id => typeof id === 'string') : [],
    records: [...recentRecords, ...protectedRecords].filter(
      (record, index, all) => all.findIndex(candidate => candidate.id === record.id) === index
    ),
    // Pending synchronization and erasure are reliability obligations, not a
    // cache: never discard them merely because a size/age threshold elapsed.
    outbox,
    tombstones: [...recentTombstones, ...protectedTombstones].filter(
      (item, index, all) =>
        all.findIndex(
          candidate => candidate.recordId === item.recordId && candidate.principalId === item.principalId
        ) === index
    ),
  }
  // Loading applies one-time migrations; reads see the migrated state and the next write keeps it.
  if (applyMemoryMigrations(normalized, now)) migratedStates.add(normalized)
  return normalized
}

function pruneState(state: MemoryState): void {
  const normalized = normalizeState(state)
  state.records = normalized.records
  state.outbox = normalized.outbox
  state.tombstones = normalized.tombstones
  state.rejectedCaptures = normalized.rejectedCaptures
  state.migrations = normalized.migrations
}

function migrateLegacyRecord(record: Partial<MemoryRecord>): MemoryRecord {
  const now = Date.now()
  const scope = record.scope ?? 'project'
  const content = String(record.content ?? '')
  return {
    id: record.id ?? uid(),
    principalId: record.principalId ?? 'legacy-quarantine',
    scope,
    dataset: record.dataset ?? datasetFor(scope, { projectId: record.projectId }),
    content,
    contentHash: record.contentHash ?? fallbackHash(content),
    type: record.type ?? 'note',
    visibility: record.visibility ?? 'private',
    status: record.status ?? 'active',
    retention: record.retention ?? 'durable',
    sensitivity: record.sensitivity ?? 'normal',
    writeIntent: record.writeIntent ?? 'confirmed',
    importance: clamp(record.importance ?? 0.5),
    confidence: clamp(record.confidence ?? 0.5),
    source: record.source ?? 'legacy',
    tags: record.tags ?? [],
    createdAt: record.createdAt ?? now,
    updatedAt: record.updatedAt ?? record.createdAt ?? now,
    projectId: record.projectId,
    featureKey: record.featureKey,
    serverId: record.serverId,
    serverVersionId: record.serverVersionId,
    expectedPreviousServerVersionId: record.expectedPreviousServerVersionId,
    requiresServerVersionRefresh: record.requiresServerVersionRefresh,
    meta: record.meta,
    synced: record.synced,
  }
}

function newOutboxEvent(
  recordId: string,
  operation: MemoryOutboxEvent['operation'],
  principalId: string
): MemoryOutboxEvent {
  return { id: uid(), principalId, recordId, operation, attempts: 0, nextAttemptAt: Date.now(), createdAt: Date.now() }
}

function queueRemoteDelete(state: MemoryState, record: MemoryRecord): void {
  if (!record.synced && !record.serverId) return
  if (
    state.outbox.some(
      event => event.operation === 'delete' && event.recordId === record.id && event.principalId === record.principalId
    )
  ) {
    return
  }
  if (
    !state.tombstones.some(
      tombstone => tombstone.recordId === record.id && tombstone.principalId === record.principalId
    )
  ) {
    state.tombstones.push({
      principalId: record.principalId,
      recordId: record.id,
      serverId: record.serverId,
      scope: record.scope,
      projectId: record.projectId,
      agentId: record.agentId,
      sessionId: record.sessionId,
      createdAt: Date.now(),
    })
  }
  state.outbox.push(newOutboxEvent(record.id, 'delete', record.principalId))
}

function isTombstoned(state: MemoryState, record: MemoryRecord): boolean {
  return state.tombstones.some(
    tombstone => tombstone.recordId === record.id && tombstone.principalId === record.principalId
  )
}

function activeRecord(state: MemoryState, principalId: string, recordId: string): MemoryRecord {
  const record = state.records.find(
    item => item.id === recordId && item.principalId === principalId && item.status === 'active'
  )
  if (!record || isTombstoned(state, record)) throw new Error('Memory is no longer available.')
  return record
}

/** The record's own partition, for operations that address a record by id alone. */
function recordContext(record: MemoryRecord): MemoryContext {
  return {
    principalId: record.principalId,
    scope: record.scope,
    dataset: record.dataset,
    projectId: record.projectId,
    agentId: record.agentId,
    sessionId: record.sessionId,
  }
}

/** Removes a record from its partition; a copy the server may hold gets an erasure marker and delete. */
function forgetInState(state: MemoryState, context: MemoryContext, recordId: string): void {
  const record = state.records.find(
    item => item.principalId === context.principalId && item.dataset === context.dataset && item.id === recordId
  )
  const serverId = record?.serverId
  // Decided before the pending writes are dropped below: one of them may already be on its way.
  const needsRemoteDelete = !record || mayExistRemotely(state, record)
  state.records = state.records.filter(
    item => !(item.principalId === context.principalId && item.dataset === context.dataset && item.id === recordId)
  )
  if (state.maintenance && Object.hasOwn(state.maintenance, context.principalId)) {
    const journal = Reflect.get(state.maintenance, context.principalId) as MaintenanceJournal
    journal.artifacts = journal.artifacts.filter(artifact => !artifact.sources.some(source => source.id === recordId))
  }
  dropPendingCopies(state, context.principalId, recordId)
  const hasDelete = state.outbox.some(
    event => event.operation === 'delete' && event.recordId === recordId && event.principalId === context.principalId
  )
  if (
    needsRemoteDelete &&
    !state.tombstones.some(
      tombstone => tombstone.recordId === recordId && tombstone.principalId === context.principalId
    )
  ) {
    state.tombstones.push({
      principalId: context.principalId,
      recordId,
      serverId,
      scope: context.scope,
      projectId: context.projectId,
      agentId: context.agentId,
      sessionId: context.sessionId,
      createdAt: Date.now(),
    })
  }
  if (needsRemoteDelete && !hasDelete) {
    state.outbox.push(newOutboxEvent(recordId, 'delete', context.principalId))
  }
}

/**
 * Pending writes, metadata versions and sync conflicts of a record that is gone each carry a full
 * copy of it, and nothing would ever send or resolve them: the upload path skips records that no
 * longer exist, and a conflict needs its local record. They go with the record, so no copy of an
 * erased text stays in the state file or its backup. A delete event (ids only) stays: it erases a
 * copy the server may already hold. Kept while a record with that id remains in another partition.
 */
function dropPendingCopies(state: MemoryState, principalId: string, recordId: string): void {
  if (state.records.some(item => item.principalId === principalId && item.id === recordId)) return
  state.outbox = state.outbox.filter(
    event => event.operation === 'delete' || event.recordId !== recordId || event.principalId !== principalId
  )
  for (const sync of state.synchronization ?? []) {
    if (sync.identity?.expectedPrincipalId !== principalId || !Array.isArray(sync.metadataConflicts)) continue
    const conflicts = sync.metadataConflicts.filter(conflict => conflict.recordId !== recordId)
    if (conflicts.length === sync.metadataConflicts.length) continue
    sync.metadataConflicts = conflicts
    sync.updatedAt = Date.now()
  }
}

function sameRejectedCapture(item: RejectedCapture, record: MemoryRecord): boolean {
  return (
    item.principalId === record.principalId &&
    item.dataset === record.dataset &&
    item.contentHash === record.contentHash
  )
}

/** Automatic capture never suggests a dismissed text again; explicit writes are not affected. */
function isRejectedCapture(state: MemoryState, record: MemoryRecord): boolean {
  return (state.rejectedCaptures ?? []).some(item => sameRejectedCapture(item, record))
}

function observationCount(record: MemoryRecord): number {
  const count = Number(record.provenance?.observation_count ?? 1)
  return Number.isFinite(count) && count >= 1 ? Math.floor(count) : 1
}

function sameEvidence(left: MemoryEvidenceSource, right: MemoryEvidenceSource): boolean {
  return (
    left.kind === right.kind &&
    left.id === right.id &&
    left.role === right.role &&
    left.conversationId === right.conversationId
  )
}

/** Whether a message of this conversation is among the record's chat evidence. */
function observedInConversation(record: MemoryRecord, conversationId: string | undefined): boolean {
  return (
    !!conversationId &&
    (memoryMetadataOf(record)?.evidence.sources.some(
      source => source.kind === 'chat' && source.conversationId === conversationId
    ) ??
      false)
  )
}

/**
 * The stored record a new chat excerpt repeats, from any message: same account and text, not
 * expired. An unreviewed excerpt only matches an excerpt of the same author in the same dataset, so a
 * user statement never folds into an assistant suggestion or the reverse; an active memory covers
 * any repeat, also one the user accepted for all projects.
 */
function findCaptureDuplicate(state: MemoryState, record: MemoryRecord, now: number): MemoryRecord | undefined {
  const userDataset = datasetFor('user', { userId: record.principalId })
  const matches = state.records.filter(
    item =>
      item.principalId === record.principalId &&
      item.contentHash === record.contentHash &&
      !isTombstoned(state, item) &&
      ((item.status === 'active' &&
        !item.expiresAt &&
        (item.dataset === record.dataset || item.dataset === userDataset)) ||
        (item.status === 'candidate' &&
          (!item.expiresAt || item.expiresAt > now) &&
          item.dataset === record.dataset &&
          item.source === record.source &&
          item.provenance?.capture_policy === CHAT_CAPTURE_POLICY))
  )
  return (
    matches.find(item => item.status === 'active' && item.dataset === record.dataset) ??
    matches.find(item => item.status === 'active') ??
    matches.sort((left, right) => left.createdAt - right.createdAt)[0]
  )
}

/** Records the synchronization layer may hold keep their exact payload; only local ones absorb. */
function canAbsorbObservation(state: MemoryState, record: MemoryRecord): boolean {
  return (
    record.visibility === 'private' &&
    record.sensitivity === 'normal' &&
    !record.synced &&
    !record.serverId &&
    !record.serverVersionId &&
    !state.outbox.some(event => event.principalId === record.principalId && event.recordId === record.id)
  )
}

/**
 * A user restatement captured under the user-stated policy hands its stamp to the older unreviewed
 * user excerpt it folds into (stored before the stamp existed), so the restated text is recalled
 * as the user's own statement again instead of being lost with the folded copy. Reuse scope and
 * every other check of `isUserStatedMemory` stay with the target.
 */
function adoptsUserStatedStamp(target: MemoryRecord, observation: MemoryRecord): boolean {
  return (
    observation.provenance?.reuse_policy === USER_STATED_REUSE_POLICY &&
    target.provenance?.reuse_policy !== USER_STATED_REUSE_POLICY &&
    observation.source === 'user' &&
    target.source === 'user' &&
    observation.writeIntent === 'automatic' &&
    target.writeIntent === 'automatic' &&
    target.status === 'candidate' &&
    observation.provenance?.capture_policy === CHAT_CAPTURE_POLICY &&
    target.provenance?.capture_policy === CHAT_CAPTURE_POLICY &&
    target.dataset === observation.dataset
  )
}

/**
 * Adds observations of the same text: evidence and count grow, text and authority stay. The time
 * of the latest observation is kept (`last_observed_at`), so a restated rule counts as new again.
 */
function absorbObservation(target: MemoryRecord, observation: MemoryRecord, count: number): void {
  const metadata = memoryMetadataOf(target)
  if (metadata) {
    const sources = [...metadata.evidence.sources]
    for (const source of memoryMetadataOf(observation)?.evidence.sources ?? [])
      if (!sources.some(previous => sameEvidence(previous, source))) sources.push(source)
    // Bounded like all metadata: the first observation and the newest ones remain.
    metadata.evidence.sources =
      sources.length > MAX_EVIDENCE_SOURCES ? [sources[0]!, ...sources.slice(1 - MAX_EVIDENCE_SOURCES)] : sources
    target.meta = { ...(target.meta ?? {}), memory_metadata: metadata }
  }
  target.provenance = {
    ...(target.provenance ?? {}),
    ...(adoptsUserStatedStamp(target, observation) ? { reuse_policy: USER_STATED_REUSE_POLICY } : {}),
    observation_count: observationCount(target) + count,
    last_observed_at: Math.max(lastObservedAt(target), lastObservedAt(observation)),
  }
  target.updatedAt = Math.max(target.updatedAt, observation.updatedAt)
}

/** An automatic excerpt captured from this chat message. */
function isExcerptOfMessage(
  record: MemoryRecord,
  principalId: string,
  conversationId: string,
  messageId: string
): boolean {
  return (
    record.principalId === principalId &&
    record.provenance?.capture_policy === CHAT_CAPTURE_POLICY &&
    record.provenance?.source_ref === messageId &&
    record.provenance?.conversation_id === conversationId
  )
}

/**
 * Counts one message's automatic excerpts by author against MESSAGE_EXCERPT_CAP, commentary rounds
 * (`progress`) against their share. `admits` tells whether one more excerpt fits.
 */
function messageExcerptTally(excerpts: readonly MemoryRecord[]) {
  const author = (record: MemoryRecord): 'user' | 'assistant' => (record.source === 'user' ? 'user' : 'assistant')
  const progress = (record: MemoryRecord) => record.provenance?.capture_phase === 'progress'
  const all = { user: 0, assistant: 0 }
  const commentary = { user: 0, assistant: 0 }
  const add = (record: MemoryRecord) => {
    all[author(record)]++
    if (progress(record)) commentary[author(record)]++
  }
  for (const record of excerpts) add(record)
  return {
    add,
    admits: (record: MemoryRecord) =>
      all[author(record)] < MESSAGE_EXCERPT_CAP[author(record)] &&
      (!progress(record) || commentary[author(record)] < progressExcerptCap(author(record))),
  }
}

/** One more observation of a stored excerpt or memory; the same message again changes nothing. */
function recordCaptureObservation(state: MemoryState, existing: MemoryRecord, record: MemoryRecord): void {
  const incoming = memoryMetadataOf(record)?.evidence.sources ?? []
  const observed = memoryMetadataOf(existing)?.evidence.sources ?? []
  if (!incoming.length || incoming.every(source => observed.some(previous => sameEvidence(previous, source)))) return
  if (existing.dataset !== record.dataset || !canAbsorbObservation(state, existing)) return
  absorbObservation(existing, record, 1)
  // Observed again, an unreviewed assistant excerpt stays up for review a little longer.
  if (existing.status === 'candidate' && existing.expiresAt && record.expiresAt)
    existing.expiresAt = Math.max(existing.expiresAt, record.expiresAt)
}

/** The server may hold this record: synchronized, known there, or a syncable write in flight. */
function mayExistRemotely(state: MemoryState, record: MemoryRecord): boolean {
  return (
    !!record.synced ||
    !!record.serverId ||
    !!record.serverVersionId ||
    record.visibility !== 'private' ||
    state.outbox.some(
      event => event.principalId === record.principalId && event.recordId === record.id && event.operation !== 'delete'
    )
  )
}

/** Erasure marker and delete event for the record's id, like forget, while its text stays local. */
function queueRemoteErasure(state: MemoryState, record: MemoryRecord): void {
  if (!isTombstoned(state, record))
    state.tombstones.push({
      principalId: record.principalId,
      recordId: record.id,
      serverId: record.serverId,
      scope: record.scope,
      projectId: record.projectId,
      agentId: record.agentId,
      sessionId: record.sessionId,
      createdAt: Date.now(),
    })
  if (
    !state.outbox.some(
      event => event.operation === 'delete' && event.recordId === record.id && event.principalId === record.principalId
    )
  )
    state.outbox.push(newOutboxEvent(record.id, 'delete', record.principalId))
}

/** Continues a record whose server identity is erased under a fresh, device-local identity. */
function replaceWithDetachedCopy(state: MemoryState, record: MemoryRecord): MemoryRecord {
  const copy: MemoryRecord = {
    ...structuredClone(record),
    id: uid(),
    serverId: undefined,
    serverExternalId: undefined,
    serverVersionId: undefined,
    expectedPreviousServerVersionId: undefined,
    requiresServerVersionRefresh: undefined,
    synced: false,
    syncError: undefined,
    visibility: 'private',
    provenance: { ...(record.provenance ?? {}), requested_visibility: 'private', detached_from: record.id },
  }
  state.records = state.records.filter(item => item !== record)
  // Writes queued under the erased identity are never sent; forgetting the copy (a new id) later
  // would not reach them.
  dropPendingCopies(state, record.principalId, record.id)
  state.records.push(copy)
  return copy
}

const MAX_LINEAGE_VERSIONS = 64

/**
 * The versions of one memory: records linked by a correction (`replaces`, `superseded_by`) or by a
 * device-local continuation (`detached_from`), in either direction and across branches. Bounded
 * and cycle-safe; an id that no longer exists still links the versions that name it.
 */
function correctionLineage(state: MemoryState, start: MemoryRecord): MemoryRecord[] {
  const links = (record: MemoryRecord) =>
    [record.provenance?.replaces, record.provenance?.superseded_by, record.provenance?.detached_from].filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    )
  const records = state.records.filter(record => record.principalId === start.principalId)
  const lineage = new Set<MemoryRecord>([start])
  const ids = new Set<string>([start.id, ...links(start)])
  let grown = true
  while (grown && lineage.size < MAX_LINEAGE_VERSIONS) {
    grown = false
    for (const record of records) {
      if (lineage.size >= MAX_LINEAGE_VERSIONS) break
      if (lineage.has(record) || (!ids.has(record.id) && !links(record).some(id => ids.has(id)))) continue
      lineage.add(record)
      ids.add(record.id)
      for (const id of links(record)) ids.add(id)
      grown = true
    }
  }
  return [...lineage]
}

/** The user's own supersession (retire, correction); restorable until superseded records expire. */
function supersedeByUser(
  state: MemoryState,
  record: MemoryRecord,
  now: number,
  patch: Record<string, unknown> = {},
  eraseRemote = true
): void {
  if (eraseRemote && mayExistRemotely(state, record)) queueRemoteErasure(state, record)
  record.status = 'superseded'
  record.updatedAt = Math.max(now, record.updatedAt + 1)
  record.provenance = { ...(record.provenance ?? {}), ...patch, retired_at: now, retired_by: 'user' }
}

/** Confirms one candidate inside the caller's state transaction. */
function promoteCandidate(state: MemoryState, record: MemoryRecord, principalId: string): void {
  const plan = recordWritePlan(record, true)
  if (record.featureKey) {
    for (const item of state.records) {
      if (
        item.id !== record.id &&
        item.principalId === principalId &&
        item.dataset === record.dataset &&
        item.featureKey === record.featureKey &&
        item.status === 'active'
      ) {
        item.status = 'superseded'
        item.updatedAt = Date.now()
        queueRemoteDelete(state, item)
      }
    }
  }
  record.status = 'active'
  const sensitive = plan.sensitivity === 'secret' || containsSensitiveMemoryData(memoryRecordDlpPayload(record))
  record.sensitivity = sensitive ? 'secret' : plan.sensitivity
  record.retention = sensitive ? 'session' : plan.retention
  record.visibility = sensitive || plan.localOnly ? 'private' : plan.visibility
  record.writeIntent = plan.writeIntent
  record.confidence = plan.confidence
  record.expiresAt = record.retention === 'session' ? Date.now() + 24 * 60 * 60_000 : undefined
  record.updatedAt = Date.now()
  record.provenance = { ...(record.provenance ?? {}), write_reason: plan.reason }
  record.provenance.storage_confirmed_at = Date.now()
  // An accepted chat excerpt is reused beyond its chat: project-wide, or in all projects once it
  // moved to the user scope. Unreviewed, it keeps its capture-time reuse.
  if (record.provenance.capture_policy === CHAT_CAPTURE_POLICY)
    record.provenance.reuse_scope = record.scope === 'user' ? 'user' : 'project'
  // Promotion confirms retention of the selected text; its original author
  // and evidence classification remain intact.
  state.outbox = state.outbox.filter(
    event => !(event.operation === 'upsert' && event.recordId === record.id && event.principalId === record.principalId)
  )
  if (!plan.localOnly && !sensitive) {
    state.outbox.push({
      ...newOutboxEvent(record.id, 'upsert', principalId),
      writeSnapshot: structuredClone(record),
    })
  }
}

/** Loaded states that received a one-time migration; the next state write persists it. */
const migratedStates = new WeakSet<MemoryState>()

/**
 * Applies the pending one-time migrations in place; returns whether any ran. A migration that fails
 * on an unexpected shape is skipped (and retried on a later load) instead of making memory unreadable.
 */
function applyMemoryMigrations(state: MemoryState, now: number): boolean {
  const applied = new Set(state.migrations ?? [])
  const migrations: Array<[string, () => void]> = [
    [MIGRATION_CAPTURE_CLEANUP, () => cleanUpCaptureBacklog(state, now)],
    [MIGRATION_ACCEPTED_REUSE, () => widenAcceptedChatReuse(state)],
  ]
  let changed = false
  for (const [id, migrate] of migrations) {
    if (applied.has(id)) continue
    try {
      migrate()
      applied.add(id)
      changed = true
    } catch {
      console.warn('[memory] one-time migration skipped:', id)
    }
  }
  if (changed) state.migrations = [...applied]
  return changed
}

/**
 * capture-cleanup-v1: exact copies of an unreviewed automatic chat excerpt (same account, dataset,
 * author and text) collapse into the oldest one with their evidence and observation count, and
 * unreviewed assistant excerpts get the review expiry. Only private, never synchronized candidates
 * without pending synchronization are touched, so dropped copies need no erasure marker or delete
 * event. Active, synchronized or sensitive records and every record's text stay unchanged.
 */
function cleanUpCaptureBacklog(state: MemoryState, now: number): void {
  const eligible = (record: MemoryRecord) =>
    record.status === 'candidate' &&
    record.provenance?.capture_policy === CHAT_CAPTURE_POLICY &&
    record.writeIntent === 'automatic' &&
    record.sensitivity === 'normal' &&
    canAbsorbObservation(state, record)
  const kept = new Map<string, MemoryRecord>()
  const replacedBy = new Map<string, string>()
  const copies = state.records
    .filter(eligible)
    .sort((left, right) => left.createdAt - right.createdAt || left.updatedAt - right.updatedAt)
  for (const record of copies) {
    const key = JSON.stringify([record.principalId, record.dataset, record.contentHash, record.source])
    const oldest = kept.get(key)
    if (!oldest) {
      kept.set(key, record)
      continue
    }
    absorbObservation(oldest, record, observationCount(record))
    replacedBy.set(record.id, oldest.id)
  }
  if (replacedBy.size) {
    state.records = state.records.filter(record => !replacedBy.has(record.id))
    for (const coverage of state.captureCoverage ?? [])
      for (const span of coverage.spans ?? []) {
        const target = span.recordId ? replacedBy.get(span.recordId) : undefined
        if (target) span.recordId = target
      }
    // Prepared context built from a dropped copy is regenerated from the kept record.
    for (const journal of Object.values(state.maintenance ?? {}))
      if (Array.isArray(journal?.artifacts))
        journal.artifacts = journal.artifacts.filter(
          artifact => !artifact.sources?.some(source => replacedBy.has(source.id))
        )
  }
  for (const record of state.records)
    if (eligible(record) && record.source === 'assistant' && !record.expiresAt)
      record.expiresAt = now + ASSISTANT_CANDIDATE_TTL_MS
}

/**
 * accepted-reuse-v1: chat excerpts the user accepted while acceptance kept them bound to their
 * chat become reusable project-wide. Standalone chats keep their excerpts where that is
 * detectable: the capture planner binds a user excerpt to its chat only there, and the app state
 * names standalone chat projects.
 */
function widenAcceptedChatReuse(state: MemoryState): void {
  let standalone: Set<string>
  try {
    standalone = new Set(
      (Array.isArray(appState?.projects) ? appState.projects : [])
        .filter(project => project.kind === 'standalone-chat')
        .flatMap(project => [project.id, project.cloud?.externalId].filter((id): id is string => !!id))
    )
  } catch {
    standalone = new Set()
  }
  for (const record of state.records) {
    if (
      record.status !== 'active' ||
      record.provenance?.capture_policy !== CHAT_CAPTURE_POLICY ||
      record.writeIntent !== 'confirmed' ||
      record.provenance.reuse_scope !== 'conversation' ||
      record.synced ||
      record.serverId ||
      record.serverVersionId ||
      record.source === 'user' ||
      (record.projectId && standalone.has(record.projectId))
    )
      continue
    record.provenance = { ...record.provenance, reuse_scope: 'project' }
  }
}

/** Metadata versions have their own immutable write identities, never replay a changed original write. */
function queueMetadataAnnotation(state: MemoryState, record: MemoryRecord): void {
  if (record.status !== 'active' || recordWritePlan(record).localOnly) return
  if (
    !record.serverVersionId &&
    !state.outbox.some(event => event.recordId === record.id && event.operation === 'upsert')
  )
    return
  state.outbox.push({
    ...newOutboxEvent(record.id, 'annotate', record.principalId),
    annotation: structuredClone(record),
  })
  record.synced = false
}

function sameSyncedWrite(left: MemoryRecord, right: MemoryRecord): boolean {
  const stableMeta = (record: MemoryRecord) => {
    const metadata = memoryMetadataOf(record)
    if (!metadata) return record.meta
    const { updatedAt: _updatedAt, ...classification } = metadata.classification
    return { ...record.meta, memory_metadata: { ...metadata, classification } }
  }
  const payload = (record: MemoryRecord) => ({
    importance: record.importance,
    confidence: record.confidence,
    source: record.source,
    visibility: record.visibility,
    retention: record.retention,
    sensitivity: record.sensitivity,
    writeIntent: record.writeIntent,
    type: record.type,
    tags: record.tags,
    meta: stableMeta(record),
    provenance: Object.fromEntries(
      Object.entries(record.provenance ?? {}).filter(
        ([key]) => key !== 'captured_at' && key !== 'observation_count' && key !== 'last_observed_at'
      )
    ),
  })
  return JSON.stringify(payload(left)) === JSON.stringify(payload(right))
}

function fuseMemories(local: MemoryRecord[], server: MemoryRecord[], query: string, limit: number): MemoryRecord[] {
  const byContent = new Map<string, MemoryRecord>()
  for (const record of [...local, ...server]) {
    // Local fallback hashes and canonical SQL SHA-256 hashes are not comparable.
    // Compare the actual normalized content instead of trusting transport hashes.
    const key = normalizeRecallContent(record.content)
    const existing = byContent.get(key)
    if (
      !existing ||
      record.confidence + record.importance > existing.confidence + existing.importance ||
      (record.confidence + record.importance === existing.confidence + existing.importance &&
        record.updatedAt >= existing.updatedAt)
    ) {
      byContent.set(key, record)
    }
  }
  const terms = queryTerms(query)
  const ranked = [...byContent.values()]
    .filter(record => matchesRecallQuery(record, query, terms))
    .map(record => ({ record, rank: memoryRank(record, terms) }))
    .sort(compareRankedMemories)
  const features = new Set<string>()
  return ranked
    .filter(({ record }) => {
      if (!record.featureKey) return true
      if (features.has(record.featureKey)) return false
      features.add(record.featureKey)
      return true
    })
    .slice(0, limit)
    .map(({ record }) => record)
}

function memoryRank(record: MemoryRecord, terms: string[]): number {
  const lexical = lexicalRecallScore(record, terms)
  const semantic = record.source === 'cognee_revalidated' ? (record.retrievalScore ?? 0.5) : 0
  // A candidate's importance is only score()'s length/keyword guess. It must neither let an older
  // statement outrank its later correction nor an unreviewed statement outrank a reviewed memory,
  // so it counts as zero: at equal relevance every reviewed record ranks first.
  const importance = record.status === 'candidate' ? 0 : record.importance
  return Math.max(lexical, semantic) * 0.6 + importance * 0.2 + record.confidence * 0.2
}

/** Interest only breaks an existing rank tie; it cannot outweigh relevance or importance. */
function compareRankedMemories(
  left: { record: MemoryRecord; rank: number },
  right: { record: MemoryRecord; rank: number }
): number {
  return (
    right.rank - left.rank ||
    // Between two unreviewed statements the newer one wins: the latest statement, as a restatement
    // folds into the first record (not updatedAt, which annotation also bumps).
    (left.record.status === 'candidate' && right.record.status === 'candidate'
      ? lastObservedAt(right.record) - lastObservedAt(left.record)
      : 0) ||
    (memoryMetadataOf(right.record)?.interest ?? 0) - (memoryMetadataOf(left.record)?.interest ?? 0) ||
    right.record.updatedAt - left.record.updatedAt
  )
}

function normalizeRecallContent(content: string): string {
  return content.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim()
}

const RECALL_STOP_WORDS = new Set([
  'aber',
  'als',
  'am',
  'an',
  'auch',
  'auf',
  'aus',
  'bei',
  'bitte',
  'das',
  'dass',
  'den',
  'der',
  'des',
  'die',
  'dies',
  'diese',
  'dieser',
  'dieses',
  'du',
  'ein',
  'eine',
  'einem',
  'einen',
  'einer',
  'es',
  'für',
  'hat',
  'ich',
  'im',
  'in',
  'ist',
  'kann',
  'kannst',
  'mit',
  'mir',
  'nach',
  'noch',
  'oder',
  'sich',
  'sie',
  'sind',
  'und',
  'uns',
  'vom',
  'von',
  'vor',
  'war',
  'was',
  'welche',
  'welcher',
  'wie',
  'wir',
  'zu',
  'zum',
  'zur',
  'and',
  'are',
  'for',
  'from',
  'how',
  'is',
  'it',
  'of',
  'on',
  'please',
  'the',
  'this',
  'to',
  'what',
  'with',
  'you',
])

function queryTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .normalize('NFKC')
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
        .toLocaleLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(term => term.length >= 2 && !RECALL_STOP_WORDS.has(term))
    ),
  ]
}

function lexicalRecallScore(record: MemoryRecord, terms: string[]): number {
  if (!terms.length) return 0
  const tokens = queryTerms(
    [record.content, record.featureKey ?? '', ...record.tags, memoryMetadataSearchText(record)].join(' ')
  )
  const matches = terms.filter(term =>
    tokens.some(token => token === term || (term.length >= 4 && token.startsWith(term)))
  )
  return matches.length / terms.length
}

function matchesRecallQuery(record: MemoryRecord, query: string, terms: string[]): boolean {
  return !query.trim() || lexicalRecallScore(record, terms) > 0 || record.source === 'cognee_revalidated'
}

function parseDate(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5))
}

function uid(): string {
  return globalThis.crypto?.randomUUID?.() ?? `m_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`
}

async function importMemoryKey(seed: string): Promise<CryptoKey> {
  if (!/^[a-f0-9]{64}$/i.test(seed)) throw new Error('Invalid OS memory encryption key.')
  const raw = new Uint8Array(seed.match(/.{2}/g)!.map(value => Number.parseInt(value, 16)))
  return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

async function encryptMemoryState(state: MemoryState, key: CryptoKey): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const additionalData = new TextEncoder().encode('luczor-memory-state-v3')
  const plaintext = new TextEncoder().encode(JSON.stringify(state))
  const ciphertext = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext)
  return JSON.stringify({
    version: 1,
    algorithm: 'AES-256-GCM',
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  })
}

async function decryptMemoryState(payload: string, key: CryptoKey): Promise<MemoryState> {
  const envelope = JSON.parse(payload) as {
    version?: number
    algorithm?: string
    iv?: string
    ciphertext?: string
  }
  if (
    envelope.version !== 1 ||
    envelope.algorithm !== 'AES-256-GCM' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new Error('Unsupported encrypted memory envelope.')
  }
  const additionalData = new TextEncoder().encode('luczor-memory-state-v3')
  const plaintext = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(envelope.iv), additionalData },
    key,
    base64ToBytes(envelope.ciphertext)
  )
  const state = JSON.parse(new TextDecoder().decode(plaintext)) as MemoryState
  if (state.version !== 2 || !Array.isArray(state.records) || !Array.isArray(state.outbox)) {
    throw new Error('Encrypted memory payload is invalid.')
  }
  return state
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return globalThis.btoa(binary)
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = globalThis.atob(value)
  return Uint8Array.from(binary, character => character.charCodeAt(0))
}

async function sha256(value: string): Promise<string> {
  try {
    const bytes = new TextEncoder().encode(value)
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
  } catch {
    return fallbackHash(value)
  }
}

function fallbackHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return Math.abs(hash >>> 0)
    .toString(16)
    .padStart(8, '0')
    .repeat(8)
}
