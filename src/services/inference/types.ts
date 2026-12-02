import type { ThinkingTier, ThinkingConfig, ThinkingBudgetProgress } from './thinking'
import type { executionPayload } from '@/services/executionGate'
import type { WorkflowArtifactScope } from '@/services/workflows/browser'
export type LuczorMode = 'observe' | 'act' | 'unrestricted'
export type ToolChoice = 'auto' | 'required' | 'none'
export type InferenceTarget = 'local_llama_cpp' | 'laravel_proxy'

export type ApprovedProxyConfig = Readonly<{
  baseUrl: string
  deviceKey: string
  clientId: string
}>

export type WireToolCall = {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant'
      content: string
      tool_calls?: WireToolCall[]
    }
  | { role: 'tool'; tool_call_id: string; name?: string; content: string }

export type ParsedToolCall = {
  id: string
  name: string
  arguments: Record<string, unknown>
  rawArguments: string
}

/** Counts actually reported by the model runtime/provider, never output limits. */
export type InferenceTokenUsage = {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

export type InferenceResult = {
  content: string
  toolCalls: ParsedToolCall[]
  rawToolCalls: WireToolCall[]
  finishReason: string
  requestId?: string
  correlationId?: string
  model?: string
  provider?: string
  useCase?: string
  routeDecisionId?: string
  target?: InferenceTarget
  usage?: InferenceTokenUsage
  /** The provider declined the round (policy stop). Any streamed text is not an answer. */
  refusal?: { category?: string; phase: 'before_output' | 'mid_stream' }
  contextUsage?: {
    inputTokens: number
    contextTokens: number
    outputTokens: number
    omittedMessages: number
    shortenedToolResults: number
  }
}

export type InferenceRequest = {
  /** Host scheduler metadata, excluded from provider bodies. */
  schedulingClass?: 'foreground' | 'goal' | 'background'
  /** Numeric planning diagnostics only; never serialized to a provider. */
  contextBudget?: import('./contextBudget').ContextBudgetReport
  /** Local diagnostics only, never serialized into the provider request. */
  debugScope?: { conversationId?: string; runId?: string }
  messages: WireMessage[]
  tools?: unknown[]
  toolChoice?: ToolChoice
  /** Local generation only; never part of the approved external provider body. */
  reasoningMode?: 'auto' | 'off'
  /** Local generation output ceiling; excluded from approved external provider bodies. */
  maxOutputTokens?: number
  thinkingTier?: ThinkingTier
  thinkingConfig?: ThinkingConfig
  onBudget?: (progress: ThinkingBudgetProgress | null) => void
  projectId?: string
  taskType?: string
  /** Admin team policy displayed in the exact approved packet. */
  agentTeamPolicyRevision?: string
  contextId?: string
  repoId?: string
  branch?: string
  commitSha?: string
  inputSource?: 'keyboard' | 'push_to_talk' | 'hands_free'
  /** Claude-led turns only: the server model profile chosen in the composer. Part of the hashed body. */
  mainModelProfile?: string
  /** Claude-led turns only: provider effort derived from the chat's thinking tier. Part of the hashed body. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  signal?: AbortSignal
  onToken?: (content: string) => void
  /**
   * Local authorization metadata. Never serialized into the proxy body. The
   * Laravel gateway re-hashes the final bytes immediately before `fetch`.
   */
  expectedProxyBodySha256?: string
  /** Immutable verified API identity; never serialized or logged. */
  expectedProxyConfig?: ApprovedProxyConfig
  /** Approval TTL, rechecked immediately before the proxy fetch. */
  expectedProxyApprovalExpiresAt?: string
}

export type LocalVisionTransportInput = Readonly<{
  execution: Awaited<ReturnType<typeof executionPayload>> & { workflowExecutionId?: string }
  source:
    { kind: 'artifact'; scope: WorkflowArtifactScope; artifactId: string } | { kind: 'chat_image'; imageBase64: string }
}>

export type LocalVisionGateway = Readonly<{
  modelId: string
  analyze(
    input: LocalVisionTransportInput & {
      instruction: string
      outputFormat: 'text' | 'json'
      maxOutputTokens: number
      signal: AbortSignal
    }
  ): Promise<InferenceResult>
}>

/** One gateway instance is selected once and retained for the complete agent turn. */
export interface InferenceGateway {
  /** Signed ceiling used only for planning; native admission remains authoritative. */
  readonly contextTokens?: number
  readonly id: string
  readonly target: InferenceTarget
  readonly vision?: LocalVisionGateway
  streamChatWithTools(request: InferenceRequest): Promise<InferenceResult>
}
