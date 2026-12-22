import { appLocalDataDir, join } from '@tauri-apps/api/path'
import { executionGate, type ExecutionTicket } from '@/services/executionGate'
import { getProjectWorkspace, resolveWorkspacePrincipalId } from '@/services/projectWorkspace'
import { researchPrepare, researchPreview, researchRelease } from '@/services/research/native'
import type { WorkflowArtifactScope } from '@/services/workflows/browser'
import { state } from '@/state/store'
import type { ToolContext } from './types'

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ChatBrowserScope = Readonly<{
  scope: WorkflowArtifactScope
  /** The exact ticket native code admits for this scope. */
  ticket: ExecutionTicket
  /** Present only for a folderless native grant. It authorizes no project files. */
  release?: () => Promise<unknown>
}>

/** Native grant codes describe the private directory, which neither the user nor the model can address. */
export function chatBrowserFailure(error: unknown): unknown {
  if (typeof error !== 'string' || !error.startsWith('research_')) return error
  console.warn('[browser] Privater Browserbereich des Chats nicht verfügbar:', error)
  return new Error('workflow_browser_storage_unavailable')
}

/**
 * Browsing needs a private, native-registered place for screenshots and downloads, not a project
 * folder. A chat with a ready folder keeps using it. Any other chat receives a grant for exactly
 * this run under the app's own data directory. Returns null when no chat owns the call.
 */
export async function openChatBrowserScope(
  ctx: ToolContext,
  ticket: ExecutionTicket
): Promise<ChatBrowserScope | null> {
  const chat = ticket.scope
  if (!chat?.conversationId || chat.projectId !== ctx.projectId) return null
  const assert = () => {
    executionGate.assert(ticket, true)
    ctx.signal?.throwIfAborted()
    if (!state.projects.some(project => project.id === ctx.projectId && !project.archivedAt))
      throw new Error('Der Chat dieses Browserauftrags ist nicht mehr verfügbar.')
  }
  assert()
  const principalId = await resolveWorkspacePrincipalId()
  const workspace = await getProjectWorkspace(ctx.projectId, principalId).catch(() => null)
  assert()
  const hasRunId = !!chat.runId && RUN_ID.test(chat.runId)
  if (workspace?.status === 'ready' && workspace.updatedAt)
    return {
      ticket,
      scope: Object.freeze({
        principalId,
        projectId: ctx.projectId,
        expectedRootPath: workspace.rootPath,
        expectedWorkspaceUpdatedAt: workspace.updatedAt,
        // Browser screenshots and image_analyze share the chat run's artifact directory.
        runId: hasRunId ? chat.runId! : crypto.randomUUID(),
      }),
    }

  // Native grants are bound to one run. The browser panel acts for a chat without a run of its own.
  const owner = hasRunId
    ? ticket
    : executionGate.capture(ticket.signal, { ...chat, runId: crypto.randomUUID() }, ticket.mode)
  const runId = owner.scope!.runId!
  const input = {
    principalId,
    projectId: ctx.projectId,
    chatId: chat.conversationId,
    runId,
    target: 'central' as const,
    centralRoot: await join(await appLocalDataDir(), 'chat-browser'),
    slug: 'chat',
    title: 'Chat-Browser',
  }
  const release = () => researchRelease(runId, owner)
  try {
    const preview = await researchPreview(input, owner)
    assert()
    const binding = await researchPrepare({ ...input, expectedRootPath: preview.rootPath }, owner)
    assert()
    return { ticket: owner, scope: Object.freeze({ ...binding.workflowScope }), release }
  } catch (error) {
    await release().catch(() => {})
    throw chatBrowserFailure(error)
  }
}
