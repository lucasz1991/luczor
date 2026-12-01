import { withholdsResultFromExternalModel } from './externalEgress'
import type { ToolDef } from './types'

/** Local runs: today's notice for a device-local result, kept verbatim. */
export const LOCAL_RESULT_NOTICE =
  'Das lokale Ergebnis wird nur für diese laufende Modellrunde verwendet, danach redigiert und weder synchronisiert noch als Memory gespeichert.'
/** An approved memory_remember call writes an active record, whichever model proposed the text. */
export const MEMORY_REMEMBER_NOTICE =
  'Speichert den Text dauerhaft als aktive private Erinnerung auf diesem Gerät. Sie wird nicht synchronisiert.'
export const EXTERNAL_RESULT_NOTICE = 'Das Ergebnis wird an Claude (das externe Hauptmodell) gesendet.'
/** The agent loop sends Claude only the status of such a call (`withheldResult`), never its result. */
export const EXTERNAL_RESULT_WITHHELD_NOTICE =
  'Das Ergebnis bleibt auf diesem Gerät. Claude (das externe Hauptmodell) erfährt nur, ob der Aufruf erfolgreich war, und bei einem Fehler den Fehlercode.'

/**
 * Data notice of an approval card. `externalModel` is true when the run that proposed the call sends
 * tool results to a non-local model (a Claude-led turn); the agent loop applies the same predicate.
 */
export function toolApprovalNotice(tool: ToolDef | undefined, options: { externalModel: boolean }): string {
  if (tool?.name === 'memory_remember') return MEMORY_REMEMBER_NOTICE
  if (tool?.name === 'camera_capture')
    return 'Übernimmt ein Bild aus der sichtbaren Kamera in den lokalen Medien-Tab. Das Chatmodell erhält den Tab-Namen und die Bildgröße.'
  if (options.externalModel)
    return tool && withholdsResultFromExternalModel(tool) ? EXTERNAL_RESULT_WITHHELD_NOTICE : EXTERNAL_RESULT_NOTICE
  return tool?.dataHandling === 'ephemeral' ? LOCAL_RESULT_NOTICE : ''
}
