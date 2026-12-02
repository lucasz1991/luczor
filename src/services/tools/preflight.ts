const prerequisites = {
  workspace_not_bound: 'workspace_get',
  workspace_unavailable: 'workspace_get',
  agent_target_unavailable: 'agent_assist_status',
  image_account_required: undefined,
} as const

export class ToolPreflightError extends Error {
  constructor(
    readonly code: keyof typeof prerequisites,
    message: string,
    readonly reason?: string
  ) {
    super(message)
  }

  outcome() {
    const nextTool = prerequisites[this.code]
    return {
      ok: false as const,
      error: this.message,
      output: {
        code: this.code,
        ...(this.reason ? { reason: this.reason } : {}),
        phase: 'preflight',
        effect: 'not_started',
        executed: false,
        ...(nextTool ? { next_tool: nextTool } : {}),
      },
    }
  }
}
