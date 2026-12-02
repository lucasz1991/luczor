import { Store } from '@tauri-apps/plugin-store'
import {
  DEBUG_TRACE_ENABLED_KEY,
  debugScope,
  purgeLegacyTrace,
  queueDebugStoreWrite,
  readTrace,
  traceEnabled,
} from './debugTrace'
import { state } from '@/state/store'
import { getApiConfig, LuczorApi } from '@/services/api/luczorApi'
import { voiceRuntimeStatus, type VoiceRuntimeStatus } from '@/services/voice/localVoice'

const SETTINGS_STORE = 'luczor.settings.json'
const DEBUG_STORE = 'luczor.debug.json'
const DEBUG_EVENTS = 'events'
const DECLINED_REQUESTS = 'declined_report_requests'
const MAX_EVENTS = 300
const MAX_DECLINED_REQUESTS = 50
const POLL_INTERVAL_MS = 20_000
/** An administrator request nobody answered is void after this time. */
export const DIAGNOSTIC_REQUEST_TTL_MS = 24 * 60 * 60 * 1000
/** Dispatched once per newly received administrator request; detail: DiagnosticReportRequest. */
export const DIAGNOSTIC_REPORT_REQUESTED_EVENT = 'luczor:diagnostic-report-requested'
/** Dispatched whenever the pending list changes; detail: { pending: number }. */
export const DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT = 'luczor:diagnostic-report-requests-changed'
const REPORTABLE_EVENTS = new Set([
  'api_config_missing',
  'api_http_error',
  'api_network_error',
  'api_response_too_large',
  'assistant_request_failed',
  'auto_tts_failed',
  'client_event',
  'continuous_stt_failed',
  'debug_collector_failed',
  'debug_report_uploaded',
  'device_key_missing',
  'local_stt_failed',
  'local_tts_failed',
  'local_tts_playback_failed',
  'manual_tts_failed',
  'server_tts_playback_failed',
  'unhandledrejection',
  'voice_runtime_install_failed',
  'whisper_rs_fallback',
  'window.error',
])

export const DEBUG_COLLECTION_ENABLED_KEY = 'debug_collection_enabled'

let installed = false
let polling = false

type DebugLevel = 'info' | 'warn' | 'error'
type DebugScalar = string | number | boolean | null

export type DebugEvent = {
  at: string
  level: DebugLevel
  event: string
  detail?: DebugScalar | DebugScalar[] | { [key: string]: unknown }
}

export type DebugReportEvent = Pick<DebugEvent, 'level' | 'event'> & { count: number }

export type DebugReport = {
  version: 'luczor-debug-v2' | 'luczor-debug-v3'
  chat_trace?: Awaited<ReturnType<typeof readTrace>>
  created_at: string
  consent: { diagnostics_enabled: true }
  runtime: {
    tauri_webview: boolean
    platform: 'windows' | 'linux' | 'macos' | 'unknown'
    app_version: string | null
  }
  voice_runtime: {
    state: VoiceRuntimeStatus['state'] | 'unavailable'
    version: string | null
    stt_ready: boolean
    tts_ready: boolean
    error_present: boolean
  }
  app_state: {
    project_count: number
    message_count: number
    visible_message_count: number
    hidden_message_count: number
    messages_by_role: { user: number; assistant: number; tool: number }
  }
  debug_events: DebugReportEvent[]
}

export type DebugCollectionResult =
  'disabled' | 'unconfigured' | 'idle' | 'pending' | 'declined' | 'expired' | 'uploaded' | 'failed'

/** An administrator request waiting for the user's decision. Nothing is uploaded before approval. */
export type DiagnosticReportRequest = { id: string; requestedAt: string; expiresAt: string }

type PendingReportRequest = DiagnosticReportRequest & { owner: string }

const pendingRequests = new Map<string, PendingReportRequest>()
/** Session copy of the persisted decisions: request id -> end of its answer window (ms). */
const declinedRequests = new Map<string, number>()
/** The server re-sends a claimed request; its answer window starts when it was first seen. */
const firstSeenRequests = new Map<string, number>()
const uploadingRequests = new Set<string>()
let declinedLoaded = false

const SENSITIVE_KEY =
  /(?:api[_-]?key|authorization|bearer|client[_-]?id|content|device[_-]?key|email|filename|message|name|password|path|prompt|project|reason|request[_-]?id|secret|source|text|token|url|wake[_-]?word)/i

function redactString(value: string): string {
  return value
    .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^,\s}]+/gi, '[REDACTED]')
    .replace(/[A-Z]:\\[^\s]+/gi, '[LOCAL_PATH]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .slice(0, 240)
}

function sanitizeLocalDetail(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[OMITTED]'
  if (typeof value === 'string') return redactString(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeLocalDetail(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 30)
        .map(([key, item]) => [key, SENSITIVE_KEY.test(key) ? '[OMITTED]' : sanitizeLocalDetail(item, depth + 1)])
    )
  }
  return undefined
}

function normalizeEventName(value: unknown): string {
  if (typeof value !== 'string') return 'client_event'
  const normalized = value.trim().slice(0, 80)
  return /^[a-z0-9_.:-]+$/i.test(normalized) ? normalized : 'client_event'
}

function reportableEventName(value: unknown): string {
  const normalized = normalizeEventName(value)
  return REPORTABLE_EVENTS.has(normalized) ? normalized : 'client_event'
}

function normalizeLevel(value: unknown): DebugLevel {
  return value === 'info' || value === 'warn' || value === 'error' ? value : 'error'
}

function safeTechnicalVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().slice(0, 40)
  const numeric = normalized.startsWith('v') ? normalized.slice(1) : normalized
  const parts = numeric.split('.')
  const isSafe =
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every(part => part.length >= 1 && part.length <= 4 && [...part].every(char => char >= '0' && char <= '9'))
  return isSafe ? normalized : null
}

export async function loadDebugCollectionEnabled(): Promise<boolean> {
  const store = await Store.load(SETTINGS_STORE)
  return (await store.get<unknown>(DEBUG_COLLECTION_ENABLED_KEY)) === true
}

export async function getDebugCollectionEnabled(): Promise<boolean> {
  try {
    return await loadDebugCollectionEnabled()
  } catch {
    return false
  }
}

/**
 * Revoking consent also ends the chat trace, drops unanswered administrator requests and
 * deletes everything collected so far (the same path as "Diagnosedaten löschen").
 */
export async function setDebugCollectionEnabled(enabled: boolean): Promise<void> {
  const store = await Store.load(SETTINGS_STORE)
  await store.set(DEBUG_COLLECTION_ENABLED_KEY, enabled === true)
  // The chat trace never resumes on its own when diagnostics are enabled again.
  if (enabled !== true) await store.set(DEBUG_TRACE_ENABLED_KEY, false)
  await store.save()
  if (enabled === true) return
  dropPendingRequests()
  await clearDebugData()
}

export async function clearDebugData(): Promise<void> {
  // Queued behind pending trace writes, so none of them can bring cleared data back.
  await queueDebugStoreWrite(async () => {
    const store = await Store.load(DEBUG_STORE)
    await store.clear()
    await store.save()
  })
}

export async function recordDebugEvent(level: DebugLevel, event: string, detail?: unknown): Promise<void> {
  if (!(await getDebugCollectionEnabled())) return

  try {
    const safeDetail = sanitizeLocalDetail(detail)
    const next: DebugEvent = {
      at: new Date().toISOString(),
      level: normalizeLevel(level),
      event: normalizeEventName(event),
      ...(safeDetail === undefined ? {} : { detail: safeDetail as DebugEvent['detail'] }),
    }
    await queueDebugStoreWrite(async () => {
      // A concurrent opt-out must win over an event already being prepared.
      if (!(await getDebugCollectionEnabled())) return
      const store = await Store.load(DEBUG_STORE)
      const stored = (await store.get<DebugEvent[]>(DEBUG_EVENTS)) ?? []
      const events = Array.isArray(stored) ? stored : []
      await store.set(DEBUG_EVENTS, [...events, next].slice(-MAX_EVENTS))
      await store.save()
    })
  } catch {
    // Diagnostics must never interfere with the assistant.
  }
}

async function readReportEvents(): Promise<DebugReportEvent[]> {
  try {
    const store = await Store.load(DEBUG_STORE)
    const events = (await store.get<DebugEvent[]>(DEBUG_EVENTS)) ?? []
    if (!Array.isArray(events)) return []
    const counts = new Map<string, DebugReportEvent>()
    for (const storedEvent of events.slice(-MAX_EVENTS)) {
      const level = normalizeLevel(storedEvent?.level)
      const event = reportableEventName(storedEvent?.event)
      const key = `${level}:${event}`
      const current = counts.get(key)
      if (current) current.count += 1
      else counts.set(key, { level, event, count: 1 })
    }
    return [...counts.values()]
  } catch {
    return []
  }
}

function summarizeVoiceRuntime(status: VoiceRuntimeStatus | null): DebugReport['voice_runtime'] {
  if (!status) {
    return {
      state: 'unavailable',
      version: null,
      stt_ready: false,
      tts_ready: false,
      error_present: true,
    }
  }
  return {
    state: status.state,
    version: safeTechnicalVersion(status.version),
    stt_ready: status.stt_ready === true,
    tts_ready: status.tts_ready === true,
    error_present: typeof status.error === 'string' && status.error.length > 0,
  }
}

function summarizeAppState(): DebugReport['app_state'] {
  const roleCounts = { user: 0, assistant: 0, tool: 0 }
  let visible = 0
  let hidden = 0
  for (const message of state.messages) {
    if (message.visibility === 'hidden') hidden += 1
    else visible += 1
    roleCounts[message.role] += 1
  }
  return {
    project_count: state.projects.length,
    message_count: state.messages.length,
    visible_message_count: visible,
    hidden_message_count: hidden,
    messages_by_role: roleCounts,
  }
}

export async function buildDebugReport(): Promise<DebugReport> {
  if (!(await getDebugCollectionEnabled())) {
    throw new Error('Diagnostic collection is disabled.')
  }

  let voice: VoiceRuntimeStatus | null = null
  try {
    voice = await voiceRuntimeStatus()
  } catch {
    // Only report that the runtime was unavailable; never include native error text or local paths.
  }

  const chatTrace = await readTrace()
  const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent
  const platform = /Windows/i.test(userAgent)
    ? 'windows'
    : /Linux/i.test(userAgent)
      ? 'linux'
      : /Macintosh/i.test(userAgent)
        ? 'macos'
        : 'unknown'
  return {
    version: chatTrace ? 'luczor-debug-v3' : 'luczor-debug-v2',
    ...(chatTrace ? { chat_trace: chatTrace } : {}),
    created_at: new Date().toISOString(),
    consent: { diagnostics_enabled: true },
    runtime: {
      tauri_webview: typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window,
      platform,
      app_version: /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}-[a-z][a-z0-9]{0,15}\.[0-9]{1,4}$/.test(
        import.meta.env.VITE_APP_VERSION ?? ''
      )
        ? import.meta.env.VITE_APP_VERSION
        : safeTechnicalVersion(import.meta.env.VITE_APP_VERSION),
    },
    voice_runtime: summarizeVoiceRuntime(voice),
    app_state: summarizeAppState(),
    debug_events: await readReportEvents(),
  }
}

export function installDebugCapture(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  window.addEventListener('luczor:debug', event => {
    const detail = (event as CustomEvent).detail as { level?: DebugLevel; event?: string; detail?: unknown }
    void recordDebugEvent(detail?.level ?? 'error', detail?.event ?? 'client_event', detail?.detail)
  })
  window.addEventListener('error', event => {
    void recordDebugEvent('error', 'window.error', {
      message: event.message,
      source: event.filename,
      line: event.lineno,
    })
  })
  window.addEventListener('unhandledrejection', event => {
    void recordDebugEvent('error', 'unhandledrejection', { reason: String(event.reason) })
  })
}

function emitRequestsChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent(DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT, { detail: { pending: pendingRequests.size } })
  )
}

function publicRequest({ id, requestedAt, expiresAt }: PendingReportRequest): DiagnosticReportRequest {
  return { id, requestedAt, expiresAt }
}

/** Unanswered administrator requests of this session, oldest first. */
export function pendingDiagnosticReportRequests(): DiagnosticReportRequest[] {
  const now = Date.now()
  return [...pendingRequests.values()]
    .filter(request => Date.parse(request.expiresAt) > now)
    .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
    .map(publicRequest)
}

function dropPendingRequests(): void {
  if (!pendingRequests.size) return
  pendingRequests.clear()
  emitRequestsChanged()
}

/** Expired requests and requests received for another account are dropped, never uploaded. */
function prunePendingRequests(owner?: string): void {
  const now = Date.now()
  let changed = false
  for (const [id, request] of pendingRequests) {
    if (Date.parse(request.expiresAt) > now && (owner === undefined || request.owner === owner)) continue
    pendingRequests.delete(id)
    changed = true
  }
  if (changed) emitRequestsChanged()
}

async function loadDeclinedRequests(): Promise<void> {
  if (declinedLoaded) return
  try {
    const stored = await (await Store.load(DEBUG_STORE)).get<unknown>(DECLINED_REQUESTS)
    for (const entry of Array.isArray(stored) ? stored : []) {
      const { id, expiresAt } = (entry ?? {}) as { id?: unknown; expiresAt?: unknown }
      if (typeof id === 'string' && typeof expiresAt === 'number') declinedRequests.set(id, expiresAt)
    }
    declinedLoaded = true
  } catch {
    // Without the ledger a declined request may be offered again; it is still never sent unasked.
  }
}

/** Persisted so a restart does not ask again within the request's answer window. */
async function rememberDeclinedRequest(id: string, expiresAt: number): Promise<void> {
  const now = Date.now()
  declinedRequests.set(id, expiresAt)
  for (const [key, until] of declinedRequests) if (until <= now) declinedRequests.delete(key)
  try {
    await queueDebugStoreWrite(async () => {
      if (!(await getDebugCollectionEnabled())) return
      const store = await Store.load(DEBUG_STORE)
      const entries = [...declinedRequests].slice(-MAX_DECLINED_REQUESTS)
      await store.set(
        DECLINED_REQUESTS,
        entries.map(([key, until]) => ({ id: key, expiresAt: until }))
      )
      await store.save()
    })
  } catch {
    // The decision still applies for this session.
  }
}

async function registerReportRequest(
  request: { id: string; requested_at?: string | null },
  owner: string
): Promise<DebugCollectionResult> {
  const now = Date.now()
  await loadDeclinedRequests()
  if ((declinedRequests.get(request.id) ?? 0) > now) return 'declined'
  if (pendingRequests.has(request.id)) return 'pending'
  const seen = firstSeenRequests.get(request.id) ?? now
  firstSeenRequests.set(request.id, seen)
  const requested = Date.parse(request.requested_at ?? '')
  // A server timestamp from the future must not extend the answer window.
  const requestedAtMs = Number.isFinite(requested) ? Math.min(requested, seen) : seen
  const expiresAtMs = requestedAtMs + DIAGNOSTIC_REQUEST_TTL_MS
  if (expiresAtMs <= now) return 'expired'
  const entry: PendingReportRequest = {
    id: request.id,
    requestedAt: new Date(requestedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    owner,
  }
  pendingRequests.set(request.id, entry)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(DIAGNOSTIC_REPORT_REQUESTED_EVENT, { detail: publicRequest(entry) }))
  }
  // The app-wide notice banner offers Senden / Ablehnen; settings list the request as well.
  emitRequestsChanged()
  return 'pending'
}

/**
 * Polls for administrator requests and records them as pending. Uploading needs an explicit
 * approveDiagnosticReportRequest() per request; this function never uploads.
 */
export async function collectRequestedDebugReport(): Promise<DebugCollectionResult> {
  if (!(await getDebugCollectionEnabled())) {
    dropPendingRequests()
    return 'disabled'
  }

  try {
    const cfg = await getApiConfig()
    if (!cfg.deviceKey) return 'unconfigured'
    const owner = await debugScope()
    prunePendingRequests(owner)
    const response = await LuczorApi.pollDebugRequest(cfg)
    const request = response.data
    // A claimed request is hidden by the server for a while; it stays pending here meanwhile.
    if (typeof request?.id !== 'string' || !request.id || request.id.length > 200) {
      return pendingRequests.size ? 'pending' : 'idle'
    }

    if (!(await getDebugCollectionEnabled())) {
      dropPendingRequests()
      return 'disabled'
    }
    if ((await debugScope()) !== owner) return 'disabled'
    return await registerReportRequest(request, owner)
  } catch (error) {
    await recordDebugEvent('warn', 'debug_collector_failed', { message: String(error) })
    return 'failed'
  }
}

/** Builds and uploads the report for one pending request after the user confirmed it. */
export async function approveDiagnosticReportRequest(id: string): Promise<DebugCollectionResult> {
  const request = pendingRequests.get(id)
  if (!request) return 'idle'
  if (Date.parse(request.expiresAt) <= Date.now()) {
    prunePendingRequests()
    return 'expired'
  }
  if (uploadingRequests.has(id)) return 'pending'
  uploadingRequests.add(id)
  try {
    if (!(await getDebugCollectionEnabled())) {
      dropPendingRequests()
      return 'disabled'
    }
    const cfg = await getApiConfig()
    if (!cfg.deviceKey) return 'unconfigured'
    const owner = await debugScope()
    if (owner !== request.owner) {
      prunePendingRequests(owner)
      return 'disabled'
    }
    const report = await buildDebugReport()
    // Consent, account and the decision itself can change while the report is assembled.
    if (!(await getDebugCollectionEnabled())) return 'disabled'
    if ((await debugScope()) !== request.owner) return 'disabled'
    if (report.chat_trace && !(await traceEnabled())) return 'disabled'
    if (pendingRequests.get(id) !== request) return 'idle'
    if (Date.parse(request.expiresAt) <= Date.now()) {
      prunePendingRequests()
      return 'expired'
    }
    await LuczorApi.completeDebugRequest(id, report, cfg)
    pendingRequests.delete(id)
    emitRequestsChanged()
    await recordDebugEvent('info', 'debug_report_uploaded')
    return 'uploaded'
  } catch (error) {
    // The request stays pending, so the user can try again within its answer window.
    await recordDebugEvent('warn', 'debug_collector_failed', { message: String(error) })
    return 'failed'
  } finally {
    uploadingRequests.delete(id)
  }
}

/** Declines one pending request; nothing is uploaded for it and it is not offered again. */
export async function declineDiagnosticReportRequest(id: string): Promise<boolean> {
  const request = pendingRequests.get(id)
  if (!request) return false
  pendingRequests.delete(id)
  emitRequestsChanged()
  await rememberDeclinedRequest(id, Date.parse(request.expiresAt))
  return true
}

/**
 * Starts a local timer only. Every collection attempt independently verifies
 * explicit consent before reading API configuration or contacting the server.
 */
export async function startDebugCollector(): Promise<void> {
  if (polling) return
  polling = true
  installDebugCapture()
  // Chat traces written before the current schema may contain memory text.
  await purgeLegacyTrace()
  await collectRequestedDebugReport()
  if (typeof window !== 'undefined') {
    window.setInterval(() => void collectRequestedDebugReport(), POLL_INTERVAL_MS)
  }
}
