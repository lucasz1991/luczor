import { isTauri } from '@tauri-apps/api/core'
import { mutations, state } from '@/state/store'
import type { Project } from '@/state/types'
import { canAccessCloudProject } from './cloudProjectAccess'
import { holdProjectSyncForDeletion } from './api/projectSyncQueue'
import { projectMirrorRunning } from './coordination/mirror'
import { invalidateExecutionScope } from './executionGate'
import { saveAppStateStrict } from './persistence'
import { clearPlan, planState } from './plan'
import { unbindRepository } from './repositoryGraph'
import {
  deleteProjectDirectory,
  getProjectWorkspace,
  resolveWorkspacePrincipalId,
  unbindProjectWorkspace,
  type ProjectWorkspaceBinding,
} from './projectWorkspace'

export type ProjectDeletionTarget = {
  project: Project
  principalId: string | null
  workspace: ProjectWorkspaceBinding | null
}

function assertAvailable(project: Project) {
  if (
    !state.projects.includes(project) ||
    project.kind === 'standalone-chat' ||
    project.archivedAt ||
    !canAccessCloudProject(project)
  )
    throw new Error('Das Projekt ist nicht mehr verfügbar.')
}

/** Capture the selected row independently of the active chat or workspace. */
export async function prepareProjectDeletion(project: Project): Promise<ProjectDeletionTarget> {
  assertAvailable(project)
  if (!isTauri()) return { project, principalId: null, workspace: null }
  const principalId = await resolveWorkspacePrincipalId()
  const workspace = await getProjectWorkspace(project.id, principalId)
  assertAvailable(project)
  if (
    (project.cloud && project.cloud.principalId !== principalId) ||
    (workspace && (workspace.projectId !== project.id || workspace.principalId !== principalId))
  )
    throw new Error('Die Projektzuordnung hat sich geändert. Bitte öffne den Dialog erneut.')
  return { project, principalId, workspace }
}

/** Persist the removal before touching files. Roll back only this project if the native operation fails. */
export async function deleteLocalProject(
  target: ProjectDeletionTarget,
  deleteDirectory: boolean,
  assertIdle: () => void
): Promise<{ indexCleanupFailed: boolean }> {
  const { project, principalId, workspace } = target
  const id = project.id
  const release = holdProjectSyncForDeletion(id)
  let accountChanged = false
  const onAccountChange = () => {
    accountChanged = true
  }
  const accountError = 'Das Konto hat gewechselt. Bitte öffne den Dialog erneut.'
  if (typeof window !== 'undefined') window.addEventListener('luczor:api-identity-changing', onAccountChange)
  try {
    assertAvailable(project)
    if (isTauri() && (!principalId || (await resolveWorkspacePrincipalId()) !== principalId))
      throw new Error(accountError)
    if (deleteDirectory) {
      if (!workspace || workspace.projectId !== id || workspace.principalId !== principalId)
        throw new Error('Kein bestätigtes Projektverzeichnis vorhanden.')
      await deleteProjectDirectory(workspace, 'validate')
    }
    if (accountChanged) throw new Error(accountError)
    assertAvailable(project)
    assertIdle()
    if (projectMirrorRunning(id))
      throw new Error('Der Ordnerabgleich läuft noch. Bitte versuche es nach Abschluss erneut.')

    const others = state.projects.filter(item => item.id !== id && !item.archivedAt && canAccessCloudProject(item))
    const fallback = others.find(item => item.id === state.global.ui?.lastProjectId) ?? others[0]
    const restore = mutations.deleteProject(id, fallback?.id)
    if (!principalId) return { indexCleanupFailed: false }

    try {
      await saveAppStateStrict(state)
      if (accountChanged) throw new Error(accountError)
      invalidateExecutionScope({ projectId: id }, 'execution_workspace_changed')
      if (deleteDirectory && workspace) await deleteProjectDirectory(workspace, 'delete')
      else if (workspace) await unbindProjectWorkspace(id, principalId)
    } catch (error) {
      restore()
      try {
        await saveAppStateStrict(state)
      } catch {
        throw new Error('Das Projekt ist wieder sichtbar. Der lokale Stand konnte nicht gespeichert werden.')
      }
      throw error
    }

    if (planState.activePrincipalId === principalId) clearPlan(id, principalId)
    // An index cleanup failure cannot be undone by restoring chats after files were deleted.
    const indexCleanupFailed = await unbindRepository(principalId, id, true).then(
      () => false,
      () => true
    )
    return { indexCleanupFailed }
  } finally {
    if (typeof window !== 'undefined') window.removeEventListener('luczor:api-identity-changing', onAccountChange)
    release()
  }
}
