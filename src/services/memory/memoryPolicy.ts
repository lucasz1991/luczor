import type { MemoryRecord } from './luczorMemory'
import { memoryMetadataOf } from './memoryMetadata'

export type MemoryReuse = 'conversation' | 'project' | 'user'
/** Reuse never changes storage consent, source authority or truth classification. */
export function memoryReuse(record: MemoryRecord): MemoryReuse {
  const explicit = record.provenance?.reuse_scope
  if (explicit === 'conversation' || explicit === 'project' || explicit === 'user') return explicit
  if (record.status === 'candidate') return 'conversation'
  return record.scope === 'user' ? 'user' : 'project'
}

export function canReuseMemory(
  record: MemoryRecord,
  context: { conversationId?: string; allowProjectHints?: boolean }
): boolean {
  if (
    record.status === 'superseded' ||
    record.sensitivity !== 'normal' ||
    (record.expiresAt && record.expiresAt <= Date.now())
  )
    return false
  const sameConversation =
    !!context.conversationId &&
    memoryMetadataOf(record)?.evidence.sources.some(
      source => source.kind === 'chat' && source.conversationId === context.conversationId
    )
  if (memoryReuse(record) === 'conversation') return sameConversation === true
  if (record.status === 'active') return true
  return (
    record.status === 'candidate' &&
    record.source === 'user' &&
    context.allowProjectHints === true &&
    memoryReuse(record) === 'project'
  )
}

/**
 * When the text was last stated or observed. A repeat from another message folds into the stored
 * record (`provenance.last_observed_at`) instead of becoming a new one, so the record's creation
 * time is only its first statement.
 */
export function lastObservedAt(record: Pick<MemoryRecord, 'createdAt' | 'provenance'>): number {
  const observed = Number(record.provenance?.last_observed_at)
  return Number.isFinite(observed) ? Math.max(record.createdAt, observed) : record.createdAt
}

/**
 * Prompt content for the user's own statement that is still a candidate. Fragments reach the model
 * without provenance, so the text itself says that it is unconfirmed and when it was stated: two
 * statements can contradict each other, and only the date tells which one is newer. A restated
 * rule carries the date of its latest statement.
 */
export function statedMemoryContent(record: Pick<MemoryRecord, 'content' | 'createdAt' | 'provenance'>): string {
  return JSON.stringify({
    notice:
      'Vom Nutzer selbst in einem Chat dieses Projekts formulierte Vorgabe, noch nicht ausdrücklich bestätigt. Bei Widerspruch gilt die neuere Vorgabe.',
    statedAt: new Date(lastObservedAt(record)).toISOString().slice(0, 10),
    content: record.content,
  })
}

/**
 * Automatic excerpts one chat message may contribute, by author, across all of its capture calls
 * (commentary rounds, final answer, repeated captures). Commentary rounds (`progress`) take at most
 * half of it, so the final answer keeps room.
 */
export const MESSAGE_EXCERPT_CAP: Readonly<Record<'user' | 'assistant', number>> = { user: 6, assistant: 4 }
export function progressExcerptCap(author: 'user' | 'assistant'): number {
  return Math.floor((author === 'user' ? MESSAGE_EXCERPT_CAP.user : MESSAGE_EXCERPT_CAP.assistant) / 2)
}

export function memoryCanPrepareProjectContext(record: MemoryRecord): boolean {
  // A memory the user turned back into a suggestion feeds no prepared context until accepted again.
  const demotedByUser = record.status === 'candidate' && record.provenance?.demoted_by === 'user'
  return !demotedByUser && memoryReuse(record) !== 'conversation' && canReuseMemory(record, { allowProjectHints: true })
}

export type CaptureSpan = {
  start: number
  end: number
  status: 'stored' | 'deferred' | 'excluded'
  reason?: string
  recordId?: string
}
export type CaptureDescriptor = {
  expectedPrincipalId: string
  projectId: string
  conversationId: string
  messageId: string
  segmentId?: string
  sourceLength: number
  spans: CaptureSpan[]
}
export type CaptureCoverage = Omit<CaptureDescriptor, 'expectedPrincipalId'> & {
  principalId: string
  updatedAt: number
}
