<!-- App.vue -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { invoke, isTauri } from '@tauri-apps/api/core'
import type { AgentCheckpoint } from '@/services/agents/chatCheckpoint'
import { captureChatSubmission } from '@/services/chatSubmission'
import { fitRequestContext } from '@/services/inference/contextBudget'
import { loadPendingTaskCreates, replacePendingTaskCreates } from '@/services/agents/taskCreateRecoveryLedger'
import Settings from './components/Settings.vue'
import DeviceClusterPanel from './components/DeviceClusterPanel.vue'
import {
  isClaudeRouteMode,
  modelUsageSettings,
  saveModelUsageSettings,
  type ChatRouteMode,
  type ClaudeRouteMode,
} from '@/services/inference/modelUsageSettings'
import {
  claudeEffortForTier,
  claudeMainPolicy,
  resolveClaudeModel,
  supportedThinkingTier,
} from '@/services/inference/claudeMain'
import { runClaudeLedTurn, type ClaudeTurnHandoff } from '@/services/agents/claudeTurn'
import { setClaudePreferredModel } from '@/services/inference/claudeAccess'
import HandoffNotice from './components/ai/HandoffNotice.vue'
import SystemStatusPanel from './components/SystemStatusPanel.vue'
import MemoryExplorerPage from '@/features/memory/MemoryExplorerPage.vue'
import { hasLiveWork, liveWork, setModelPhase } from '@/services/memory/modelActivity'
import { useMemoryObservatoryHost } from '@/features/memory/observatory'
import ToastHost from './components/ai/ToastHost.vue'
import ContextInspector from './components/ContextInspector.vue'
import type { ContextSnapshot } from '@/services/contextInspector'
import { pushToast } from '@/services/toast'
import type { SystemStatusDisplayMode } from '@/features/system-status/model'
import AgentTeamResults from './components/ai/AgentTeamResults.vue'
import PlanPanel from './components/PlanPanel.vue'
import ChatProjectOverlay from './components/ChatProjectOverlay.vue'
import SidebarNav from './components/ai/SidebarNav.vue'
import WorkspaceHeaderActions from '@/components/ai/WorkspaceHeaderActions.vue'
import CreateProjectDialog from '@/components/projects/CreateProjectDialog.vue'
import DeleteProjectDialog from '@/components/projects/DeleteProjectDialog.vue'
import { deleteLocalProject, prepareProjectDeletion, type ProjectDeletionTarget } from '@/services/projectDeletion'
import { createChatSpace, isStandaloneChat } from '@/services/chatNavigation'
import CloudProjectsPanel from './components/projects/CloudProjectsPanel.vue'
import AutonomousGoalControl from './components/projects/AutonomousGoalControl.vue'
import { useAutonomousGoal } from '@/composables/useAutonomousGoal'
import type { GoalRunState, GoalStepResult } from '@/services/goals/autonomousGoal'
import { useCloudProjects } from '@/composables/useCloudProjects'
import { chatRuns, chatRunIsLive, reconcileRecoveredChatRuns, type ChatRunHandle } from '@/services/chatRunManager'
import { createChatEffectJournal } from '@/services/chatEffectJournal'
import { createGracefulQuit, listenForGracefulQuit } from '@/services/gracefulQuit'
import { createAgentStopController, type NativeAgentStopResult } from '@/services/agentStop'
import { runResourceCoordinator } from '@/services/runs/resourceCoordinator'
import { localResources } from '@/services/inference/resources'
import { agentTeams } from '@/services/agents/teamHub'
import { releaseAllWorkflowResources, recoverWorkflowResourcesAfterStop } from '@/services/workflows/runResources'
import { workflowExecutionLedger } from '@/services/workflows/executionLedger'
import { idleOptimizationEnabled } from '@/services/agents/idleOptimization'
import { drainCoordinationChannel } from '@/services/coordination/channel'
import { createWorkspaceRefresh } from '@/services/workspaceRefresh'
import {
  executionAbortReason,
  interruptionCode,
  interruptionMessage,
  unexpectedInferenceInterruption,
} from '@/services/inference/interruption'
import { canAccessCloudProject } from '@/services/cloudProjectAccess'
import AgentHub from './components/agents/AgentHub.vue'
import PlanningWorkspace from './components/planning/PlanningWorkspace.vue'
import WorkflowWorkspace from './components/workflows/WorkflowWorkspace.vue'
import WorkflowChatCards from './components/workflows/WorkflowChatCards.vue'
import { workflowReferences, type WorkflowChatReference } from '@/services/workflows/presentation'
import { useWorkflowWatchers } from '@/composables/useWorkflowWatchers'
import { planningHub } from '@/services/planning/hub'
import {
  createPlanPrincipalBinding,
  planningCommandObjective,
  planningDiscussionMessage,
} from '@/services/planningEntry'
import { agentHub, configureAgentHub } from '@/services/agents/hub'
import { teamPresetForRouteMode } from '@/services/agents/teamPolicy'
import {
  executionGate,
  invalidateExecution,
  invalidateExecutionScope,
  recoverExecutionAfterStop,
  updateExecutionControls,
  type ExecutionTicket,
} from '@/services/executionGate'
import ChatComposer from './components/ai/ChatComposer.vue'
import PromptBar from './components/ai/PromptBar.vue'
import StreamingText from './components/ai/StreamingText.vue'
import ChatTurnTimeline from './components/ai/ChatTurnTimeline.vue'
import ResearchRunCard from './components/ai/ResearchRunCard.vue'
import { parseResearchEntry } from '@/services/research/researchEntry'
import {
  researchRuns,
  startResearch,
  pauseResearch,
  resumeResearch,
  stopResearch,
  openResearch,
  recoverResearch,
  clearResearch,
} from '@/services/research/service'
import { setResearchRoot } from '@/services/research/settings'
import ChatWorkingIndicator from './components/ai/ChatWorkingIndicator.vue'
import ApprovalCard from './components/ai/ApprovalCard.vue'
import PayloadApproval from './components/ai/PayloadApproval.vue'
import { requestPayloadApproval } from '@/services/payloadApproval'
import { requestConfirmation } from '@/services/confirmation'
import { sanitizeInferenceMessagesForTarget, type ContextScopeKey } from '@/services/inference/contextBroker'
import { planContext, recordSubmittedContext } from '@/services/contextPlanner'
import { runCoordinator } from '@/services/runs/runCoordinator'
import { checkpointMessageRetention } from '@/services/runs/checkpointMessageRetention'
import type { ArchivedRun, RunArchiveScope } from '@/services/runs/runArchive'
import {
  canPersistData,
  inheritedMessageDataPolicy,
  strictestDataPolicy,
  unfinishedTurnDataPolicy,
  type SharedDataPolicy,
} from '@/services/runs/dataPolicy'
import { getVerifiedAccountSnapshot } from '@/services/accountPrincipal'
import ContextCards from './components/ai/ContextCards.vue'
import MemoryCandidateInbox from './components/memory/MemoryCandidateInbox.vue'
import MemoryUndoToast from './components/memory/MemoryUndoToast.vue'
import SystemNoticeBanner from './components/memory/SystemNoticeBanner.vue'
import { createMemoryCandidateInbox } from '@/features/memory/candidateInbox'
import SelectionActions from './components/ai/SelectionActions.vue'
import AiIcon from './components/ai/AiIcon.vue'
import MiniChatSurface from './components/mini/MiniChatSurface.vue'
import ToolCenterPanel from './components/tools/ToolCenterPanel.vue'
import ProjectSettingsModal from './components/ProjectSettingsModal.vue'
import BrowserPanel from './components/browser/BrowserPanel.vue'
import { browserPanel, revealCameraPanel } from '@/services/browserPanel'
import { desktopCaptureBlocker, desktopControlError, loadDesktopControl } from '@/services/desktopControl'
import { requestedImageSource } from '@/services/imageSource'
import { cameraStatusMessage } from '@/services/media/cameraPreview'
import { debugScope, recordTrace, traceEnabled } from '@/services/debugTrace'
import { useChatPlaygroundHost } from '@/composables/useChatPlaygroundHost'
import { openPlaygroundNative } from '@/services/chatPlaygroundNative'
import {
  cameraForChat,
  clearPlaygroundMedia,
  clearProjectPlaygrounds,
  getChatPlaygroundState,
} from '@/services/chatPlayground'
import { announceMediaIdentityChange, publishMediaStop } from '@/services/media/windowControls'
import { useMiniChatHost } from '@/composables/useMiniChatHost'
import AssistantResponseFooter from '@/components/ai/AssistantResponseFooter.vue'
import {
  isThinkingTier,
  type ThinkingTier,
  type ThinkingBudgetProgress,
  type ThinkingControlAction,
} from '@/services/inference/thinking'
import { captureThinking, thinkingSettings } from '@/services/inference/thinkingSettings'
import { controlLocalReasoning } from '@/services/inference/tauriLocalRuntime'
import { useBackgroundPreparation } from '@/composables/useBackgroundPreparation'
import { useLocalModelSwitch } from '@/composables/useLocalModelSwitch'
import LocalModelSwitchAlert from '@/components/ai/LocalModelSwitchAlert.vue'
import InstallStateNotice from '@/components/ai/InstallStateNotice.vue'
import AppUpdateNotice from '@/components/ai/AppUpdateNotice.vue'
import ResourceRecoveryDialog from '@/components/ai/ResourceRecoveryDialog.vue'
import { localInferenceCoordinator } from '@/services/inference/coordinator'
import { useIdleOptimization } from '@/composables/useIdleOptimization'
import { miniStatus } from '@/services/miniChat/presentation'
import {
  activityLabel,
  createChatActivity,
  finishChatActivity,
  updateChatActivity,
  type ChatActivity,
} from '@/services/chatActivity'
import { presentLocalToolResult } from '@/services/toolProgressPresentation'
import type { ConversationSettings, Message, Project } from '@/state/types'
import { createContextUsageObserver } from '@/services/memory/contextUsage'
import { type LuczorMode, type WireMessage } from './services/openrouter.service'
import {
  runAgent,
  buildSystemPreamble,
  shouldRequireToolCall,
  type RunAgentOptions,
  type RunAgentResult,
} from '@/services/agent'
import { evaluateChatRun, rateAssistantMessage } from '@/services/agents/chatEvaluation'
import { presentEnvelopeStream } from '@/services/envelope'
import { resolveApproval, hasPendingApproval } from '@/services/approvals'
import { Store } from '@tauri-apps/plugin-store'
import { VoiceEngine } from '@/services/voice/voiceEngine'
import { ensureVoiceRuntime, getVoiceConfig, handsFreeFromVoice, localStt } from '@/services/voice/localVoice'
import { useVoiceInputOwnership } from '@/composables/useVoiceInputOwnership'
import { loadAudioTriggers } from '@/services/voice/audioTriggers'
import {
  streamSpeak,
  stopSpeak,
  pauseSpeechPlayback,
  resumeSpeechPlayback,
  type SpeakOptions,
} from '@/services/voice/speak'
import { createConversationSession, type ConversationTurn } from '@/services/voice/conversationSession'
import { DIALOG_PROMPT, buildDialogPreamble, dialogHasOpenQuestion } from '@/services/voice/dialogContext'
import ConversationBar from '@/components/ai/ConversationBar.vue'
import { serverSpeechText } from '@/services/voice/messageSpeech'
import { createCommentarySpeechQueue } from '@/services/voice/commentarySpeech'
import { createProgressiveCommentary } from '@/services/voice/progressiveCommentary'
import { completedCommentary } from '@/services/chatCommentary'
import { readAlongState } from '@/services/voice/readAlong'
import ReadAloudText from '@/components/ai/ReadAloudText.vue'
import { loadLocalSpeechConsent } from '@/services/voice/speechConsent'
import { createVoiceInputSession, idleVoiceInput } from '@/services/voice/voiceInputSession'
import { luczorMemory, getMemoryPrefs } from '@/services/memory/luczorMemory'
import { commitPendingMemoryActions } from '@/services/memory/memoryUndo'
import { buildMemoryContextQuery, captureAutomaticChatMemory } from '@/services/memory/chatContext'
import { buildLocalPromptContextDetails, inferTaskType, type PromptContextDetails } from '@/services/contextController'
import { LuczorApi, getApiConfigSnapshot } from '@/services/api/luczorApi'
import {
  cancelProjectSync,
  commitProjectSync,
  enqueueProjectSync,
  flushProjectSyncQueue,
  type StagedProjectSync,
} from '@/services/api/projectSyncQueue'
import { refreshStatus } from '@/services/status'
import { appearance, appearanceAccentColor, toggleTheme } from '@/services/appearance'
import { miniProjectList, projectChatBinding } from '@/services/miniChat/projectChat'
import { recordDebugEvent } from '@/services/debug'
import { getSafeRecordValue } from '@/services/safeRecord'
import { buildRecentToolOutcomeContext, toolOutcomePreview } from '@/services/toolOutcomeContext'
import { getTool } from '@/services/tools/registry'
import { toolApprovalNotice } from '@/services/tools/approvalNotice'
import { bindPlanPrincipal, buildPlanContext, getPlan } from '@/services/plan'
import { type PromptFragment } from '@/services/prompt/promptContextAssembler'
import {
  bindProjectWorkspace,
  getProjectWorkspace,
  resolveWorkspacePrincipalId,
  selectProjectWorkspaceDirectory,
  unbindProjectWorkspace,
  type ProjectWorkspaceBinding,
} from '@/services/projectWorkspace'
import { ACTIVE_MODE_KEY, createAppRuntimeLifecycle } from '@/services/appRuntimeLifecycle'
import {
  bindRepository,
  getRepositoryExternalPolicy,
  indexRepository,
  repositoryGraphStatus,
  unbindRepository,
  type RepositoryExternalPolicy,
  type RepositoryGraphStatus,
} from '@/services/repositoryGraph'
import { FLASH_EXPERIMENT_SETTING_KEY } from '@/services/inference/hybridRouter'
import { isSilentLocalResponseFailure } from '@/services/inference/localResponseGuard'

import { hud, setStatus, setKillSwitch } from '@/state/hud'
import { state, mutations } from '@/state/store'
import { saveAppStateStrict, scheduleSave } from '@/services/persistence'
import { playSfx, stopSfx } from '@/services/sfx'
import { useAutoScroll } from '@/composables/useAutoScroll'
import { useChatComposer, type ComposerInputSource } from '@/composables/useChatComposer'
import {
  clampNumber,
  localConversationHistory,
  conversationHistoryForInference,
  DEFAULT_EXTERNAL_HISTORY_TOKENS,
  MAX_EXTERNAL_HISTORY_TOKENS,
  composeProviderSystemPrompt,
  formatChatTime,
  goalStatusLabel,
  messageRouteLabel,
  previewToolArguments,
  safeTrim,
} from '@/services/chatPresentation'

/* -------------------------------------------------
 * Local UI state
 * ------------------------------------------------- */
type SettingsStartTab = 'server' | 'notifications' | 'execution' | 'chat' | 'computer'
const showSettings = ref(false)
const showDeviceCluster = ref(false)
const settingsStartTab = ref<SettingsStartTab>('server')
const showSystemPanel = ref(false)
const systemStatusDisplayMode = ref<SystemStatusDisplayMode>('tabs')
const showAgentHub = ref(false)
const showCloudProjects = ref(false)
const showPlanning = ref(false)
const showWorkflows = ref(false)
const showToolCenter = ref(false)
const showProjectSettings = ref(false)
const projectSettingsTab = ref<'folder' | 'graph' | 'display'>('folder')
function openProjectSettings(tab: 'folder' | 'graph' | 'display' = 'folder') {
  projectSettingsTab.value = tab
  showProjectSettings.value = true
}
const appReady = ref(false)
const appInitialized = ref(false)
const appQuitting = ref(false)
let appUnmounted = false
const composerShell = ref<HTMLElement | null>(null)
const composerClearance = ref(142)
const appShellStyle = computed<Record<string, string>>(() => ({
  '--system-composer-clearance': `${composerClearance.value}px`,
}))
let composerResizeObserver: ResizeObserver | undefined
onMounted(() => {
  void listenForGracefulQuit(gracefulQuit).then(unlisten => {
    if (appUnmounted) unlisten()
    else stopQuitListener = unlisten
  })
  composerResizeObserver = new ResizeObserver(entries => {
    const height =
      entries[0]?.borderBoxSize?.[0]?.blockSize ?? composerShell.value?.getBoundingClientRect().height ?? 134
    composerClearance.value = Math.ceil(height) + 8
  })
  if (composerShell.value) composerResizeObserver.observe(composerShell.value)
})
onBeforeUnmount(() => composerResizeObserver?.disconnect())
const selectedWorkflowId = ref<number>()
const selectedWorkflowRunId = ref<string>()
const planningObjective = ref('')
const planningRevision = ref(0)
const stopPlanningUpdates = planningHub.subscribe(() => planningRevision.value++)
onBeforeUnmount(stopPlanningUpdates)
const planPrincipalBinding = createPlanPrincipalBinding(resolveWorkspacePrincipalId, bindPlanPrincipal)
const refreshPlanPrincipal = () => {
  void planPrincipalBinding.refresh()
}
window.addEventListener('luczor:api-identity-changing', planPrincipalBinding.invalidate)
window.addEventListener('luczor:api-identity-changed', refreshPlanPrincipal)
onBeforeUnmount(() => {
  appUnmounted = true
  stopQuitListener?.()
  window.removeEventListener('luczor:api-identity-changing', planPrincipalBinding.invalidate)
  window.removeEventListener('luczor:api-identity-changed', refreshPlanPrincipal)
  planPrincipalBinding.dispose()
})
const { input, autoGrow, setInput: writeComposerInput, consumeInputSource } = useChatComposer()
function setComposerInput(value: string, source: ComposerInputSource) {
  if (source === 'keyboard') voiceInputSession.manualInput()
  writeComposerInput(value, source)
}
const sending = computed(() => chatRuns.hasLive(activeConversationId.value))
const admittingConversations = shallowRef(new Set<string>())
let agentStopEpoch = 0
const sendAdmission = computed(() => admittingConversations.value.has(activeConversationId.value))
/* -------------------------------------------------
 * Per-chat controls: permission mode, model route and thinking tier live on the
 * conversation and are persisted with it, so chats keep their own settings and
 * run side by side. A turn captures them at admission; later UI changes never
 * alter an in-flight route or mode.
 * ------------------------------------------------- */
function conversationSettings(conversationId: string): ConversationSettings {
  return mutations.getConversation(conversationId)?.settings ?? {}
}
function writeConversationSettings(conversationId: string, patch: ConversationSettings) {
  if (mutations.updateConversationSettings(conversationId, patch)) scheduleSave(state)
}
/** Claude modes need both the server release and a verified access for this account. */
const claudeModesUsable = computed(() => claudeMainPolicy.value.allowed && modelUsageSettings.value.claude.enabled)
/** The mode a chat shows: its own choice while that kind of model is allowed, else local. */
function selectedRouteModeFor(conversationId: string): ChatRouteMode {
  const requested = conversationSettings(conversationId).routeMode ?? modelUsageSettings.value.chatRouteMode
  if (isClaudeRouteMode(requested)) return claudeModesUsable.value ? requested : 'local'
  return modelUsageSettings.value.externalEnabled ? requested : 'local'
}
/** Effective route of the next turn. After a hand-over a Claude chat stays local until switched back. */
function routeModeFor(conversationId: string): ChatRouteMode {
  const selected = selectedRouteModeFor(conversationId)
  return isClaudeRouteMode(selected) && conversationSettings(conversationId).localContinuation ? 'local' : selected
}
const chatRouteMode = computed<ChatRouteMode>({
  get: () => selectedRouteModeFor(activeConversationId.value),
  // Choosing a mode is a deliberate decision and ends a local continuation.
  set: value =>
    writeConversationSettings(activeConversationId.value, { routeMode: value, localContinuation: undefined }),
})
const localContinuation = computed(
  () =>
    isClaudeRouteMode(selectedRouteModeFor(activeConversationId.value)) &&
    conversationSettings(activeConversationId.value).localContinuation === true
)
function resumeClaude() {
  writeConversationSettings(activeConversationId.value, { localContinuation: undefined })
}
/** Claude model of a chat: its own choice, then the last composer choice, then the server default. */
function claudeModelFor(conversationId: string) {
  return resolveClaudeModel(conversationSettings(conversationId).claudeModel, modelUsageSettings.value.claude.lastModel)
}
const claudeModel = computed<string | undefined>({
  get: () => claudeModelFor(activeConversationId.value)?.id,
  set: value => {
    if (!value || !claudeMainPolicy.value.models.some(model => model.id === value)) return
    writeConversationSettings(activeConversationId.value, { claudeModel: value })
    const usage = modelUsageSettings.value
    // New chats start with the combination chosen last, like the model picker of the Claude apps.
    if (usage.claude.lastModel !== value)
      void saveModelUsageSettings({ ...usage, claude: { ...usage.claude, lastModel: value } }).catch(() => undefined)
    // Kept with the account on the server; the user's other devices start with the same model.
    void setClaudePreferredModel(value).catch(() => undefined)
  },
})
function localChatModelAvailable(): boolean {
  return (
    localInferenceCoordinator.status().mode === 'active' &&
    localInferenceCoordinator
      .modelAdmissions(undefined, 'chat')
      .some(
        model =>
          model.admissible &&
          (!modelUsageSettings.value.localModelId || model.modelReleaseId === modelUsageSettings.value.localModelId)
      )
  )
}
/** Label of the model that leads a non-Claude chat, shown in the composer. */
const composerModelInfo = computed(() => {
  if (routeModeFor(activeConversationId.value) === 'external') return 'Extern · Serverauswahl'
  const status = localInferenceCoordinator.status()
  const chosen = modelUsageSettings.value.localModelId
  const model =
    status.manifest?.models.find(item => item.id === chosen) ??
    status.manifest?.models.find(item => item.enabled) ??
    undefined
  return model?.displayName ?? 'Lokales Modell'
})
/** A repeated request that the local specialist answers instead of Claude; consumed by the next send. */
const pendingHandoffs = new Map<string, { reason: 'refusal' | 'manual'; category?: string }>()
/** The user request an assistant message answered: the closest visible user message before it. */
function requestBefore(message: Message): Message | undefined {
  const conversationId = message.conversationId ?? message.meta.conversationId
  if (!conversationId) return undefined
  const transcript = mutations.getConversationMessages(message.projectId, conversationId)
  const index = transcript.findIndex(item => item.id === message.id)
  for (let position = index - 1; position >= 0; position--) {
    const candidate = transcript.at(position)
    if (candidate?.role === 'user' && candidate.visibility === 'visible') return candidate
  }
  return undefined
}
/** Repeat a request on the local specialist. Nothing of that turn is sent to a provider. */
async function sendToLocalSpecialist(
  request: Message,
  handoff: { reason: 'refusal' | 'manual'; category?: string }
): Promise<void> {
  const conversationId = request.conversationId ?? request.meta.conversationId
  if (!conversationId || chatRuns.hasLive(conversationId) || admittingConversations.value.has(conversationId)) return
  pendingHandoffs.set(conversationId, handoff)
  writeConversationSettings(conversationId, { localContinuation: true })
  try {
    await send(false, undefined, { text: request.content, projectId: request.projectId, conversationId })
  } finally {
    pendingHandoffs.delete(conversationId)
  }
}
/** "Lokal bearbeiten" on an offered hand-over: the unanswered pair is replaced by the local turn. */
async function acceptHandoff(notice: Message): Promise<void> {
  const handoff = notice.meta.handoff
  const request =
    mutations.getProjectMessages(notice.projectId).find(item => item.id === handoff?.userMessageId) ??
    requestBefore(notice)
  if (!handoff || handoff.state !== 'offered' || !request) return
  mutations.patchMessage(notice.projectId, notice.id, { visibility: 'hidden' })
  mutations.patchMessage(request.projectId, request.id, { visibility: 'hidden' })
  await sendToLocalSpecialist(request, { reason: 'refusal', category: handoff.category })
}
function declineHandoff(notice: Message): void {
  if (notice.meta.handoff?.state !== 'offered') return
  mutations.patchMessage(notice.projectId, notice.id, {
    meta: { handoff: { ...notice.meta.handoff, state: 'declined' } },
  })
  scheduleSave(state)
}
/** Switch this chat to "Claude + lokal" and let the local specialist answer the open request. */
async function switchModeAndAcceptHandoff(notice: Message): Promise<void> {
  const conversationId = notice.conversationId ?? notice.meta.conversationId
  if (!conversationId) return
  writeConversationSettings(conversationId, { routeMode: 'claude_local' })
  await acceptHandoff(notice)
}
/** "Lokal neu beantworten" under a Claude answer: for a reply that declines without the provider signal. */
async function answerLocally(answer: Message): Promise<void> {
  const request = requestBefore(answer)
  if (request) await sendToLocalSpecialist(request, { reason: 'manual' })
}
/** The newest Claude answer of the open chat may be repeated locally; older turns stay untouched. */
function canAnswerLocally(message: Message): boolean {
  if (message.role !== 'assistant' || message.meta.inferenceTarget !== 'laravel_proxy' || message.meta.handoff)
    return false
  if (message.meta.isLoading || !isClaudeRouteMode(selectedRouteModeFor(activeConversationId.value))) return false
  return messages.value.at(-1)?.id === message.id
}
type RunThinkingBudget = {
  projectId: string
  messageId: string
  progress: ThinkingBudgetProgress
}
const thinkingBudgets = shallowRef<Record<string, RunThinkingBudget>>({})
const activeThinkingBudget = computed(() => {
  const messageId = activeTurn.value?.messageId
  return messageId ? (getSafeRecordValue(thinkingBudgets.value, messageId) ?? null) : null
})
type RunReference = Pick<ArchivedRun, 'scope' | 'messageId' | 'state' | 'dataPolicy' | 'gaps' | 'updatedAt'>
type ChatResume = { checkpoint: AgentCheckpoint; messageId: string; reference?: RunReference }
const continuations = shallowRef<Record<string, RunReference>>({})
// Views retain identifiers only; the coordinator owns full working context.
const goalWorkingContexts = new Map<string, RunReference>()
const resetChatRouting = () => {
  thinkingBudgets.value = {}
  continuations.value = {}
  goalWorkingContexts.clear()
  runCoordinator.clear()
}
window.addEventListener('luczor:api-identity-changing', resetChatRouting)
onBeforeUnmount(() => window.removeEventListener('luczor:api-identity-changing', resetChatRouting))
const sidebarCollapsed = ref(false)
const promptBar = ref<InstanceType<typeof PromptBar> | null>(null)
const chatActivities = computed<Record<string, ChatActivity>>(() =>
  Object.fromEntries(
    state.messages.filter(message => message.meta.activity).map(message => [message.id, message.meta.activity!])
  )
)
const activeTurn = computed(() => {
  const run = chatRuns.records.value.find(
    item => item.conversationId === activeConversationId.value && chatRunIsLive(item) && item.checkpoint?.messageId
  )
  return run?.checkpoint?.messageId
    ? { projectId: run.projectId, messageId: run.checkpoint.messageId, runId: run.runId }
    : null
})
const promptCommands = [
  {
    id: 'research',
    label: 'Recherche · /research deep',
    description: 'Quellen prüfen und einen Bericht im eigenen Ordner erstellen',
    icon: 'spark',
  },
  {
    id: 'research-folder',
    label: 'Rechercheordner wählen',
    description: 'Zentralen Ablageort für Recherchen ohne Projektordner ändern',
    icon: 'folder',
  },
  { id: 'summarize', label: '/zusammenfassen', description: 'Den bisherigen Chat zusammenfassen', icon: 'spark' },
  { id: 'plan', label: '/plan', description: 'Ziele, Fragen und Schritte gemeinsam im Chat besprechen', icon: 'check' },
  { id: 'context', label: '@projekt', description: 'Projektkontext ansehen', icon: 'folder' },
  { id: 'settings', label: '/modell', description: 'Modelleinstellungen öffnen', icon: 'settings' },
]
function handlePromptCommand(id: string) {
  if (id === 'research') {
    const topic = parseResearchEntry(input.value)?.topic ?? input.value.trim()
    setComposerInput(`/research deep ${topic}`, 'keyboard')
    void nextTick(() => promptBar.value?.focus())
    return
  }
  if (id === 'research-folder') {
    void researchAction(async () => {
      const principalId = await resolveWorkspacePrincipalId()
      const path = await selectProjectWorkspaceDirectory('Zentralen Rechercheordner auswählen')
      if (!path) return
      if ((await resolveWorkspacePrincipalId()) !== principalId)
        throw new Error('Konto während der Ordnerwahl geändert.')
      await setResearchRoot(principalId, path)
      pushToast('Rechercheordner für neue Läufe ohne Projektordner gespeichert.', 'success')
    })
    return
  }
  if (id === 'plan') {
    startPlanningChat()
    return
  }
  if (id === 'context') {
    showContext.value = true
    input.value = ''
    return
  }
  if (id === 'settings') {
    openSettings()
    input.value = ''
    return
  }
  setComposerInput('Fasse den bisherigen Chat und die nächsten Schritte zusammen.', 'keyboard')
}
function startPlanningChat() {
  const objective = planningCommandObjective(input.value) ?? input.value.trim()
  setComposerInput(planningDiscussionMessage(objective), 'keyboard')
  void nextTick(() => promptBar.value?.focus())
}
function openPlanning(objective?: string) {
  planningObjective.value = objective ?? ''
  showAgentHub.value = false
  showPlanning.value = true
  void voiceInputSession.stop()
}
function planFromChecklist() {
  const checklist = getPlan(activeProjectId.value)
  const steps = checklist.steps.filter(step => step.status !== 'done' && step.status !== 'skipped')
  openPlanning(
    [
      activeProject.value?.goal || `Arbeitsplan für ${activeProject.value?.name ?? activeProjectId.value}`,
      ...steps.map(step => `- ${step.title}`),
      checklist.note,
    ]
      .filter(Boolean)
      .join('\n')
  )
}
function editSelection(instruction: string, selection: string) {
  setComposerInput(`${instruction}:\n\n${selection}`, 'keyboard')
  void nextTick(() => promptBar.value?.focus())
}
function messageRunActive(message: Message) {
  return message.meta.activity ? message.meta.activity.status === 'running' : !!message.meta.isLoading
}
const activeChatMessage = computed(() => messages.value.find(messageRunActive) ?? null)
const activeChatLabel = computed(() => {
  const message = activeChatMessage.value
  if (!message?.meta.activity) return 'Luczor arbeitet'
  return activityLabel(message.meta.activity, pendingApprovals.value.length > 0)
})
const copiedMessageId = ref('')
let copiedTimer: ReturnType<typeof setTimeout> | undefined
async function copyMessageText(message: Message) {
  try {
    await navigator.clipboard.writeText(message.content)
    copiedMessageId.value = message.id
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => (copiedMessageId.value = ''), 1600)
  } catch {
    /* Clipboard access can be denied in the webview; the button simply stays. */
  }
}
function messageTools(message: Message) {
  const calls = getSafeRecordValue(state.pending?.toolCallsByProject ?? {}, message.projectId) ?? []
  const nextUser = messages.value.find(item => item.role === 'user' && item.ts > message.ts)
  return calls
    .filter(call =>
      message.meta.runId
        ? call.runId === message.meta.runId
        : call.conversationId === message.conversationId &&
          call.createdAt >= message.ts &&
          (!nextUser || call.createdAt < nextUser.ts)
    )
    .map(presentLocalToolResult)
}
function messageWorkflows(message: Message) {
  const calls = getSafeRecordValue(state.pending?.toolCallsByProject ?? {}, message.projectId) ?? []
  const nextUser = messages.value.find(item => item.role === 'user' && item.ts > message.ts)
  return workflowReferences(
    calls.filter(call =>
      message.meta.runId
        ? call.runId === message.meta.runId
        : call.conversationId === message.conversationId &&
          call.createdAt >= message.ts &&
          (!nextUser || call.createdAt < nextUser.ts)
    )
  )
}
function openWorkflows(reference?: WorkflowChatReference) {
  selectedWorkflowId.value = reference?.id
  selectedWorkflowRunId.value = reference?.runId
  showPlanning.value = false
  showAgentHub.value = false
  showWorkflows.value = true
}
function discussWorkflow(text: string) {
  setComposerInput(text, 'keyboard')
  void nextTick(() => promptBar.value?.focus())
}
function improveWorkflow(reference: WorkflowChatReference) {
  discussWorkflow(
    `Verbessere mit mir Workflow „${reference.name}“ (ID ${reference.id}). Lies zuerst die aktuelle Definition${reference.runId ? ` und den Lauf ${reference.runId}` : ' und relevante letzte Läufe'}. Begründe die Änderungen anhand meines Ziels und vorhandener Ergebnisse. Starte erst auf meinen Auftrag.`
  )
}
/**
 * Device default mode (persisted as before). New chats inherit it, capped at "Handeln";
 * scope-less work such as workflows and teams follows it live. Each chat pins its own
 * mode to its runs, so changing one chat never revokes another chat's execution.
 */
const defaultMode = ref<LuczorMode>('observe')
const allowUnrestricted = ref(false)
function modeFor(conversationId: string): LuczorMode {
  const chosen = conversationSettings(conversationId).mode ?? defaultMode.value
  return chosen === 'unrestricted' && !allowUnrestricted.value ? 'observe' : chosen
}
const mode = computed<LuczorMode>(() => modeFor(activeConversationId.value))
useChatPlaygroundHost({
  resolveMode: (_projectId, conversationId) => modeFor(conversationId),
  validateBinding: (projectId, conversationId) => {
    if (!projects.value.some(project => project.id === projectId)) return false
    if (!conversationId) return true
    return (
      state.conversations?.some(
        conversation => conversation.id === conversationId && conversation.projectId === projectId
      ) ?? false
    )
  },
  bindFolder: async projectId => {
    if (activeProjectId.value !== projectId) openProject(projectId)
    await nextTick()
    openProjectSettings('folder')
  },
  closed: binding => {
    if (browserPanel.detachedSessionId !== binding.sessionId) return
    browserPanel.detached = false
    browserPanel.detachedSessionId = ''
    if (activeProjectId.value === binding.projectId && activeConversationId.value === binding.conversationId) {
      browserPanel.projectId = binding.projectId
      browserPanel.conversationId = binding.conversationId
      browserPanel.expanded = true
    }
  },
})
/** Inherited by a new chat: never "unrestricted" without this chat's own confirmation. */
const inheritedChatSettings = (): ConversationSettings => ({
  mode: defaultMode.value === 'unrestricted' ? 'act' : defaultMode.value,
})
const stopAgentHub = configureAgentHub(() => defaultMode.value)
onBeforeUnmount(stopAgentHub)

function openSettings(tab: SettingsStartTab = 'server') {
  void voiceInputSession.stop()
  settingsStartTab.value = tab
  showSettings.value = true
}

watch(() => hud.killSwitch, publishMediaStop, { immediate: true, flush: 'sync' })
const stopAccountRuns = () => {
  stopAllVoice()
  clearPlaygroundMedia()
  announceMediaIdentityChange()
  clearResearch()
  void chatRuns.stopAll(executionAbortReason('execution_session_changed'))
}
window.addEventListener('luczor:api-identity-changing', stopAccountRuns)
onBeforeUnmount(() => {
  window.removeEventListener('luczor:api-identity-changing', stopAccountRuns)
  stopAccountRuns()
})

function openNotificationCenter() {
  openSettings('notifications')
}

/* -------------------------------------------------
 * Runtime lifecycle
 * ------------------------------------------------- */
const appRuntimeLifecycle = createAppRuntimeLifecycle({
  mode: defaultMode,
  allowUnrestricted,
  getActiveProjectId: () => activeProjectId.value,
  openProject,
  openNotificationCenter,
  togglePushToTalk,
})

let stopRunRecoveryListeners: (() => void) | undefined
onMounted(() => {
  void getLocalSpeechConsent().catch(() => undefined)
  refreshPlanPrincipal()
  window.addEventListener('luczor:voice-stop', stopAllVoice)
  window.addEventListener('luczor:voice-settings-changed', stopVoiceInputForSettings)
  let startup: ReturnType<typeof appRuntimeLifecycle.start> | undefined
  let startupSettled = false
  let identityChangedDuringStartup = false
  let recoveryGeneration = 0
  const changing = () => {
    if (!startupSettled) identityChangedDuringStartup = true
    recoveryGeneration++
    appReady.value = false
    appInitialized.value = false
  }
  const recover = async (): Promise<void> => {
    if (appUnmounted || appQuitting.value) return
    const ticket = executionGate.capture()
    const generation = ++recoveryGeneration
    const assertCurrent = () => {
      executionGate.assert(ticket)
      if (generation !== recoveryGeneration || appUnmounted || appQuitting.value)
        throw new Error('Veraltete Wiederherstellung verworfen.')
    }
    try {
      await (startup ??= appRuntimeLifecycle.start())
      startupSettled = true
      assertCurrent()
      const principalId = await resolveWorkspacePrincipalId()
      assertCurrent()
      // State hydration can finish after the identity-changing listener paused
      // the old in-memory goals. Do not revive those persisted startup intents.
      if (identityChangedDuringStartup) {
        for (const chat of state.conversations ?? []) {
          const goal = chat.autonomousGoal
          if (!goal?.active) continue
          chat.autonomousGoal = {
            ...goal,
            active: false,
            status: 'waiting',
            revision: goal.revision + 1,
            reason: 'Konto während des Starts gewechselt. Ziel erneut aktivieren.',
            updatedAt: Date.now(),
          }
        }
        identityChangedDuringStartup = false
      }
      const activeGoals = new Map(
        (state.conversations ?? [])
          .filter(chat => chat.autonomousGoal?.active)
          .map(chat => [chat.id, chat.autonomousGoal!.revision])
      )
      await chatRuns.recover(principalId, assertCurrent)
      assertCurrent()
      await recoverResearch(principalId)
      assertCurrent()
      for (const run of researchRuns.value) {
        if (
          mutations.getConversation(run.conversationId)?.projectId !== run.projectId ||
          state.messages.some(message => message.meta.researchRunId === run.id)
        )
          continue
        const message = mutations.makeMsg('assistant', 'Deep-Recherche', run.projectId, run.conversationId)
        message.id = `research:${run.id}`
        message.meta = {
          ...message.meta,
          researchRunId: run.id,
          retentionPolicy: 'local_only',
          serverSpeechAllowed: false,
        }
        mutations.addMessage(message)
      }
      for (const [id, revision] of activeGoals)
        if (mutations.getConversation(id)?.autonomousGoal?.revision !== revision) activeGoals.delete(id)
      reconcileRecoveredChatRuns(
        state,
        chatRuns.records.value.filter(record => record.principalId === principalId)
      )
      // Reconciliation intentionally pauses dead runs. Bind restoration to the
      // resulting revision so later user/identity changes cannot be overwritten.
      for (const id of activeGoals.keys()) {
        const goal = mutations.getConversation(id)?.autonomousGoal
        if (goal) activeGoals.set(id, goal.revision)
        else activeGoals.delete(id)
      }
      await restoreWorkingContexts(activeGoals, ticket)
      assertCurrent()
      await saveAppStateStrict(state)
      assertCurrent()
      appReady.value = true
    } catch (error) {
      if (
        ticket.signal.aborted &&
        generation === recoveryGeneration &&
        !appUnmounted &&
        !appQuitting.value &&
        !hud.killSwitch
      )
        return recover()
      if (!ticket.signal.aborted && generation === recoveryGeneration)
        console.warn('[runs] Recovery journal unavailable:', error)
    } finally {
      if (!ticket.signal.aborted && generation === recoveryGeneration && !appUnmounted && !appQuitting.value)
        appInitialized.value = true
    }
  }
  const changed = () => void recover()
  window.addEventListener('luczor:api-identity-changing', changing)
  window.addEventListener('luczor:api-identity-changed', changed)
  stopRunRecoveryListeners = () => {
    recoveryGeneration++
    window.removeEventListener('luczor:api-identity-changing', changing)
    window.removeEventListener('luczor:api-identity-changed', changed)
  }
  return recover()
})
onBeforeUnmount(() => {
  stopRunRecoveryListeners?.()
  window.removeEventListener('luczor:voice-stop', stopAllVoice)
  window.removeEventListener('luczor:voice-settings-changed', stopVoiceInputForSettings)
  stopAllVoice()
  appRuntimeLifecycle.stop()
})

/* -------------------------------------------------
 * Auto-Speech (Settings -> speak())
 * ------------------------------------------------- */
type ChatAutoSpeechMode = 'off' | 'assistant_only' | 'all'

async function getAutoSpeechSettings(): Promise<{
  enabled: boolean
  mode: ChatAutoSpeechMode
  rate: number
  volume: number
}> {
  const store = await Store.load('luczor.settings.json')

  const enabled = (await store.get<boolean>('chat_auto_speech')) ?? false
  const mode = (await store.get<ChatAutoSpeechMode>('chat_auto_speech_mode')) ?? 'assistant_only'
  const rate = (await store.get<number>('chat_auto_speech_rate')) ?? 1.0
  const volume = (await store.get<number>('chat_auto_speech_volume')) ?? 90

  const safeMode: ChatAutoSpeechMode =
    mode === 'off' || mode === 'assistant_only' || mode === 'all' ? mode : 'assistant_only'

  return {
    enabled: !!enabled,
    mode: safeMode,
    rate: clampNumber(Number(rate) || 1.0, 0.5, 2.0),
    volume: clampNumber(Number(volume) || 90, 0, 100),
  }
}

function shouldSpeakAssistant(m: ChatAutoSpeechMode) {
  return m === 'assistant_only' || m === 'all'
}

type InterruptMode = 'on_speech' | 'on_activation_phrase' | 'off'
/** SOLL §6 — TTS playback controls (rate 0.5–2, volume 0–1) + interrupt mode. */
async function getTtsConfig(): Promise<{
  rate: number
  volume: number
  interruptMode: InterruptMode
  voiceId: string
}> {
  const store = await Store.load('luczor.settings.json')
  const withLegacy = async (key: string, legacy: string) => (await store.get<number>(key)) ?? store.get<number>(legacy)
  const [rate, volume, im, voiceId] = await Promise.all([
    withLegacy('voice_tts_rate', 'chat_auto_speech_rate'),
    withLegacy('voice_tts_volume', 'chat_auto_speech_volume'),
    store.get<string>('voice_interrupt_mode'),
    store.get<string>('voice_tts_voice_id'),
  ])
  const rateRaw = Number(rate ?? 1.0)
  const volRaw = Number(volume ?? 90)
  return {
    rate: clampNumber(Number.isFinite(rateRaw) ? rateRaw : 1.0, 0.5, 2.0),
    volume: clampNumber(Number.isFinite(volRaw) ? volRaw : 90, 0, 100) / 100,
    interruptMode: im === 'off' || im === 'on_activation_phrase' ? (im as InterruptMode) : 'on_speech',
    voiceId: String(voiceId || ''),
  }
}

const speechPending = ref(false)
const speechError = ref('')
const localSpeechAllowed = ref(false)
async function getLocalSpeechConsent(): Promise<boolean> {
  localSpeechAllowed.value = await loadLocalSpeechConsent()
  return localSpeechAllowed.value
}
const speechOutputLabel = computed(() => {
  const playback = readAlongState.value
  if (!playback || playback.phase === 'preparing') return 'Vorlesen wird vorbereitet …'
  if (playback.phase === 'waiting') return 'Wiedergabe wartet auf Audio …'
  return `Wird vorgelesen · ${Math.round((playback.position / Math.max(1, playback.text.length)) * 100)} %`
})
let speechGeneration = 0
const speechControllers = new Set<AbortController>()
let activeSpeechScope: { id: string; projectId: string; generation: number; dialog?: ConversationTurn } | null = null
const commentarySpeech = createCommentarySpeechQueue({
  speak: (text, { signal, key, source, beforeChunk }) => {
    const dialog = activeSpeechScope?.dialog
    dialog?.timing.mark('speech_ready')
    return speakWithVoiceMuted(text, signal, true, key, undefined, {
      source,
      beforeChunk,
      conversation: !!dialog,
      onFirstClip: dialog ? stage => dialog.timing.mark(stage) : undefined,
      onPlayback: dialog ? progress => voiceConversation.playback(dialog, progress) : undefined,
    })
  },
  allowLocalContent: getLocalSpeechConsent,
  onBlocked: context => {
    const dialog = activeSpeechScope?.dialog
    if (dialog && context.key.endsWith(':answer')) voiceConversation.textOnly(dialog)
  },
  canSpeak: async context => {
    const dialog = activeSpeechScope?.dialog
    // Starting "Mit Stimme" explicitly enables replies for this session only.
    // Server eligibility and the per-destination local-content consent still apply per clip.
    if (dialog) return dialog.withVoice && context.kind === 'message' && voiceConversation.isCurrent(dialog)
    const settings = await getAutoSpeechSettings()
    return settings.enabled && shouldSpeakAssistant(settings.mode) && (context.kind === 'message' || sending.value)
  },
  isCurrent: scope =>
    activeSpeechScope?.id === scope &&
    activeSpeechScope.projectId === activeProjectId.value &&
    activeSpeechScope.generation === speechGeneration &&
    (!activeSpeechScope.dialog || voiceConversation.isCurrent(activeSpeechScope.dialog)),
  onError: error => {
    if (activeSpeechScope?.dialog) voiceConversation.textOnly(activeSpeechScope.dialog)
    void recordDebugEvent('error', 'auto_tts_failed', {
      message: error instanceof Error ? error.message : String(error),
    })
  },
})

function stopVoiceOutput() {
  speechGeneration += 1
  for (const controller of speechControllers) controller.abort()
  activeSpeechScope = null
  commentarySpeech.cancel()
  speechPending.value = false
  stopSpeak()
}

async function speakMessage(m: any) {
  if (dialogView.value.active) voiceConversation.stop()
  try {
    const generation = speechGeneration
    const allowLocalContent = await getLocalSpeechConsent()
    if (generation !== speechGeneration) return
    const text = serverSpeechText(m, { allowLocalContent })
    if (!text) return
    void speakWithVoiceMuted(text, undefined, false, `${m.id}:answer`).catch(error => {
      void recordDebugEvent('error', 'manual_tts_failed', {
        message: error instanceof Error ? error.message : String(error),
      })
    })
  } catch (e) {
    console.error('[speakMessage] error:', e)
  }
}

async function speakSelectedText(text: string) {
  const selected = text.replace(/\s+/gu, ' ').trim()
  if (!selected) return
  voiceConversation.stop()
  try {
    const generation = speechGeneration
    if (!(await getLocalSpeechConsent())) {
      speechError.value =
        'Die Textauswahl wurde nicht vorgelesen. Einstellungen → Chat → Auch lokale Inhalte zum Vorlesen freigeben.'
      return
    }
    if (generation !== speechGeneration) return
    await speakWithVoiceMuted(selected, undefined, false, 'context')
  } catch (error) {
    void recordDebugEvent('error', 'selection_tts_failed', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/* -------------------------------------------------
 * Loading indicator (Assistant bubble)
 * ------------------------------------------------- */
const assistantLoadingTimer = ref<number | null>(null)
const assistantLoadingId = ref<string | null>(null)

function startAssistantLoading(pid: string, msgId: string) {
  stopAssistantLoading()
  assistantLoadingId.value = msgId

  // No placeholder text: the UI shows animated typing dots while
  // meta.isLoading is true and there is no content yet.
  const current = mutations.getProjectMessages(pid).find(m => m.id === msgId)
  mutations.patchMessage(pid, msgId, {
    content: '',
    meta: { ...(current?.meta ?? {}), isLoading: true } as any,
  })
}

function stopAssistantLoading() {
  if (assistantLoadingTimer.value) {
    window.clearInterval(assistantLoadingTimer.value)
    assistantLoadingTimer.value = null
  }
  assistantLoadingId.value = null
}

/* -------------------------------------------------
 * Derived state from store
 * ------------------------------------------------- */
const projects = computed(() => state.projects.filter(project => !project.archivedAt && canAccessCloudProject(project)))

const activeProjectId = computed<string>({
  get() {
    state.global.ui ??= {}
    const selected = projects.value.find(project => project.id === state.global.ui?.lastProjectId)
    return selected?.id ?? projects.value[0]?.id ?? 'default'
  },
  set(id) {
    const project = state.projects.find(item => item.id === id)
    if (!project || project.archivedAt || !canAccessCloudProject(project)) return
    mutations.setActiveProject(id)
  },
})

const activeProject = computed(() => projects.value.find(p => p.id === activeProjectId.value))
const standaloneChat = computed(() => isStandaloneChat(activeProject.value))
const showMemoryExplorer = ref(false)
function openMemoryExplorer() {
  showMemoryExplorer.value = true
  showSystemPanel.value = false
}
useMemoryObservatoryHost(() => activeProject.value, openMemoryExplorer)
const activeConversationId = computed(() => mutations.getActiveConversationId(activeProjectId.value))
const activeConversation = computed(() => state.conversations?.find(chat => chat.id === activeConversationId.value))
const interruptedRun = computed(() => {
  const latest = [...chatRuns.records.value].reverse().find(run => run.conversationId === activeConversationId.value)
  if (latest?.state !== 'interrupted') return undefined
  const message = mutations.getProjectMessages(latest.projectId).find(item => item.id === latest.checkpoint?.messageId)
  return message?.meta.imageSourceAction ? undefined : latest
})
const recoveryReviewDraft = ref<{ conversationId: string; text: string } | null>(null)
function prepareInterruptedReview() {
  const run = interruptedRun.value
  if (!run || sending.value) return
  const message = messages.value.find(item => item.role === 'user' && item.meta.runId === run.runId)
  setComposerInput(
    `Prüfe zuerst ausschließlich lesend den aktuellen Zustand des unterbrochenen Auftrags. Wiederhole keine Schreibaktionen. Berichte, was bereits nachweisbar erledigt ist und was noch fehlt.\n\nUrsprünglicher Auftrag:\n${message?.content.slice(0, 6000) ?? 'Den bisherigen Chat anhand der vorhandenen Ergebnisse prüfen.'}`,
    'keyboard'
  )
  recoveryReviewDraft.value = { conversationId: activeConversationId.value, text: input.value }
}
watch(
  activeConversationId,
  (next, previous) => {
    const old = state.conversations?.find(chat => chat.id === previous)
    if (old) old.draft = input.value
    writeComposerInput(state.conversations?.find(chat => chat.id === next)?.draft ?? '', 'keyboard')
    stopVoiceOutput()
  },
  { flush: 'sync' }
)
const activePlanningSession = computed(() => {
  void planningRevision.value
  return planningHub.get(activeProjectId.value)
})
const planningBusy = computed(() => {
  const status = activePlanningSession.value?.status
  return status === 'analyzing' || status === 'planning' || status === 'executing'
})
const planningStatusLabel = computed(() => {
  const labels = new Map([
    ['idle', 'Ziel vorbereiten'],
    ['analyzing', 'Projekt wird analysiert'],
    ['planning', 'Vollständiger Plan wird erstellt'],
    ['review', 'Plan bereit zur Prüfung'],
    ['executing', 'Geprüfter Plan wird ausgeführt'],
    ['completed', 'Ausführung beendet – Ergebnisse prüfen'],
    ['failed', 'Planung oder Ausführung fehlgeschlagen'],
    ['cancelled', 'Planung abgebrochen'],
    ['interrupted', 'Unterbrochener Plan – erneut prüfen'],
  ])
  return labels.get(activePlanningSession.value?.status ?? '') ?? 'Planungsmodus'
})
watch(
  () => ({ mode: defaultMode.value, killSwitch: hud.killSwitch, scope: 'desktop-account' }),
  updateExecutionControls,
  { immediate: true, flush: 'sync' }
)
window.addEventListener('luczor:api-identity-changing', invalidateExecution)
onBeforeUnmount(() => {
  window.removeEventListener('luczor:api-identity-changing', invalidateExecution)
  invalidateExecution()
})
const messages = computed(() => mutations.getConversationMessages(activeProjectId.value, activeConversationId.value))
function thinkingTierFor(conversationId: string): ThinkingTier {
  const choice = conversationSettings(conversationId).thinkingTier
  if (choice && isThinkingTier(choice)) return choice
  const saved = [...mutations.getConversationMessages(activeProjectId.value, conversationId)]
    .reverse()
    .find(message => message.role === 'user' && isThinkingTier(message.meta.thinkingTier))?.meta.thinkingTier
  return saved ?? thinkingSettings.value.defaultTier
}
const thinkingTier = computed<ThinkingTier>({
  get: () => thinkingTierFor(activeConversationId.value),
  set: value => {
    if (isThinkingTier(value)) writeConversationSettings(activeConversationId.value, { thinkingTier: value })
  },
})
const visibleThinkingBudget = computed(() =>
  activeThinkingBudget.value?.projectId === activeProjectId.value ? activeThinkingBudget.value.progress : null
)
async function controlChatThinking(requestId: string, action: ThinkingControlAction, sequence: number) {
  if (
    visibleThinkingBudget.value?.requestId !== requestId ||
    !activeTurn.value ||
    activeTurn.value.messageId !== activeThinkingBudget.value?.messageId
  )
    throw new Error('Der aktive Auftrag wurde gewechselt.')
  return controlLocalReasoning(requestId, action, sequence)
}
const projectActivity = computed<Record<string, boolean>>(() => {
  const active = new Map<string, boolean>()
  for (const message of state.messages) {
    if (!message.projectId || message.visibility === 'hidden') continue
    if (message.meta?.isLoading || message.meta?.activity?.status === 'running') active.set(message.projectId, true)
  }
  for (const [projectId, calls] of Object.entries(state.pending?.toolCallsByProject ?? {})) {
    if (calls?.some(call => ['approved', 'executing'].includes(call.status))) active.set(projectId, true)
  }
  for (const run of chatRuns.records.value) if (chatRunIsLive(run)) active.set(run.projectId, true)
  if (planningBusy.value) active.set(activeProjectId.value, true)
  return Object.fromEntries(active)
})
const projectItems = computed(() =>
  projects.value
    .filter(project => !isStandaloneChat(project))
    .map(project => ({
      id: project.id,
      label: project.name,
      busy: !!projectActivity.value[project.id],
      cloud: !!project.cloud,
      chats: (state.conversations ?? [])
        .filter(chat => chat.projectId === project.id && !chat.archivedAt)
        .map(chat => ({
          id: chat.id,
          label: chat.title,
          busy: chatRuns.hasLive(chat.id),
          status: [...chatRuns.records.value].reverse().find(run => run.conversationId === chat.id)?.state,
        })),
    }))
)
const standaloneChatItems = computed(() =>
  projects.value.filter(isStandaloneChat).flatMap(project =>
    (state.conversations ?? [])
      .filter(chat => chat.projectId === project.id && !chat.archivedAt)
      .map(chat => ({
        id: chat.id,
        projectId: project.id,
        label: chat.title,
        busy: chatRuns.hasLive(chat.id),
        status: [...chatRuns.records.value].reverse().find(run => run.conversationId === chat.id)?.state,
      }))
  )
)
const showCreateProject = ref(false)
const creatingProject = ref(false)
const createProjectError = ref('')
function requestCreateProject() {
  createProjectError.value = ''
  showCreateProject.value = true
}
async function createNamedProject(name: string) {
  if (creatingProject.value) return
  creatingProject.value = true
  createProjectError.value = ''
  try {
    await voiceInputSession.stop()
    await createChatSpace({ name, settings: inheritedChatSettings() })
    scheduleSave(state)
    showCreateProject.value = false
  } catch (error) {
    createProjectError.value = error instanceof Error ? error.message : 'Projekt konnte nicht erstellt werden.'
  } finally {
    creatingProject.value = false
  }
}
async function newStandaloneChat() {
  try {
    voiceConversation.stop()
    await voiceInputSession.stop()
    await createChatSpace({ standalone: true, settings: inheritedChatSettings() })
    scheduleSave(state)
  } catch (error) {
    pushToast(error instanceof Error ? error.message : 'Chat konnte nicht erstellt werden.', 'error')
  }
}
async function showSidebarProjectSettings(id: string) {
  openProject(id)
  await nextTick()
  openProjectSettings('folder')
}
const deletion = shallowRef<{ project: Project; target?: ProjectDeletionTarget } | null>(null)
const deletingProject = ref(false)
const deletionError = ref('')
function deletionFailure(error: unknown) {
  return error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Projekt konnte nicht gelöscht werden.'
}
async function requestProjectDeletion(id: string) {
  const project = projects.value.find(item => item.id === id)
  if (!project || isStandaloneChat(project) || deletion.value) return
  const request = { project }
  deletion.value = request
  deletionError.value = ''
  try {
    const target = await prepareProjectDeletion(project)
    if (deletion.value === request) deletion.value = { project, target }
  } catch (error) {
    if (deletion.value === request) deletionError.value = deletionFailure(error)
  }
}
function assertProjectIdle({ project: { id }, principalId }: ProjectDeletionTarget) {
  if (
    getSafeRecordValue(projectActivity.value, id) ||
    (activeProjectId.value === id && (workspaceBusy.value || localGraphBusy.value)) ||
    state.conversations?.some(
      chat => chat.projectId === id && (chat.autonomousGoal?.active || admittingConversations.value.has(chat.id))
    ) ||
    researchRuns.value.some(run => run.projectId === id && ['queued', 'running'].includes(run.status)) ||
    ['analyzing', 'planning', 'executing'].includes(planningHub.get(id)?.status ?? '') ||
    (principalId &&
      (agentHub.listJobs(principalId, id).some(job => !agentHub.isSettled(job.id)) ||
        agentTeams
          .listRuns(principalId, id)
          .some(run => ['running', 'cancelling', 'awaiting_approval'].includes(run.status))))
  )
    throw new Error('In diesem Projekt läuft noch ein Auftrag. Beende ihn vor dem Löschen.')
}
async function confirmProjectDeletion(deleteDirectory: boolean) {
  const target = deletion.value?.target
  if (!target || deletingProject.value) return
  const { id, name } = target.project
  deletingProject.value = true
  deletionError.value = ''
  try {
    if (id === activeProjectId.value) await voiceInputSession.stop()
    const chats = state.conversations?.filter(chat => chat.projectId === id).map(chat => chat.id) ?? []
    const { indexCleanupFailed } = await deleteLocalProject(target, deleteDirectory, () => assertProjectIdle(target))
    deletion.value = null
    showProjectSettings.value = false
    knownWorkspaceBindings.delete(id)
    if (activeWorkspace.value?.projectId === id) activeWorkspace.value = null
    if (lastRunContext.value?.projectId === id) lastRunContext.value = null
    continuations.value = Object.fromEntries(
      Object.entries(continuations.value).filter(([, run]) => run.scope.projectId !== id)
    )
    for (const chatId of chats) goalWorkingContexts.delete(chatId)
    if (browserPanel.projectId === id) {
      browserPanel.expanded = false
      browserPanel.projectId = ''
      browserPanel.conversationId = ''
    }
    clearProjectPlaygrounds(id, chats)
    if (indexCleanupFailed)
      pushToast(`„${name}“ gelöscht. Der lokale Graph-Index konnte nicht entfernt werden.`, 'error')
    else
      pushToast(deleteDirectory ? `„${name}“ und Projektverzeichnis gelöscht.` : `„${name}“ lokal gelöscht.`, 'success')
  } catch (error) {
    deletionError.value = deletionFailure(error)
  } finally {
    deletingProject.value = false
  }
}
function headerAction(id: string) {
  switch (id) {
    case 'browser':
      if (browserPanel.detached) {
        void openPlaygroundNative({
          projectId: activeProjectId.value,
          conversationId: activeConversationId.value,
          projectName: activeProject.value?.name || 'Projekt',
          workspaceName: activeWorkspace.value?.displayName || '',
          workspaceReady: activeWorkspace.value?.status === 'ready',
          mode: mode.value,
          killSwitch: hud.killSwitch,
        })
          .then(binding => (browserPanel.detachedSessionId = binding.sessionId))
          .catch(error => pushToast(error instanceof Error ? error.message : String(error), 'error'))
        break
      }
      if (!browserPanel.expanded) browserPanel.projectId = activeProjectId.value
      if (!browserPanel.expanded) browserPanel.conversationId = activeConversationId.value
      browserPanel.expanded = !browserPanel.expanded
      break
    case 'tools':
      showToolCenter.value = true
      break
    case 'audit':
      showAudit.value = !showAudit.value
      break
    case 'new-chat':
      void newStandaloneChat()
      break
    case 'project-chat':
      if (!standaloneChat.value) newChat()
      break
    case 'create-project':
      requestCreateProject()
      break
    case 'project-settings':
      if (!standaloneChat.value) openProjectSettings('folder')
      break
    case 'context':
      toggleContextPanel()
      break
    case 'checklist':
      toggleChecklistPanel()
      break
    case 'mini':
      void miniChat.open()
      break
    case 'system':
      showSystemPanel.value = !showSystemPanel.value
      break
    case 'theme':
      void toggleTheme()
      break
    case 'notifications':
      openSettings('notifications')
      break
    case 'settings':
      openSettings()
      break
  }
}
const isWelcomeMessage = (message: Message) =>
  message.role === 'assistant' &&
  ['Willkommen. Was ist das Ziel dieses Projekts?', 'Neuer Chat. Was ist das Ziel?'].includes(message.content)
const hasConversation = computed(() => messages.value.some(message => !isWelcomeMessage(message)))

const { forceScroll } = useAutoScroll(messages, {
  selector: '#messages',
  thresholdPx: 140,
  behavior: 'smooth',
})

/* -------------------------------------------------
 * Project Info Panel (Goals + Summaries)
 * ------------------------------------------------- */
const projectGoals = computed<any[]>(() => {
  const p: any = activeProject.value as any
  return Array.isArray(p?.goals) ? p.goals : []
})

const goalStats = computed(() => {
  const goals = projectGoals.value
  const total = goals.length
  const done = goals.filter(g => g?.status === 'done').length
  const inProgress = goals.filter(g => g?.status === 'in_progress').length
  const open = goals.filter(g => g?.status === 'open').length
  return { total, open, inProgress, done }
})

const projectSummaries = computed<any[]>(() => {
  const pid = activeProjectId.value
  const p: any = activeProject.value as any

  const items: any[] = []

  const rolling = safeTrim(p?.summary)
  if (rolling) {
    items.push({
      id: `rolling_${pid}`,
      createdAt: p?.updatedAt ?? Date.now(),
      text: rolling,
    })
  }

  const history: any[] = Array.isArray((state as any).summaries) ? (state as any).summaries : []
  const last = history
    .filter(s => s?.projectId === pid)
    .sort((a, b) => (a?.createdAt ?? 0) - (b?.createdAt ?? 0))
    .slice(-3)

  for (const s of last) {
    items.push({
      id: s.id ?? `sum_${s.createdAt ?? s.ts ?? Math.random()}`,
      createdAt: s.createdAt ?? s.ts ?? Date.now(),
      text: s.text ?? s.summary ?? s.content ?? '',
    })
  }

  return items
    .filter(x => safeTrim(x.text).length)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, 3)
})

/* -------------------------------------------------
 * Core actions
 * ------------------------------------------------- */
async function stopGenerating(pauseGoal = true) {
  const selected = chatRuns.records.value.filter(
    run => run.conversationId === activeConversationId.value && chatRunIsLive(run)
  )
  const stopping = selected.map(run => {
    const calls = getSafeRecordValue(state.pending.toolCallsByProject, run.projectId) ?? []
    for (const call of calls.filter(item => item.runId === run.runId)) resolveApproval(call.id, false)
    return chatRuns.stop(run.runId, executionAbortReason('user_stop'))
  })
  stopVoiceOutput()
  if (pauseGoal && autonomousGoal.running.value) await autonomousGoal.stop()
  await Promise.all(stopping)
}

function openProject(id: string) {
  void voiceInputSession.stop()
  activeProjectId.value = id
}

function renameProject(id: string, name: string) {
  mutations.renameProject(id, name)
  scheduleSave(state)
}

const editingProjectTitle = ref(false)
const projectTitleDraft = ref('')
function beginProjectTitleEdit() {
  projectTitleDraft.value = activeProject.value?.name ?? ''
  editingProjectTitle.value = true
  void nextTick(() => document.getElementById('project-title-input')?.focus())
}
function finishProjectTitleEdit() {
  if (!editingProjectTitle.value) return
  editingProjectTitle.value = false
  if (projectTitleDraft.value.trim()) renameProject(activeProjectId.value, projectTitleDraft.value)
}
watch(activeProjectId, () => {
  editingProjectTitle.value = false
  showProjectSettings.value = false
})

function newChat() {
  if (standaloneChat.value) {
    void newStandaloneChat()
    return
  }
  void voiceInputSession.stop()
  mutations.createConversation(activeProjectId.value, undefined, inheritedChatSettings())
  scheduleSave(state)
}
function selectConversation(projectId: string, conversationId: string) {
  void voiceInputSession.stop()
  mutations.setActiveConversation(projectId, conversationId)
}
function renameConversation(projectId: string, conversationId: string, title: string) {
  mutations.renameConversation(projectId, conversationId, title)
  scheduleSave(state)
}
async function deleteConversation(projectId: string, conversationId: string, title: string) {
  stopAllVoice()
  const confirmation = await requestConfirmation(
    `„${title}“ wirklich löschen?\n\nDer Chat verschwindet aus der Liste; der Verlauf lässt sich hier nicht wiederherstellen.`
  )
  if (!confirmation.approved) {
    if (confirmation.error) pushToast(confirmation.error, 'error')
    return
  }
  mutations.deleteConversation(projectId, conversationId)
  scheduleSave(state)
  pushToast(`„${title}“ gelöscht.`, 'success')
}

async function addProject() {
  stopAllVoice()
  const rootPath = await selectProjectWorkspaceDirectory('Projektordner als neues Luczor-Projekt öffnen')
  if (!rootPath) return

  const id = globalThis.crypto?.randomUUID?.() ?? `p_${Math.random().toString(16).slice(2)}`
  const execution = executionGate.capture()
  let workspace: ProjectWorkspaceBinding | null = null
  let staged: StagedProjectSync | null = null
  let workspacePrincipalId = ''
  let bindingStarted = false
  let localCommitted = false
  try {
    executionGate.assert(execution)
    const apiConfig = await LuczorApi.getConfigSnapshot()
    executionGate.assert(execution)
    workspacePrincipalId = await resolveWorkspacePrincipalId()
    executionGate.assert(execution)
    const trimmedRoot = rootPath.replace(/[\\/]+$/u, '')
    const name = trimmedRoot.split(/[\\/]/u).pop()?.trim() || `Projekt ${projects.value.length + 1}`
    staged = await enqueueProjectSync(id, name, apiConfig, { workspacePrincipalId })
    bindingStarted = true
    workspace = await bindProjectWorkspace(id, rootPath, workspacePrincipalId)
    executionGate.assert(execution)
    await commitProjectSync(staged, async () => {
      executionGate.assert(execution)
      mutations.addProject({ id, name: workspace?.displayName || name }, false)
      try {
        await saveAppStateStrict(state)
        localCommitted = true
      } catch (error) {
        mutations.rollbackProjectCreation(id)
        throw error
      }
    })
    activeProjectId.value = id
    activeWorkspace.value = workspace

    // The queue is API-identity-bound and survives an offline/aborted POST.
    // Capture the new project generation so a later scope change stops only
    // the immediate attempt; the durable heartbeat retry remains available.
    const syncExecution = executionGate.capture()
    void flushProjectSyncQueue({ config: apiConfig, signal: syncExecution.signal }).catch(() => undefined)
    if (workspace.isGitRepository) await bindAndIndexWorkspace(workspace)
  } catch (error) {
    if (!localCommitted) {
      let workspaceRecovered = true
      if (bindingStarted && workspacePrincipalId) {
        workspaceRecovered = await unbindProjectWorkspace(id, workspacePrincipalId).then(
          () => true,
          () => false
        )
      }
      // If native cleanup failed, keep the durable marker so startup/status
      // recovery can retry the exact principal/project unbind later.
      if (staged && workspaceRecovered) await cancelProjectSync(staged).catch(() => undefined)
    }
    window.alert(error instanceof Error ? error.message : String(error))
  }
}

/* -------------------------------------------------
 * Local dictation: one microphone, live draft, wake/close controls and PTT
 * ------------------------------------------------- */
const voiceEngine = new VoiceEngine()
const voiceInputView = ref(idleVoiceInput())
const listening = computed(() => voiceInputView.value.mode === 'hands_free')
const isRecording = computed(() => voiceInputView.value.mode === 'push_to_talk' && !voiceInputView.value.finishing)
let voiceMuteDepth = 0
const voiceInputSession = createVoiceInputSession({
  engine: voiceEngine,
  readInput: () => input.value,
  writeInput: writeComposerInput,
  scope: () => activeProjectId.value,
  busy: () => conversationBusy.value,
  async config() {
    const [voice, tts, audioTriggers] = await Promise.all([getVoiceConfig(), getTtsConfig(), loadAudioTriggers()])
    return { voice, handsFree: handsFreeFromVoice(voice), bargeIn: tts.interruptMode === 'on_speech', audioTriggers }
  },
  transcribe: (wav, language) => localStt(wav, language),
  prepare: async () => {
    await claimVoiceInput()
    await ensureVoiceRuntime('stt')
  },
  stopOutput: stopVoiceOutput,
  submit: async () => {
    await send(true)
  },
  changed: view => {
    voiceInputView.value = view
  },
})

function stopAllVoice() {
  dialogSetup.value = false
  voiceConversation.stop()
  void voiceInputSession.stop()
  stopVoiceOutput()
}
const claimVoiceInput = useVoiceInputOwnership(stopAllVoice)
const dialogSetup = ref(false)
const voiceConversation: ReturnType<typeof createConversationSession> = createConversationSession({
  engine: new VoiceEngine(),
  scope: () => ({ projectId: activeProjectId.value, conversationId: activeConversationId.value }),
  async prepare(signal) {
    await voiceInputSession.stop()
    signal.throwIfAborted()
    stopVoiceOutput()
    await claimVoiceInput()
    signal.throwIfAborted()
    const [principalId, config] = await Promise.all([resolveWorkspacePrincipalId(), getVoiceConfig()])
    signal.throwIfAborted()
    await ensureVoiceRuntime('stt')
    return { principalId, language: config.localSttLanguage }
  },
  hasOpenQuestion: playback => dialogHasOpenQuestion(messages.value, playback),
  transcribe: (wav, language) => localStt(wav, language, { conversation: true }),
  async submit(turn) {
    if (!voiceConversation.isCurrent(turn)) return
    if (conversationBusy.value || activeConversation.value?.autonomousGoal?.active)
      throw new Error('Der Chat ist beschäftigt.')
    await send(true, undefined, undefined, undefined, turn)
  },
  stopRun: (runId, projectId) => {
    const calls = getSafeRecordValue(state.pending.toolCallsByProject, projectId) ?? []
    for (const call of calls) if (call.runId === runId && call.status === 'proposed') resolveApproval(call.id, false)
    void chatRuns.stop(runId, executionAbortReason('user_stop'))
  },
  output: {
    current: () => (readAlongState.value?.phase === 'playing' ? readAlongState.value : null),
    pause: pauseSpeechPlayback,
    resume: resumeSpeechPlayback,
    stop: stopVoiceOutput,
  },
  report: text => pushToast(text, 'error'),
})
const dialogView = voiceConversation.view
const modeConfirmationPending = ref(false)
const dialogUnavailable = computed(
  () =>
    conversationBusy.value ||
    !appReady.value ||
    hud.killSwitch ||
    appQuitting.value ||
    modeConfirmationPending.value ||
    !!deletion.value ||
    !activeConversation.value ||
    !!activeConversation.value.autonomousGoal?.active ||
    !!voiceInputView.value.mode ||
    !!attachedChatImage.value ||
    !!speechPending.value
)
function startConversation(withVoice: boolean) {
  if (dialogUnavailable.value) return
  dialogSetup.value = false
  void voiceConversation.start(withVoice)
}
function endConversation() {
  dialogSetup.value = false
  voiceConversation.stop()
}
// Discard outstanding transcripts synchronously, before a new route or privilege can use them.
watch(
  [
    activeProjectId,
    activeConversationId,
    showSettings,
    showPlanning,
    showProjectSettings,
    showWorkflows,
    showCreateProject,
    deletion,
    showDeviceCluster,
    showCloudProjects,
    showSystemPanel,
    modeConfirmationPending,
    mode,
    () => routeModeFor(activeConversationId.value),
    () => claudeModelFor(activeConversationId.value)?.id,
    () => modelUsageSettings.value.localModelId,
    showAgentHub,
    showToolCenter,
    showMemoryExplorer,
    appQuitting,
    () => hud.killSwitch,
    () => !!activeConversation.value?.autonomousGoal?.active,
  ],
  () => {
    dialogSetup.value = false
    voiceConversation.stop()
  },
  { flush: 'sync' }
)
// A one-off message left behind once dictation has actually stopped (confirmation, or a failure
// from fail()) doesn't need its own dismiss-it-yourself bar above the composer — it's a toast.
// While a mode is still active, notice/error stay inline next to the live recording controls.
watch(
  () => (voiceInputView.value.mode ? '' : voiceInputView.value.error || voiceInputView.value.notice),
  message => {
    if (!message) return
    pushToast(message, voiceInputView.value.error ? 'error' : 'success')
    void voiceInputSession.stop()
  }
)
watch(
  () => (speechPending.value ? '' : speechError.value),
  message => {
    if (!message) return
    pushToast(message, 'error')
    speechError.value = ''
  }
)

async function startConfiguredVoice(mode: 'push_to_talk' | 'hands_free') {
  dialogSetup.value = false
  voiceConversation.stop()
  await voiceInputSession.start(mode)
}

function stopVoiceInputForSettings() {
  voiceConversation.stop()
  localSpeechAllowed.value = false
  void getLocalSpeechConsent().catch(() => undefined)
  stopVoiceOutput()
  void voiceInputSession.stop('Voice-Einstellungen gespeichert. Spracheingabe bei Bedarf neu starten.')
}

async function togglePushToTalk() {
  if (voiceInputView.value.mode === 'push_to_talk') await voiceInputSession.finish()
  else await startConfiguredVoice('push_to_talk')
}

async function toggleListening() {
  if (listening.value) await voiceInputSession.stop('Zuhören gestoppt. Der bisherige Text bleibt zum Prüfen stehen.')
  else await startConfiguredVoice('hands_free')
}

const voiceInputLabel = computed(() => {
  if (voiceInputView.value.starting) return 'Spracheingabe wird vorbereitet'
  if (voiceInputView.value.finishing) return 'Diktat wird abgeschlossen'
  switch (voiceInputView.value.status) {
    case 'armed':
      return 'Wartet auf Wake Word'
    case 'transcribing':
      return 'Lokale Erkennung läuft'
    case 'muted':
      return 'Spracheingabe pausiert'
    case 'dictating':
      return 'Diktat läuft'
    default:
      return 'Lokale Spracheingabe'
  }
})

/** Keep continuous STT from hearing Luczor's server-generated TTS output. */
async function speakWithVoiceMuted(
  text: string,
  signal?: AbortSignal,
  queued = false,
  key = '',
  voiceId?: string,
  progressive: Pick<SpeakOptions, 'source' | 'beforeChunk' | 'conversation' | 'onPlayback' | 'onFirstClip'> = {}
): Promise<'completed' | 'cancelled'> {
  if (signal?.aborted) return 'cancelled'
  if (!queued) stopVoiceOutput()
  const ownGeneration = speechGeneration
  const controller = new AbortController()
  speechControllers.add(controller)
  const callerAbort = () => controller.abort()
  signal?.addEventListener('abort', callerAbort, { once: true })
  let abortSettings!: () => void
  const cancelledSettings = new Promise<null>(resolve => {
    abortSettings = () => resolve(null)
    controller.signal.addEventListener('abort', abortSettings, { once: true })
  })
  speechError.value = ''
  speechPending.value = true
  voiceMuteDepth += 1
  voiceInputSession.setMuted(true)
  try {
    const tts = await Promise.race([getTtsConfig(), cancelledSettings])
    if (!tts || ownGeneration !== speechGeneration || controller.signal.aborted) return 'cancelled'
    return await streamSpeak(text, {
      rate: tts.rate,
      volume: tts.volume,
      signal: controller.signal,
      key,
      voiceId: voiceId ?? tts.voiceId,
      startPaused: !!progressive.conversation && dialogView.value.hearing,
      ...progressive,
    })
  } catch (error) {
    if (ownGeneration !== speechGeneration || signal?.aborted) return 'cancelled'
    speechError.value = error instanceof Error ? error.message : 'Die Server-Sprachausgabe ist fehlgeschlagen.'
    throw error
  } finally {
    controller.signal.removeEventListener('abort', abortSettings)
    signal?.removeEventListener('abort', callerAbort)
    speechControllers.delete(controller)
    if (ownGeneration === speechGeneration) speechPending.value = false
    voiceMuteDepth = Math.max(0, voiceMuteDepth - 1)
    voiceInputSession.setMuted(voiceMuteDepth > 0 || conversationBusy.value)
  }
}

function testSelectedVoice(text: string, signal?: AbortSignal, voiceId?: string) {
  return speakWithVoiceMuted(text, signal, false, '', voiceId)
}

/* -------------------------------------------------
 * Tool-call approvals (human-in-the-loop)
 * ------------------------------------------------- */
const pendingApprovals = computed(() => {
  const pid = activeProjectId.value
  const bucket = getSafeRecordValue(state.pending?.toolCallsByProject ?? {}, pid) ?? []
  return bucket.filter(
    c =>
      c.conversationId === activeConversationId.value &&
      c.status === 'proposed' &&
      c.requiresApproval &&
      (mode.value !== 'unrestricted' || dialogView.value.active || getTool(c.name)?.requiresHumanApproval === true)
  )
})

function approveTool(id: string) {
  mutations.updateToolCallStatus(activeProjectId.value, id, 'approved')
  resolveApproval(id, true)
}

function rejectTool(id: string) {
  mutations.updateToolCallStatus(activeProjectId.value, id, 'rejected')
  resolveApproval(id, false)
}

/**
 * Data notice of an approval card. The agent loop stamps each queued call with its run's gateway; a
 * call from a Claude-led run (any target other than local llama.cpp) names Claude as the receiver.
 */
function approvalDataNotice(call: { name: string; inferenceTarget?: unknown }): string {
  const target = call.inferenceTarget
  return toolApprovalNotice(getTool(call.name), {
    externalModel: typeof target === 'string' && target !== 'local_llama_cpp',
  })
}

/**
 * Cycle: Beobachten -> Handeln -> Vollzugriff -> Beobachten.
 * Entering "unrestricted" requires an explicit confirmation, because it
 * bypasses the approval gate entirely (only the Not-Aus still stops tools).
 */
async function persistActiveMode(value: LuczorMode) {
  try {
    const st = await Store.load('luczor.settings.json')
    await st.set(ACTIVE_MODE_KEY, value)
    await st.save()
  } catch {
    /* the in-memory selection still applies for this session */
  }
}

const modeConfirmationError = ref('')

/** Called with the mode picked in the composer's dropdown; "unrestricted" still needs confirmation. */
async function selectMode(next: LuczorMode) {
  if (modeConfirmationPending.value || next === mode.value) return
  modeConfirmationError.value = ''
  const previousMode = mode.value

  if (next === 'unrestricted') {
    if (!allowUnrestricted.value) return
    const ticket = executionGate.capture()
    modeConfirmationPending.value = true
    const confirmation = await requestConfirmation(
      'VOLLZUGRIFF aktivieren?\n\n' +
        'Luczor führt dann ALLE freigeschalteten Tools (Maus, Tastatur, URLs, lokale Dateien und Coding-Agenten) OHNE Rückfrage aus. ' +
        'Dabei können gelesene lokale Daten einmalig an das aktive Modell übergeben werden. Native Projekt- und Pfadgrenzen sowie der Not-Aus bleiben aktiv.\n\nWirklich aktivieren?'
    )
    modeConfirmationPending.value = false
    if (confirmation.error) modeConfirmationError.value = confirmation.error
    if (!confirmation.approved || !allowUnrestricted.value || mode.value !== previousMode) {
      return
    }
    try {
      executionGate.assert(ticket)
    } catch {
      modeConfirmationError.value = 'Die Steuerung wurde während der Bestätigung geändert. Bitte erneut auswählen.'
      return
    }
  }
  applyChatMode(activeConversationId.value, next)
}

/**
 * Pins the mode to this chat and makes it the device default for new chats and
 * scope-less work. Only this chat's live runs are revoked (mode change semantics
 * as before) – every other chat keeps running untouched.
 */
function applyChatMode(conversationId: string, next: LuczorMode) {
  const previous = modeFor(conversationId)
  writeConversationSettings(conversationId, { mode: next })
  if (next !== 'unrestricted') defaultMode.value = next
  void persistActiveMode(defaultMode.value)
  if (previous !== next) invalidateExecutionScope({ conversationId }, 'execution_mode_changed')
}

const modeTitle = computed(() => {
  switch (mode.value) {
    case 'act':
      return allowUnrestricted.value
        ? 'Handeln: Tools mit Bestätigung. Steuerungsmodus wählen.'
        : 'Handeln: Tools mit Bestätigung. Vollzugriff ist administrativ deaktiviert.'
    case 'unrestricted':
      return 'Vollzugriff: alle Tools OHNE Rückfrage. Steuerungsmodus wählen.'
    default:
      return 'Beobachten: nur lesen. Steuerungsmodus wählen.'
  }
})

/* -------------------------------------------------
 * Tool audit log (from hidden tool messages)
 * ------------------------------------------------- */
const showAudit = ref(false)
// Context panel (goals + summaries) is collapsed by default for a chat-first UI.
const showContext = ref(false)
const activeWorkspace = ref<ProjectWorkspaceBinding | null>(null)
const workspaceRefresh = createWorkspaceRefresh({
  projectId: () => activeProjectId.value,
  principal: resolveWorkspacePrincipalId,
  load: getProjectWorkspace,
  apply: binding => {
    activeWorkspace.value = binding
  },
  failed: error => {
    activeWorkspace.value = null
    workspaceMessage.value = error instanceof Error ? error.message : String(error)
  },
})
const knownWorkspaceBindings = new Map<string, string>()
watch(
  () => activeWorkspace.value,
  binding => {
    if (!binding) return
    const identity = JSON.stringify([binding.rootPath, binding.gitRootPath, binding.status, binding.updatedAt])
    const previous = knownWorkspaceBindings.get(binding.projectId)
    if (previous !== undefined && previous !== identity) {
      invalidateExecutionScope({ projectId: binding.projectId }, 'execution_workspace_changed')
    }
    knownWorkspaceBindings.set(binding.projectId, identity)
  },
  { flush: 'sync' }
)

watch(activeProjectId, () => workspaceRefresh.invalidate(), { flush: 'sync' })
const invalidateWorkspaceIdentity = () => {
  workspaceRefresh.invalidate()
  activeWorkspace.value = null
}
const refreshWorkspaceIdentity = () => void refreshActiveWorkspace()
window.addEventListener('luczor:api-identity-changing', invalidateWorkspaceIdentity)
window.addEventListener('luczor:api-identity-changed', refreshWorkspaceIdentity)
onBeforeUnmount(() => {
  workspaceRefresh.dispose()
  window.removeEventListener('luczor:api-identity-changing', invalidateWorkspaceIdentity)
  window.removeEventListener('luczor:api-identity-changed', refreshWorkspaceIdentity)
})
const workspaceBusy = ref(false)
const workspaceMessage = ref('')
const localGraphStatus = ref<RepositoryGraphStatus>({
  status: 'unbound',
  files: 0,
  symbols: 0,
  edges: 0,
  skipped: 0,
})
const localGraphBusy = ref(false)
const localGraphMessage = ref('')
const repositoryExternalPolicy = ref<RepositoryExternalPolicy>('deny')
// Review inbox of the active project: true totals, author filter, paging, per-card and bulk actions.
const memoryInbox = createMemoryCandidateInbox({
  projectId: () => activeProjectId.value,
  standalone: () => standaloneChat.value,
  changed: () => void refreshStatus(),
})
const memoryAnalysisBusy = ref(false)
const memoryAnalysisMessage = ref('')
watch(activeProjectId, () => {
  memoryAnalysisMessage.value = ''
})

async function analyzeProjectMemories() {
  if (memoryAnalysisBusy.value) return
  memoryAnalysisBusy.value = true
  memoryAnalysisMessage.value = ''
  const projectId = activeProjectId.value
  try {
    const principalId = await requireRepositoryPrincipalId()
    const result = await luczorMemory.analyze('project', { projectId })
    if (projectId !== activeProjectId.value || principalId !== (await requireRepositoryPrincipalId())) return
    const report = result.local
    memoryAnalysisMessage.value = [
      `${report.analyzed} Erinnerungen geprüft · ${report.duplicates.length} mögliche Duplikatgruppen · ${report.possible_conflicts.length} mögliche Widersprüche.`,
      ...(result.serverUnavailable ? ['Serveranalyse momentan nicht verfügbar; lokale Prüfung angezeigt.'] : []),
      ...report.recommendations,
    ].join(' ')
  } catch {
    if (projectId === activeProjectId.value)
      memoryAnalysisMessage.value = 'Die Erinnerungsanalyse ist gerade nicht verfügbar.'
  } finally {
    memoryAnalysisBusy.value = false
  }
}

function workspacePathLabel(path: string): string {
  return path.replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '')
}

async function requireRepositoryPrincipalId(): Promise<string> {
  return resolveWorkspacePrincipalId()
}

async function refreshActiveWorkspace() {
  await workspaceRefresh.refresh()
}

/** Reloads the review inbox (keeps the pages already loaded); errors show inside the panel. */
async function refreshMemoryCandidates() {
  await memoryInbox.refresh()
}

async function refreshLocalGraphStatus() {
  try {
    const principalId = await requireRepositoryPrincipalId()
    localGraphStatus.value = await repositoryGraphStatus(principalId, activeProjectId.value)
  } catch (error) {
    localGraphStatus.value = {
      status: 'error',
      files: 0,
      symbols: 0,
      edges: 0,
      skipped: 0,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function bindAndIndexWorkspace(workspace: ProjectWorkspaceBinding) {
  if (!workspace.isGitRepository || localGraphBusy.value) return
  localGraphBusy.value = true
  localGraphMessage.value = 'Repository wird lokal gebunden …'
  try {
    const principalId = await requireRepositoryPrincipalId()
    await bindRepository(principalId, activeProjectId.value, workspace.gitRootPath ?? workspace.rootPath)
    localGraphMessage.value = 'Lokaler Index wird aufgebaut …'
    await indexRepository(principalId, activeProjectId.value)
    localGraphMessage.value = 'Lokaler Repository-Graph ist bereit.'
  } catch (error) {
    localGraphMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    localGraphBusy.value = false
    await refreshLocalGraphStatus()
  }
}

async function bindCurrentProjectWorkspace() {
  if (workspaceBusy.value || activeWorkspace.value) return
  workspaceBusy.value = true
  workspaceMessage.value = ''
  try {
    const rootPath = await selectProjectWorkspaceDirectory('Lokalen Ordner mit diesem Projekt verknüpfen')
    if (!rootPath) return
    const workspace = await bindProjectWorkspace(activeProjectId.value, rootPath)
    activeWorkspace.value = workspace
    workspaceMessage.value = 'Der Projektordner ist lokal zugeordnet.'
    if (workspace.isGitRepository) await bindAndIndexWorkspace(workspace)
  } catch (error) {
    workspaceMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    workspaceBusy.value = false
    await Promise.all([refreshActiveWorkspace(), refreshLocalGraphStatus()])
  }
}

/** Re-points an already bound project at another folder; the old graph index is dropped first. */
async function changeProjectWorkspace() {
  if (workspaceBusy.value || localGraphBusy.value || !activeWorkspace.value) return
  const projectId = activeProjectId.value
  const previous = activeWorkspace.value
  workspaceBusy.value = true
  workspaceMessage.value = ''
  try {
    const rootPath = await selectProjectWorkspaceDirectory('Anderen Ordner mit diesem Projekt verknüpfen')
    if (!rootPath || rootPath === previous.rootPath || activeProjectId.value !== projectId) return
    const principalId = await requireRepositoryPrincipalId()
    await unbindRepository(principalId, projectId, true)
    const workspace = await bindProjectWorkspace(projectId, rootPath)
    activeWorkspace.value = workspace
    workspaceMessage.value = 'Der Projektordner wurde gewechselt.'
    localGraphMessage.value = ''
    if (workspace.isGitRepository) await bindAndIndexWorkspace(workspace)
  } catch (error) {
    workspaceMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    workspaceBusy.value = false
    await Promise.all([refreshActiveWorkspace(), refreshLocalGraphStatus()])
  }
}

async function reindexRepository() {
  if (localGraphBusy.value || !activeWorkspace.value?.isGitRepository) return
  localGraphBusy.value = true
  localGraphMessage.value = 'Änderungen werden lokal indexiert …'
  try {
    const principalId = await requireRepositoryPrincipalId()
    await indexRepository(principalId, activeProjectId.value)
    localGraphMessage.value = 'Lokaler Repository-Graph ist aktuell.'
  } catch (error) {
    localGraphMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    localGraphBusy.value = false
    await refreshLocalGraphStatus()
  }
}

async function removeRepositoryBinding() {
  if (localGraphBusy.value || workspaceBusy.value || !activeWorkspace.value) return
  const projectId = activeProjectId.value
  const binding = activeWorkspace.value
  const ticket = executionGate.capture()
  workspaceBusy.value = true
  localGraphBusy.value = true
  try {
    const confirmation = await requestConfirmation(
      'Lokale Projektzuordnung lösen? Die Dateien im gewählten Ordner werden nicht verändert oder gelöscht.'
    )
    if (confirmation.error) throw new Error(confirmation.error)
    if (!confirmation.approved) return
    executionGate.assert(ticket)
    const principalId = await requireRepositoryPrincipalId()
    executionGate.assert(ticket)
    if (activeProjectId.value !== projectId || activeWorkspace.value !== binding) return
    await unbindRepository(principalId, projectId, true)
    executionGate.assert(ticket)
    await unbindProjectWorkspace(projectId, principalId)
    executionGate.assert(ticket)
    activeWorkspace.value = null
    workspaceMessage.value =
      'Die lokale Zuordnung und der Graph-Index wurden entfernt. Projektdateien blieben unverändert.'
    localGraphMessage.value = ''
  } catch (error) {
    workspaceMessage.value = error instanceof Error ? error.message : String(error)
  } finally {
    workspaceBusy.value = false
    localGraphBusy.value = false
    await Promise.all([refreshActiveWorkspace(), refreshLocalGraphStatus()])
  }
}

async function saveRepositoryPolicy(next?: RepositoryExternalPolicy) {
  if (next) repositoryExternalPolicy.value = next
  const settings = await Store.load('luczor.settings.json')
  await settings.set('repository_external_policy', repositoryExternalPolicy.value)
  await settings.save()
}

watch(
  activeProjectId,
  async () => {
    void voiceInputSession.stop()
    stopVoiceOutput()
    speechError.value = ''
    workspaceMessage.value = ''
    localGraphMessage.value = ''
    repositoryExternalPolicy.value = await getRepositoryExternalPolicy()
    await Promise.all([refreshActiveWorkspace(), refreshLocalGraphStatus(), refreshMemoryCandidates()])
  },
  { immediate: true }
)
const showChecklist = ref(false)
const activeChecklist = computed(() => getPlan(activeProjectId.value))
/* The two topbar toggles share the overlay's scroll area, so only one panel is open at a time. */
function toggleContextPanel() {
  showContext.value = !showContext.value
  if (showContext.value) showChecklist.value = false
}
function toggleChecklistPanel() {
  showChecklist.value = !showChecklist.value
  if (showChecklist.value) showContext.value = false
}

const toolAudit = computed(() => {
  const pid = activeProjectId.value
  return mutations
    .getProjectMessages(pid, { includeHidden: true })
    .filter(m => m.role === 'tool')
    .slice(-12)
    .reverse()
    .map(m => ({
      id: m.id,
      name: (m.meta as any)?.toolName ?? 'tool',
      ok: !!(m.parsed as any)?.ok,
      error: safeTrim((m.parsed as any)?.error),
      result: toolOutcomePreview(m),
      ts: m.ts,
    }))
})

/* -------------------------------------------------
 * Streamed envelope -> message rendering
 * ------------------------------------------------- */
function applyStreamedContent(pid: string, msgId: string, raw: string, done: boolean) {
  const presented = presentEnvelopeStream(raw, done)
  mutations.patchMessage(pid, msgId, {
    raw,
    parsed: presented.envelope,
    content: presented.content || (done && !presented.question ? 'Fertig.' : ''),
    meta: {
      isLoading: !done,
      serverSpeechAllowed: false,
      question: presented.question,
      bullets: presented.bullets,
      summary: presented.envelope?.summary ?? '',
    },
  })
  return Boolean(presented.content?.trim() || presented.question?.trim())
}

/** Click a suggestion chip -> send it as the next user message. */
function sendSuggestion(text: string) {
  const t = safeTrim(text)
  if (!t || conversationBusy.value) return
  input.value = t
  void send()
}

/** Persist the exchange to long-term memory (project scope). */
async function rememberExchange(
  pid: string,
  conversationId: string,
  userMessageId: string | undefined,
  assistantId: string,
  expectedPrincipalId: string,
  execution: ExecutionTicket,
  assistantRetentionAllowed: boolean
) {
  try {
    const prefs = await getMemoryPrefs()
    executionGate.assert(execution)
    if (!prefs.autoRemember) return
    const messages = mutations.getConversationMessages(pid, conversationId)
    const msg = messages.find(m => m.id === assistantId && m.role === 'assistant')
    const user = userMessageId ? messages.find(m => m.id === userMessageId && m.role === 'user') : undefined
    for (const item of [user, msg]) {
      if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue
      await captureAutomaticChatMemory(
        {
          projectId: pid,
          conversationId,
          expectedPrincipalId,
          runId: execution.scope?.runId,
          message: {
            id: item.id,
            role: item.role,
            content: item.content,
            ts: item.ts,
            dataPolicy: item.meta.retentionPolicy,
            ephemeral:
              item.role === 'user'
                ? !canPersistData(
                    item.meta.retentionPolicy ?? (item.meta.dataHandling === 'ephemeral' ? 'ephemeral' : 'syncable')
                  )
                : !assistantRetentionAllowed ||
                  !canPersistData(
                    item.meta.retentionPolicy ?? (item.meta.dataHandling === 'ephemeral' ? 'ephemeral' : 'syncable')
                  ),
          },
          phase: 'completed',
        },
        { assertCurrent: () => executionGate.assert(execution) }
      )
    }
    executionGate.assert(execution)
    await refreshMemoryCandidates()
    void refreshStatus()
  } catch (e) {
    console.warn('[memory] remember skipped:', e)
  }
}

/* -------------------------------------------------
 * Send
 * ------------------------------------------------- */
async function resumeWork(messageId: string) {
  const reference = Object.entries(continuations.value).find(([id]) => id === messageId)?.[1]
  if (!reference || conversationBusy.value) return
  try {
    await send(false, await prepareWorkingContext(reference, true))
  } catch (error) {
    pushToast(error instanceof Error ? error.message : 'Arbeitsstand kann nicht fortgesetzt werden.', 'error')
  }
}
async function currentArchivePrincipal(): Promise<string> {
  const account = await getVerifiedAccountSnapshot()
  return JSON.stringify([
    account?.serverInstance ?? 'device-local',
    account?.principalId ?? (await resolveWorkspacePrincipalId()),
  ])
}
async function prepareWorkingContext(reference: RunReference, review = false): Promise<ChatResume> {
  const ticket = executionGate.capture()
  const principalId = await currentArchivePrincipal()
  executionGate.assert(ticket)
  if (reference.scope.principalId !== principalId) throw new Error('Der Arbeitsstand gehört zu einem anderen Konto.')
  const workspace = isTauri() ? await getProjectWorkspace(reference.scope.projectId) : activeWorkspace.value
  executionGate.assert(ticket)
  if (workspace && workspace.status !== 'ready') throw new Error('Der Projektordner ist noch nicht verfügbar.')
  const prepared = await runCoordinator.prepareResume({
    ...reference.scope,
    sessionId: ticket.sessionId,
    generation: ticket.generation,
    workspaceBindingId: JSON.stringify([workspace?.rootPath ?? '', workspace?.updatedAt ?? '']),
    review,
  })
  executionGate.assert(ticket)
  if (prepared.status !== 'ready' || !prepared.checkpoint)
    throw new Error(
      prepared.status === 'needs_reread'
        ? 'Temporäre Quellen wurden nicht gespeichert. Den unterbrochenen Auftrag zuerst lesend prüfen.'
        : 'Der Arbeitsstand benötigt eine Prüfung: Projektzuordnung, Freigabe oder Schreibwirkung ist noch ungeklärt.'
    )
  return { checkpoint: prepared.checkpoint, messageId: reference.messageId, reference }
}
async function restoreWorkingContexts(
  activeGoals: ReadonlyMap<string, number>,
  ticket: ExecutionTicket
): Promise<void> {
  executionGate.assert(ticket)
  const principalId = await currentArchivePrincipal()
  executionGate.assert(ticket)
  const archived = await runCoordinator.listRecoverable(principalId)
  executionGate.assert(ticket)
  const available = archived
    .filter(run => {
      const project = state.projects.find(item => item.id === run.scope.projectId)
      const chat = mutations.getConversation(run.scope.conversationId)
      return (
        run.scope.principalId === principalId &&
        project &&
        !project.archivedAt &&
        canAccessCloudProject(project) &&
        chat &&
        !chat.archivedAt &&
        chat.projectId === project.id &&
        state.messages.some(message => message.id === run.messageId && message.conversationId === chat.id)
      )
    })
    .sort((left, right) => left.updatedAt - right.updatedAt)
  const restoredGoals = new Map<string, RunReference>()
  for (const run of available) restoredGoals.set(run.scope.conversationId, run)
  const updates: Array<{ chatId: string; revision: number; goal: GoalRunState }> = []
  for (const chat of state.conversations ?? []) {
    const goal = chat.autonomousGoal
    if (!goal || activeGoals.get(chat.id) !== goal.revision) continue
    const revision = goal.revision
    const reference = restoredGoals.get(chat.id)
    let safe = !goal.lastMessageId && goal.iterations === 0
    if (reference && (reference.messageId === goal.lastMessageId || reference.updatedAt >= goal.updatedAt)) {
      try {
        await prepareWorkingContext(reference)
        executionGate.assert(ticket)
        safe = reference.state !== 'waiting_approval'
      } catch {
        executionGate.assert(ticket)
        safe = false
      }
    }
    updates.push({
      chatId: chat.id,
      revision,
      goal: {
        ...goal,
        active: safe,
        status: 'waiting',
        revision: revision + 1,
        lastMessageId: safe && reference ? reference.messageId : goal.lastMessageId,
        reason: safe
          ? 'Arbeitsstand wiederhergestellt. Modell, Ordner und Berechtigungen werden vor der Fortsetzung geprüft.'
          : 'Arbeitsstand benötigt eine Prüfung; fehlende Quellen, Freigaben oder Schreibwirkungen werden nicht automatisch wiederholt.',
        updatedAt: Date.now(),
      },
    })
  }
  // Publish the complete result only after all asynchronous checks succeeded.
  executionGate.assert(ticket)
  continuations.value = Object.fromEntries(available.map(run => [run.messageId, run]))
  goalWorkingContexts.clear()
  for (const [id, reference] of restoredGoals) goalWorkingContexts.set(id, reference)
  for (const update of updates) {
    const chat = mutations.getConversation(update.chatId)
    if (chat?.autonomousGoal?.revision === update.revision) chat.autonomousGoal = update.goal
  }
}
type CapturedChatTurn = {
  dialog?: ConversationTurn
  diagnosticsScope?: string
  readOnlyReview: boolean
  pid: string
  conversationId: string
  principalId: string
  memoryPrincipalId: string
  userMessageId: string
  text: string
  prj: typeof activeProject.value
  workspace: ProjectWorkspaceBinding | null
  mode: LuczorMode
  execution: ExecutionTicket
  thinking: Pick<RunAgentOptions, 'thinkingTier' | 'thinkingConfig'>
  routeMode: ChatRouteMode
  /** Captured at admission for a Claude-led turn; later composer changes apply to the next turn. */
  claude?: { mode: ClaudeRouteMode; modelProfile: string | null }
  /** This turn repeats a request Claude did not answer; it runs on the local specialist. */
  handoff?: { reason: 'refusal' | 'manual'; category?: string }
  expectedLocalModelId: string | null
  inputSource: ComposerInputSource
  selectedImage?: File
}
const composerImage = computed(() =>
  activeProjectId.value && activeConversationId.value
    ? getChatPlaygroundState(activeProjectId.value, activeConversationId.value).mediaFiles?.chatImage
    : undefined
)
const attachedChatImage = computed(() => composerImage.value?.value)
function clearAttachedChatImage() {
  const slot = composerImage.value
  if (slot) slot.value = null
}
/** Everything a turn hands to the model besides the chat history itself — shared by send() and by
 * the context inspector's preview, so what the panel shows before sending is what actually goes out. */
async function collectContextFragments(opts: {
  origin?: 'chat' | 'inspector'
  pid: string
  conversationId: string
  text: string
  taskType: string
  project: Project | undefined
  workspace: ProjectWorkspaceBinding | null
  ticket: ExecutionTicket
}): Promise<{ fragments: PromptFragment[]; promptContext: PromptContextDetails }> {
  const { pid, conversationId, text, taskType, project: prj, workspace, ticket } = opts
  const contextFragments: PromptFragment[] = []
  const recentToolContext = buildRecentToolOutcomeContext(
    mutations.getConversationMessages(pid, conversationId, { includeHidden: true })
  )
  if (recentToolContext) {
    contextFragments.push({
      id: 'recent-tool-outcomes',
      source: 'tool',
      trust: 'untrusted_data',
      scope: 'session',
      egress: 'allowed',
      priority: 60,
      content: recentToolContext,
    })
  }

  // Keep the active plan in front of the model across turns.
  const detailedPlan = planningHub.get(pid)
  const planContext = detailedPlan?.plan
    ? JSON.stringify({ revision: detailedPlan.revision, status: detailedPlan.status, plan: detailedPlan.plan })
    : buildPlanContext(pid)
  if (planContext) {
    contextFragments.push({
      id: 'active-plan',
      source: 'project',
      trust: 'untrusted_data',
      scope: 'project',
      egress: detailedPlan?.plan ? 'local_only' : 'allowed',
      priority: 80,
      content: planContext,
    })
  }

  // Build one deterministic, bounded and redacted provider context. Absolute
  // workspace paths remain local; providers only ever receive @project.
  let promptContext: PromptContextDetails = { text: '', taskType }
  const memoryPrefs = await getMemoryPrefs().catch(() => ({ inject: true, injectCount: 5 }))
  try {
    if (prj) {
      const startContext = await backgroundPreparation.projectContext(prj, workspace, memoryPrefs, ticket)
      contextFragments.push(...startContext.sourceFragments)
    }
  } catch (error) {
    console.warn('[prompt] start context skipped:', error)
  }

  // Add query-specific Memory/Repository retrieval. Repository snippets enter
  // only after a fresh per-turn approval when the local policy requires it.
  try {
    {
      const taskContext = buildMemoryContextQuery({
        text,
        objective: mutations.getConversation(conversationId)?.goal,
        messages: mutations
          .getConversationMessages(pid, conversationId)
          .filter(message => message.visibility === 'visible' && !message.meta.isLoading)
          .map(message => ({
            role: message.role,
            content: message.content,
            ephemeral: !canPersistData(
              message.meta.retentionPolicy ?? (message.meta.dataHandling === 'ephemeral' ? 'ephemeral' : 'syncable')
            ),
          })),
      })
      promptContext = await buildLocalPromptContextDetails(pid, text, memoryPrefs.injectCount, taskType, opts.origin, {
        conversationId,
        taskContext,
        includeMemory: memoryPrefs.inject,
      })
      if (promptContext.fragments?.length) {
        contextFragments.push(...promptContext.fragments)
      } else if (promptContext.text) {
        contextFragments.push({
          id: 'query-context',
          source: 'repository',
          trust: 'untrusted_data',
          scope: 'project',
          egress: 'local_only',
          priority: 75,
          content: promptContext.text,
        })
      }
    }
  } catch (e) {
    console.warn('[context] query retrieval skipped:', e)
  }
  if (workspace?.rootPath)
    contextFragments.push({
      id: 'local-workspace-path',
      source: 'project',
      trust: 'policy',
      scope: 'workspace',
      egress: 'local_only',
      priority: 100,
      content: `Lokaler Projektordner: ${workspace.rootPath}`,
    })
  return { fragments: contextFragments, promptContext }
}
const lastRunContext = ref<ContextSnapshot | null>(null)
const contextTab = ref<'start' | 'run' | 'project'>('start')
/** Tool calls that belong to the run the inspector is showing. */
const lastRunTools = computed(() => {
  const run = lastRunContext.value
  if (!run?.messageId) return []
  const message = mutations.getProjectMessages(run.projectId).find(item => item.id === run.messageId)
  return message ? messageTools(message) : []
})
const contextPreview = ref<ContextSnapshot | null>(null)
const contextPreviewBusy = ref(false)
const contextPreviewError = ref('')
function contextModelBudget() {
  const release = localInferenceCoordinator
    .status()
    .manifest?.models.find(model => model.id === modelUsageSettings.value.localModelId)
  return release ? Math.min(release.contextLimit ?? 32768, release.runtime?.maxContextTokens ?? 32768) : undefined
}
let contextPreviewTimer: ReturnType<typeof setTimeout> | undefined
let contextPreviewGeneration = 0
/** Assemble the start context for the current draft exactly like send() would, without sending. */
async function refreshContextPreview() {
  const generation = ++contextPreviewGeneration
  const pid = activeProjectId.value
  const conversationId = activeConversationId.value
  const text = input.value.trim()
  const prj = projects.value.find(project => project.id === pid)
  const workspace = activeWorkspace.value?.projectId === pid ? { ...activeWorkspace.value } : null
  contextPreviewBusy.value = true
  contextPreviewError.value = ''
  try {
    const taskType = inferTaskType(text)
    const gathered = await collectContextFragments({
      pid,
      conversationId,
      text,
      taskType,
      project: prj,
      workspace,
      ticket: executionGate.capture(),
      origin: 'inspector',
    })
    // Preview only: without the native bridge (browser preview) the account lookup is unavailable,
    // so fall back to a device-local scope rather than showing nothing.
    const accountScope = await getVerifiedAccountSnapshot().catch(() => null)
    const principalId = accountScope?.principalId ?? (await resolveWorkspacePrincipalId().catch(() => 'device-local'))
    const scopeKey: ContextScopeKey = {
      principalId,
      serverInstance: accountScope?.serverInstance ?? 'device-local',
      projectId: pid,
      workspaceBindingId: JSON.stringify([workspace?.rootPath ?? '', workspace?.updatedAt ?? '']),
      sessionId: 'preview',
      taskType,
    }
    const previewHistory = mutations.getConversationMessages(pid, conversationId)
    const packages = await planContext({
      scopeKey,
      fragments: gathered.fragments,
      query: text,
      local: {
        windowTokens: contextModelBudget(),
        history: conversationHistoryForInference(previewHistory, 'local').messages,
      },
      external: { history: conversationHistoryForInference(previewHistory, 'external').messages },
    })
    if (generation !== contextPreviewGeneration) return
    contextPreview.value = {
      kind: 'preview',
      at: Date.now(),
      projectId: pid,
      conversationId,
      taskType,
      prompt: text,
      fragments: gathered.fragments,
      local: packages.local,
      external: packages.external,
      retrieval: gathered.promptContext,
      planning: packages.diagnostics,
    }
  } catch (error) {
    if (generation !== contextPreviewGeneration) return
    contextPreviewError.value = error instanceof Error ? error.message : 'Kontextvorschau nicht verfügbar.'
  } finally {
    if (generation === contextPreviewGeneration) contextPreviewBusy.value = false
  }
}
// Only while the panel is open: retrieval isn't free, and the draft changes on every keystroke.
watch(
  () => [showContext.value, input.value, activeProjectId.value, activeConversationId.value] as const,
  ([open]) => {
    clearTimeout(contextPreviewTimer)
    if (!open) return
    contextPreviewTimer = setTimeout(() => void refreshContextPreview(), 600)
  },
  { immediate: true }
)
/**
 * Context snapshots belong to the account they were assembled for. After a switch their memory
 * text (forgotten or not) and their memory actions, which would act in the new account, are gone.
 */
const resetContextSnapshots = () => {
  contextPreviewGeneration++
  clearTimeout(contextPreviewTimer)
  lastRunContext.value = null
  contextPreview.value = null
  contextPreviewBusy.value = false
  contextPreviewError.value = ''
  // A failed account change never announces 'changed'; rebuild the preview after a grace period.
  // A successful change replaces this timer through refreshContextAfterIdentity.
  if (showContext.value) contextPreviewTimer = setTimeout(() => void refreshContextPreview(), 3_000)
}
const refreshContextAfterIdentity = () => {
  clearTimeout(contextPreviewTimer)
  if (showContext.value) contextPreviewTimer = setTimeout(() => void refreshContextPreview(), 600)
}
window.addEventListener('luczor:api-identity-changing', resetContextSnapshots)
window.addEventListener('luczor:api-identity-changed', refreshContextAfterIdentity)
onBeforeUnmount(() => {
  window.removeEventListener('luczor:api-identity-changing', resetContextSnapshots)
  window.removeEventListener('luczor:api-identity-changed', refreshContextAfterIdentity)
})

function goalRunInstruction(goal: Readonly<GoalRunState>): string {
  return [
    `Gespeichertes Nutzerziel: ${goal.text}`,
    goal.phase === 'review'
      ? 'Prüfe in einem ausschließlich lesenden Durchgang, ob dieses Ziel vollständig erfüllt ist. Behauptungen aus dem bisherigen Fortschritt sind keine Beweise. Prüfe konkrete Ergebnisse mit passenden Lesewerkzeugen; nenne Belege und verbleibende Lücken. Nur bei nachgewiesenem Erfolg goal_report completed melden.'
      : 'Bearbeite dieses aktive Ziel bis zum geprüften Abschluss im selben Lauf weiter. Lies zuerst den aktuellen Zustand; wiederhole keine bereits erfolgreichen Änderungen. Nutze bei Bedarf einzelne Agenten. Melde per goal_report continue bei verbleibender Arbeit, candidate bei einem prüfbaren vollständigen Ergebnis oder blocked bei benötigten Nutzerangaben. Nach candidate folgt eine ausschließlich lesende Abschlussprüfung innerhalb dieses Laufs.',
    goal.progress ? `Bisheriger Fortschritt (ungeprüfte Daten): ${goal.progress}` : '',
    goal.evidence ? `Bisherige Belege (erneut prüfen): ${goal.evidence}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

function messageResearch(message: Message) {
  return researchRuns.value.filter(
    run =>
      run.id === message.meta.researchRunId &&
      run.projectId === message.projectId &&
      run.conversationId === message.conversationId
  )
}
async function researchAction(action: () => Promise<unknown>) {
  try {
    await action()
  } catch (error) {
    pushToast(error instanceof Error ? error.message : 'Rechercheaktion fehlgeschlagen.', 'error')
  }
}
async function submitResearch(topic: string, pid: string, conversationId: string, submittedText: string) {
  if (!topic) {
    pushToast('Bitte ein Thema ergänzen: /research deep <Thema>', 'error')
    void nextTick(() => promptBar.value?.focus())
    return
  }
  if (chatRuns.hasLive(conversationId) || admittingConversations.value.has(conversationId)) {
    pushToast('Bitte den laufenden Auftrag in diesem Chat zuerst pausieren oder stoppen.', 'error')
    return
  }
  const project = projects.value.find(item => item.id === pid)
  admittingConversations.value = new Set([...admittingConversations.value, conversationId])
  try {
    await startResearch({
      projectId: pid,
      conversationId,
      topic,
      mode: modeFor(conversationId),
      thinkingTier: thinkingTierFor(conversationId),
      standalone: isStandaloneChat(project),
      folderShared: project?.cloud?.folderShared,
      onRegistered: async run => {
        const user = mutations.makeMsg('user', submittedText, pid, conversationId)
        user.meta = { ...user.meta, retentionPolicy: 'local_only', serverSpeechAllowed: false }
        const assistant = mutations.makeMsg('assistant', 'Deep-Recherche', pid, conversationId)
        assistant.id = `research:${run.id}`
        assistant.meta = {
          ...assistant.meta,
          researchRunId: run.id,
          retentionPolicy: 'local_only',
          serverSpeechAllowed: false,
        }
        mutations.addMessage(user)
        mutations.addMessage(assistant)
        const chat = mutations.getConversation(conversationId)
        if (chat) {
          chat.updatedAt = Date.now()
          if (chat.title === 'Neuer Chat') chat.title = topic.slice(0, 80)
          if (chat.draft === submittedText) chat.draft = ''
        }
        if (activeConversationId.value === conversationId && input.value === submittedText) input.value = ''
        await saveAppStateStrict(state)
        void nextTick(autoGrow)
      },
    })
  } finally {
    admittingConversations.value = new Set([...admittingConversations.value].filter(id => id !== conversationId))
  }
}
async function send(
  automaticVoice = false,
  resume?: ChatResume,
  miniInput?: { text: string; projectId: string; conversationId?: string },
  goalInput?: { state: GoalRunState; signal: AbortSignal },
  dialog?: ConversationTurn
): Promise<GoalStepResult | undefined> {
  if (!appInitialized.value || appQuitting.value || hud.killSwitch) return
  const admissionEpoch = agentStopEpoch
  const pid = miniInput?.projectId ?? activeProjectId.value
  if (!projects.value.some(item => item.id === pid) || (deletingProject.value && deletion.value?.project.id === pid))
    return
  // A goal round targets its own chat even while another chat or project is shown.
  const conversationId = miniInput?.conversationId ?? mutations.getActiveConversationId(pid)
  if (mutations.getConversation(conversationId)?.projectId !== pid) return
  if (
    dialog &&
    (!voiceConversation.isCurrent(dialog) || dialog.projectId !== pid || dialog.conversationId !== conversationId)
  )
    return
  if (!dialog && dialogView.value.active && conversationId === activeConversationId.value) voiceConversation.stop()
  const selectedImageSlot = !resume && !goalInput && !miniInput && !dialog ? composerImage.value : undefined
  const selectedImage = selectedImageSlot?.value ?? undefined
  const submittedText = dialog?.text ?? miniInput?.text ?? input.value
  const research = !dialog && !selectedImage && !resume && !goalInput ? parseResearchEntry(submittedText) : null
  if (research) {
    await researchAction(() => submitResearch(research.topic, pid, conversationId, submittedText))
    return
  }
  const submission = captureChatSubmission({
    projectId: pid,
    conversationId,
    text: submittedText,
    messages: mutations.getConversationMessages(pid, conversationId),
    continuation: resume,
    goal: !!goalInput,
  })
  const rawText = submission.text
  if (!rawText || admittingConversations.value.has(conversationId)) return
  const command = selectedImage || dialog ? null : planningCommandObjective(rawText)
  const text = command === null ? rawText : planningDiscussionMessage(command)
  const runId = crypto.randomUUID()
  dialog?.bindRun(runId)
  let workspace: ProjectWorkspaceBinding | null =
    activeWorkspace.value?.projectId === pid ? { ...activeWorkspace.value } : null
  if (!workspace && miniInput?.conversationId) {
    // A goal round of a chat in another project still needs that project's folder binding.
    workspace = isTauri() ? await getProjectWorkspace(pid).catch(() => null) : null
    if (
      !projects.value.some(item => item.id === pid) ||
      (deletingProject.value && deletion.value?.project.id === pid) ||
      admittingConversations.value.has(conversationId) ||
      appQuitting.value ||
      hud.killSwitch ||
      admissionEpoch !== agentStopEpoch
    )
      return
  }
  const turnMode = modeFor(conversationId)
  const execution = executionGate.capture(
    dialog?.signal ?? goalInput?.signal,
    {
      projectId: pid,
      conversationId,
      runId,
      workspaceBindingId: JSON.stringify([workspace?.rootPath ?? '', workspace?.updatedAt ?? '']),
    },
    turnMode
  )
  const prj = projects.value.find(project => project.id === pid)
  const handoff = !resume && !goalInput && !dialog ? pendingHandoffs.get(conversationId) : undefined
  if (!dialog) pendingHandoffs.delete(conversationId)
  // Goal rounds, continuations and repeated hand-over requests always run on the local model.
  const admittedRouteMode: ChatRouteMode = selectedImage || resume || handoff ? 'local' : routeModeFor(conversationId)
  const claudeRouteMode = !goalInput && isClaudeRouteMode(admittedRouteMode) ? admittedRouteMode : undefined
  const captured: CapturedChatTurn = {
    dialog,
    readOnlyReview:
      recoveryReviewDraft.value?.conversationId === conversationId && recoveryReviewDraft.value?.text === text,
    pid,
    conversationId,
    principalId: '',
    memoryPrincipalId: '',
    userMessageId: '',
    text,
    prj: prj ? JSON.parse(JSON.stringify(prj)) : undefined,
    workspace,
    execution,
    mode: turnMode,
    thinking: resume?.checkpoint.thinkingTier
      ? { thinkingTier: resume.checkpoint.thinkingTier, thinkingConfig: resume.checkpoint.thinkingConfig }
      : captureThinking(thinkingTierFor(conversationId)),
    routeMode: claudeRouteMode ?? (isClaudeRouteMode(admittedRouteMode) ? 'local' : admittedRouteMode),
    claude: claudeRouteMode
      ? { mode: claudeRouteMode, modelProfile: claudeModelFor(conversationId)?.id ?? null }
      : undefined,
    handoff,
    expectedLocalModelId: modelUsageSettings.value.localModelId,
    inputSource: dialog ? 'hands_free' : miniInput || !submission.consumesDraft ? 'keyboard' : consumeInputSource(),
    selectedImage,
  }
  admittingConversations.value = new Set([...admittingConversations.value, conversationId])
  let responseStarted = false
  try {
    if (!goalInput && autonomousGoal.isRunning(conversationId)) await autonomousGoal.interrupt(conversationId)
    executionGate.assert(execution)
    captured.principalId = await resolveWorkspacePrincipalId()
    if (captured.dialog && captured.principalId !== captured.dialog.principalId) {
      voiceConversation.stop()
      return
    }
    const memoryAccount = await getVerifiedAccountSnapshot()
    if ((memoryAccount?.principalId ?? (await resolveWorkspacePrincipalId())) !== captured.principalId)
      throw new Error('Das Benutzerkonto des Auftrags hat sich geändert.')
    // Workspace bindings use an OS-key-derived device namespace; the encrypted
    // memory store keeps its existing device-local namespace without an account.
    captured.memoryPrincipalId = memoryAccount?.principalId ?? 'device-local'
    executionGate.assert(execution)
    if (!automaticVoice) void voiceInputSession.stop()
    if (!submission.createsUserMessage) {
      // The saved goal is the instruction. Capture the existing transcript boundary
      // without manufacturing another user turn for each autonomous section.
      captured.userMessageId = submission.historyBoundaryMessageId
    } else {
      const userMsg = mutations.makeMsg('user', text, pid, conversationId)
      userMsg.meta = {
        ...userMsg.meta,
        runId,
        conversationId,
        inputSource: captured.inputSource,
        thinkingTier: captured.thinking.thinkingTier,
        ...(selectedImage ? { dataHandling: 'ephemeral', retentionPolicy: 'ephemeral' } : {}),
      }
      captured.userMessageId = userMsg.id
      mutations.addMessage(userMsg)
    }
    // Keep the submitted request on disk before the journal can admit any effects.
    await saveAppStateStrict(state)
    executionGate.assert(execution)
    if (submission.createsUserMessage) {
      const user = mutations
        .getConversationMessages(pid, conversationId)
        .find(item => item.id === captured.userMessageId)
      if (user && !selectedImage && !dialog)
        void captureAutomaticChatMemory(
          {
            projectId: pid,
            conversationId,
            expectedPrincipalId: captured.memoryPrincipalId,
            runId,
            message: {
              id: user.id,
              role: 'user',
              content: user.content,
              ts: user.ts,
              dataPolicy: user.meta.retentionPolicy,
              ephemeral: !canPersistData(
                user.meta.retentionPolicy ?? (user.meta.dataHandling === 'ephemeral' ? 'ephemeral' : 'syncable')
              ),
            },
            phase: 'submitted',
          },
          { assertCurrent: () => executionGate.assert(execution) }
        )
          // A stopped turn skips the exchange capture and its refresh; a suggestion stored now must
          // still reach the review list and its count.
          .then(stored => {
            if (stored) void refreshMemoryCandidates()
          })
          .catch(() => undefined)
      // Older controls must not restart a superseded user request.
      const obsolete = new Set(mutations.getConversationMessages(pid, conversationId).map(item => item.id))
      for (const [id, reference] of Object.entries(continuations.value))
        if (obsolete.has(id)) await runCoordinator.setState(reference.scope, 'completed')
      continuations.value = Object.fromEntries(Object.entries(continuations.value).filter(([id]) => !obsolete.has(id)))
      goalWorkingContexts.delete(conversationId)
    }
    if (
      submission.consumesDraft &&
      !dialog &&
      !miniInput &&
      activeConversationId.value === conversationId &&
      input.value === submittedText
    )
      input.value = ''
    const chat = state.conversations?.find(item => item.id === conversationId)
    if (chat) {
      if (submission.consumesDraft && !dialog) chat.draft = ''
      chat.updatedAt = Date.now()
      if (chat.title === 'Neuer Chat') chat.title = text.slice(0, 80)
    }
    void nextTick(autoGrow)
    if (!dialog) void playSfx('submit')
    const diagnosticsScope = await traceEnabled()
      .then(enabled => (enabled ? debugScope() : undefined))
      .catch(() => undefined)
    captured.diagnosticsScope = diagnosticsScope
    executionGate.assert(execution)
    if (diagnosticsScope && dialog)
      dialog.timing.observe((stage, elapsedMs) => {
        void recordTrace('conversation.timing', { runId, stage, elapsedMs }, diagnosticsScope)
      })
    if (selectedImage && selectedImageSlot?.value === selectedImage) selectedImageSlot.value = null
    const result = chatRuns.submit(
      { principalId: captured.principalId, projectId: pid, conversationId, runId },
      async handle => {
        responseStarted = true
        if (
          !captured.selectedImage &&
          !captured.dialog &&
          !goalInput &&
          mutations.getConversation(conversationId)?.autonomousGoal?.active
        ) {
          let invoked = false
          let outcome: GoalStepResult | undefined
          await autonomousGoal.runAttached(conversationId, async (goal, signal) => {
            invoked = true
            handle.signal.throwIfAborted()
            executionGate.assert(execution)
            outcome = await executeChatTurn(captured, handle, resume, { state: goal, signal, foreground: true })
            if (!outcome) throw new Error('Der angehängte Zielauftrag lieferte keinen Status.')
            return outcome
          })
          if (invoked) return outcome
        }
        return executeChatTurn(captured, handle, resume, goalInput)
      },
      execution.signal,
      diagnosticsScope ? event => recordTrace('run.terminal', event, diagnosticsScope) : undefined
    )
    // A second message may be queued for this conversation; it cannot execute concurrently.
    if (admissionEpoch === agentStopEpoch)
      admittingConversations.value = new Set([...admittingConversations.value].filter(id => id !== conversationId))
    return await result
  } catch (error) {
    if (!responseStarted && !execution.signal.aborted) {
      const failure = mutations.makeMsg(
        'assistant',
        'Der Auftrag konnte nicht sicher gespeichert oder gestartet werden. Deine Nachricht bleibt erhalten. ' +
          (error instanceof Error ? error.message : 'Bitte erneut versuchen.'),
        pid,
        conversationId
      )
      failure.meta = { ...failure.meta, runId, conversationId, dataHandling: 'ephemeral' }
      mutations.addMessage(failure)
    }
    if (goalInput || dialog) throw error
  } finally {
    if (admissionEpoch === agentStopEpoch)
      admittingConversations.value = new Set([...admittingConversations.value].filter(id => id !== conversationId))
  }
}
async function executeChatTurn(
  captured: CapturedChatTurn,
  handle: ChatRunHandle,
  resume?: ChatResume,
  goalInput?: { state: GoalRunState; signal: AbortSignal; foreground?: boolean }
): Promise<GoalStepResult | undefined> {
  const { pid, conversationId, text, prj, workspace, inputSource } = captured
  const dialog = captured.dialog
  const dialogueOnly = !!dialog && !dialog.allowTools
  const turnExecution = {
    ...captured.execution,
    signal: AbortSignal.any([captured.execution.signal, handle.signal, ...(goalInput ? [goalInput.signal] : [])]),
  }
  const turnThinking = captured.thinking
  const imageSource =
    captured.selectedImage || resume || goalInput || captured.readOnlyReview || dialogueOnly
      ? undefined
      : requestedImageSource(text)
  // A Claude-led turn is prepared exactly like a local-only turn, so a hand-over to the
  // local specialist needs nothing rebuilt; the Claude run itself gets its own options.
  const turnRouteMode: 'local' | 'auto' | 'external' = isClaudeRouteMode(captured.routeMode)
    ? 'local'
    : imageSource === 'camera' && captured.routeMode === 'auto'
      ? 'local'
      : captured.routeMode
  const externalFallbackAllowed = turnRouteMode !== 'local'
  const turnTeamPreset = teamPresetForRouteMode(turnRouteMode)
  const taskType = inferTaskType(text)
  const turnSpeechGeneration = speechGeneration
  const turnStopEpoch = agentStopEpoch
  const isVisible = () => turnStopEpoch === agentStopEpoch && activeConversationId.value === conversationId
  const camera =
    imageSource === 'camera'
      ? cameraForChat(pid, conversationId, () => isVisible() && activeProjectId.value === pid && !hud.killSwitch)
      : undefined
  const assistant = mutations.makeMsg('assistant', '', pid, conversationId)
  dialog?.bindAnswer(assistant.id)
  assistant.raw = ''
  assistant.parsed = null
  assistant.meta = {
    ...assistant.meta,
    runId: handle.runId,
    conversationId,
    serverSpeechAllowed: false,
    dataHandling: 'ephemeral',
    retentionPolicy: 'ephemeral',
    activity: createChatActivity(assistant.ts),
    commentary: [],
  }
  mutations.addMessage(assistant)
  const speechScope = `${pid}:${assistant.id}:${turnSpeechGeneration}`
  if (isVisible()) activeSpeechScope = { id: speechScope, projectId: pid, generation: turnSpeechGeneration, dialog }
  const progressiveSpeech = createProgressiveCommentary({
    conversation: !!dialog,
    scope: speechScope,
    answerKey: `${assistant.id}:answer`,
    queue: commentarySpeech,
    readMessage: () => mutations.getProjectMessages(pid).find(message => message.id === assistant.id),
  })
  if (isVisible() && !dialog)
    void commentarySpeech.enqueueStatus({ scope: speechScope, key: 'context', text: 'Kontext vorbereiten' })
  let checkpointMemoryPrincipal = ''
  let latestPublicCheckpoint = ''
  let latestPublicCheckpointSegment: string | undefined
  let archiveScope: RunArchiveScope | undefined
  // The strictest policy this turn is known to have reached (context, every policy the run reports,
  // archived checkpoints). The message starts as `ephemeral` only until the run ends; a failed or
  // stopped turn settles on this value instead, never on anything weaker than the run reached.
  let turnDataPolicy: SharedDataPolicy | undefined
  // Set once the success path stored the run's own final classification; a later error keeps it.
  let turnSettled = false

  const retainMemoryCheckpoint = (content: string, final = false, segmentId?: string): Promise<unknown> => {
    if (dialog || !checkpointMemoryPrincipal || !content.trim()) return Promise.resolve()
    // Only source-safe public prose reaches this callback. Local/private tool
    // evidence can contain transient data; paraphrasing must not remove that protection.
    return captureAutomaticChatMemory(
      {
        projectId: pid,
        conversationId,
        expectedPrincipalId: checkpointMemoryPrincipal,
        runId: handle.runId,
        message: { id: assistant.id, role: 'assistant', content, ts: assistant.ts, segmentId },
        phase: final && !segmentId ? 'completed' : 'progress',
      },
      { assertCurrent: () => executionGate.assert(turnExecution) }
    ).catch(() => {
      // Memory is best-effort; never replace a chat result with a checkpoint error.
    })
  }

  try {
    await saveAppStateStrict(state)
    await handle.setMessage(assistant.id)
    if (isVisible()) await forceScroll('auto')
    await nextTick()
    executionGate.assert(turnExecution)
    const monitorBlocker =
      imageSource === 'desktop' && isTauri()
        ? await loadDesktopControl()
            .then(status => desktopCaptureBlocker(status))
            .catch(() => 'desktop_control_monitors_unavailable' as const)
        : undefined
    executionGate.assert(turnExecution)
    const cameraStatus = camera?.status()
    const cameraBlocker =
      cameraStatus && (captured.claude || turnRouteMode !== 'local')
        ? 'Wähle für den Kamerazugriff im Chat „Lokal“. Die Medienvorschau kannst du direkt öffnen.'
        : cameraStatus && cameraStatus.state !== 'live'
          ? cameraStatusMessage(cameraStatus)
          : undefined
    if (cameraBlocker || monitorBlocker) {
      const answer = monitorBlocker ? desktopControlError(monitorBlocker) : cameraBlocker!
      await handle.interrupt(answer, monitorBlocker ?? 'camera_user_action_required')
      executionGate.assert(turnExecution)
      mutations.patchMessage(pid, assistant.id, {
        content: answer,
        raw: answer,
        meta: {
          isLoading: false,
          activity: undefined,
          retentionPolicy: 'local_only',
          imageSourceAction: monitorBlocker ? 'monitor' : 'camera',
        },
      })
      await saveAppStateStrict(state)
      return
    }
    startAssistantLoading(pid, assistant.id)
    if (
      captured.routeMode !== 'external' &&
      !captured.claude &&
      modelUsageSettings.value.localModelId !== captured.expectedLocalModelId
    ) {
      await handle.interrupt(
        'Die Modellauswahl hat sich während der Warteschlange geändert. Auftrag ausdrücklich mit der gewünschten Auswahl fortsetzen.'
      )
      throw new Error(
        'Die Modellauswahl wurde seit dem Einreihen geändert. Nachricht bleibt erhalten; bitte mit der gewünschten Auswahl erneut starten.'
      )
    }
    const conversationMessages = mutations.getConversationMessages(pid, conversationId)
    const boundary = conversationMessages.findIndex(message => message.id === captured.userMessageId)
    // An answer is stamped when its run starts, so the answer of a run that waited in the queue sorts
    // after a request admitted meanwhile. Put each such answer back behind its own request; requests
    // admitted later and this turn's own placeholder stay out.
    const laterAnswers = conversationMessages
      .slice(boundary + 1)
      .filter(message => message.role === 'assistant' && message.id !== assistant.id)
    const fullHistory = conversationMessages
      .slice(0, boundary + 1)
      .flatMap(message => [
        message,
        ...(message.role === 'user' && message.meta.runId
          ? laterAnswers.filter(answer => answer.meta.runId === message.meta.runId)
          : []),
      ])
    // Device-local answers remain available to the next local request. External
    // requests get their own projection and never inherit that private history.
    const historyOptions = {
      playback: dialog?.playback,
      initialUserContext: goalInput?.state.text ?? mutations.getConversation(conversationId)?.goal,
    }
    const localHistory = conversationHistoryForInference(fullHistory, 'local', historyOptions)
    // A Claude-led chat keeps its own earlier turns, including those built on tool results.
    // Turns the local specialist took over stay out of every provider request.
    const externalHistory = conversationHistoryForInference(
      fullHistory,
      'external',
      captured.claude
        ? {
            ...historyOptions,
            keepEphemeral: message =>
              message.role === 'assistant' && message.meta.inferenceTarget === 'laravel_proxy' && !message.meta.handoff,
          }
        : historyOptions
    )
    const settingsStore = await Store.load('luczor.settings.json')
    const historyBudget = clampNumber(
      (await settingsStore.get<number>('client_history_token_budget')) ?? DEFAULT_EXTERNAL_HISTORY_TOKENS,
      400,
      MAX_EXTERNAL_HISTORY_TOKENS
    )
    // Retain originals locally. The per-request budget selects excerpts later.
    const experimentalFlashNext = (await settingsStore.get<boolean>(FLASH_EXPERIMENT_SETTING_KEY)) === true
    const history = fitRequestContext(externalHistory.messages, [], {
      targetTokens: historyBudget,
      summarizeWithoutReader: true,
    }).messages

    const gathered = await collectContextFragments({
      pid,
      conversationId,
      text,
      taskType,
      project: prj,
      workspace,
      ticket: turnExecution,
    })
    const contextFragments = gathered.fragments
    const promptContext = gathered.promptContext
    const accountScope = await getVerifiedAccountSnapshot()
    executionGate.assert(turnExecution)
    if ((accountScope?.principalId ?? (await resolveWorkspacePrincipalId())) !== captured.principalId)
      throw new Error('Das Benutzerkonto des Auftrags hat sich geändert.')
    const scopeKey: ContextScopeKey = {
      principalId: accountScope?.principalId ?? (await resolveWorkspacePrincipalId()),
      serverInstance: accountScope?.serverInstance ?? 'device-local',
      projectId: pid,
      workspaceBindingId: JSON.stringify([workspace?.rootPath ?? '', workspace?.updatedAt ?? '']),
      sessionId: assistant.id,
      taskType,
    }
    const principalScopeId = JSON.stringify([scopeKey.serverInstance, scopeKey.principalId])
    archiveScope = { principalId: principalScopeId, projectId: pid, conversationId, runId: handle.runId }
    const assertArchiveAccess = async () => {
      executionGate.assert(turnExecution)
      const principal = await currentArchivePrincipal()
      executionGate.assert(turnExecution)
      if (
        principal !== principalScopeId ||
        !state.projects.some(project => project.id === pid) ||
        mutations.getConversation(conversationId)?.projectId !== pid
      )
        throw new Error('Das lokale Archiv gehört nicht mehr zum Konto oder Chat dieses Auftrags.')
    }
    const archivedHistory = runCoordinator.historySource(archiveScope, assertArchiveAccess)
    checkpointMemoryPrincipal = accountScope?.principalId ?? 'device-local'
    let taskCreateRecoveryReady = true
    const pendingTaskCreateVerifications = await loadPendingTaskCreates(principalScopeId, pid).catch(error => {
      taskCreateRecoveryReady = false
      console.warn('[task-create] recovery ledger unavailable:', error)
      return []
    })
    executionGate.assert(turnExecution)
    const packages = await planContext({
      scopeKey,
      fragments: contextFragments,
      query: text,
      local: { windowTokens: contextModelBudget(), history: localHistory.messages },
      external: { history },
    })
    executionGate.assert(turnExecution)
    lastRunContext.value = {
      kind: 'run',
      at: Date.now(),
      projectId: pid,
      conversationId,
      messageId: assistant.id,
      taskType,
      prompt: text,
      fragments: contextFragments,
      local: packages.local,
      external: packages.external,
      retrieval: promptContext,
      planning: packages.diagnostics,
    }
    const observeContextRequest = createContextUsageObserver(contextFragments, packages)
    const systemPreamble = dialogueOnly
      ? buildDialogPreamble(prj?.name ?? pid, appearance.assistantName)
      : [buildSystemPreamble(captured.mode, prj?.name ?? pid, appearance.assistantName), dialog ? DIALOG_PROMPT : '']
          .filter(Boolean)
          .join('\n\n')
    const baseMessages: WireMessage[] = [
      {
        role: 'system',
        content: composeProviderSystemPrompt(systemPreamble, packages.local.text),
      },
      ...sanitizeInferenceMessagesForTarget(localConversationHistory(localHistory.messages), 'local_llama_cpp'),
    ]
    const externalBaseMessages: WireMessage[] = [
      {
        role: 'system',
        content: composeProviderSystemPrompt(systemPreamble, packages.external.text),
      },
      ...sanitizeInferenceMessagesForTarget(history, 'laravel_proxy'),
    ]

    if (goalInput) {
      // Detailed goal progress may contain local evidence. It never enters the external packet.
      const localGoal = sanitizeInferenceMessagesForTarget(
        [{ role: 'user', content: goalRunInstruction(goalInput.state) }],
        'local_llama_cpp'
      )[0]!
      if (goalInput.foreground && baseMessages.at(-1)?.role === 'user')
        baseMessages.at(-1)!.content += `\n\n${localGoal.content}`
      else baseMessages.push(localGoal)
      if (!goalInput.foreground)
        externalBaseMessages.push({ role: 'user', content: `Gespeichertes Nutzerziel: ${goalInput.state.text}` })
    }
    let reportedGoal: Omit<GoalStepResult, 'messageId' | 'fingerprint'> | undefined

    let streamStarted = false
    let firstVisibleOutputRecorded = false
    executionGate.assert(turnExecution)
    turnExecution.signal.throwIfAborted()
    if (isVisible() && !dialog) void playSfx('loading')
    let turnHandoff: ClaudeTurnHandoff | undefined
    const markTurnLocalOnly = () => {
      // The request Claude did not answer stays on this device and out of every later provider packet.
      if (captured.userMessageId)
        mutations.patchMessage(pid, captured.userMessageId, { meta: { dataHandling: 'ephemeral' } })
    }
    /** Local turns run unchanged. A Claude-led turn gets its own gateway and, if declined, a hand-over. */
    const runTurn = async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (!captured.claude) return runAgent(options)
      const model = claudeMainPolicy.value.models.find(item => item.id === captured.claude!.modelProfile)
      if (!claudeModesUsable.value || !model)
        throw new Error(
          'Claude ist für diesen Auftrag nicht mehr verfügbar. Bitte den Zugang unter Einstellungen → Claude API prüfen oder den Modus im Eingabefeld wechseln.'
        )
      const outcome = await runClaudeLedTurn({
        local: options,
        externalBaseMessages,
        plan: {
          mode: captured.claude.mode,
          modelProfile: model.id,
          effort: claudeEffortForTier(supportedThinkingTier(model, turnThinking.thinkingTier ?? 'balanced')),
        },
        apiConfig: await getApiConfigSnapshot(),
        localAvailable: localChatModelAvailable,
        onLocalTakeover: () => {
          markTurnLocalOnly()
          progressiveSpeech.resetCurrent()
          mutations.patchMessage(pid, assistant.id, {
            content: '',
            raw: '',
            parsed: null,
            meta: { question: '', summary: '', bullets: [], commentary: [] },
          })
          streamStarted = false
          startAssistantLoading(pid, assistant.id)
          writeConversationSettings(conversationId, { localContinuation: true })
        },
      })
      turnHandoff = outcome.handoff
      if (turnHandoff) {
        markTurnLocalOnly()
        void recordDebugEvent('info', 'claude_turn_declined', {
          mode: captured.claude.mode,
          outcome: turnHandoff.state,
          category: turnHandoff.category ?? 'unspecified',
        })
      }
      return outcome.result
    }
    // An earlier answer that stayed on this device keeps the next one local, not volatile.
    const contextDataPolicy = captured.selectedImage
      ? 'ephemeral'
      : turnRouteMode === 'external'
        ? 'syncable'
        : strictestDataPolicy(
            ...fullHistory
              .filter(message => message.visibility === 'visible' && !message.meta.isLoading)
              .map(message => inheritedMessageDataPolicy(message.meta)),
            contextFragments.some(
              fragment => fragment.egress !== 'allowed' && packages.local.selected.some(item => item.id === fragment.id)
            )
              ? 'local_only'
              : 'syncable'
          )
    turnDataPolicy = contextDataPolicy
    dialog?.timing.mark('model')
    const turnResult = await runTurn({
      ...turnThinking,
      imageSource,
      camera,
      selectedImage: captured.selectedImage,
      ephemeralContextUsed:
        !!captured.selectedImage || (turnRouteMode !== 'external' && localHistory.ephemeralDataUsed),
      contextDataPolicy,
      onDataPolicy: policy => {
        turnDataPolicy = strictestDataPolicy(turnDataPolicy ?? 'syncable', policy)
      },
      localOnlyContextUsed: contextFragments.some(
        fragment =>
          fragment.egress === 'local_only' && packages.local.selected.some(selected => selected.id === fragment.id)
      ),
      effectJournal: createChatEffectJournal({
        principalId: captured.principalId,
        projectId: pid,
        conversationId,
        runId: handle.runId,
      }),
      execution: turnExecution,
      conversationId,
      runId: handle.runId,
      // Host-supplied chat source for memory_remember evidence; mirrors rememberExchange below.
      triggerMessageId:
        resume || (goalInput && !goalInput.foreground) ? undefined : captured.userMessageId || undefined,
      onRunWaiting: async state => {
        await handle.setWaiting(state)
        if (archiveScope)
          await runCoordinator.setState(archiveScope, state === 'approval' ? 'waiting_approval' : 'working')
      },
      onBudget: progress => {
        if (turnExecution.signal.aborted) return
        const next = { ...thinkingBudgets.value }
        if (progress) next[assistant.id] = { projectId: pid, messageId: assistant.id, progress }
        else delete next[assistant.id]
        thinkingBudgets.value = next
      },
      agentMode: !dialogueOnly,
      spokenConversation: !!dialog,
      toolAccess: dialogueOnly ? 'none' : captured.readOnlyReview ? 'read-only' : undefined,
      goalTracking: goalInput
        ? {
            phase: goalInput.state.phase,
            continueInline: true,
            candidateText:
              goalInput.state.phase === 'review'
                ? mutations.getProjectMessages(pid).find(message => message.id === goalInput.state.lastMessageId)
                    ?.content
                : undefined,
            report: report => {
              reportedGoal = report
            },
          }
        : undefined,
      agentTeamPreset: dialogueOnly ? undefined : turnTeamPreset,
      requestAgentTeamApproval: approval =>
        requestPayloadApproval(
          {
            title: `Agententeam freigeben: ${approval.preset}`,
            scopeLabel: `${prj?.name ?? pid} · ${state.conversations?.find(chat => chat.id === conversationId)?.title ?? 'Chat'}`,
            destination: approval.destination,
            hash: approval.packetHash,
            content: JSON.stringify(
              {
                hinweis:
                  'Externe Agenten erhalten ausschließlich die folgenden Pakete. Die Modellwahl erfolgt pro Rolle auf dem Server. Kosten und Datennutzung stehen bei den Kandidaten.',
                ...approval,
              },
              null,
              2
            ),
          },
          turnExecution.signal
        ),
      continuation: resume?.checkpoint,
      archivedHistory,
      continuationContext: resume ? packages.local.text : undefined,
      pendingTaskCreateVerifications,
      principalScopeId,
      workspaceBindingId: scopeKey.workspaceBindingId,
      taskCreateRecoveryReady,
      projectId: pid,
      baseMessages: turnRouteMode === 'external' ? externalBaseMessages : baseMessages,
      // This list is assembled exclusively through the existing provider-safe
      // prompt path. Local-only broker fragments are never reused here.
      externalBaseMessages,
      contextEgress: externalFallbackAllowed ? 'external_allowed' : 'local_only',
      routingSettings: {
        localModelId: captured.expectedLocalModelId,
        preference:
          turnRouteMode === 'external' ? 'force_external' : turnRouteMode === 'auto' ? 'ask_external' : 'local_only',
        experimentalFlashNext,
      },
      requestExternalApproval: ({ packetHash, destination, messages: outgoing }) =>
        requestPayloadApproval(
          {
            title: 'Externes Modell: Nachrichten einmal freigeben',
            scopeLabel: `${prj?.name ?? pid} · ${state.conversations?.find(chat => chat.id === conversationId)?.title ?? 'Chat'}`,
            destination,
            hash: packetHash,
            content: JSON.stringify(outgoing, null, 2),
          },
          turnExecution.signal
        ),
      mode: captured.mode,
      getMode: () => modeFor(conversationId),
      toolChoice: dialogueOnly
        ? 'none'
        : goalInput
          ? 'auto'
          : imageSource === 'camera' || shouldRequireToolCall(text)
            ? 'required'
            : 'auto',
      taskType: promptContext.taskType,
      // The composer is a chat contract. The task type stays a context-retrieval
      // hint; it must not decide the signed capability, which used to change with
      // single keywords like "test", "plan" or "prüfen" in the user's sentence.
      requiredCapability: 'chat',
      contextId: promptContext.contextId,
      repoId: promptContext.repoId,
      branch: promptContext.branch,
      commitSha: promptContext.commitSha,
      inputSource,
      signal: turnExecution.signal,
      onCheckpoint: async checkpoint => {
        if (turnExecution.signal.aborted || checkpoint.principalScopeId !== principalScopeId) return
        const reference = await runCoordinator.capture({ ...archiveScope!, messageId: assistant.id, checkpoint })
        await assertArchiveAccess()
        const retention = checkpointMessageRetention(reference)
        mutations.patchMessage(pid, assistant.id, { meta: retention })
        turnDataPolicy = strictestDataPolicy(turnDataPolicy ?? 'syncable', retention.retentionPolicy ?? 'syncable')
        continuations.value = { ...continuations.value, [assistant.id]: reference }
        if (resume?.reference) await runCoordinator.setState(resume.reference.scope, 'completed')
        await replacePendingTaskCreates(
          principalScopeId,
          pid,
          checkpoint.pendingTaskCreateVerifications ?? [],
          checkpoint.resolvedTaskCreateVerifications ?? []
        )
      },

      onProgress: event => {
        if (turnExecution.signal.aborted) return
        const activity = chatActivities.value[assistant.id]
        if (activity) updateChatActivity(activity, event)
        // Fixed application phase labels are public; do not read numeric token
        // ticks or raw tool payloads aloud on every update.
        if (!dialog && isVisible() && activity && event.phase === 'tools')
          void commentarySpeech.enqueueStatus({
            scope: speechScope,
            key: `phase:${event.phase}`,
            text: activityLabel(activity, false),
          })
      },
      onResponseReset: () => {
        if (turnExecution.signal.aborted) return
        progressiveSpeech.resetCurrent()
        mutations.patchMessage(pid, assistant.id, {
          content: '',
          raw: '',
          parsed: null,
          meta: { question: '', summary: '', bullets: [] },
        })
      },
      onRoundComplete: round => {
        if (turnExecution.signal.aborted || round.kind !== 'commentary') return
        const entry = completedCommentary(round)
        if (!entry) return
        latestPublicCheckpoint = round.serverSpeechAllowed ? entry.content : ''
        latestPublicCheckpointSegment = round.serverSpeechAllowed ? entry.id : undefined
        if (round.serverSpeechAllowed) void retainMemoryCheckpoint(entry.content, false, entry.id)
        const current = mutations.getProjectMessages(pid).find(message => message.id === assistant.id)
        const previous = current?.meta.commentary ?? []
        if (previous.some(item => item.id === entry.id)) return
        mutations.patchMessage(pid, assistant.id, {
          // Clear only this live slot, after retaining its completed text.
          content: '',
          raw: '',
          parsed: null,
          meta: { commentary: [...previous, entry], question: '', summary: '', bullets: [] },
        })
        if (isVisible()) progressiveSpeech.completeCommentary(entry)
      },
      onUsage: usage => {
        if (turnExecution.signal.aborted) return
        mutations.patchMessage(pid, assistant.id, { meta: { tokenUsage: usage } })
      },
      onContextRequest: request => {
        if (!turnExecution.signal.aborted) {
          observeContextRequest(request)
          recordSubmittedContext(packages, request.target, request.messages)
          if (lastRunContext.value?.messageId === assistant.id)
            lastRunContext.value = { ...lastRunContext.value, planning: structuredClone(packages.diagnostics) }
        }
      },
      // Render public answer content as soon as each transport chunk arrives.
      onToken: raw => {
        if (turnExecution.signal.aborted) return
        if (raw && !firstVisibleOutputRecorded && captured.diagnosticsScope) {
          firstVisibleOutputRecorded = true
          void recordTrace(
            'run.visible_output',
            { runId: handle.runId, conversationId, projectId: pid },
            captured.diagnosticsScope
          )
        }
        if (!streamStarted) {
          streamStarted = true
          stopAssistantLoading()
          try {
            stopSfx('loading')
          } catch {}
        }
        if (applyStreamedContent(pid, assistant.id, raw, false)) dialog?.timing.mark('first_text')
        if (isVisible() && turnSpeechGeneration === speechGeneration && (!dialog || (dialogueOnly && dialog.withVoice)))
          progressiveSpeech.update()
      },
    })
    const {
      finalText,
      requestId,
      model,
      provider,
      useCase,
      inferenceTarget,
      routeDecisionId,
      toolFailures,
      ephemeralDataUsed,
      tokenUsage,
      specialistOutcomes,
      continuation,
      workingContext,
      interrupted,
      goalReport,
      goalReviewVerified,
      progressEvidenceFingerprint,
    } = turnResult

    if (isVisible()) {
      try {
        stopSfx('loading')
      } catch {}
      stopAssistantLoading()
    }

    if (turnExecution.signal.aborted) throw new DOMException('Aborted', 'AbortError')
    executionGate.assert(turnExecution)
    {
      const next = { ...continuations.value }
      if (resume) delete next[resume.messageId]
      const checkpoint = continuation ?? workingContext
      const reference = checkpoint
        ? await runCoordinator.capture({
            ...archiveScope!,
            messageId: assistant.id,
            checkpoint,
            state: continuation || interrupted ? 'interrupted' : goalInput ? 'working' : 'completed',
          })
        : undefined
      if (reference && resume?.reference) await runCoordinator.setState(resume.reference.scope, 'completed')
      if (continuation && reference) next[assistant.id] = reference
      else delete next[assistant.id]
      continuations.value = next
      if (goalInput && reference) goalWorkingContexts.set(conversationId, reference)
    }
    if (continuation || interrupted)
      await handle.interrupt('Fortschritt gesichert. Aktuellen Zustand prüfen und weiterarbeiten.', interrupted?.code)
    if (applyStreamedContent(pid, assistant.id, finalText, true)) dialog?.timing.mark('first_text')
    finishChatActivity(chatActivities.value[assistant.id]!, interrupted ? 'failed' : 'done')
    // Keep the request ID and its origin together for later feedback.
    {
      const current = mutations.getProjectMessages(pid).find(m => m.id === assistant.id)
      mutations.patchMessage(pid, assistant.id, {
        meta: {
          ...(current?.meta ?? {}),
          model,
          provider,
          useCase,
          inferenceTarget,
          llmRequestId: requestId,
          userFeedback: null,
          routeDecisionId,
          tokenUsage,
          specialistOutcomes: ephemeralDataUsed ? undefined : specialistOutcomes,
          serverSpeechAllowed: !ephemeralDataUsed,
          dataHandling: ephemeralDataUsed ? 'ephemeral' : 'syncable',
          // Without a run policy the flag only says "not for a provider": keep the answer on this device.
          retentionPolicy:
            (continuation ?? workingContext)?.dataPolicy ??
            (captured.selectedImage ? 'ephemeral' : ephemeralDataUsed ? 'local_only' : 'syncable'),
        },
      })
      turnSettled = true
    }
    // A turn Claude declined, or a request repeated for the local specialist, never returns to a provider.
    const handoffMeta = turnHandoff
      ? { reason: 'refusal' as const, category: turnHandoff.category, state: turnHandoff.state }
      : captured.handoff
        ? { ...captured.handoff, state: 'taken' as const }
        : undefined
    if (handoffMeta) {
      if (captured.handoff) {
        markTurnLocalOnly()
        writeConversationSettings(conversationId, { localContinuation: true })
      }
      mutations.patchMessage(pid, assistant.id, {
        ...(turnHandoff?.localFailure
          ? { content: `Das lokale Modell konnte den Auftrag nicht übernehmen: ${turnHandoff.localFailure}` }
          : {}),
        meta: {
          handoff: {
            from: 'claude',
            reason: handoffMeta.reason,
            ...(handoffMeta.category ? { category: handoffMeta.category } : {}),
            at: Date.now(),
            state: handoffMeta.state,
            userMessageId: captured.userMessageId,
          },
          serverSpeechAllowed: false,
          dataHandling: 'ephemeral',
        },
      })
    }
    void evaluateChatRun(turnResult)
    const finishSpeech = () => {
      if (isSilentLocalResponseFailure(interrupted?.code)) progressiveSpeech.cancel()
      else if (isVisible() && turnSpeechGeneration === speechGeneration) progressiveSpeech.completeAnswer()
    }
    // At this point the final data policy and any local handoff have been
    // applied. A short spoken reply can start during the final disk write.
    if (dialog && !turnExecution.signal.aborted) finishSpeech()
    await saveAppStateStrict(state)

    if (isVisible()) setStatus('idle')
    if (!dialog) finishSpeech()
    if (!dialog && !captured.selectedImage && !interrupted && turnHandoff?.state !== 'offered')
      void rememberExchange(
        pid,
        conversationId,
        resume || (goalInput && !goalInput.foreground) ? undefined : captured.userMessageId,
        assistant.id,
        checkpointMemoryPrincipal,
        turnExecution,
        canPersistData((continuation ?? workingContext)?.dataPolicy ?? (ephemeralDataUsed ? 'local_only' : 'syncable'))
      )
    // Without the exchange capture, suggestions stored during the turn still reach the review list.
    else void refreshMemoryCandidates()
    if (goalInput) {
      if (interrupted)
        return {
          status: 'blocked',
          summary:
            'Die Modellrunde wurde unterbrochen. Das Ziel bleibt offen; der gesicherte Fortschritt kann bewusst fortgesetzt werden.',
          messageId: assistant.id,
        }
      const report = goalReport ?? reportedGoal
      if (continuation && !report)
        return {
          status: 'continue',
          summary: 'Der nächste Zielabschnitt übernimmt den vollständigen bisherigen Arbeitsstand.',
          messageId: assistant.id,
          fingerprint: progressEvidenceFingerprint,
        }
      if (!report) throw new Error('Das Modell hat keinen prüfbaren Zielstatus geliefert. Das Ziel bleibt offen.')
      if (report.status === 'completed' && ((!goalReviewVerified && toolFailures > 0) || !report.evidence?.trim()))
        return {
          status: 'continue',
          summary: 'Die Abschlussprüfung ist noch nicht erfolgreich.',
          messageId: assistant.id,
          fingerprint: progressEvidenceFingerprint,
        }
      if (
        report.status === 'completed' &&
        (goalReviewVerified || goalInput.state.phase === 'review') &&
        report.evidence?.trim()
      )
        await runCoordinator.setState(archiveScope!, 'completed')
      return {
        ...report,
        reviewVerified: goalReviewVerified,
        messageId: assistant.id,
        fingerprint: progressEvidenceFingerprint,
      }
    }
  } catch (e: any) {
    if (dialog && activeSpeechScope?.id === speechScope) stopVoiceOutput()
    if (archiveScope) await runCoordinator.setState(archiveScope, 'interrupted').catch(() => undefined)
    progressiveSpeech.cancel()
    const ownsCurrentTurn = isVisible()
    if (ownsCurrentTurn) {
      try {
        stopSfx('loading')
      } catch {}
      stopAssistantLoading()
    }

    const current = mutations.getProjectMessages(pid).find(m => m.id === assistant.id)
    const currentContent = safeTrim(current?.content)
    // Settle the provisional classification: the visible text stays on this device and no longer
    // turns every later answer of this chat into unsaved content.
    const retentionPolicy =
      (turnSettled ? current?.meta.retentionPolicy : undefined) ?? unfinishedTurnDataPolicy(turnDataPolicy)

    if (turnExecution.signal.aborted) {
      finishChatActivity(chatActivities.value[assistant.id]!, 'canceled')
      if (ownsCurrentTurn) setStatus('idle')
      void recordDebugEvent('warn', 'assistant_request_interrupted', {
        code: interruptionCode(turnExecution.signal),
      })
      mutations.patchMessage(pid, assistant.id, {
        content: currentContent || interruptionMessage(turnExecution.signal),
        meta: { ...(current?.meta ?? {}), isLoading: false, retentionPolicy } as any,
      })
      throw turnExecution.signal.reason ?? new DOMException('Auftrag unterbrochen.', 'AbortError')
    }

    finishChatActivity(chatActivities.value[assistant.id]!, 'failed')
    if (ownsCurrentTurn) setStatus('error')
    const transportInterruption = unexpectedInferenceInterruption(e)
    if (transportInterruption)
      void recordDebugEvent('warn', 'assistant_request_interrupted', { code: transportInterruption.code })
    mutations.patchMessage(pid, assistant.id, {
      content: [currentContent, `[Fehler] ${transportInterruption?.message ?? e?.message ?? String(e)}`]
        .filter(Boolean)
        .join('\n\n'),
      meta: { ...(current?.meta ?? {}), isLoading: false, retentionPolicy } as any,
    })
    throw e
  } finally {
    const finalCapture = retainMemoryCheckpoint(latestPublicCheckpoint, true, latestPublicCheckpointSegment)
    // A stopped or failed turn ends without the exchange capture; suggestions from its commentary
    // rounds must still reach the review list and its count.
    if (!turnSettled) void finalCapture.then(() => refreshMemoryCandidates())
    if (isVisible()) stopSfx('loading')
    const next = { ...thinkingBudgets.value }
    delete next[assistant.id]
    thinkingBudgets.value = next
    scheduleSave(state)
  }
}

/* -------------------------------------------------
 * Persistence (autosave)
 * ------------------------------------------------- */
watch(
  () => state,
  () => scheduleSave(state),
  { deep: true }
)
const miniChat = useMiniChatHost({
  thinkingTier: () => thinkingTier.value,
  thinkingBudget: () => visibleThinkingBudget.value,
  setThinkingTier: tier => {
    thinkingTier.value = tier
  },
  controlThinking: controlChatThinking,
  projects: () => miniProjectList(projects.value, state.messages, projectActivity.value),
  chat: () =>
    projectChatBinding(
      activeProject.value,
      messages.value,
      (getSafeRecordValue(state.pending?.toolCallsByProject ?? {}, activeProjectId.value) ?? []).filter(
        call => call.conversationId === activeConversationId.value
      ),
      sending.value || sendAdmission.value,
      activeConversationId.value
    ),
  sendChat: async (text, projectId) => {
    await send(false, undefined, { text, projectId })
  },
  stopChat: stopGenerating,
  conversationId: () => activeConversationId.value,
  conversations: () =>
    (state.conversations ?? [])
      .filter(chat => chat.projectId === activeProjectId.value && !chat.archivedAt)
      .map(chat => ({ id: chat.id, title: chat.title, busy: chatRuns.hasLive(chat.id) })),
  selectConversation,
  newConversation: projectId => {
    openProject(projectId)
    newChat()
  },
  selectProject: async id => {
    if (conversationBusy.value) throw new Error('Der aktuelle Auftrag läuft noch.')
    if (!projects.value.some(project => project.id === id && !project.archivedAt))
      throw new Error('Projekt nicht verfügbar.')
    openProject(id)
    await refreshActiveWorkspace()
  },
  openPanel: async panel => {
    if (panel === 'agents') showAgentHub.value = true
    else if (panel === 'planning') openPlanning()
    else if (panel === 'workflows') openWorkflows()
    else if (panel === 'desktop') openSettings('execution')
    else await addProject()
  },
  openWorkflow: async reference => {
    if (reference.projectId !== activeProjectId.value) throw new Error('Workflow-Projekt wurde gewechselt.')
    openWorkflows(reference)
  },
  runWorkflow: async (reference, action) => {
    if (reference.projectId !== activeProjectId.value || sending.value || hud.killSwitch)
      throw new Error('Workflow-Aktion ist derzeit gesperrt.')
    const ticket = executionGate.capture()
    const { workflowTools } = await import('@/services/tools/workflows')
    executionGate.assert(ticket, true)
    const tool = workflowTools.find(
      item => item.name === (action === 'stop' ? 'workflow_run_cancel' : 'workflow_run_start')
    )!
    const result = (await tool.execute(
      {
        workflow_id: reference.id,
        ...(action === 'stop' ? { run_id: reference.runId } : { sandbox: action === 'test' }),
      },
      { projectId: reference.projectId, execution: ticket }
    )) as { ok: boolean; error?: string; workflow_ref?: WorkflowChatReference }
    executionGate.assert(ticket, true)
    if (!result.ok) throw new Error(result.error ?? 'Workflow-Aktion fehlgeschlagen.')
    if (result.workflow_ref) openWorkflows(result.workflow_ref)
  },
  togglePushToTalk,
  toggleWakeWord: toggleListening,
  appearance: () => ({ accent: appearanceAccentColor(), assistantName: appearance.assistantName }),
  context: () => ({
    project: activeProject.value ? { id: activeProject.value.id, name: activeProject.value.name } : null,
    mode: mode.value,
    mainBusy: sending.value || sendAdmission.value || showPlanning.value || planningBusy.value,
    workspaceBindingId: JSON.stringify([activeWorkspace.value?.rootPath ?? '', activeWorkspace.value?.updatedAt ?? '']),
  }),
  setMode: next => {
    void selectMode(next)
  },
  telemetry: () => ({
    status: hud.status,
    micLevel: hud.micLevel,
    killSwitch: hud.killSwitch,
    reduceMotion: appearance.reduceMotion,
  }),
  mainDecision: () => {
    const call = pendingApprovals.value.find(item => item.name !== 'camera_capture' && hasPendingApproval(item.id))
    return call
      ? {
          id: call.id,
          kind: 'tool',
          title: `${call.name} ausführen?`,
          description: `Projektchat · ${activeProject.value?.name ?? ''}`,
          detail: previewToolArguments(call.args, 6000),
          // The same data notice as the main card: who receives the result, or that it is stored.
          notice: approvalDataNotice(call),
        }
      : null
  },
  decideMain: (id, approved) => {
    if (
      !pendingApprovals.value.some(call => call.id === id && call.name !== 'camera_capture') ||
      !hasPendingApproval(id)
    )
      return
    if (approved) approveTool(id)
    else rejectTool(id)
  },
  killSwitch: enabled => {
    setKillSwitch(enabled)
    if (enabled) void stopGenerating()
  },
  // Every turn is a team turn now; the mini chat only mirrors that, it cannot switch it.
  agentMode: () => true,
  voice: () => ({
    wakeWord: listening.value,
    recording: isRecording.value,
    busy: voiceInputView.value.starting || voiceInputView.value.finishing,
  }),
})
// Voice and both composers must share admission and mute state, including hotkeys.
const conversationBusy = computed(
  () =>
    !appInitialized.value ||
    appQuitting.value ||
    sending.value ||
    sendAdmission.value ||
    showPlanning.value ||
    planningBusy.value
)
const autonomousGoal = useAutonomousGoal({
  conversationId: () => activeConversationId.value,
  // Only this chat's own live turn or the kill switch hold a goal back. Open app pages
  // (settings, workflows, agents) and work in other chats do not pause it any more.
  available: conversationId =>
    appReady.value &&
    !hud.killSwitch &&
    !chatRuns.hasLive(conversationId) &&
    !admittingConversations.value.has(conversationId) &&
    (routeModeFor(conversationId) === 'external' ||
      (localInferenceCoordinator.status().mode === 'active' &&
        localInferenceCoordinator
          .modelAdmissions(undefined, 'chat')
          .some(
            model =>
              model.admissible &&
              (!modelUsageSettings.value.localModelId || model.modelReleaseId === modelUsageSettings.value.localModelId)
          ))) &&
    (conversationId !== activeConversationId.value || !(showPlanning.value || planningBusy.value)),
  draft: () => input.value,
  run: async (conversationId, goal, signal) => {
    const projectId = mutations.getConversation(conversationId)?.projectId
    if (!projectId) throw new Error('Der Chat dieses Ziels ist nicht mehr verfügbar.')
    const saved = goalWorkingContexts.get(conversationId)
    const previous = goal.lastMessageId
      ? (continuations.value[goal.lastMessageId] ?? (saved?.messageId === goal.lastMessageId ? saved : undefined))
      : undefined
    if ((goal.lastMessageId || goal.iterations > 1) && !previous)
      return {
        status: 'blocked',
        summary:
          'Der dauerhafte Arbeitsstand fehlt. Den Auftrag zuerst lesend prüfen; eine neue Kontextbasis wird nicht stillschweigend gestartet.',
      }
    const checkpoint = previous ? await prepareWorkingContext(previous) : undefined
    const text = goalRunInstruction(goal)
    const result = await send(false, checkpoint, { text, projectId, conversationId }, { state: goal, signal })
    if (!result) throw new Error('Zielrunde konnte noch nicht gestartet werden.')
    return result
  },
})
watch(
  () => hud.killSwitch,
  enabled => {
    if (enabled) void autonomousGoal.stop()
  }
)
const localModelSwitch = useLocalModelSwitch()
const localModelSwitchNames = computed(() =>
  Object.fromEntries(
    (localModelSwitch.state.value.phase !== 'idle'
      ? (localInferenceCoordinator.status().manifest?.models ?? [])
      : []
    ).map(model => [model.id, model.displayName])
  )
)
// The knowledge space's model core pulses while a turn runs.
watch(
  () => (chatRuns.hasLive() || conversationBusy.value ? 'thinking' : hasLiveWork(liveWork.value) ? 'tools' : 'idle'),
  phase => setModelPhase(phase),
  { immediate: true }
)
const backgroundPreparation = useBackgroundPreparation({
  project: () => activeProject.value,
  workspace: () => activeWorkspace.value,
  busy: () => localModelSwitch.pending.value || chatRuns.hasLive() || conversationBusy.value || hud.killSwitch,
  draft: () => input.value,
})
const idleOptimization = useIdleOptimization({
  projects: () => state.projects,
  messages: () => state.messages,
  project: () => activeProject.value,
  busy: () => localModelSwitch.pending.value || chatRuns.hasLive() || conversationBusy.value || hud.killSwitch,
  draft: () => input.value,
})
watch(conversationBusy, busy => voiceInputSession.setMuted(busy || voiceMuteDepth > 0), { flush: 'sync' })
const liveStatus = computed(() => miniStatus(miniChat.snapshot.value))
let stopQuitListener: (() => void) | undefined
let coordinationQuitDrain: Promise<void> = Promise.resolve()
let stopChatGeneration = 0
let stopHubGeneration = 0
let stopTeamGeneration = 0
let stopResourceGeneration = 0
let stopBackgroundDrain: Promise<unknown> = Promise.resolve()
const globalAgentStop = createAgentStopController({
  begin: () => {
    agentStopEpoch++
    hud.killSwitch = true
    invalidateExecution()
    const reason = executionAbortReason('execution_kill_switch')
    stopChatGeneration = chatRuns.requestStopAll(reason)
    stopHubGeneration = agentHub.requestStopAll(reason)
    stopTeamGeneration = agentTeams.requestStopAll()
    stopResourceGeneration = runResourceCoordinator.cancelPending(reason)
    coordinationQuitDrain = drainCoordinationChannel()
    appRuntimeLifecycle.suspendWork()
    stopAllVoice()
    planningHub.interruptActive()
    backgroundPreparation.invalidate()
    stopBackgroundDrain = Promise.allSettled([
      autonomousGoal.pauseAll(),
      idleOptimization.stop(),
      releaseAllWorkflowResources(),
    ])
  },
  drain: () =>
    Promise.all([
      coordinationQuitDrain,
      stopBackgroundDrain,
      chatRuns.waitForStop(1_000),
      agentHub.waitForStop(1_000),
      agentTeams.waitForStop(1_000),
    ]),
  stopNative: () => invoke<NativeAgentStopResult>('app_stop_agents'),
  recover: async () => {
    recoverExecutionAfterStop({ nativeStopped: true })
    chatRuns.recoverStopped({ generation: stopChatGeneration, nativeStopped: true })
    agentHub.recoverStopped({ generation: stopHubGeneration, nativeStopped: true })
    agentTeams.recoverStopped({ generation: stopTeamGeneration, nativeStopped: true })
    runResourceCoordinator.recoverStopped({ generation: stopResourceGeneration, nativeStopped: true })
    autonomousGoal.recoverAfterStop()
    idleOptimization.recoverAfterStop()
    localResources.recoverAfterStop()
    localInferenceCoordinator.recoverAfterStop()
    localModelSwitch.recoverAfterStop()
    recoverWorkflowResourcesAfterStop()
    workflowExecutionLedger.recoverAfterStop()
    workflowWatchers.recoverAfterStop()
    admittingConversations.value = new Set()
    stopAssistantLoading()
    stopSfx('loading')
    reconcileRecoveredChatRuns(state, chatRuns.records.value)
    setStatus('idle')
    await saveAppStateStrict(state)
  },
  resume: () => {
    if (appQuitting.value) return
    if (
      !chatRuns.resumeAfterStop() ||
      !agentHub.resumeAfterStop() ||
      !agentTeams.resumeAfterStop() ||
      !runResourceCoordinator.resumeAfterStop()
    )
      throw new Error('agent_stop_recovery_incomplete')
    hud.killSwitch = false
    appRuntimeLifecycle.resumeWork()
    if (idleOptimizationEnabled.value) idleOptimization.start()
  },
})
const agentStopState = globalAgentStop.state
watch(
  () => hud.killSwitch,
  enabled => {
    if (!enabled && agentStopState.value.phase === 'stopped' && !appQuitting.value) globalAgentStop.resume()
    if (!enabled && (appQuitting.value || ['stopping', 'failed'].includes(agentStopState.value.phase)))
      hud.killSwitch = true
  },
  { flush: 'sync' }
)
let globalQuitDrain: Promise<boolean> = Promise.resolve(true)
let quitGoalIntents = new Map<string, string>()
const gracefulQuit = createGracefulQuit({
  begin: () => {
    appQuitting.value = true
    quitGoalIntents = new Map(
      (state.conversations ?? [])
        .filter(chat => chat.autonomousGoal?.active)
        .map(chat => [chat.id, chat.autonomousGoal!.text])
    )
    globalQuitDrain = globalAgentStop.stop()
    appRuntimeLifecycle.stop()
  },
  drain: async () => {
    if (!(await globalQuitDrain)) throw new Error('agent_shutdown_incomplete')
  },
  // A memory erasure (or another deferred memory change) waiting for its undo window is carried
  // out now: the user confirmed it, and quitting must not drop it silently.
  settle: commitPendingMemoryActions,
  save: async () => {
    // Normal app exit drains workers, while the user's goal intent survives.
    // The explicit global stop keeps its separate persistent pause behavior.
    for (const chat of state.conversations ?? []) {
      const goal = chat.autonomousGoal
      if (!goal || quitGoalIntents.get(chat.id) !== goal.text || goal.status === 'completed') continue
      const latest =
        Object.values(continuations.value)
          .filter(reference => reference.scope.conversationId === chat.id)
          .sort((left, right) => right.updatedAt - left.updatedAt)[0] ?? goalWorkingContexts.get(chat.id)
      chat.autonomousGoal = {
        ...goal,
        active: true,
        lastMessageId: latest?.messageId ?? goal.lastMessageId,
        status: 'waiting',
        revision: goal.revision + 1,
        reason: 'App beendet; sichere Wiederaufnahme wird beim nächsten Start geprüft.',
        updatedAt: Date.now(),
      }
    }
    await saveAppStateStrict(state)
  },
  failed: error => console.warn('[runs] Shutdown could not finish before native fallback:', error),
})
const workflowWatchers = useWorkflowWatchers()
useCloudProjects(() => conversationBusy.value || Object.values(projectActivity.value).some(Boolean))
</script>

<template>
  <ResourceRecoveryDialog />
  <LocalModelSwitchAlert
    :state="localModelSwitch.state.value"
    :model-names="localModelSwitchNames"
    @retry="localModelSwitch.retry"
  />
  <InstallStateNotice :busy="conversationBusy" />
  <AppUpdateNotice :busy="conversationBusy" />
  <DeviceClusterPanel :open="showDeviceCluster" :project-id="activeProjectId" @close="showDeviceCluster = false" />
  <PayloadApproval />
  <CloudProjectsPanel
    :open="showCloudProjects"
    :project-id="activeProjectId"
    :busy="conversationBusy || Object.values(projectActivity).some(Boolean)"
    :workspace="activeWorkspace"
    :workspace-busy="workspaceBusy"
    @update:open="showCloudProjects = $event"
    @select="openProject"
    @select-folder="activeWorkspace ? changeProjectWorkspace() : bindCurrentProjectWorkspace()"
  />
  <WorkflowWorkspace
    :open="showWorkflows"
    :project-id="activeProjectId"
    :mode="mode"
    :kill-switch="hud.killSwitch"
    :busy="sending || miniChat.state.busy"
    :initial-workflow-id="selectedWorkflowId"
    :initial-run-id="selectedWorkflowRunId"
    @update:open="showWorkflows = $event"
    @discuss="discussWorkflow"
  />
  <PlanningWorkspace
    :open="showPlanning"
    :project-id="activeProjectId"
    :initial-objective="planningObjective"
    :mode="mode"
    :kill-switch="hud.killSwitch"
    :busy="sending || miniChat.state.busy"
    @update:open="showPlanning = $event"
  />
  <AgentHub
    :open="showAgentHub"
    :project-id="activeProjectId"
    :mode="mode"
    :kill-switch="hud.killSwitch"
    @update:open="showAgentHub = $event"
    @memory-imported="refreshMemoryCandidates"
  />
  <Settings
    :open="showSettings"
    :initial-tab="settingsStartTab"
    :mode="mode"
    :kill-switch="hud.killSwitch"
    :test-speech="testSelectedVoice"
    :agent-stop-state="agentStopState"
    :stop-agents="globalAgentStop.stop"
    :resume-agents="globalAgentStop.resume"
    @update:open="showSettings = $event"
  />
  <ToolCenterPanel
    :open="showToolCenter"
    :project-id="activeProjectId"
    :mode="mode"
    :kill-switch="hud.killSwitch"
    @update:open="showToolCenter = $event"
  />
  <ProjectSettingsModal
    :open="showProjectSettings"
    :initial-tab="projectSettingsTab"
    :project="activeProject"
    :workspace="activeWorkspace"
    :workspace-busy="workspaceBusy"
    :workspace-message="workspaceMessage"
    :graph-status="localGraphStatus"
    :graph-busy="localGraphBusy"
    :graph-message="localGraphMessage"
    :policy="repositoryExternalPolicy"
    @update:open="showProjectSettings = $event"
    @bind="bindCurrentProjectWorkspace"
    @change-folder="changeProjectWorkspace"
    @reindex="reindexRepository"
    @unbind="removeRepositoryBinding"
    @delete-project="requestProjectDeletion"
    @update:policy="saveRepositoryPolicy($event)"
    @rename="renameProject(activeProjectId, $event)"
    @open-memory="
      () => {
        showProjectSettings = false
        openMemoryExplorer()
      }
    "
  />
  <Teleport to="body">
    <MiniChatSurface
      v-if="miniChat.browserVisible.value"
      :snapshot="miniChat.snapshot.value"
      @action="miniChat.dispatch"
      @hide="miniChat.browserVisible.value = false"
      @show-main="miniChat.browserVisible.value = false"
    />
  </Teleport>

  <div
    class="app-shell ai-workspace"
    :style="appShellStyle"
    :class="{
      'ai-workspace--collapsed': sidebarCollapsed,
      'ai-workspace--system-mini': showSystemPanel && systemStatusDisplayMode === 'mini',
    }"
  >
    <SidebarNav
      v-model:collapsed="sidebarCollapsed"
      :title="appearance.assistantName"
      :items="projectItems"
      :standalone-chats="standaloneChatItems"
      :active-id="activeProjectId"
      :active-chat-id="activeConversationId"
      @select-chat="selectConversation"
      @rename-chat="renameConversation"
      @delete-chat="deleteConversation"
      @delete-project="requestProjectDeletion"
      @new-project-chat="
        projectId => {
          openProject(projectId)
          newChat()
        }
      "
      @select="openProject"
      @rename="renameProject"
      @new-chat="newStandaloneChat"
      @create-project="requestCreateProject"
      @project-settings="showSidebarProjectSettings"
      @add-project="addProject"
      @settings="openSettings()"
      @system="showSystemPanel = !showSystemPanel"
      @agents="showAgentHub = true"
      @planning="openPlanning()"
      @workflows="openWorkflows()"
      @cloud-projects="showCloudProjects = true"
      @devices="showDeviceCluster = true"
      @memory="openMemoryExplorer"
    />

    <CreateProjectDialog
      :open="showCreateProject"
      :busy="creatingProject"
      :error="createProjectError"
      @close="showCreateProject = false"
      @create="createNamedProject"
    />
    <DeleteProjectDialog
      v-if="deletion"
      :name="deletion.project.name"
      :cloud="!!deletion.project.cloud"
      :workspace="deletion.target?.workspace ?? null"
      :loading="!deletion.target"
      :busy="deletingProject"
      :error="deletionError"
      @clear-error="deletionError = ''"
      @close="deletion = null"
      @confirm="confirmProjectDeletion"
    />
    <MemoryExplorerPage
      v-if="showMemoryExplorer"
      :projects="projects.filter(project => !isStandaloneChat(project))"
      :project-id="activeProjectId"
      @close="showMemoryExplorer = false"
      @settings="openProjectSettings('display')"
    />
    <main v-show="!showMemoryExplorer" class="main-col">
      <div class="header">
        <div class="header__identity">
          <input
            v-if="editingProjectTitle"
            id="project-title-input"
            v-model="projectTitleDraft"
            class="ai-sidebar__rename"
            aria-label="Projektname bearbeiten"
            maxlength="160"
            @blur="finishProjectTitleEdit"
            @keydown.enter.prevent="finishProjectTitleEdit"
            @keydown.esc.prevent="editingProjectTitle = false"
          />
          <span v-else-if="standaloneChat" class="header__eyebrow">Chat ohne Projekt</span>
          <button
            v-else
            type="button"
            class="header__eyebrow"
            title="Projekt umbenennen"
            @click="beginProjectTitleEdit"
          >
            {{ activeProject?.name }}
            <span
              v-if="projectActivity[activeProjectId]"
              class="ai-sidebar__activity"
              role="status"
              aria-label="KI arbeitet"
            />
          </button>
          <div class="header__workspace">{{ activeConversation?.title ?? 'Chat' }}</div>
          <span
            class="header__run-state"
            :data-state="pendingApprovals.length ? 'waiting' : conversationBusy ? 'running' : 'ready'"
            role="status"
            >{{ pendingApprovals.length ? 'Freigabe offen' : conversationBusy ? activeChatLabel : 'Bereit' }}</span
          >
        </div>

        <WorkspaceHeaderActions
          :standalone="standaloneChat"
          :browser-open="browserPanel.expanded || browserPanel.detached"
          :tools-open="showToolCenter"
          :audit-open="showAudit"
          :context-open="showContext"
          :system-open="showSystemPanel"
          :checklist-open="showChecklist"
          :checklist-available="!!activePlanningSession || activeChecklist.steps.length > 0"
          :light="appearance.theme === 'light'"
          @action="headerAction"
        />
      </div>
      <div class="ai-chat-workarea" :class="{ 'is-docked': browserPanel.expanded && browserPanel.viewMode === 'mini' }">
        <div class="ai-chat-workarea__conversation">
          <p v-if="modeConfirmationError" class="repo-graph-message" role="alert">{{ modeConfirmationError }}</p>
          <p v-if="miniChat.error.value" class="ai-muted" role="alert">{{ miniChat.error.value }}</p>

          <!-- Overlay stays anchored above the independently scrolling conversation. -->
          <ChatComposer scroll-id="messages" :follow="hasConversation" :flush-workspace="browserPanel.expanded">
            <template #overlay>
              <ChatProjectOverlay
                v-model:context-expanded="showContext"
                v-model:checklist-expanded="showChecklist"
                :project-id="activeProjectId"
                :has-checklist="!!activePlanningSession || activeChecklist.steps.length > 0"
              >
                <template #checklist>
                  <section v-if="activePlanningSession" class="planning-status" aria-label="Aktueller Planungsstand">
                    <div aria-live="polite">
                      <strong>{{ planningStatusLabel }}</strong>
                      <span v-if="activePlanningSession.plan"
                        >{{ activePlanningSession.plan.steps.length }} Schritte · Revision
                        {{ activePlanningSession.revision }}</span
                      >
                    </div>
                    <button type="button" @click="openPlanning()">Planungsfenster öffnen</button>
                    <button v-if="planningBusy" type="button" @click="planningHub.cancel(activeProjectId)">
                      Abbrechen
                    </button>
                  </section>
                  <PlanPanel
                    :project-id="activeProjectId"
                    :collapsed="false"
                    @toggle="showChecklist = false"
                    @planning="planFromChecklist"
                  />
                </template>
              </ChatProjectOverlay>
            </template>
            <div v-if="!hasConversation" class="ai-welcome">
              <span class="ai-welcome__mark" aria-hidden="true">
                <picture>
                  <source
                    media="(prefers-reduced-motion: reduce)"
                    srcset="/brand/luczor-icon.svg"
                    type="image/svg+xml"
                  />
                  <img src="/brand/luczor-animated.gif" width="56" height="56" alt="" />
                </picture>
              </span>
              <span class="ai-eyebrow">DEIN PERSÖNLICHER WORKSPACE</span>
              <h1>Woran arbeiten wir heute?</h1>
              <p v-if="standaloneChat">
                Platz für deine Fragen und Ideen.<br />Einfach mit {{ appearance.assistantName }} loslegen.
              </p>
              <p v-else>
                Von der ersten Idee bis zum letzten Schritt.<br />Mit deinem Projekt, deinem Kontext und
                {{ appearance.assistantName }}.
              </p>
              <div class="ai-starters">
                <button type="button" @click="handlePromptCommand('plan')">
                  <AiIcon name="check" /><span
                    >Gemeinsam planen<small>Ziele, Fragen und Schritte im Chat besprechen</small></span
                  ><AiIcon name="arrow" /></button
                ><button
                  v-if="standaloneChat"
                  type="button"
                  @click="editSelection('Hilf mir,', 'eine Idee weiterzuentwickeln.')"
                >
                  <AiIcon name="spark" /><span
                    >Eine Idee entwickeln<small>Gedanken sortieren und Neues entdecken</small></span
                  ><AiIcon name="arrow" /></button
                ><button
                  v-else
                  type="button"
                  @click="
                    editSelection('Analysiere', 'den aktuellen Projektzustand und die nächsten sinnvollen Schritte.')
                  "
                >
                  <AiIcon name="code" /><span>Ein Projekt verstehen<small>Zusammenhänge sichtbar machen</small></span
                  ><AiIcon name="arrow" />
                </button>
              </div>
            </div>
            <template v-for="m in messages" :key="m.id">
              <article
                v-if="!isWelcomeMessage(m)"
                class="ai-message"
                :class="[
                  m.role === 'user' ? 'ai-message--user' : 'ai-message--assistant',
                  { 'is-running': messageRunActive(m) },
                ]"
              >
                <button
                  type="button"
                  class="ai-message__copy"
                  :aria-label="m.role === 'user' ? 'Nachricht kopieren' : 'Antwort kopieren'"
                  @click="copyMessageText(m)"
                >
                  <AiIcon name="copy" :size="11" />{{ copiedMessageId === m.id ? 'Kopiert' : 'Kopieren' }}
                </button>
                <header>
                  <strong>{{ m.role === 'user' ? 'Du' : appearance.assistantName }}</strong
                  ><time>{{ formatChatTime(m.ts) }}</time
                  ><span
                    v-if="dialogView.interrupted.has(m.id)"
                    class="ai-badge"
                    title="Nur vollständig abgespielte Abschnitte zählen als gesprochen."
                    >Unterbrochen</span
                  ><span v-if="m.meta.inputSource && m.meta.inputSource !== 'keyboard'" class="ai-badge"
                    >Gesprochen</span
                  ><span
                    v-if="messageRouteLabel(m.meta)"
                    class="ai-message__model"
                    :title="m.meta.provider || (m.meta.inferenceTarget === 'local_llama_cpp' ? 'Lokales Modell' : '')"
                    >{{ messageRouteLabel(m.meta) }}</span
                  >
                </header>
                <template v-if="m.role === 'assistant'">
                  <ResearchRunCard
                    v-for="research in messageResearch(m)"
                    :key="research.id"
                    :run="research"
                    @pause="researchAction(() => pauseResearch(research.id))"
                    @resume="note => researchAction(() => resumeResearch(research.id, mode, thinkingTier, note))"
                    @stop="researchAction(() => stopResearch(research.id))"
                    @open-report="researchAction(() => openResearch(research.id, mode, true))"
                    @open-folder="researchAction(() => openResearch(research.id, mode))"
                  />
                  <ChatTurnTimeline
                    :activity="chatActivities[m.id]"
                    :commentary="m.meta.commentary ?? []"
                    :tools="messageTools(m)"
                    :active="messageRunActive(m)"
                  />
                  <button
                    v-if="m.meta.imageSourceAction"
                    type="button"
                    class="ai-button"
                    :disabled="hud.killSwitch"
                    @click="
                      m.meta.imageSourceAction === 'camera'
                        ? revealCameraPanel(activeProjectId, activeConversationId)
                        : openSettings('computer')
                    "
                  >
                    {{ m.meta.imageSourceAction === 'camera' ? 'Kamera in Medien öffnen' : 'Bildschirm auswählen' }}
                  </button>
                  <WorkflowChatCards
                    :workflows="messageWorkflows(m)"
                    :project-id="activeProjectId"
                    :disabled="sending || hud.killSwitch"
                    :read-only="mode === 'observe'"
                    @open="openWorkflows"
                    @discuss="improveWorkflow"
                  />
                  <SelectionActions :disabled="sending" @action="editSelection" @speak="speakSelectedText">
                    <StreamingText
                      v-if="m.content || m.meta.question || m.meta.bullets?.length || !chatActivities[m.id]"
                      :content="m.content"
                      :streaming="messageRunActive(m)"
                      :show-stream-status="!chatActivities[m.id]"
                      :animate="false"
                      :question="m.meta.question"
                      :follow-ups="m.meta.bullets"
                      :disabled="sending"
                      :speech-key="`${m.id}:answer`"
                      :speech-disabled="!serverSpeechText(m, { allowLocalContent: localSpeechAllowed })"
                      speech-disabled-reason="Lokale oder unvollständige Inhalte werden nicht an den Sprachserver gesendet."
                      @speak="speakMessage(m)"
                      @follow-up="sendSuggestion"
                    >
                      <template #actions
                        ><button
                          v-if="m.meta.llmRequestId"
                          type="button"
                          class="ai-icon-button"
                          aria-label="Antwort als hilfreich bewerten"
                          title="Hilfreich"
                          @click="rateAssistantMessage(m, 1)"
                        >
                          <AiIcon name="thumb-up" :size="14" /></button
                        ><button
                          v-if="m.meta.llmRequestId"
                          type="button"
                          class="ai-icon-button"
                          aria-label="Antwort als nicht hilfreich bewerten"
                          title="Nicht hilfreich"
                          @click="rateAssistantMessage(m, -1)"
                        >
                          <AiIcon name="thumb-down" :size="14" /></button
                      ></template>
                    </StreamingText>
                  </SelectionActions>
                  <AssistantResponseFooter
                    :message-id="m.id"
                    :active-message-id="activeThinkingBudget?.messageId"
                    :usage="m.meta.tokenUsage"
                    :active="chatActivities[m.id]?.status === 'running'"
                    :budget="visibleThinkingBudget"
                    :control="controlChatThinking"
                    @stop="stopGenerating"
                  />
                  <AgentTeamResults v-if="m.meta.specialistOutcomes?.length" :outcomes="m.meta.specialistOutcomes" />
                  <HandoffNotice
                    v-if="m.meta.handoff"
                    :handoff="m.meta.handoff"
                    :local-available="localChatModelAvailable()"
                    :busy="conversationBusy"
                    :can-switch-mode="selectedRouteModeFor(activeConversationId) === 'claude'"
                    @accept="acceptHandoff(m)"
                    @decline="declineHandoff(m)"
                    @switch-mode="switchModeAndAcceptHandoff(m)"
                  />
                  <div v-if="canAnswerLocally(m)" class="ai-continuation">
                    <button
                      class="ai-model-button"
                      type="button"
                      :disabled="conversationBusy || !localChatModelAvailable()"
                      title="Dieselbe Anfrage vom lokalen Modell bearbeiten lassen. Diese Runde wird nicht an Claude gesendet."
                      @click="answerLocally(m)"
                    >
                      Lokal neu beantworten
                    </button>
                  </div>
                  <div v-if="continuations[m.id]" class="ai-continuation">
                    <button
                      class="ai-model-button"
                      type="button"
                      :disabled="conversationBusy"
                      title="Mit dem erhaltenen Arbeitskontext fortsetzen. Es wird keine neue Nutzernachricht angelegt."
                      @click="resumeWork(m.id)"
                    >
                      Weiterarbeiten
                    </button>
                    <span>{{
                      continuations[m.id]?.gaps.length
                        ? 'Temporäre Quellen müssen erneut gelesen werden'
                        : 'Arbeitsstand gesichert'
                    }}</span>
                  </div>
                </template>
                <p v-else class="ai-message__user-text">{{ m.content }}</p>
              </article>
            </template>
            <ChatWorkingIndicator v-if="activeChatMessage" :label="activeChatLabel" />
          </ChatComposer>

          <!-- Tool audit log -->
          <div v-if="showAudit" class="audit">
            <span class="tac-label audit__title">Tool-Protokoll</span>
            <div v-if="toolAudit.length" class="audit-list">
              <div v-for="a in toolAudit" :key="a.id" class="audit-row" :class="a.ok ? 'is-ok' : 'is-fail'">
                <span class="audit-row__status" />
                <span class="audit-row__tool"
                  >{{ a.name }}<template v-if="a.error"> — {{ a.error }}</template
                  ><template v-else-if="a.result"> — {{ a.result }}</template></span
                >
                <span class="audit-row__verdict">{{ a.ok ? 'OK' : 'FAIL' }}</span>
                <span class="audit-row__time">{{ formatChatTime(a.ts, true) }}</span>
              </div>
            </div>
            <div v-else class="empty">Noch keine Tool-Ausführungen.</div>
          </div>

          <div v-if="pendingApprovals.length" class="ai-approvals">
            <ApprovalCard
              v-for="call in pendingApprovals"
              :key="call.id"
              :title="call.name === 'camera_capture' ? 'Kamera-Standbild übernehmen?' : call.name"
              :description="`Luczor möchte dieses Tool ausführen${call.category ? ' · ' + call.category : ''}.`"
              :detail="previewToolArguments(call.args, 12000)"
              :notice="approvalDataNotice(call)"
              @approve="approveTool(call.id)"
              @reject="rejectTool(call.id)"
            />
          </div>

          <!-- Only gated dictation reaches the composer; ambient speech is never shown. A one-off
           notice/error left once dictation has actually stopped becomes a toast instead (see the
           voiceInputView watcher above) — this bar only ever shows a still-active session now. -->
          <div
            v-if="voiceInputView.mode"
            class="voice-input-status"
            :class="{ 'is-error': !!voiceInputView.error }"
            role="status"
            aria-live="polite"
          >
            <div>
              <strong>{{ voiceInputLabel }}</strong>
              <span>{{ voiceInputView.error || voiceInputView.notice }}</span>
            </div>
            <button
              type="button"
              @click="voiceInputSession.stop('Aufnahme gestoppt. Der bisherige Text bleibt zum Prüfen stehen.')"
            >
              Aufnahme abbrechen
            </button>
          </div>

          <!-- A read-aloud failure becomes a toast too (see the speechError watcher above); this bar
           only ever shows while playback is actually running. -->
          <div v-if="speechPending && !dialogView.active" class="speech-output" aria-live="polite">
            <ReadAloudText
              v-if="
                readAlongState &&
                (!readAlongState.key || readAlongState.key === 'context' || readAlongState.key.startsWith('phase:'))
              "
              :playback="readAlongState"
            />
            <span v-else>{{ speechOutputLabel }}</span>
            <button type="button" @click="stopVoiceOutput">Vorlesen stoppen</button>
          </div>

          <div v-if="attachedChatImage" class="ai-chat-image ai-muted" aria-live="polite">
            <span>{{ attachedChatImage.name }} · lokale Bildanalyse</span>
            <button type="button" class="ai-button" @click="clearAttachedChatImage">Bild entfernen</button>
          </div>
          <div ref="composerShell" class="ai-main-composer">
            <ConversationBar
              v-if="dialogView.active || dialogSetup"
              :view="dialogView"
              :disabled="dialogUnavailable"
              :awaiting-approval="!!pendingApprovals.length"
              :preparing-audio="speechPending"
              @start="startConversation"
              @mute="voiceConversation.toggleMute"
              @interrupt="voiceConversation.interrupt"
              @end="endConversation"
            />
            <div
              v-if="interruptedRun && !sending"
              class="ai-muted"
              role="status"
              style="display: flex; align-items: center; gap: 8px; margin-bottom: 6px"
            >
              <span>Unterbrochener Auftrag · Fortschritt bleibt erhalten.</span>
              <button type="button" class="ai-button" @click="prepareInterruptedReview">Stand zuerst prüfen</button>
            </div>
            <div
              v-if="sending && input.trim()"
              class="ai-muted"
              style="display: flex; justify-content: flex-end; margin-bottom: 6px"
            >
              <button type="button" class="ai-button" :disabled="sendAdmission" @click="send()">
                Nachricht nach diesem Auftrag senden
              </button>
            </div>
            <PromptBar
              ref="promptBar"
              v-model="input"
              v-model:thinking-tier="thinkingTier"
              v-model:route-mode="chatRouteMode"
              v-model:claude-model="claudeModel"
              :claude-available="claudeModesUsable"
              :claude-models="claudeMainPolicy.models"
              :model-info="composerModelInfo"
              :local-continuation="localContinuation"
              :external-allowed="modelUsageSettings.externalEnabled"
              :mode="mode"
              :mode-title="modeTitle"
              :mode-busy="modeConfirmationPending"
              :allow-unrestricted="allowUnrestricted"
              :busy="conversationBusy"
              :recording="isRecording"
              :listening="listening"
              :voice-busy="dialogView.active || voiceInputView.starting || voiceInputView.finishing"
              :dialog-control="dialogView.active ? undefined : { open: dialogSetup, disabled: dialogUnavailable }"
              :context-label="standaloneChat ? undefined : activeWorkspace?.displayName || activeProject?.name"
              :commands="promptCommands"
              @dialog-toggle="dialogSetup = !dialogSetup"
              @input="setComposerInput(input, 'keyboard')"
              @send="send"
              @stop="
                dialogView.active
                  ? voiceConversation.interrupt()
                  : sending
                    ? stopGenerating()
                    : planningBusy
                      ? planningHub.cancel(activeProjectId)
                      : stopGenerating()
              "
              @record="togglePushToTalk"
              @listen="toggleListening"
              @voice-start="startConfiguredVoice"
              @voice-stop="voiceInputSession.stop()"
              @context="showContext = !showContext"
              @command="handlePromptCommand"
              @update:mode="selectMode"
              @resume-claude="resumeClaude"
            >
              <template #heading-start>
                <span v-if="parseResearchEntry(input)" class="ai-badge">Deep-Recherche · mit Quellen und Bericht</span>
                <AutonomousGoalControl
                  :key="activeConversationId"
                  :model="autonomousGoal.model.value"
                  :busy="conversationBusy"
                  compact
                  @save="autonomousGoal.save"
                  @toggle="autonomousGoal.toggle"
                />
              </template>
            </PromptBar>
            <p v-if="autonomousGoal.error.value" role="alert">{{ autonomousGoal.error.value }}</p>
          </div>
        </div>
        <aside v-if="browserPanel.expanded" class="ai-playground-dock" aria-label="Chat Playground">
          <BrowserPanel
            v-if="browserPanel.expanded"
            :project-id="activeProjectId"
            :conversation-id="activeConversationId"
            :project-name="activeProject?.name || 'Projekt'"
            :workspace-name="activeWorkspace?.displayName || ''"
            :workspace-ready="activeWorkspace?.status === 'ready'"
            :mode="mode"
            :kill-switch="hud.killSwitch"
            :docked="browserPanel.viewMode === 'mini'"
            :suspended="
              showSettings ||
              showCreateProject ||
              showProjectSettings ||
              showAgentHub ||
              showCloudProjects ||
              showPlanning ||
              showWorkflows ||
              showToolCenter ||
              showSystemPanel
            "
            @bind-folder="activeWorkspace ? changeProjectWorkspace() : bindCurrentProjectWorkspace()"
          />
        </aside>
      </div>
    </main>

    <!-- Project context as a docked right column (same state as the "Projektziele" toggle). -->
    <aside v-if="showContext" class="context-col" aria-label="Projektziele und Kontext">
      <div class="context-col__head">
        <span class="tac-label">Kontext</span>
        <button
          type="button"
          class="icon-btn"
          title="Kontext schließen"
          aria-label="Kontext schließen"
          @click="showContext = false"
        >
          <svg
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      <div class="context-col__tabs" role="tablist" aria-label="Kontextansichten">
        <button type="button" role="tab" :aria-selected="contextTab === 'start'" @click="contextTab = 'start'">
          Startkontext
        </button>
        <button type="button" role="tab" :aria-selected="contextTab === 'run'" @click="contextTab = 'run'">
          Aktueller Lauf
        </button>
        <button type="button" role="tab" :aria-selected="contextTab === 'project'" @click="contextTab = 'project'">
          Projekt
        </button>
      </div>
      <div class="context-col__body">
        <div v-if="contextTab === 'start'" class="context-col__pane">
          <p class="context-col__lead">
            Das bekommt das Modell mit deiner nächsten Nachricht – zusammengestellt aus dem aktuellen Entwurf, noch
            bevor du sendest.
          </p>
          <ContextInspector
            :snapshot="contextPreview"
            :busy="contextPreviewBusy"
            :error="contextPreviewError"
            empty-hint="Der Startkontext wird zusammengestellt …"
          />
        </div>
        <div v-else-if="contextTab === 'run'" class="context-col__pane">
          <p class="context-col__lead">
            Was der letzte Auftrag dieses Projekts tatsächlich erhalten hat – Fragmente, Erinnerungen und die
            Werkzeugaufrufe mit ihren Ergebnissen.
          </p>
          <ContextInspector
            :snapshot="lastRunContext && lastRunContext.projectId === activeProjectId ? lastRunContext : null"
            :tools="lastRunTools"
            empty-hint="In dieser Sitzung wurde noch kein Auftrag gesendet."
          />
        </div>
        <div v-else class="info-strip">
          <div class="info-block">
            <div class="info-head">
              <span class="tac-label">Projektziele</span>
              <span class="info-stat">
                {{ goalStats.done }}/{{ goalStats.total }} erledigt · {{ goalStats.inProgress }} aktiv ·
                {{ goalStats.open }} offen
              </span>
            </div>
            <div v-if="projectGoals.length" class="goal-cards">
              <div v-for="g in projectGoals" :key="g.id" class="goal-card">
                <span class="goal-card__text">{{ g.title }}</span>
                <span class="badge" :class="g.status" :title="g.status">{{ goalStatusLabel(g.status) }}</span>
              </div>
            </div>
            <div v-else class="empty">Noch keine Ziele im Projekt.</div>
          </div>

          <div class="info-block">
            <span class="tac-label">Zusammenfassungen</span>
            <div v-if="projectSummaries.length" class="summaries">
              <div v-for="s in projectSummaries" :key="s.id ?? s.createdAt ?? s.ts" class="summary-row">
                {{ s.text ?? s.summary ?? s.content ?? '' }}
                <time>{{ formatChatTime(s.createdAt ?? s.ts ?? Date.now()) }}</time>
              </div>
            </div>
            <div v-else class="empty">Noch keine Summaries.</div>
          </div>

          <div class="info-block repo-graph-block">
            <div class="info-head">
              <span class="tac-label">Lokaler Projektordner</span>
              <span class="info-stat" :class="`is-${activeWorkspace?.status ?? 'unbound'}`">
                {{ activeWorkspace?.status === 'ready' ? 'bereit' : (activeWorkspace?.status ?? 'nicht zugeordnet') }}
              </span>
              <button
                type="button"
                class="info-head__action"
                title="Projekteinstellungen öffnen"
                @click="openProjectSettings('folder')"
              >
                Einstellungen
              </button>
            </div>

            <div v-if="activeWorkspace" class="repo-graph-summary workspace-summary">
              <strong>{{ activeWorkspace.displayName }}</strong>
              <code :title="workspacePathLabel(activeWorkspace.rootPath)">{{
                workspacePathLabel(activeWorkspace.rootPath)
              }}</code>
              <span>
                Modellpfad <strong>@project</strong> ·
                {{ activeWorkspace.isGitRepository ? 'Git-Repository' : 'normaler Projektordner' }}
              </span>
            </div>
            <p v-else class="repo-graph-privacy">
              Ordne diesem Luczor-Projekt einen lokalen Ordner zu. Dateiwerkzeuge und Coding-Agenten bleiben
              anschließend strikt auf diesen Ordner begrenzt.
            </p>

            <div v-if="localGraphStatus.status === 'ready'" class="repo-graph-summary">
              <strong>Repository-Graph</strong>
              <span>
                {{ localGraphStatus.files }} Dateien · {{ localGraphStatus.symbols }} Symbole ·
                {{ localGraphStatus.edges }} Beziehungen
              </span>
              <span v-if="localGraphStatus.lsp" class="repo-graph-revision">
                LSP TS/JS:
                {{
                  {
                    ready: 'bereit',
                    partial: 'teilweise analysiert',
                    unavailable: 'Runtime fehlt',
                    not_applicable: 'keine passenden Dateien',
                    error: 'Analyse fehlgeschlagen',
                  }[localGraphStatus.lsp.status]
                }}
                · {{ localGraphStatus.lsp.scanned }}/{{ localGraphStatus.lsp.files }} Dateien ·
                {{ localGraphStatus.lsp.edges }} Referenzen
              </span>
              <span v-if="localGraphStatus.branch || localGraphStatus.commit_sha" class="repo-graph-revision">
                {{ localGraphStatus.branch || 'detached' }} · {{ localGraphStatus.commit_sha?.slice(0, 10) }}
              </span>
            </div>

            <label v-if="activeWorkspace?.isGitRepository" class="repo-graph-field">
              <span>Code an externe Modelle</span>
              <select v-model="repositoryExternalPolicy" @change="saveRepositoryPolicy()">
                <option value="deny">Nie übertragen</option>
                <option value="ask">Nur nach Freigabe</option>
                <option value="allow_selected">Ausgewählte Treffer erlauben</option>
              </select>
            </label>

            <div class="repo-graph-actions">
              <button
                v-if="!activeWorkspace"
                type="button"
                :disabled="workspaceBusy"
                @click="bindCurrentProjectWorkspace"
              >
                Projektordner auswählen
              </button>
              <button
                v-if="activeWorkspace?.isGitRepository"
                type="button"
                :disabled="localGraphBusy"
                @click="reindexRepository"
              >
                Aktualisieren
              </button>
              <button
                v-if="activeWorkspace"
                type="button"
                class="is-danger"
                :disabled="localGraphBusy || workspaceBusy"
                @click="removeRepositoryBinding"
              >
                Zuordnung lösen
              </button>
            </div>
            <p v-if="workspaceMessage || localGraphMessage || localGraphStatus.error" class="repo-graph-message">
              {{ workspaceMessage || localGraphMessage || localGraphStatus.error }}
            </p>
            <p class="repo-graph-privacy">
              Der absolute Pfad, Index, Symbole und Graph bleiben auf diesem Gerät. Externe Modelle sehen nur
              <strong>@project</strong> und ausdrücklich freigegebene, redigierte Ausschnitte.
            </p>
          </div>

          <ContextCards
            :items="
              projectSummaries.map(item => ({
                id: item.id,
                title: 'Projektzusammenfassung',
                content: item.text,
                source: activeProject?.name || 'Projekt',
                kind: 'Memory',
              }))
            "
            title="Projektkontext"
          />

          <div class="info-block memory-candidates-block">
            <div class="info-head">
              <span class="tac-label">Memory-Kandidaten</span>
              <span class="info-stat">{{ memoryInbox.openCount }} offen</span>
              <button
                type="button"
                class="lz-btn lz-btn--ghost"
                :disabled="memoryAnalysisBusy"
                @click="analyzeProjectMemories"
              >
                {{ memoryAnalysisBusy ? 'Prüft…' : 'Erinnerungen analysieren' }}
              </button>
            </div>
            <p v-if="memoryAnalysisMessage" class="memory-candidates-help" role="status">
              {{ memoryAnalysisMessage }}
            </p>
            <MemoryCandidateInbox :inbox="memoryInbox" :standalone="standaloneChat" />
          </div>
        </div>
      </div>
    </aside>

    <SystemStatusPanel
      :active="showSystemPanel"
      :assistant-phase="liveStatus.phase"
      :project-name="activeProject?.name"
      :sidebar-collapsed="sidebarCollapsed"
      @close="showSystemPanel = false"
      @display-mode="systemStatusDisplayMode = $event"
      @open-mini="miniChat.open()"
      @open-memory="openMemoryExplorer"
    />
    <ToastHost />
    <MemoryUndoToast />
    <SystemNoticeBanner />
  </div>
</template>

<style scoped src="./styles/app-shell.css"></style>
<style scoped src="./styles/ai-workspace.css"></style>
<style scoped>
.chat-routing-choice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px 8px;
  font-size: 12px;
  color: var(--text-muted, #a5adbc);
}
.chat-routing-choice input {
  accent-color: var(--accent, #81c7f5);
}
.planning-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  width: 100%;
  max-width: 780px;
  margin: 0 auto 12px;
  padding: 14px 16px;
  border: 1px solid var(--border-soft);
  border-radius: 10px;
  background: var(--surface-1);
}
.planning-status > div {
  flex: 1 1 240px;
  display: grid;
  gap: 4px;
}
.planning-status span {
  color: var(--text-muted);
  font-size: 12px;
}
.planning-status button {
  padding: 8px 12px;
  border: 1px solid var(--border-soft);
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  cursor: pointer;
}
</style>
