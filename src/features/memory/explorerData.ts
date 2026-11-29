import { getVerifiedAccountSnapshot } from '@/services/accountPrincipal'
import { luczorMemory, type MemoryRecord } from '@/services/memory/luczorMemory'
import { inspectRepositoryGraph } from '@/services/repositoryGraph'
import type { MemoryClassification } from '@/services/memory/memoryMetadata'

/** What the knowledge space needs back from a lifecycle action: the id to keep using. */
export type MemoryRecordRef = Pick<MemoryRecord, 'id' | 'provenance'>

/** Explicit boundary allows the UI lab to supply synthetic records without a device or account. */
export const memoryExplorerData = {
  account: getVerifiedAccountSnapshot as () => Promise<{ principalId: string } | null>,
  inventory: luczorMemory.inspectLocal.bind(luczorMemory),
  graph: inspectRepositoryGraph,
  recall: luczorMemory.recall.bind(luczorMemory),
  updateMetadata: (id: string, patch: MemoryClassification, expectedRevision: string) =>
    luczorMemory.updateMetadata(id, patch, expectedRevision),
  artifacts: async (principalId: string, projectId: string) =>
    (await luczorMemory.maintenanceSnapshot(principalId)).journal.artifacts
      .filter(artifact => !artifact.projectId || artifact.projectId === projectId)
      .slice(-80),
  // The user's own lifecycle actions. Restore and demote may continue under a new id (a record whose
  // server copy was erased becomes device-local), so callers keep the id of the returned record.
  // `forget` resolving `false` means nothing was erased (the record was already gone).
  forget: (id: string): Promise<boolean | void> => luczorMemory.forgetRecord(id),
  retire: (id: string): Promise<MemoryRecordRef> => luczorMemory.retireRecord(id),
  restore: (id: string): Promise<MemoryRecordRef> => luczorMemory.restoreRecord(id),
  /** `restore` that also names the versions of the correction chain that stepped back for it. */
  restoreDetailed: (id: string): Promise<{ record: MemoryRecordRef; superseded: string[] }> =>
    luczorMemory.restoreRecordDetailed(id),
  demote: (id: string): Promise<MemoryRecordRef> => luczorMemory.demoteRecord(id),
  correct: (id: string, content: string): Promise<MemoryRecordRef> => luczorMemory.correctRecord(id, content),
  accept: (id: string): Promise<MemoryRecordRef | null> => luczorMemory.acceptCandidate(id),
}
