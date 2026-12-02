import { executionGate, executionPayload, type ExecutionTicket } from '@/services/executionGate'
import { isSupportedChatImage } from '@/services/imageSource'
import type { LocalVisionGateway, LocalVisionTransportInput } from '@/services/inference/types'
import { publicAnswerText } from '@/services/publicAnswerStream'
import type { WorkflowArtifactScope } from './browser'
import type { WorkflowVisionInput } from './vision'

const IMAGE_LIMIT = 8 * 1024 * 1024
// Leave room for the first signed projector download and the native server restart.
const VISION_OPERATION_LIMIT_MS = 40 * 60_000
const STATUS = new Map(
  Object.entries({
    local_vision_model_unsupported: 'Das aktive lokale Modell besitzt kein freigegebenes Bildprofil für dieses Gerät.',
    local_vision_model_not_ready: 'Das ausgewählte lokale Modell ist für diese Bildanfrage nicht bereit.',
    local_vision_projector_unavailable:
      'Der signierte Bildprojektor ist nicht verfügbar oder konnte nicht geprüft werden.',
    local_vision_resources_unavailable:
      'Für das Modell mit Bildprojektor steht derzeit nicht genug Speicher zur Verfügung.',
    local_vision_runtime_unavailable:
      'Die lokale Runtime konnte den Bildprojektor oder die Bildanfrage nicht verarbeiten.',
    local_vision_scope_required: 'Der Bildanfrage fehlt ein gebundener Auftrag.',
    local_vision_scope_changed: 'Das Bild gehört zu einem anderen Auftrag oder Projekt.',
    local_vision_chat_required: 'Das ausgewählte Bild gehört zu einem lokalen Chat-Auftrag.',
    local_vision_timeout: 'Die lokale Bildanalyse hat ihr Zeitlimit erreicht.',
    local_vision_input_invalid: 'Die Bildfrage oder der angegebene Bildbeleg ist ungültig.',
    local_vision_image_size_exceeded: 'Das Bild überschreitet das Größenlimit der lokalen Analyse.',
    local_vision_image_format_unsupported: 'Die lokale Bildanalyse unterstützt PNG- und JPEG-Dateien.',
    local_vision_output_invalid:
      'Das lokale Modell hat keine vollständige Bildantwort im geforderten Format geliefert.',
    workflow_image_invalid: 'Die Bilddaten konnten nicht gelesen werden.',
    workflow_image_png_required: 'Für diese Bildanalyse ist ein PNG-Bild erforderlich.',
    workflow_image_pixel_budget_exceeded: 'Das Bild überschreitet das Pixellimit der lokalen Analyse.',
    workflow_artifact_unavailable: 'Das Bild dieses Auftrags ist nicht mehr verfügbar.',
    workflow_artifact_scope_changed: 'Das Bild gehört zu einem anderen Auftrag oder Projekt.',
    workflow_artifact_integrity_failed: 'Der Bildbeleg stimmt nicht mit seinem gespeicherten Prüfnachweis überein.',
    execution_scope_changed: 'Der Auftrag für die Bildanalyse wurde geändert oder aufgehoben.',
    runtime_context_exceeded: 'Bild und Frage passen nicht in das aktuelle Kontextfenster des lokalen Modells.',
  })
)

export function localVisionFailure(code: string) {
  if (
    code === 'runtime_first_progress_timeout' ||
    code === 'runtime_progress_timeout' ||
    code === 'runtime_total_timeout'
  )
    code = 'local_vision_timeout'
  const known = STATUS.has(code) ? code : 'local_vision_runtime_unavailable'
  return { ok: false as const, code: known, error: STATUS.get(known)!, inference_target: 'local_llama_cpp' as const }
}

type ImageContext = {
  ticket: ExecutionTicket
  gateway?: LocalVisionGateway
}

type LocalVisionAnalysis =
  | ReturnType<typeof localVisionFailure>
  | {
      ok: true
      inference_target: 'local_llama_cpp'
      model: string
      request_id?: string
      text?: string
      data?: object
      usage?: { input_tokens: number; output_tokens: number; total_tokens: number }
    }

async function analyze(
  input: WorkflowVisionInput,
  context: ImageContext,
  source: LocalVisionTransportInput['source'],
  workflowExecutionId?: string
): Promise<LocalVisionAnalysis> {
  const { gateway, ticket } = context
  if (!gateway) return localVisionFailure('local_vision_model_unsupported')
  const instruction = input.instruction?.trim()
  const maxOutputChars = input.maxOutputChars ?? 12000
  const outputFormat = input.outputFormat ?? 'text'
  if (
    !instruction ||
    instruction.length > 12000 ||
    !Number.isInteger(maxOutputChars) ||
    maxOutputChars < 256 ||
    maxOutputChars > 20000 ||
    !['text', 'json'].includes(outputFormat)
  )
    return localVisionFailure('local_vision_input_invalid')

  ticket.signal.throwIfAborted()
  executionGate.assert(ticket)
  const execution = await executionPayload(ticket, false)
  const timer = AbortSignal.timeout(VISION_OPERATION_LIMIT_MS)
  const signal = AbortSignal.any([ticket.signal, timer])
  try {
    const result = await gateway.analyze({
      execution: { ...execution, ...(workflowExecutionId ? { workflowExecutionId } : {}) },
      source,
      instruction,
      outputFormat,
      maxOutputTokens: Math.min(512, Math.max(128, Math.ceil(maxOutputChars / 4))),
      signal,
    })
    executionGate.assert(ticket)
    ticket.signal.throwIfAborted()
    signal.throwIfAborted()
    const text = publicAnswerText(result.content, true).trim()
    if (
      result.finishReason !== 'stop' ||
      result.toolCalls.length ||
      result.rawToolCalls.length ||
      !text ||
      text.length > maxOutputChars ||
      /data:image\//i.test(text)
    )
      return localVisionFailure('local_vision_output_invalid')

    let data: object | undefined
    if (outputFormat === 'json') {
      try {
        const fenced = /^```(?:json)?\s+([\s\S]*?)\s*```$/i.exec(text)
        const parsed: unknown = JSON.parse(fenced?.[1] ?? text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          return localVisionFailure('local_vision_output_invalid')
        data = parsed
      } catch {
        return localVisionFailure('local_vision_output_invalid')
      }
    }

    return {
      ok: true,
      inference_target: 'local_llama_cpp',
      model: gateway.modelId,
      ...(result.requestId ? { request_id: result.requestId } : {}),
      ...(result.usage
        ? {
            usage: {
              input_tokens: result.usage.inputTokens,
              output_tokens: result.usage.outputTokens,
              total_tokens: result.usage.totalTokens,
            },
          }
        : {}),
      ...(outputFormat === 'json' ? { data } : { text }),
    }
  } catch (error) {
    ticket.signal.throwIfAborted()
    executionGate.assert(ticket)
    if (timer.aborted) return localVisionFailure('local_vision_timeout')
    const code =
      error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : String(error)
    return localVisionFailure(code)
  }
}

export async function analyzeWorkflowArtifact(
  input: WorkflowVisionInput,
  context: ImageContext & {
    scope: WorkflowArtifactScope
    workflowExecutionId: string
    /** A chat caller supplies its bound gateway, including a deliberate absence for text-only models. */
    resolveWorkflowModel?: boolean
  }
): Promise<Record<string, unknown>> {
  const { scope, workflowExecutionId, ticket } = context
  executionGate.assert(ticket)
  if (!input.artifactId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.artifactId))
    return localVisionFailure('local_vision_input_invalid')
  if (
    ticket.scope &&
    (ticket.scope.projectId !== scope.projectId || (!scope.researchId && ticket.scope.runId !== scope.runId))
  )
    return localVisionFailure('local_vision_scope_changed')
  let gateway = context.gateway
  if (context.resolveWorkflowModel && !gateway) {
    try {
      const { resolveInferenceRouteForTurn } = await import('@/services/inference/coordinator')
      const selected = await resolveInferenceRouteForTurn({
        projectId: scope.projectId,
        taskType: 'workflow.llm',
        contextEgress: 'local_only',
        routingSettings: { preference: 'local_only' },
      })
      if (selected.gateway.target !== 'local_llama_cpp') return localVisionFailure('local_vision_model_not_ready')
      gateway = selected.gateway.vision
    } catch {
      ticket.signal.throwIfAborted()
      return localVisionFailure('local_vision_model_not_ready')
    }
  }
  ticket.signal.throwIfAborted()
  const boundTicket = ticket.scope
    ? ticket
    : executionGate.capture(ticket.signal, { projectId: scope.projectId, runId: scope.runId })
  return analyze(
    input,
    { gateway, ticket: boundTicket },
    { kind: 'artifact', scope, artifactId: input.artifactId },
    workflowExecutionId
  )
}

export async function analyzeConfirmedChatImage(
  file: File,
  instruction: string,
  context: ImageContext
): Promise<LocalVisionAnalysis> {
  if (!context.gateway) return localVisionFailure('local_vision_model_unsupported')
  if (!isSupportedChatImage(file)) return localVisionFailure('local_vision_image_format_unsupported')
  if (!file.size || file.size > IMAGE_LIMIT) return localVisionFailure('local_vision_image_size_exceeded')
  context.ticket.signal.throwIfAborted()
  const bytes = new Uint8Array(await file.arrayBuffer())
  let decoded = ''
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    decoded += String.fromCharCode(...bytes.subarray(offset, offset + 16384))
  }
  return analyzeConfirmedChatPixels(btoa(decoded), instruction, context)
}

export async function analyzeConfirmedChatPixels(
  imageBase64: string,
  instruction: string,
  context: ImageContext
): Promise<LocalVisionAnalysis> {
  if (!imageBase64 || imageBase64.length > Math.ceil(IMAGE_LIMIT / 3) * 4)
    return localVisionFailure('local_vision_image_size_exceeded')
  return analyze({ instruction, maxOutputChars: 2000 }, context, { kind: 'chat_image', imageBase64 })
}
