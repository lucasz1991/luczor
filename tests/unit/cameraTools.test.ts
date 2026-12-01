import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cameraTools } from '@/services/tools/camera'
import { capabilityAccess } from '@/services/toolCapabilities'
import { searchToolCatalog } from '@/services/tools/discovery'
import { executionGate } from '@/services/executionGate'
import type { ChatCamera } from '@/services/media/cameraPreview'
import type { ToolContext } from '@/services/tools/types'

vi.mock('@/services/executionGate', async importOriginal => ({
  ...(await importOriginal<typeof import('@/services/executionGate')>()),
  executionPayload: async (ticket: ToolContext['execution']) => ({ scope: ticket?.scope }),
}))

const [statusTool, captureTool] = cameraTools as [(typeof cameraTools)[number], (typeof cameraTools)[number]]
const still = { file: new File(['fixture'], 'Standbild.png', { type: 'image/png' }), width: 1280, height: 720 }
const camera: ChatCamera = {
  status: () => ({ state: 'live', availableInputs: 1, permission: 'granted', device: 'Andock Kamera' }),
  capture: vi.fn(async () => still),
}
function context(override?: Partial<ToolContext>): ToolContext {
  const identity = { projectId: 'camera-project', conversationId: 'camera-chat', runId: 'camera-run' }
  return {
    ...identity,
    execution: executionGate.capture(undefined, identity, 'unrestricted'),
    inferenceTarget: 'local',
    camera,
    ...override,
  }
}

describe('chat camera tools', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    executionGate.invalidate()
  })

  it('finds the camera in German and English and requires approval even in full access', () => {
    const tools = cameraTools.map(({ name, description, parameters }) => ({
      type: 'function' as const,
      function: { name, description, parameters },
    }))
    for (const query of ['Andock Kamera erkennen', 'webcam snapshot', 'Livebild']) {
      expect(searchToolCatalog(tools, query).map(item => item.tool.function.name)).toContain('camera_capture')
    }
    expect(capabilityAccess(captureTool, 'unrestricted', true, false)).toBe('approval')
  })

  it('reports the live source without taking a frame', async () => {
    const result = await statusTool.execute({}, context())
    expect(result).toMatchObject({ ok: true, source: 'camera', state: 'live', device: 'Andock Kamera' })
    expect(camera.capture).not.toHaveBeenCalled()
  })

  it('blocks mismatched chats, external models and missing individual approval', async () => {
    for (const override of [
      { conversationId: 'other-chat', humanApproved: true },
      { inferenceTarget: 'external' as const, humanApproved: true },
      { humanApproved: false },
    ])
      expect(await captureTool.execute({}, context(override))).toMatchObject({ ok: false })
    expect(camera.capture).not.toHaveBeenCalled()
  })

  it('returns only dimensions and tab information for an approved snapshot', async () => {
    const result = await captureTool.execute({}, context({ humanApproved: true }))
    expect(result).toMatchObject({ ok: true, media_tab: 'Standbild.png', width: 1280, height: 720 })
    expect(result).not.toHaveProperty('file')
    expect(result).not.toHaveProperty('imageBase64')
  })

  it('passes a confirmed frame to the same local model for a direct image question', async () => {
    const analyze = vi.fn(async () => ({
      content: 'Ein Kreis.',
      finishReason: 'stop',
      toolCalls: [],
      rawToolCalls: [],
    }))
    const input = {
      localVision: { modelId: 'active-4', analyze },
      imageQuestion: 'Was siehst du in der Kamera?',
    }
    await expect(captureTool.execute({}, context({ ...input, humanApproved: false }))).resolves.toMatchObject({
      ok: false,
    })
    expect(analyze).not.toHaveBeenCalled()
    const result = await captureTool.execute({}, context({ ...input, humanApproved: true }))
    expect(result).toMatchObject({
      ok: true,
      vision: { ok: true, model: 'active-4', inference_target: 'local_llama_cpp', text: 'Ein Kreis.' },
    })
    expect(analyze).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: { kind: 'chat_image', imageBase64: btoa('fixture') },
        instruction: input.imageQuestion,
      })
    )
    expect(JSON.stringify(result)).not.toContain(btoa('fixture'))
  })
})
