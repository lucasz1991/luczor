import { beforeEach, expect, it, vi } from 'vitest'
const { invokeTask } = vi.hoisted(() => ({ invokeTask: vi.fn(async () => ({ text: 'OCR' })) }))
vi.mock('@/services/accountPrincipal', () => ({ getVerifiedAccountSnapshot: async () => ({ principalId: 'test' }) }))
vi.mock('@/services/tools/toolSessionCoordinator', () => ({
  getToolSession: async (context: ToolContext) => ({
    scope: context.execution ? { projectId: 'p', runId } : { projectId: 'p' },
    invokeTask,
    ticket: context.execution,
    meta: { id: 'session' },
  }),
}))
vi.mock('@/services/executionGate', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/executionGate')>()),
  executionPayload: async (ticket: ExecutionTicket) => ({ scope: ticket.scope }),
}))
import { executionGate, type ExecutionTicket } from '@/services/executionGate'
import { visionTools } from '@/services/tools/vision'
import type { ToolContext } from '@/services/tools/types'
import { analyzeWorkflowArtifact } from '@/services/workflows/localVision'

const runId = 'c2dcff3b-ff0b-4626-9aa4-dfe988c1a17f'
const artifactId = '6b3fd8cc-38bf-4bbc-92a1-6dd927402d35'

beforeEach(() => invokeTask.mockClear())

it('exposes native capability inspection and avoids unsupported local vision requests', async () => {
  await visionTools[0]!.execute({ action: 'capabilities' }, { projectId: 'p' })
  expect(invokeTask).toHaveBeenCalledWith(
    'wf_image_action',
    { action: 'capabilities', scope: { projectId: 'p' } },
    false
  )
  invokeTask.mockClear()
  await expect(
    visionTools[0]!.execute({ action: 'vision', artifact_id: 'image', instruction: 'Analysieren' }, { projectId: 'p' })
  ).resolves.toMatchObject({
    ok: false,
    code: 'local_vision_model_unsupported',
  })
  expect(invokeTask).not.toHaveBeenCalled()
})

it('uses the fixed local gateway and sends only a run-bound artifact reference to native inference', async () => {
  const analyze = vi.fn(async () => ({
    content: '```json\n{"shape":"circle"}\n```',
    finishReason: 'stop',
    toolCalls: [],
    rawToolCalls: [],
  }))
  const execution = executionGate.capture(undefined, { projectId: 'p', runId, conversationId: 'chat' })
  await expect(
    visionTools[0]!.execute(
      { action: 'vision', artifact_id: artifactId, instruction: 'Welche Form ist das?', output_format: 'json' },
      { projectId: 'p', execution, localVision: { modelId: 'active-4', analyze } }
    )
  ).resolves.toEqual({ ok: true, inference_target: 'local_llama_cpp', model: 'active-4', data: { shape: 'circle' } })
  expect(analyze).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      source: { kind: 'artifact', scope: { projectId: 'p', runId }, artifactId },
      instruction: 'Welche Form ist das?',
      execution: expect.objectContaining({ workflowExecutionId: runId }),
    })
  )
  expect(invokeTask).not.toHaveBeenCalled()
})

it('passes the requested OCR output bound through to the native image action', async () => {
  const result = await visionTools[0]!.execute(
    { action: 'ocr', artifact_id: 'image', max_output_chars: 512 },
    { projectId: 'p' }
  )
  expect(result).toEqual({ text: 'OCR' })
  expect(invokeTask).toHaveBeenCalledWith(
    'wf_image_action',
    { action: 'ocr', artifactId: 'image', maxChars: 512, scope: { projectId: 'p' } },
    false
  )
})

it('declines artifacts from another run before calling a model', async () => {
  const analyze = vi.fn()
  const ticket = executionGate.capture(undefined, { projectId: 'p', runId, conversationId: 'chat' })
  const foreignRun = '30e44d19-0726-408b-ad5d-82e191b21e27'
  const scope = {
    projectId: 'p',
    runId: foreignRun,
    principalId: 'test',
    expectedRootPath: '/private',
    expectedWorkspaceUpdatedAt: 1,
  }
  await expect(
    analyzeWorkflowArtifact(
      { artifactId, instruction: 'Welche Form ist das?' },
      {
        scope,
        ticket,
        workflowExecutionId: foreignRun,
        gateway: { modelId: 'active-4', analyze },
      }
    )
  ).resolves.toMatchObject({ ok: false, code: 'local_vision_scope_changed' })
  expect(analyze).not.toHaveBeenCalled()
})

it('drops an image answer if the request is cancelled while the local model is running', async () => {
  const controller = new AbortController()
  const ticket = executionGate.capture(controller.signal, { projectId: 'p', runId, conversationId: 'chat' })
  const result = { content: 'Ein Kreis.', finishReason: 'stop', toolCalls: [], rawToolCalls: [] }
  let release!: () => void
  const analyze = vi.fn(
    () =>
      new Promise<typeof result>(resolve => {
        release = () => resolve(result)
      })
  )
  const output = visionTools[0]!.execute(
    { action: 'vision', artifact_id: artifactId, instruction: 'Analysieren' },
    {
      projectId: 'p',
      execution: ticket,
      localVision: { modelId: 'active-4', analyze },
    }
  )
  await vi.waitFor(() => expect(analyze).toHaveBeenCalledOnce())
  controller.abort()
  release()
  await expect(output).rejects.toMatchObject({ name: 'AbortError' })
})
