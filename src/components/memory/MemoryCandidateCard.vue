<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { candidateEvidence, type CandidateTarget, type CandidateView } from '@/features/memory/candidateInbox'

const props = withDefaults(
  defineProps<{
    candidate: CandidateView
    /** Standalone chat: "Übernehmen" already reaches all chats, so it is the only accept action. */
    standalone?: boolean
    busy?: boolean
    error?: string
    selected?: boolean
  }>(),
  { standalone: false, busy: false, error: '', selected: false }
)
const emit = defineEmits<{ accept: [target: CandidateTarget, content?: string]; reject: []; toggle: [] }>()
const editing = ref(false)
const draft = ref('')
const editor = ref<HTMLTextAreaElement | null>(null)
const editorId = useId()
const evidence = computed(() => candidateEvidence(props.candidate))
const primaryTarget = computed<CandidateTarget>(() => (props.standalone ? 'user' : 'project'))
const canSubmit = computed(() => !editing.value || draft.value.trim().length > 0)

function startEdit() {
  draft.value = props.candidate.content
  editing.value = true
  void nextTick(() => editor.value?.focus())
}

function cancelEdit() {
  editing.value = false
  draft.value = ''
}

function accept(target: CandidateTarget) {
  if (props.busy || !canSubmit.value) return
  emit('accept', target, editing.value ? draft.value.trim() : undefined)
}
</script>

<template>
  <article
    class="memory-candidate-card"
    :class="{ 'is-selected': selected, 'is-busy': busy }"
    :aria-busy="busy"
    aria-label="Vorschlag"
  >
    <div class="memory-candidate-card__body">
      <input
        type="checkbox"
        class="memory-candidate-card__select"
        :checked="selected"
        :disabled="busy"
        aria-label="Vorschlag markieren"
        @change="emit('toggle')"
      />
      <div class="memory-candidate-card__content">
        <template v-if="editing">
          <label class="ai-sr-only" :for="editorId">Vorschlag vor dem Übernehmen bearbeiten</label>
          <textarea
            :id="editorId"
            ref="editor"
            v-model="draft"
            class="memory-candidate-card__editor"
            rows="4"
            maxlength="4000"
            :disabled="busy"
            @keydown.esc.prevent="cancelEdit"
          />
        </template>
        <p v-else class="memory-candidate-card__text">{{ candidate.content }}</p>
        <p class="memory-candidate-card__evidence">{{ evidence }}</p>
      </div>
    </div>
    <div class="memory-candidate-card__actions">
      <template v-if="editing">
        <button type="button" class="ai-button" :disabled="busy" @click="cancelEdit">Abbrechen</button>
      </template>
      <template v-else>
        <button
          type="button"
          class="ai-button"
          :disabled="busy"
          title="Wird nicht mehr vorgeschlagen"
          @click="emit('reject')"
        >
          Verwerfen
        </button>
        <button type="button" class="ai-button" :disabled="busy" @click="startEdit">Bearbeiten</button>
      </template>
      <button
        v-if="!standalone"
        type="button"
        class="ai-button"
        :disabled="busy || !canSubmit"
        title="In allen Projekten nutzen; bleibt auf diesem Gerät"
        @click="accept('user')"
      >
        Für alle Projekte
      </button>
      <button
        type="button"
        class="ai-button ai-button--primary"
        :disabled="busy || !canSubmit"
        :title="
          standalone
            ? 'In allen Chats nutzen; bleibt auf diesem Gerät'
            : 'In allen Chats dieses Projekts nutzen; bleibt auf diesem Gerät'
        "
        @click="accept(primaryTarget)"
      >
        {{ standalone ? 'Übernehmen (für alle Chats)' : 'Übernehmen' }}
      </button>
    </div>
    <p v-if="error" class="memory-candidate-card__error" role="alert">{{ error }}</p>
  </article>
</template>

<style scoped>
.memory-candidate-card {
  display: grid;
  gap: 8px;
  padding: 10px 11px;
  border: 1px solid var(--border-hair, var(--ai-line));
  border-radius: var(--r-sm, 8px);
  background: var(--bg-sunken, var(--ai-inset));
  min-width: 0;
}
.memory-candidate-card.is-selected {
  border-color: var(--ai-accent);
}
.memory-candidate-card.is-busy {
  opacity: 0.7;
}
.memory-candidate-card__body {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: 8px;
}
.memory-candidate-card__select {
  margin: 3px 0 0;
  accent-color: var(--ai-accent);
}
.memory-candidate-card__content {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.memory-candidate-card__text {
  margin: 0;
  color: var(--text-secondary, var(--ai-ink));
  font-size: var(--fs-sm, 12.5px);
  line-height: 1.45;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.memory-candidate-card__editor {
  box-sizing: border-box;
  width: 100%;
  min-height: 84px;
  padding: 7px 8px;
  border: 1px solid var(--border-strong, var(--ai-line-strong));
  border-radius: var(--r-sm, 8px);
  background: var(--ai-surface);
  color: var(--ai-ink);
  font: inherit;
  font-size: var(--fs-sm, 12.5px);
  line-height: 1.45;
  resize: vertical;
}
.memory-candidate-card__editor:focus-visible,
.memory-candidate-card__select:focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: 2px;
}
.memory-candidate-card__evidence {
  margin: 0;
  color: var(--text-faint, var(--ai-faint));
  font-family: var(--font-mono, monospace);
  font-size: var(--fs-label, 10.5px);
}
.memory-candidate-card__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.memory-candidate-card__actions .ai-button {
  min-height: 28px;
  padding: 4px 9px;
  font-size: 11.5px;
}
.memory-candidate-card__actions .ai-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.memory-candidate-card__error {
  margin: 0;
  color: var(--danger-soft, var(--ai-red, #e06c75));
  font-size: var(--fs-label, 11px);
  line-height: 1.45;
}
</style>
