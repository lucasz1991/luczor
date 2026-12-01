import { getVerifiedAccountSnapshot } from '@/services/accountPrincipal'
import { runWorkflowImage, type WorkflowImageInput } from '@/services/workflows/image'
import { localVisionFailure } from '@/services/workflows/localVision'
import type { ToolDef } from './types'
import { getToolSession } from './toolSessionCoordinator'
import { validateToolArguments } from './validateArguments'
import { ToolPreflightError } from './preflight'

const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['capabilities', 'capture', 'ocr', 'compare', 'vision'] },
    artifact_id: { type: 'string', maxLength: 200 },
    other_artifact_id: { type: 'string', maxLength: 200 },
    monitor_id: { type: 'integer', minimum: 0, maximum: 4294967295 },
    language: { type: 'string', maxLength: 40 },
    instruction: { type: 'string', minLength: 1, maxLength: 12000 },
    inference: { type: 'string', enum: ['local', 'external'] },
    output_format: { type: 'string', enum: ['text', 'json'] },
    max_output_chars: { type: 'integer', minimum: 256, maximum: 20000 },
  },
  required: ['action'],
}

function input(args: Record<string, unknown>): WorkflowImageInput {
  return {
    action: String(args.action) as WorkflowImageInput['action'],
    artifactId: typeof args.artifact_id === 'string' ? args.artifact_id : undefined,
    otherArtifactId: typeof args.other_artifact_id === 'string' ? args.other_artifact_id : undefined,
    monitorId: typeof args.monitor_id === 'number' ? args.monitor_id : undefined,
    language: typeof args.language === 'string' ? args.language : undefined,
    instruction: typeof args.instruction === 'string' ? args.instruction : undefined,
    inference: args.inference === 'local' || args.inference === 'external' ? args.inference : undefined,
    outputFormat: args.output_format === 'json' ? 'json' : 'text',
    maxOutputChars: typeof args.max_output_chars === 'number' ? args.max_output_chars : undefined,
    maxChars: typeof args.max_output_chars === 'number' ? args.max_output_chars : undefined,
  }
}

export const visionTools: ToolDef[] = [
  {
    name: 'image_analyze',
    category: 'app',
    description:
      'capabilities meldet Bildfunktionen. capture erstellt ein Bildschirmbild vom gewählten Monitor. ocr liest Text, compare vergleicht Pixel. vision analysiert ein Bildartefakt über das aktive bildfähige lokale Modell, wenn inference fehlt oder local ist. inference=external braucht eine ausdrückliche Bildfreigabe. Für die Medienkamera camera_status und camera_capture verwenden.',
    parameters: schema,
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'project',
    effects: ['read'],
    capabilityKey: 'image.vision',
    sessionKind: 'vision',
    approvalMode: 'session',
    async execute(args, ctx) {
      validateToolArguments(schema, args)
      if (args.action === 'vision' && args.inference !== 'external' && !ctx.localVision)
        return localVisionFailure('local_vision_model_unsupported')
      const account = await getVerifiedAccountSnapshot()
      if (!account)
        throw new ToolPreflightError(
          'image_account_required',
          'Für Bildanalyse ist eine verifizierte Serververbindung erforderlich.'
        )
      const session = await getToolSession(ctx, 'vision')
      const context = {
        scope: session.scope,
        invokeTask: session.invokeTask,
        ticket: session.ticket,
        workflowExecutionId: session.scope.runId,
        gateway: ctx.localVision,
      }
      const result = await runWorkflowImage(input(args), context)
      if (
        args.action === 'capture' &&
        ctx.inferenceTarget === 'local' &&
        ctx.imageQuestion &&
        typeof result.artifactId === 'string'
      ) {
        const vision = await runWorkflowImage(
          { action: 'vision', artifactId: result.artifactId, instruction: ctx.imageQuestion },
          context
        )
        return { ...result, vision }
      }
      if (args.action === 'capabilities' && ctx.localVision) {
        return {
          ...result,
          visionAvailable: true,
          visionReason: result.visionAvailable === true ? result.visionReason : 'local_vision_profile_verified',
          visionModel: ctx.localVision.modelId,
        }
      }
      return result
    },
  },
]
