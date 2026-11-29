import type { ToolDef } from './types'

/** Machine code of the copy an external model receives instead of a device-local tool result. */
export const LOCAL_RESULT_WITHHELD_CODE = 'local_result_withheld'

/** Sent to an external model instead of the result of a device-local call that succeeded. */
export const LOCAL_RESULT_WITHHELD_MESSAGE =
  'Die Aktion wurde ausgeführt. Nur ihr Ergebnis bleibt auf diesem Gerät und wird nicht an das externe Modell gesendet.'

/** Sent to an external model instead of the error of a device-local call that failed. */
export const LOCAL_FAILURE_WITHHELD_MESSAGE =
  'Der Aufruf ist fehlgeschlagen. Die Fehlerdetails bleiben auf diesem Gerät und werden nicht an das externe Modell gesendet.'

type ToolOutcome = { ok: boolean; output?: unknown; error?: string }

/** A structured snake_case failure code is not content; free error text can quote device-local data. */
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,79}$/u

/** Host recovery fields that quote earlier tool observations instead of carrying host guidance. */
const QUOTED_OBSERVATION_FIELDS = new Set(['previous_observation', 'observed_files', 'next_arguments'])

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** A device-local result: any non-syncable retention, or the legacy egress flag `ephemeral`. */
export function isDeviceLocalResult(tool: Pick<ToolDef, 'dataHandling' | 'retentionPolicy'>): boolean {
  return (
    (tool.retentionPolicy !== undefined && tool.retentionPolicy !== 'syncable') || tool.dataHandling === 'ephemeral'
  )
}

/**
 * Defense in depth at the agent loop: a device-local result reaches an external model only from a
 * tool that declares its own provider-safe branch for `inferenceTarget: 'external'` (`externalSafe`).
 * The same predicate decides the approval notice, so the card never promises less than is sent.
 */
export function withholdsResultFromExternalModel(
  tool: Pick<ToolDef, 'dataHandling' | 'retentionPolicy' | 'externalSafe'>
): boolean {
  return isDeviceLocalResult(tool) && tool.externalSafe !== true
}

/** The structured failure code of an outcome: the host recovery classification first, then the tool's own. */
function failureCode(outcome: ToolOutcome): string | undefined {
  const output = fields(outcome.output)
  return [fields(output?.recovery)?.code, output?.code, fields(output?.browserFailure)?.code].find(
    (code): code is string => typeof code === 'string' && FAILURE_CODE.test(code)
  )
}

/**
 * What an external model receives instead of a device-local outcome: its real status, never its
 * content. A success states that the action ran, so the model neither reports a failure nor repeats
 * the action; a failure keeps only its structured snake_case code.
 */
export function withheldResult(outcome: ToolOutcome): ToolOutcome {
  if (outcome.ok)
    return {
      ok: true,
      output: {
        code: LOCAL_RESULT_WITHHELD_CODE,
        executed: true,
        ...(fields(outcome.output)?.alreadyCompleted === true ? { alreadyCompleted: true } : {}),
        message: LOCAL_RESULT_WITHHELD_MESSAGE,
      },
    }
  const code = failureCode(outcome)
  return {
    ok: false,
    error: LOCAL_FAILURE_WITHHELD_MESSAGE,
    output: { code: LOCAL_RESULT_WITHHELD_CODE, ...(code ? { error_code: code } : {}) },
  }
}

/** True for the status-only copy that `withheldResult` builds. */
export function isWithheldResult(outcome: ToolOutcome): boolean {
  return fields(outcome.output)?.code === LOCAL_RESULT_WITHHELD_CODE
}

/**
 * A host recovery answer (a repeated read, a paused file selection) is not a tool result, but it
 * can quote earlier observations of the tool. For a withheld tool the external model keeps the
 * recovery code and guidance only.
 */
export function withoutQuotedObservations(outcome: ToolOutcome): ToolOutcome {
  const output = fields(outcome.output)
  if (!output) return outcome
  return {
    ...outcome,
    output: Object.fromEntries(Object.entries(output).filter(([key]) => !QUOTED_OBSERVATION_FIELDS.has(key))),
  }
}
