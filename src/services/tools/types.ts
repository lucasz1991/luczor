export type ToolCategory = 'os' | 'project' | 'app' | 'custom'

/**
 * Controls provider/server egress. `ephemeral` results stay local and are not
 * mirrored to the Laravel audit/archive. Registered built-in tools retain their
 * evidence in the encrypted account/run archive unless explicitly volatile.
 */
export type ToolDataHandling = 'syncable' | 'ephemeral'

export type ToolRisk = 'low' | 'sensitive' | 'critical'
export type ToolScope = 'app' | 'project' | 'desktop' | 'network'
export type ToolEffect = 'read' | 'write' | 'input' | 'execute'
export type ToolApprovalMode = 'call' | 'session'
export type ToolSessionKind = 'browser' | 'vision' | 'terminal' | 'model'

export type WorkspaceScope = { principalId: string; projectIds: readonly string[] }

export type ToolContext = {
  /** A native-registered run output root; never a synthetic project binding. */
  researchScope?: import('@/services/workflows/browser').WorkflowArtifactScope
  workflowScope?: import('@/services/workflows/browser').WorkflowArtifactScope
  projectId: string
  signal?: AbortSignal
  execution?: import('@/services/executionGate').ExecutionTicket
  /** Model of the run that receives the result: `local` only for the local llama.cpp gateway. */
  inferenceTarget?: 'local' | 'external'
  /** Image calls can reuse this turn's local gateway. External gateways never supply it. */
  localVision?: import('@/services/inference/types').LocalVisionGateway
  /** Latest direct image question, used after the source's capture has been authorized. */
  imageQuestion?: string
  workspaceScope?: WorkspaceScope
  /** Shared run identity used by the main window and the mini chat. */
  toolSessionId?: string
  /** Host-captured chat of this run; never taken from model arguments. */
  conversationId?: string
  /** Host-captured user message that started this run; never taken from model arguments. */
  triggerMessageId?: string
  /** True only when a person approved exactly this call. Auto execution and full access are not approvals. */
  humanApproved?: boolean
  /** Provided by the main window for the direct, local camera request that owns this run. */
  camera?: import('@/services/media/cameraPreview').ChatCamera
}

export type ToolDef = {
  /** Available only in a captured local workspace-management turn. */
  workspaceOnly?: boolean
  /** Stable machine name, e.g. "project_set_summary". Sent to the model. */
  name: string
  category: ToolCategory
  /** One-line description the model uses to decide when to call the tool. */
  description: string
  /** JSON Schema for the tool arguments (OpenRouter function.parameters). */
  parameters: Record<string, unknown>
  /** Mutating tools are hard-blocked while the app is in "observe" mode. */
  mutating: boolean
  /** When true, the user must approve the call before it executes. */
  requiresApproval: boolean
  /** A separate human decision applies even in unrestricted mode. */
  requiresHumanApproval?: boolean
  /** Provider/server egress classification. Defaults to `syncable`. */
  dataHandling?: ToolDataHandling
  /** Local encrypted retention. Explicit ephemeral is volatile; custom legacy ephemeral stays fail-closed. */
  retentionPolicy?: import('@/services/runs/dataPolicy').SharedDataPolicy
  /** Enforced by the execution policy as well as displayed in the audit/UI. */
  risk?: ToolRisk
  scope?: ToolScope
  effects?: ToolEffect[]
  /** Capability exposed by the Tool Center and device capability catalog. */
  capabilityKey?: string
  /** Optional native session family retained across related tool calls. */
  sessionKind?: ToolSessionKind
  /** Approval applies to one call or to the bounded session. */
  approvalMode?: ToolApprovalMode
  /**
   * The tool has its own `inferenceTarget: 'external'` branch that returns only provider-safe output
   * (or refuses). Without it, the agent loop withholds a device-local result from an external model.
   */
  externalSafe?: boolean
  /** `false` keeps the per-call approval even when the execution policy auto-executes mutating tools. */
  autoExecute?: boolean
  /** Execute the tool. Return value must be JSON-serializable. */
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>
}
