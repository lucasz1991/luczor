<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { ConversationView } from '@/services/voice/conversationSession'
import AiIcon from './AiIcon.vue'

const props = defineProps<{
  view: ConversationView
  disabled?: boolean
  awaitingApproval?: boolean
  preparingAudio?: boolean
}>()
const emit = defineEmits<{ start: [withVoice: boolean]; end: []; mute: []; interrupt: [] }>()
const bar = ref<HTMLElement>()
const focusBar = () => bar.value?.focus({ preventScroll: true })
onMounted(focusBar)
// The start button is removed when capture takes over. Keep Escape reachable.
watch(() => props.view.active, focusBar, { flush: 'post' })

const status = computed(() => {
  const view = props.view
  if (view.starting) return 'Mikrofon wird vorbereitet …'
  if (props.awaitingApproval) return 'Freigabe im Chat erforderlich'
  if (view.hearing) return 'Ich höre zu …'
  if (view.speaking) return 'Luczor spricht'
  if (props.preparingAudio) return 'Stimme wird vorbereitet …'
  if (view.thinking) return 'Luczor denkt nach …'
  return view.muted ? 'Mikrofon aus' : 'Ich höre zu'
})
</script>
<template>
  <section
    ref="bar"
    tabindex="-1"
    aria-label="Gesprächsmodus"
    class="dialog-panel"
    @keydown.esc.stop.prevent="emit('end')"
  >
    <template v-if="!view.active">
      <div class="dialog-intro">
        <strong>Gespräch starten</strong>
        <button type="button" class="ai-icon-button" aria-label="Gesprächsmodus schließen" @click="emit('end')">
          <AiIcon name="close" :size="16" />
        </button>
      </div>
      <p>
        Das Mikrofon bleibt bis zum Beenden aktiv. Luczor erkennt deine Sprache lokal und sendet fertige Beiträge
        automatisch an das gewählte Chatmodell. Mit Stimme gehen freigegebene Antworten zum Sprachserver. Änderungen
        bestätigst du im Chat.
      </p>
      <div class="dialog-actions">
        <button type="button" class="ai-button ai-button--primary" :disabled="disabled" @click="emit('start', true)">
          <AiIcon name="sound" :size="14" /> Mit Stimme starten
        </button>
        <button type="button" class="ai-button" :disabled="disabled" @click="emit('start', false)">
          Nur Textantworten
        </button>
      </div>
    </template>
    <template v-else>
      <div class="dialog-live">
        <div class="dialog-status" role="status">
          <span
            class="dialog-wave"
            :class="{ 'is-moving': view.hearing || view.speaking, 'is-muted': view.muted }"
            aria-hidden="true"
          >
            <i v-for="i in 9" :key="i" :style="{ animationDelay: -i * 0.17 + 's' }"></i>
          </span>
          <div>
            <strong>{{ status }}</strong>
            <small v-if="!view.starting"
              >{{ view.muted ? 'Mikrofon stumm' : 'Mikrofon aktiv' }} ·
              {{ view.withVoice ? 'Mit Stimme' : 'Nur Text' }}</small
            >
          </div>
        </div>
        <div class="dialog-actions">
          <button
            v-if="view.speaking || preparingAudio || view.thinking"
            type="button"
            class="ai-button"
            @click="emit('interrupt')"
          >
            Stopp
          </button>
          <button
            type="button"
            class="ai-button"
            :disabled="view.starting"
            :aria-pressed="view.muted"
            @click="emit('mute')"
          >
            <AiIcon name="mic" :size="14" /> {{ view.muted ? 'Einschalten' : 'Stumm' }}
          </button>
          <button type="button" class="ai-button dialog-end" aria-label="Gespräch beenden" @click="emit('end')">
            <AiIcon name="stop" :size="14" /> Beenden
          </button>
        </div>
      </div>
      <p v-if="view.preview || view.notice" class="dialog-preview">{{ view.preview || view.notice }}</p>
    </template>
  </section>
</template>
<style scoped>
.dialog-panel {
  background: var(--ai-surface);
  border: 1px solid var(--ai-line-strong);
  border-radius: var(--ai-radius);
  margin: 0 0 8px;
  padding: 11px 14px;
  font: 13px/1.45 var(--ai-font);
  color: var(--ai-ink);
}
.dialog-panel:focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: 2px;
}
.dialog-panel p {
  margin: 4px 0 12px;
  color: var(--ai-muted);
}
.dialog-panel .dialog-preview {
  margin: 8px 0 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.dialog-live,
.dialog-intro,
.dialog-actions,
.dialog-status {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.dialog-live,
.dialog-intro {
  justify-content: space-between;
}
.dialog-status {
  gap: 12px;
}
.dialog-status small {
  display: block;
  color: var(--ai-muted);
  font-size: 11.5px;
}
.dialog-wave {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  color: var(--ai-green);
}
.dialog-wave i {
  width: 3px;
  height: 6px;
  border-radius: 2px;
  background: currentColor;
}
.dialog-wave i:nth-child(even) {
  height: 12px;
}
.dialog-wave i:nth-child(3n) {
  height: 17px;
}
.dialog-wave i:nth-child(5) {
  height: 22px;
}
.dialog-wave.is-muted i {
  color: var(--ai-faint);
  height: 3px;
}
.dialog-end {
  color: var(--ai-ink);
  border-color: color-mix(in srgb, var(--ai-red) 60%, transparent);
}
@keyframes voice-bars {
  from {
    transform: scaleY(0.4);
  }
  to {
    transform: scaleY(1.15);
  }
}
@media (prefers-reduced-motion: no-preference) {
  .dialog-wave.is-moving:not(.is-muted) i {
    animation: voice-bars 0.5s ease-in-out infinite alternate;
  }
}
</style>
