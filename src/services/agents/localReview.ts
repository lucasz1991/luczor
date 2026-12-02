/** Explicit requests for a second reading of the result, independent of the model's first tool choice. */
export function requestsIndependentReview(text: string): boolean {
  const phrase =
    /gegenprüf|gegenpruef|gegencheck|gegenzuprüfen|zweite meinung|independent(?:ly)? (?:check|review|verify)|(?:check|review|verify) independently|second opinion|unabhängig\w* (?:\w+ ){0,2}(?:prüf|kontroll|gegenprüf)|prüf\w* (?:\w+ ){0,3}unabhängig/iu
  const match = phrase.exec(text)
  if (!match) return false
  return (
    !/(?:\b(?:kein\w*|ohne|nicht|never|without|no|do not|don't)\b)[^.!?\n]{0,65}$/iu.test(text.slice(0, match.index)) &&
    !/\b(?:keine? (?:weiteren? )?(?:agenten|teilagenten)|ohne (?:weitere )?agenten|do not delegate|nicht delegieren)\b/iu.test(
      text
    )
  )
}
export function declinesDelegation(text: string): boolean {
  return /\b(?:keine?n? (?:weiteren? )?(?:agenten|teilagenten|gegenprüfung)|ohne (?:weitere )?(?:agenten|gegenprüfung)|nicht (?:delegieren|gegenprüfen)|do not delegate|no (?:agents|independent review))\b/iu.test(
    text
  )
}
/** A named remote reviewer cannot be silently replaced by the current model. */
export function requestsRemoteReviewer(text: string): boolean {
  return /(?:\bauf (?:dem |meinem |einem |deinem )?(?:anderen (?:gerät|rechner)|(?:linux[- ]?)?laptop|zweitgerät)|\b(?:durch|via|mit) (?:claude|codex|ein(?:en|em)? extern)|\bextern(?:e|en)? (?:gegen)?prüf|\bon (?:the |my )?(?:laptop|other device))|\b(?:prüf\w*|review|verify)\b[^.!?\n]{0,40}\bextern\b/iu.test(
    text
  )
}

export type AssistanceReceipt = {
  jobId: string
  target: 'local' | 'device' | 'external' | 'auto'
  deviceId?: string
  role: 'review' | 'planning' | 'research' | 'coding'
  status: 'started' | 'completed' | 'failed' | 'cancelled' | 'blocked'
  durationMs?: number
  code?: string
  reason?: string
}
