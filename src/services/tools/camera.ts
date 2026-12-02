import { executionGate } from '@/services/executionGate'
import { cameraStatusMessage } from '@/services/media/cameraPreview'
import { analyzeConfirmedChatImage } from '@/services/workflows/localVision'
import type { ToolContext, ToolDef } from './types'
import { validateToolArguments } from './validateArguments'

const noArguments = { type: 'object', additionalProperties: false, properties: {} }

function unavailable(code: string, error: string) {
  return { ok: false, code, error, phase: 'preflight', effect: 'not_started', executed: false }
}

function cameraAccess(ctx: ToolContext) {
  const { execution, camera } = ctx
  const scope = execution?.scope
  if (
    !execution ||
    !camera ||
    ctx.inferenceTarget !== 'local' ||
    !scope?.runId ||
    !scope.conversationId ||
    scope.projectId !== ctx.projectId ||
    scope.conversationId !== ctx.conversationId ||
    ctx.workflowScope ||
    ctx.researchScope
  )
    return

  const check = () => {
    ctx.signal?.throwIfAborted()
    executionGate.assert(execution)
  }
  check()
  return { camera, check, execution }
}

export const cameraTools: ToolDef[] = [
  {
    name: 'camera_status',
    category: 'app',
    description:
      'Check the camera (Kamera, Webcam, Andock) in this chat’s media panel. Reports whether a live frame is available, permission state and visible device metadata. Does not open or capture the camera.',
    parameters: noArguments,
    mutating: false,
    requiresApproval: false,
    dataHandling: 'ephemeral',
    risk: 'low',
    scope: 'app',
    effects: ['read'],
    capabilityKey: 'media.camera.status',
    async execute(args, ctx) {
      validateToolArguments(noArguments, args)
      const access = cameraAccess(ctx)
      if (!access) return unavailable('camera_chat_required', 'Der Kamerastatus gehört zum lokalen Chat.')
      const status = access.camera.status()
      return { ok: true, source: 'camera', ...status, message: cameraStatusMessage(status) }
    },
  },
  {
    name: 'camera_capture',
    category: 'app',
    description:
      'Take one confirmed still from the live camera in this chat’s Media tab. Returns its tab and dimensions. For a direct image question, it also returns the active local model’s vision result or the reason vision is unavailable.',
    parameters: noArguments,
    mutating: false,
    requiresApproval: true,
    requiresHumanApproval: true,
    dataHandling: 'ephemeral',
    retentionPolicy: 'ephemeral',
    risk: 'sensitive',
    scope: 'app',
    effects: ['read'],
    capabilityKey: 'media.camera.capture',
    async execute(args, ctx) {
      validateToolArguments(noArguments, args)
      const access = cameraAccess(ctx)
      if (!access) return unavailable('camera_chat_required', 'Standbilder gehören zum lokalen Chat.')
      if (!ctx.humanApproved)
        return unavailable('camera_confirmation_required', 'Für dieses Standbild ist eine Einzelbestätigung nötig.')
      const status = access.camera.status()
      if (status.state !== 'live') return unavailable('camera_live_frame_required', cameraStatusMessage(status))
      const frame = await access.camera.capture(access.check)
      access.check()
      if (!frame)
        return unavailable(
          'camera_frame_changed',
          'Für das Standbild muss die laufende Medienvorschau im Vordergrund sein.'
        )
      const vision = ctx.imageQuestion
        ? await analyzeConfirmedChatImage(frame.file, ctx.imageQuestion, {
            ticket: access.execution,
            gateway: ctx.localVision,
          })
        : undefined
      access.check()
      return {
        ok: true,
        source: 'camera',
        media_tab: frame.file.name,
        width: frame.width,
        height: frame.height,
        ...(vision ? { vision } : {}),
        message: vision?.ok
          ? 'Standbild im Medien-Tab geöffnet und mit dem aktiven lokalen Modell ausgewertet.'
          : 'Standbild im Medien-Tab geöffnet. Das Chatmodell hat den Tab-Namen und die Bildgröße erhalten.',
      }
    },
  },
]
