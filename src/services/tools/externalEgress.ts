import type { ToolDef } from './types'

/** Sent to an external model instead of a tool result that must stay on this device. */
export const LOCAL_RESULT_WITHHELD_MESSAGE =
  'Dieses Ergebnis bleibt lokal und wird nicht an das externe Modell gesendet.'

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
