import { mutations } from '@/state/store'
import type { Message } from '@/state/types'
import type { AgentRunEvaluation, RunAgentResult } from '@/services/agent'
import { LuczorApi } from '@/services/api/luczorApi'
import type { InferenceTarget } from '@/services/inference/types'

// Local runtimes issue request IDs too. Only the proxy creates a Laravel LlmRun.
function hasServerRun(target: InferenceTarget | undefined, id: string | undefined): id is string {
  return target === 'laravel_proxy' && typeof id === 'string' && id.trim().length > 0
}

export async function rateAssistantMessage({ projectId, id }: Message, rating: 1 | -1) {
  const message = mutations.getProjectMessages(projectId).find(item => item.id === id)
  if (message?.role !== 'assistant' || !message.meta.llmRequestId) return
  const { inferenceTarget, llmRequestId } = message.meta
  mutations.patchMessage(projectId, id, { meta: { userFeedback: rating > 0 ? 'up' : 'down' } })
  if (!hasServerRun(inferenceTarget, llmRequestId)) return

  try {
    await LuczorApi.evaluateLlmRun(llmRequestId, {
      evaluator_id: 'luczor.user.feedback.v1',
      status: rating > 0 ? 'passed' : 'failed',
      success_score: rating > 0 ? 1 : 0,
      quality_score: rating > 0 ? 1 : 0,
      user_feedback: rating,
    })
  } catch (e) {
    console.warn('[evaluation] feedback sync failed:', e)
  }
}

async function evaluateAgentRun(run: AgentRunEvaluation) {
  if (!hasServerRun(run.inferenceTarget, run.requestId)) return
  await LuczorApi.evaluateLlmRun(run.requestId, {
    evaluator_id: 'luczor.client.outcome.v1',
    status: run.interrupted || run.continuation || run.toolFailures > 0 ? 'needs_review' : 'unverified',
    success_score:
      run.interrupted || run.toolFailures > 0 ? 0.25 : run.continuation ? 0.4 : run.toolSuccesses > 0 ? 0.75 : 0.5,
    payload: {
      agent_role: run.role,
      tool_failures: run.toolFailures,
      tool_successes: run.toolSuccesses,
      finish: run.interrupted
        ? 'inference_interrupted'
        : run.continuation
          ? 'continuation_required'
          : 'assistant_response',
      interruption_code: run.interrupted?.code,
    },
  }).catch(e => console.warn('[evaluation] deferred:', e))
}

export async function evaluateChatRun(result: RunAgentResult) {
  // A team's final answer can have a different origin from its individual runs.
  if (result.agentRunEvaluations) {
    await Promise.all(result.agentRunEvaluations.map(evaluateAgentRun))
    return
  }
  if (!result.requestId) return
  await evaluateAgentRun({
    requestId: result.requestId,
    inferenceTarget: result.inferenceTarget,
    role: 'worker',
    toolFailures: result.toolFailures,
    toolSuccesses: result.toolSuccesses,
    continuation: Boolean(result.continuation),
    interrupted: result.interrupted,
  })
}
