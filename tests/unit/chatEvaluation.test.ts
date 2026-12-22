import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentRunEvaluation, RunAgentResult } from '@/services/agent'
import { evaluateChatRun, rateAssistantMessage } from '@/services/agents/chatEvaluation'
import { mutations, state } from '@/state/store'

// Keep the real API client, including URL construction and HTTP error handling.
const { transport, load } = vi.hoisted(() => ({ transport: vi.fn(), load: vi.fn() }))
vi.mock('@/services/api/transportTarget', () => ({ apiTransportFetch: transport }))
vi.mock('@tauri-apps/plugin-store', () => ({ Store: { load } }))
vi.mock('@/services/secureDeviceKey', () => ({ loadDeviceKey: async () => 'fixture', saveDeviceKey: vi.fn() }))

const result: RunAgentResult = {
  finalText: 'Private answer',
  requestId: 'request-1',
  inferenceTarget: 'local_llama_cpp',
  toolFailures: 0,
  toolSuccesses: 0,
  ephemeralDataUsed: false,
  tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, rounds: 1, source: 'reported' },
}

function answer(inferenceTarget: RunAgentResult['inferenceTarget']) {
  const message = mutations.makeMsg('assistant', result.finalText, 'project', 'chat')
  message.meta = { inferenceTarget, llmRequestId: result.requestId }
  state.messages = [message]
  return message
}

beforeEach(() => {
  transport.mockReset().mockImplementation(async () => Response.json({ data: {} }))
  load.mockReset().mockResolvedValue({
    get: async (key: string) => (key === 'luczor_api_base_url' ? 'https://api.example.test' : 'device'),
  })
})

afterEach(() => {
  state.messages = []
  vi.restoreAllMocks()
})

it.each(['chat.general', 'image.vision.local'])('keeps %s outcomes and both ratings on this device', async useCase => {
  await evaluateChatRun({ ...result, useCase, provider: 'local', ephemeralDataUsed: useCase === 'image.vision.local' })
  const message = answer('local_llama_cpp')
  await rateAssistantMessage(message, 1)
  expect(state.messages[0]?.meta.userFeedback).toBe('up')
  await rateAssistantMessage(message, -1)
  expect(state.messages[0]?.meta).toMatchObject({ userFeedback: 'down', llmRequestId: result.requestId })
  expect(load).not.toHaveBeenCalled()
  expect(transport).not.toHaveBeenCalled()
})

it('keeps legacy feedback local and skips missing or empty server request IDs', async () => {
  await evaluateChatRun({ ...result, inferenceTarget: undefined })
  await evaluateChatRun({ ...result, inferenceTarget: 'laravel_proxy', requestId: undefined })
  await evaluateChatRun({ ...result, inferenceTarget: 'laravel_proxy', requestId: '   ' })
  await rateAssistantMessage(answer(undefined), 1)
  expect(state.messages[0]?.meta.userFeedback).toBe('up')
  expect(transport).not.toHaveBeenCalled()
})

it('preserves automatic and manual evaluations of a server response without transmitting its text', async () => {
  await evaluateChatRun({ ...result, inferenceTarget: 'laravel_proxy', toolSuccesses: 1 })
  await rateAssistantMessage(answer('laravel_proxy'), -1)
  expect(transport).toHaveBeenCalledTimes(2)
  for (const [url, options] of transport.mock.calls) {
    expect(url).toBe('https://api.example.test/api/v1/llm/runs/request/request-1/evaluate')
    expect(options.method).toBe('POST')
    expect(options.body).not.toContain(result.finalText)
  }
  expect(JSON.parse(transport.mock.calls[0]![1].body)).toMatchObject({
    evaluator_id: 'luczor.client.outcome.v1',
    status: 'unverified',
    success_score: 0.75,
    payload: { agent_role: 'worker', tool_successes: 1 },
  })
  expect(JSON.parse(transport.mock.calls[1]![1].body)).toMatchObject({
    evaluator_id: 'luczor.user.feedback.v1',
    status: 'failed',
    user_feedback: -1,
  })
})

it('evaluates only server nodes in a mixed team, independent of the final response', async () => {
  const node: AgentRunEvaluation = {
    requestId: 'external',
    inferenceTarget: 'laravel_proxy',
    role: 'worker',
    toolFailures: 1,
    toolSuccesses: 0,
    continuation: false,
  }
  await evaluateChatRun({
    ...result,
    agentRunEvaluations: [
      { ...node, role: 'planner', requestId: 'local', inferenceTarget: 'local_llama_cpp' },
      node,
      { ...node, role: 'reviewer', requestId: 'unknown', inferenceTarget: undefined },
    ],
  })
  const server = { ...result, inferenceTarget: 'laravel_proxy' as const }
  await evaluateChatRun({ ...server, agentRunEvaluations: [{ ...node, inferenceTarget: 'local_llama_cpp' }] })
  await evaluateChatRun({ ...server, agentRunEvaluations: [] })
  expect(transport).toHaveBeenCalledOnce()
  expect(transport.mock.calls[0]![0]).toBe('https://api.example.test/api/v1/llm/runs/request/external/evaluate')
  expect(JSON.parse(transport.mock.calls[0]![1].body)).toMatchObject({
    status: 'needs_review',
    payload: { agent_role: 'worker', tool_failures: 1 },
  })
})

it('still reports a missing server run for both kinds of evaluation', async () => {
  transport.mockImplementation(async () => Response.json({ message: 'Missing run' }, { status: 404 }))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await evaluateChatRun({ ...result, inferenceTarget: 'laravel_proxy' })
  await rateAssistantMessage(answer('laravel_proxy'), 1)
  expect(warn).toHaveBeenCalledWith('[evaluation] deferred:', expect.objectContaining({ status: 404 }))
  expect(warn).toHaveBeenCalledWith('[evaluation] feedback sync failed:', expect.objectContaining({ status: 404 }))
  expect(state.messages[0]?.meta.userFeedback).toBe('up')
})
