<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import StatusOrb from './StatusOrb.vue'
import MiniChatPopover from './MiniChatPopover.vue'
import MiniChatContextPicker from './MiniChatContextPicker.vue'
import { useMiniChatDraft } from '@/composables/useMiniChatDraft'
import AiIcon from '../ai/AiIcon.vue'
import VoiceInputSettings from '../ai/VoiceInputSettings.vue'
import { createVoiceInputSession, idleVoiceInput, type VoiceInputMode } from '@/services/voice/voiceInputSession'
import { VoiceEngine } from '@/services/voice/voiceEngine'
import { ensureVoiceRuntime, getVoiceConfig, handsFreeFromVoice, localStt } from '@/services/voice/localVoice'
import { useVoiceInputOwnership } from '@/composables/useVoiceInputOwnership'
import { stopSpeak } from '@/services/voice/speak'
import { loadAudioTriggers } from '@/services/voice/audioTriggers'
import ChatComposer from '../ai/ChatComposer.vue'
import StreamingText from '../ai/StreamingText.vue'
import ChatCommentary from '../ai/ChatCommentary.vue'
import ChatAgentRoster from '../ai/ChatAgentRoster.vue'
import AssistantResponseFooter from '../ai/AssistantResponseFooter.vue'
import ThinkingState from '../ai/ThinkingState.vue'
import ThinkingSelector from '../ai/ThinkingSelector.vue'
import { createMiniThinkingControl } from '@/services/miniChat/thinkingControl'
import ApprovalCard from '../ai/ApprovalCard.vue'
import WorkflowChatCards from '../workflows/WorkflowChatCards.vue'
import { miniStatus } from '@/services/miniChat/presentation'
import type { MiniAction, MiniSnapshot } from '@/services/miniChat/types'
import { useClipboard } from '@/composables/useClipboard'

const props = withDefaults(defineProps<{ snapshot: MiniSnapshot; native?: boolean; connectionError?: string }>(), {
  connectionError: '',
})
const emit = defineEmits<{ action: [action: MiniAction]; hide: []; showMain: [] }>()
const thinkingControl = createMiniThinkingControl(
  () => props.snapshot,
  action => emit('action', action),
  () => props.connectionError
)
const controlThinking = thinkingControl.control
onBeforeUnmount(thinkingControl.dispose)
const pinned = ref(true)
const { draft, key: draftKey } = useMiniChatDraft(() => props.snapshot)
const isChat = computed(() => props.snapshot.view === 'chat')
const modeLabel = computed(() =>
  props.snapshot.mode === 'observe' ? 'Beobachten' : props.snapshot.mode === 'act' ? 'Handeln' : 'Vollzugriff'
)
const awaitingSend = ref('')
const { copy, copied, error: clipboardError } = useClipboard()
let sendTimer: ReturnType<typeof setTimeout> | undefined
let sentAt = 0
const windowError = ref('')
const field = ref<HTMLTextAreaElement | null>(null)
const position = ref({
  left: Math.max(12, (typeof window === 'undefined' ? 1440 : window.innerWidth) - 428),
  top: Math.max(12, (typeof window === 'undefined' ? 900 : window.innerHeight) - 644),
})
const surfaceStyle = computed(() => ({
  ...(props.native ? {} : { left: position.value.left + 'px', top: position.value.top + 'px' }),
  ...(props.snapshot.appearance?.accent && /^#[0-9a-f]{6}$/i.test(props.snapshot.appearance.accent)
    ? { '--cy-bright': props.snapshot.appearance.accent }
    : {}),
}))
const lastAssistant = computed(() =>
  [...props.snapshot.messages].reverse().find(message => message.role === 'assistant')
)
const decision = computed(() => props.snapshot.decision ?? props.snapshot.mainDecision)
const status = computed(() => miniStatus(props.snapshot, false))
const disabled = computed(
  () =>
    props.snapshot.busy ||
    props.snapshot.mainBusy ||
    !props.snapshot.sessionId ||
    !!props.connectionError ||
    !!awaitingSend.value
)
const voiceView = ref(idleVoiceInput())
const miniVoice = createVoiceInputSession({
  engine: new VoiceEngine(),
  readInput: () => draft.value,
  writeInput: text => {
    draft.value = text
  },
  scope: () => props.snapshot.sessionId,
  busy: () => disabled.value,
  config: async () => {
    const voice = await getVoiceConfig()
    return { voice, handsFree: handsFreeFromVoice(voice), bargeIn: false, audioTriggers: await loadAudioTriggers() }
  },
  prepare: async () => {
    await claimVoiceInput()
    await ensureVoiceRuntime('stt')
  },
  transcribe: localStt,
  stopOutput: stopSpeak,
  submit: async () => {
    send()
  },
  changed: value => {
    voiceView.value = value
  },
})
const claimVoiceInput = useVoiceInputOwnership(() => {
  void miniVoice.stop()
})
async function toggleVoice(mode: VoiceInputMode) {
  if (voiceView.value.mode === mode) await miniVoice.finish()
  else await miniVoice.start(mode)
}
watch(
  () => props.snapshot.sessionId,
  () => {
    void miniVoice.stop()
  },
  { flush: 'sync' }
)
watch(
  () => disabled.value || props.snapshot.hud.status === 'speaking' || props.snapshot.hud.killSwitch,
  muted => miniVoice.setMuted(muted),
  { flush: 'sync' }
)
onBeforeUnmount(() => {
  void miniVoice.stop()
})
const error = computed(() => props.connectionError || windowError.value || props.snapshot.notice)

async function windowAction(action: string) {
  if (action === 'hide') await miniVoice.stop()
  if (!props.native) {
    if (action === 'hide') emit('hide')
    if (action === 'main') emit('showMain')
    return
  }
  try {
    await invoke('mini_chat_window', { action })
    windowError.value = ''
  } catch {
    windowError.value = 'Die Fensteraktion konnte nicht ausgeführt werden.'
  }
}
async function togglePin() {
  pinned.value = !pinned.value
  await windowAction(pinned.value ? 'pin' : 'unpin')
  if (windowError.value) pinned.value = !pinned.value
}
function menuAction(action: 'observe' | 'act' | 'pin' | 'position' | 'hide', close: () => void) {
  close()
  if (action === 'observe' || action === 'act') emit('action', { type: 'mode', mode: action })
  else if (action === 'pin') void togglePin()
  else if (action === 'position') resetPosition()
  else void windowAction('hide')
}
function resetPosition() {
  if (props.native) void windowAction('reset_position')
  else {
    position.value = {
      left: Math.max(12, window.innerWidth - 428),
      top: Math.max(12, window.innerHeight - 644),
    }
  }
}
type DragState = { pointer: number; startX: number; startY: number; left: number; top: number; target: HTMLElement }
let drag: DragState | null = null
function beginDrag(event: PointerEvent) {
  if (event.button !== 0 || (event.target as HTMLElement).closest('button,input,select,a')) return
  if (props.native) {
    void invoke('mini_chat_drag').catch(() => {
      windowError.value = 'Verschieben nicht möglich.'
    })
    return
  }
  const target = event.currentTarget as HTMLElement
  drag = { pointer: event.pointerId, startX: event.clientX, startY: event.clientY, ...position.value, target }
  target.setPointerCapture(event.pointerId)
}
function moveDrag(event: PointerEvent) {
  if (!drag || drag.pointer !== event.pointerId) return
  position.value = {
    left: Math.max(0, Math.min(window.innerWidth - 220, drag.left + event.clientX - drag.startX)),
    top: Math.max(0, Math.min(window.innerHeight - 80, drag.top + event.clientY - drag.startY)),
  }
}
function endDrag(event: PointerEvent) {
  if (!drag || drag.pointer !== event.pointerId) return
  try {
    drag.target.releasePointerCapture(event.pointerId)
  } catch {
    /* already released */
  }
  drag = null
}
function moveKey(event: KeyboardEvent) {
  if ((event.target as HTMLElement).closest('button,input,select,a')) return
  const action = event.key.replace('Arrow', '').toLowerCase()
  if (!['left', 'right', 'up', 'down'].includes(action)) return
  event.preventDefault()
  if (props.native) void windowAction(action)
  else {
    const step = event.shiftKey ? 48 : 16
    position.value = {
      left: Math.max(
        0,
        Math.min(
          window.innerWidth - 220,
          position.value.left + (action === 'left' ? -step : action === 'right' ? step : 0)
        )
      ),
      top: Math.max(
        0,
        Math.min(window.innerHeight - 80, position.value.top + (action === 'up' ? -step : action === 'down' ? step : 0))
      ),
    }
  }
}
function send(text = draft.value) {
  if (disabled.value || !text.trim()) return
  awaitingSend.value = text
  sentAt = Date.now()
  sendTimer = setTimeout(() => {
    awaitingSend.value = ''
    windowError.value = 'Noch keine Empfangsbestätigung. Dein Entwurf bleibt erhalten.'
  }, 6000)
  emit('action', { type: 'send', sessionId: props.snapshot.sessionId, text })
}
function appendDraft(text: string) {
  draft.value = (draft.value + (draft.value.trim() ? '\n\n' : '') + text).slice(0, 12_000)
  void nextTick(() => field.value?.focus())
}
async function attachFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (file.size > 1_000_000) {
    windowError.value =
      'Die Datei ist zu groß für den Mini-Chat. Bitte nutze maximal 1 MB oder öffne sie im Projektordner.'
    return
  }
  const sessionId = props.snapshot.sessionId
  try {
    const text = await file.text()
    if (sessionId !== props.snapshot.sessionId) return
    appendDraft('[Datei: ' + file.name + ']\n' + text.slice(0, 10_000))
    windowError.value = ''
  } catch {
    if (sessionId !== props.snapshot.sessionId) return
    windowError.value = 'Datei konnte nicht gelesen werden.'
  }
}
function inputKey(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    send()
  }
}
function decide(approved: boolean) {
  if (!decision.value || props.connectionError) return
  emit(
    'action',
    props.snapshot.decision
      ? { type: 'decide', sessionId: props.snapshot.sessionId, id: decision.value.id, approved }
      : { type: 'main_decide', id: decision.value.id, approved }
  )
}
async function openWorkflow(messageId: string, workflowId: number) {
  emit('action', { type: 'workflow_open', sessionId: props.snapshot.sessionId, messageId, workflowId })
  await windowAction('main')
}
watch(
  () => props.snapshot.revision,
  () => {
    if (!awaitingSend.value) return
    const accepted = props.snapshot.messages.some(
      message => message.role === 'user' && message.createdAt >= sentAt && message.content === awaitingSend.value.trim()
    )
    if (accepted || props.snapshot.notice) {
      if (accepted && draft.value === awaitingSend.value) draft.value = ''
      awaitingSend.value = ''
      clearTimeout(sendTimer)
    }
  }
)
watch([() => props.snapshot.sessionId, draftKey], () => {
  awaitingSend.value = ''
  clearTimeout(sendTimer)
})
watch(
  () => draft.value,
  () =>
    void nextTick(() => {
      if (field.value) {
        field.value.style.height = 'auto'
        field.value.style.height = Math.min(96, field.value.scrollHeight) + 'px'
      }
    })
)
function clampBrowserPosition() {
  position.value = {
    left: Math.max(0, Math.min(window.innerWidth - 220, position.value.left)),
    top: Math.max(0, Math.min(window.innerHeight - 80, position.value.top)),
  }
}
onMounted(() => {
  if (!props.native) window.addEventListener('resize', clampBrowserPosition)
})
onBeforeUnmount(() => {
  clearTimeout(sendTimer)
  if (!props.native) window.removeEventListener('resize', clampBrowserPosition)
})
</script>
<template>
  <section
    class="mini-surface"
    :class="{ 'is-native': native }"
    :style="surfaceStyle"
    aria-label="Luczor Mini"
    :data-reduce-motion="snapshot.hud.reduceMotion"
    @pointermove="moveDrag"
    @pointerup="endDrag"
    @pointercancel="endDrag"
  >
    <div class="mini-panel">
      <header class="mini-chat-header">
        <div
          class="mini-chat-header__drag"
          tabindex="0"
          role="group"
          aria-label="Mini-Fenster verschieben"
          title="Ziehen zum Verschieben · Pfeiltasten zum Positionieren"
          @pointerdown="beginDrag"
          @keydown="moveKey"
        >
          <div class="mini-chat-header__orb">
            <StatusOrb :phase="connectionError ? 'error' : status.phase" :level="snapshot.hud.micLevel" />
          </div>
          <div class="mini-chat-header__identity">
            <strong>{{ snapshot.appearance?.assistantName || 'Luczor' }}</strong>
            <span
              role="status"
              :title="connectionError || status.detail"
              :data-phase="connectionError ? 'error' : status.phase"
              >{{ connectionError ? 'Offline' : status.label }} · {{ modeLabel }}</span
            >
          </div>
        </div>
        <button
          type="button"
          class="mini-chat-icon"
          title="Im Hauptfenster öffnen"
          aria-label="Großes Luczor-Fenster öffnen"
          @click="windowAction('main')"
        >
          <AiIcon name="panel" :size="14" />
        </button>
        <MiniChatPopover label="Mini-Chat Optionen">
          <template #trigger><span class="mini-chat-more" aria-hidden="true">•••</span></template>
          <template #default="{ close }">
            <div class="mini-chat-options">
              <p>Steuerung · {{ modeLabel }}</p>
              <button type="button" :aria-pressed="snapshot.mode === 'observe'" @click="menuAction('observe', close)">
                <AiIcon name="shield" :size="14" /><span>Beobachten</span
                ><AiIcon v-if="snapshot.mode === 'observe'" name="check" :size="12" />
              </button>
              <button type="button" :aria-pressed="snapshot.mode === 'act'" @click="menuAction('act', close)">
                <AiIcon name="tool" :size="14" /><span>Handeln mit Freigabe</span
                ><AiIcon v-if="snapshot.mode === 'act'" name="check" :size="12" />
              </button>
              <div class="mini-chat-options__divider"></div>
              <button v-if="native" type="button" :aria-pressed="pinned" @click="menuAction('pin', close)">
                <AiIcon name="panel" :size="14" /><span>Immer im Vordergrund</span
                ><AiIcon v-if="pinned" name="check" :size="12" />
              </button>
              <button type="button" @click="menuAction('position', close)">
                <AiIcon name="arrow" :size="14" /><span>Unten rechts platzieren</span>
              </button>
              <div class="mini-chat-options__divider"></div>
              <button type="button" @click="menuAction('hide', close)">
                <AiIcon name="close" :size="14" /><span>Mini-Chat ausblenden</span>
              </button>
            </div>
          </template>
        </MiniChatPopover>
        <button
          type="button"
          class="mini-chat-icon"
          title="Mini-Fenster ausblenden"
          aria-label="Mini-Fenster ausblenden"
          @click="windowAction('hide')"
        >
          <AiIcon name="close" :size="14" />
        </button>
      </header>
      <MiniChatContextPicker :snapshot="snapshot" :disabled="!!connectionError" @action="emit('action', $event)" />
      <ChatComposer
        :title="isChat ? 'Gemeinsame Unterhaltung' : 'Temporäre Workspace-Unterhaltung'"
        :follow="snapshot.messages.length > 0"
      >
        <div v-if="!snapshot.messages.length" class="mini-welcome">
          <AiIcon name="spark" :size="25" />
          <strong>Wobei kann ich helfen?</strong>
          <p>
            {{ isChat ? 'Mit deinem Hauptchat verbunden.' : 'Temporär · bleibt außerhalb deines Chatverlaufs.' }}
          </p>
          <div>
            <button type="button" @click="draft = 'Hilf mir, die nächsten Schritte zu planen.'">
              Gemeinsam planen <AiIcon name="arrow" :size="12" />
            </button>
            <button type="button" @click="draft = 'Hilf mir, eine Idee weiterzuentwickeln.'">
              Eine Idee entwickeln <AiIcon name="arrow" :size="12" />
            </button>
          </div>
        </div>
        <article
          v-for="message in snapshot.messages"
          :key="message.id"
          class="mini-message"
          :class="`is-${message.role}`"
        >
          <span class="mini-message-label">{{
            message.role === 'user' ? 'Du' : snapshot.appearance?.assistantName || 'Luczor'
          }}</span>
          <small v-if="!isChat && message.contextLabel" class="mini-scope-note">{{ message.contextLabel }}</small>
          <p v-if="message.role === 'user'">{{ message.content }}</p>
          <template v-else>
            <ChatAgentRoster
              :activity="message.activity"
              :loading="message.status === 'running'"
              :waiting="message.status === 'running' && !!decision"
            />
            <ThinkingState
              v-if="message.activity"
              :active="message.status === 'running'"
              :status="message.status === 'running' ? (decision ? 'waiting' : message.activity.status) : message.status"
              :steps="message.activity.steps"
              :started-at="message.createdAt"
              :duration-ms="
                message.activity.finishedAt ? message.activity.finishedAt - message.activity.startedAt : undefined
              "
              :label="
                message.status === 'running'
                  ? 'Verarbeitet'
                  : message.status === 'failed'
                    ? 'Fehlgeschlagen'
                    : message.status === 'canceled'
                      ? 'Abgebrochen'
                      : 'Abgeschlossen'
              "
            />
            <ChatCommentary :entries="message.commentary ?? []" :active="message.status === 'running'" />
            <p
              v-if="!message.activity && (message.status === 'canceled' || message.status === 'failed')"
              class="mini-message-status"
              role="status"
            >
              {{ message.status === 'canceled' ? 'Abgebrochen' : 'Anfrage fehlgeschlagen' }}
            </p>
            <StreamingText
              v-if="message.content || message.question || message.choices.length || !message.activity"
              :content="message.content"
              :streaming="message.status === 'running'"
              :show-stream-status="!message.activity"
              :animate="false"
              :actions="false"
              :question="message.question"
              :follow-ups="message.status === 'running' ? message.choices : []"
            />
            <div
              v-if="decision && message.id === lastAssistant?.id"
              class="mini-message__approval"
              aria-label="Freigabe zur aktuellen Antwort"
            >
              <ApprovalCard
                :key="`${decision.id}:${!!connectionError}`"
                compact
                :title="decision.title"
                :description="decision.description"
                :detail="decision.detail"
                :notice="decision.notice"
                :busy="!!connectionError"
                @approve="decide(true)"
                @reject="decide(false)"
              />
            </div>
            <AssistantResponseFooter
              :message-id="message.id"
              :active-message-id="lastAssistant?.status === 'running' ? lastAssistant.id : undefined"
              :usage="message.tokenUsage"
              :active="snapshot.busy && message.status === 'running'"
              :budget="snapshot.thinkingBudget"
              :control="controlThinking"
              @stop="emit('action', { type: 'stop', sessionId: snapshot.sessionId })"
            />
            <WorkflowChatCards
              v-if="isChat && message.workflows?.length"
              :workflows="message.workflows"
              :project-id="snapshot.project?.id ?? ''"
              :host-only="true"
              :host-runs="snapshot.workflowRuns"
              :host-runs-verified="snapshot.workflowRunsVerified"
              :disabled="disabled"
              :read-only="snapshot.mode === 'observe' || snapshot.hud.killSwitch"
              @open="reference => openWorkflow(message.id, reference.id)"
              @action="
                (reference, action) =>
                  emit('action', {
                    type: 'workflow_action',
                    sessionId: snapshot.sessionId,
                    messageId: message.id,
                    workflowId: reference.id,
                    action,
                  })
              "
              @discuss="
                reference =>
                  emit('action', {
                    type: 'workflow_improve',
                    sessionId: snapshot.sessionId,
                    messageId: message.id,
                    workflowId: reference.id,
                  })
              "
            />
            <button
              v-if="message.content && message.status === 'done'"
              type="button"
              class="mini-copy"
              aria-label="Mini-Antwort kopieren"
              @click="copy(message.content)"
            >
              <AiIcon name="copy" :size="12" /> Kopieren
            </button>
            <div v-if="message.choices.length && message.status === 'done'" class="mini-choices">
              <button
                v-for="choice in message.choices"
                :key="choice"
                type="button"
                :disabled="disabled"
                @click="send(choice)"
              >
                {{ choice }} <AiIcon name="arrow" :size="13" />
              </button>
            </div>
          </template>
        </article>
      </ChatComposer>
      <p v-if="error" class="mini-error" role="alert">{{ error }}</p>
      <p v-if="copied || clipboardError" class="mini-copy-status" role="status">
        {{ clipboardError || 'Antwort kopiert' }}
      </p>
      <form class="mini-chat-composer" @submit.prevent="send()">
        <p
          v-if="voiceView.error || voiceView.notice || voiceView.mode"
          class="mini-chat-voice-status"
          :role="voiceView.error ? 'alert' : 'status'"
        >
          {{
            voiceView.error || voiceView.notice || (voiceView.mode === 'hands_free' ? 'Zuhören aktiv' : 'Diktat läuft')
          }}
        </p>
        <textarea
          ref="field"
          v-model="draft"
          aria-label="Nachricht im Mini-Chat"
          placeholder="Schreib eine Nachricht …"
          rows="1"
          maxlength="12000"
          @keydown="inputKey"
          @input="miniVoice.manualInput()"
        />
        <div class="mini-chat-composer__actions">
          <label class="mini-chat-attachment" title="Textdatei hinzufügen">
            <AiIcon name="plus" :size="16" />
            <input
              type="file"
              aria-label="Textdatei hinzufügen"
              accept=".txt,.md,.json,.csv,.log,.xml,.html,.css,.js,.ts,.vue,.php"
              @change="attachFile"
            />
          </label>
          <div @keydown.esc.stop>
            <ThinkingSelector
              :model-value="snapshot.thinkingTier"
              :next-prompt="snapshot.busy"
              @update:model-value="
                emit('action', { type: 'thinking_tier', sessionId: snapshot.sessionId, tier: $event })
              "
            />
          </div>
          <span class="mini-chat-composer__spacer"></span>
          <VoiceInputSettings
            compact
            :busy="disabled || voiceView.starting || voiceView.finishing"
            :active="!!voiceView.mode"
            @start="miniVoice.start($event)"
            @stop="miniVoice.stop()"
          />
          <button
            type="button"
            class="mini-chat-icon"
            :title="voiceView.mode === 'hands_free' ? 'Zuhören stoppen' : 'Zuhören'"
            :aria-label="voiceView.mode === 'hands_free' ? 'Zuhören stoppen' : 'Zuhören'"
            :aria-pressed="voiceView.mode === 'hands_free'"
            :disabled="voiceView.starting || voiceView.finishing || (disabled && !voiceView.mode)"
            @click="toggleVoice('hands_free')"
          >
            <AiIcon name="sound" :size="15" />
          </button>
          <button
            type="button"
            class="mini-chat-icon"
            :title="voiceView.mode === 'push_to_talk' ? 'Diktat beenden' : 'Diktieren'"
            :aria-label="voiceView.mode === 'push_to_talk' ? 'Diktat beenden' : 'Diktieren'"
            :aria-pressed="voiceView.mode === 'push_to_talk'"
            :disabled="voiceView.starting || voiceView.finishing || (disabled && !voiceView.mode)"
            @click="toggleVoice('push_to_talk')"
          >
            <AiIcon name="mic" :size="15" />
          </button>
          <button
            v-if="snapshot.busy || snapshot.mainBusy"
            type="button"
            class="mini-chat-send is-stop"
            aria-label="Mini-Anfrage stoppen"
            @click="emit('action', { type: 'stop', sessionId: snapshot.sessionId })"
          >
            <AiIcon name="stop" :size="14" />
          </button>
          <button
            v-else
            type="submit"
            class="mini-chat-send"
            aria-label="Mini-Nachricht senden"
            :disabled="disabled || !draft.trim()"
          >
            <AiIcon name="send" :size="16" />
          </button>
        </div>
      </form>
    </div>
  </section>
</template>

<style src="../../styles/mini-chat.css"></style>

<style scoped>
.mini-message.is-assistant {
  padding-block: 2px 8px;
}
.mini-message-label {
  margin-block-end: 10px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.mini-message.is-assistant :deep(.rt) {
  font-size: 13px;
  line-height: 1.72;
}
.mini-message :deep(.ai-answer__question) {
  font-size: 13px;
  line-height: 1.65;
}
</style>
