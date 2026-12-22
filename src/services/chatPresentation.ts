import type { WireMessage } from './openrouter.service'
import { cleanLocalHistory } from './inference/focusedTools'
import type { Message } from '@/state/types'
import { interruptedDialogPrefix, type DialogMessage, type DialogPlayback } from './voice/dialogContext'

export const DEFAULT_EXTERNAL_HISTORY_TOKENS = 12_000
export const MAX_EXTERNAL_HISTORY_TOKENS = 20_000

/** Project a captured conversation only after its inference destination is known.
 * Device-local answers remain useful context locally; their privacy classification
 * must follow every derived answer, including one that does not call another tool.
 */
export function conversationHistoryForInference(
  messages: readonly DialogMessage[],
  target: 'local' | 'external',
  options: {
    initialUserContext?: string
    /** Playback ledger of this conversation session only. Never persisted with the message. */
    playback?: ReadonlyMap<string, DialogPlayback>
    /** Device-local messages that still belong in this external projection (a Claude chat's own turns). */
    keepEphemeral?: (message: Pick<Message, 'role' | 'meta'>) => boolean
  } = {}
): { messages: WireMessage[]; ephemeralDataUsed: boolean } {
  const history: WireMessage[] = []
  let ephemeralDataUsed = false
  for (const message of messages) {
    if (message.visibility !== 'visible' || message.meta?.isLoading) continue
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const ephemeral = message.meta?.dataHandling === 'ephemeral'
    const localOnly =
      ephemeral || message.meta?.retentionPolicy === 'local_only' || message.meta?.retentionPolicy === 'ephemeral'
    const kept = ephemeral && target === 'external' && options.keepEphemeral?.(message) === true
    if (target === 'external' && localOnly && !kept) continue
    const parts: string[] = []
    if (message.role === 'assistant') {
      // Check destination and message identity before consulting transient audio state.
      // In particular, do not restore a question or options from an unplayed suffix.
      const played = options.playback && interruptedDialogPrefix(message, options.playback)
      if (played !== undefined) {
        history.push({
          role: 'assistant',
          content: [played, '[Sprachausgabe unterbrochen.]'].filter(Boolean).join('\n\n'),
        })
        if (localOnly) ephemeralDataUsed = true
        continue
      }
      // The spoken mode skips technical status and intermediate output entirely.
      const commentary = message.id && options.playback?.has(message.id) ? [] : message.meta?.commentary
      for (const entry of commentary ?? []) {
        if (!entry.content.trim() || (target === 'external' && !entry.serverSpeechAllowed && !kept)) continue
        if (!parts.includes(entry.content)) parts.push(entry.content)
        if (!entry.serverSpeechAllowed) ephemeralDataUsed = true
      }
    }
    if (message.content.trim() && !parts.includes(message.content)) parts.push(message.content)
    if (message.role === 'assistant' && !message.meta?.retentionOmitted) {
      // Structured replies put their question and clickable choices outside content.
      // Plain text or completed intermediate rounds can already contain these lines.
      const question = typeof message.meta?.question === 'string' ? message.meta.question.trim() : ''
      const bullets = Array.isArray(message.meta?.bullets) ? message.meta.bullets : []
      if (question || bullets.length) {
        const known = new Set(
          parts.flatMap(part => part.split('\n').map(line => line.trim().replace(/^[-*•]\s+/u, '')))
        )
        if (question && !known.has(question) && !parts.some(part => part.trimEnd().endsWith(question))) {
          parts.push(question)
          known.add(question)
        }
        const choices: string[] = []
        for (const raw of bullets) {
          const option = typeof raw === 'string' ? raw.trim() : ''
          if (!option || known.has(option)) continue
          known.add(option)
          choices.push(`- ${option}`)
        }
        if (choices.length) parts.push(choices.join('\n'))
      }
    }
    if (!parts.length) continue
    if (localOnly) ephemeralDataUsed = true
    history.push({ role: message.role, content: parts.join('\n\n') })
  }
  if (history[0]?.role === 'assistant' && options.initialUserContext?.trim()) {
    history.unshift({ role: 'user', content: `Gespeichertes Nutzerziel:\n${options.initialUserContext}` })
  }
  return { messages: history, ephemeralDataUsed }
}

/** Pure presentation helpers shared by the chat shell and its child views. */
export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function safeTrim(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Keep policy and bounded project context in one template-safe system turn. */
export function composeProviderSystemPrompt(preamble: string, providerContext: string): string {
  return [preamble.trim(), providerContext.trim()].filter(Boolean).join('\n\n')
}

/**
 * Keep the newest complete messages within the inexpensive client-side token
 * estimate. The newest message is always retained, even when it alone exceeds
 * the budget, so a user turn can never disappear from the provider request.
 */
export function compactHistory(messages: WireMessage[], maxTokens: number): WireMessage[] {
  let used = 0
  const selected: WireMessage[] = []

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue

    const content = 'content' in message ? String(message.content ?? '') : ''
    const estimatedTokens = Math.max(1, Math.ceil(content.length / 4))
    if (selected.length > 0 && used + estimatedTokens > maxTokens) break

    selected.unshift(message)
    used += estimatedTokens
  }

  return selected
}

/** Keep the complete local archive. Only the actual model request is budgeted;
 * clipping here would make earlier requirements unreachable by the archive tool.
 */
export function localConversationHistory(messages: WireMessage[]): WireMessage[] {
  return normalizeConversationHistory(cleanLocalHistory(messages))
}

/**
 * Convert UI chat events into an alternating provider transcript. Static
 * greetings and local error/status messages can precede the first real user
 * turn or occur consecutively; they are presentation state, not valid model
 * turns. Consecutive messages from the same role are combined without losing
 * their visible text.
 */
export function normalizeConversationHistory(messages: WireMessage[]): WireMessage[] {
  const normalized: WireMessage[] = []

  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const content = String(message.content ?? '').trim()
    if (!content) continue
    if (
      message.role === 'assistant' &&
      (content === 'Willkommen. Was ist das Ziel dieses Projekts?' ||
        content === 'Neuer Chat. Was ist das Ziel?' ||
        content.startsWith('[Fehler]') ||
        content.startsWith('Mikrofon-Fehler:') ||
        content.startsWith('Zuhören fehlgeschlagen:'))
    ) {
      continue
    }
    if (normalized.length === 0 && message.role === 'assistant') continue

    const previous = normalized[normalized.length - 1]
    if (previous?.role === message.role && 'content' in previous) {
      previous.content = `${String(previous.content).trim()}\n\n${content}`
      continue
    }
    normalized.push({ role: message.role, content })
  }

  return normalized
}

export function formatChatTime(timestamp: number, seconds = false): string {
  return new Date(timestamp).toLocaleTimeString(
    [],
    seconds ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' }
  )
}

/**
 * Small provenance badge next to an answer: which route produced it and, when known, which
 * model ran there. `Lokal` is the signed local model, `Router` the approved external route.
 * An answer without a resolved target (still streaming, or restored from an older session)
 * yields an empty string so the badge stays hidden rather than claiming a route.
 */
export function messageRouteLabel(meta: {
  model?: string
  provider?: string
  useCase?: string
  inferenceTarget?: 'local_llama_cpp' | 'laravel_proxy'
  handoff?: { state: string }
}): string {
  const model = safeTrim(meta.model)
  // A turn the local model took over from Claude names its role, not only its route.
  if (meta.inferenceTarget === 'local_llama_cpp' && meta.handoff?.state === 'taken')
    return ['Lokal', 'Spezial-Agent', model].filter(Boolean).join(' · ')
  // Claude as the main model is named as such instead of the generic external route.
  const claude =
    meta.inferenceTarget === 'laravel_proxy' &&
    (meta.useCase === 'main-claude' || safeTrim(meta.provider).toLocaleLowerCase('en-US') === 'anthropic')
  const route = claude
    ? 'Claude'
    : meta.inferenceTarget === 'laravel_proxy'
      ? 'Router'
      : meta.inferenceTarget === 'local_llama_cpp'
        ? 'Lokal'
        : ''
  return [route, model].filter(Boolean).join(' · ')
}

export function goalStatusLabel(status: string): string {
  switch (status) {
    case 'done':
      return 'Done'
    case 'in_progress':
      return 'In Arbeit'
    case 'blocked':
      return 'Blockiert'
    default:
      return 'Offen'
  }
}

export function previewToolArguments(args: Record<string, unknown>, maxLength = 400): string {
  try {
    const serialized = JSON.stringify(args, null, 1)
    return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized
  } catch {
    return ''
  }
}
