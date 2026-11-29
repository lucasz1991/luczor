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
const emit = defineEmits<{
  accept: [target: CandidateTarget, content?: string]
  reject: []
  toggle: []
  /** An edit opened or closed; the inbox keeps a card with an open edit out of bulk actions. */
  editing: [open: boolean]
}>()
const editing = ref(false)
const draft = ref('')
const editor = ref<HTMLTextAreaElement | null>(null)
const editorId = useId()
const textId = useId()
const evidence = computed(() => candidateEvidence(props.candidate))
// A suggestion for all projects stays there when accepted; it needs no second accept action.
const primaryTarget = computed<CandidateTarget>(() =>
  props.standalone || props.candidate.allProjects ? 'user' : 'project'
)
const canSubmit = computed(() => !editing.value || draft.value.trim().length > 0)
// Every control names the suggestion it acts on (its text, or the open draft).
const describedBy = computed(() => (editing.value ? editorId : textId))
const acceptLabel = computed(() =>
  props.standalone
    ? 'Übernehmen (für alle Chats)'
    : props.candidate.allProjects
      ? 'Übernehmen (für alle Projekte)'
      : 'Übernehmen'
)
const acceptTitle = computed(() =>
  props.standalone
    ? 'In allen Chats nutzen; bleibt auf diesem Gerät'
    : props.candidate.allProjects
      ? 'In allen Projekten nutzen; bleibt auf diesem Gerät'
      : 'In allen Chats dieses Projekts nutzen; bleibt auf diesem Gerät'
)

function startEdit() {
  draft.value = props.candidate.content
  editing.value = true
  emit('editing', true)
  void nextTick(() => editor.value?.focus())
}

function cancelEdit() {
  editing.value = false
  draft.value = ''
  emit('editing', false)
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
    :aria-label="candidate.allProjects ? 'Vorschlag für alle Projekte' : 'Vorschlag'"
    :aria-describedby="describedBy"
  >
    <div class="memory-candidate-card__body">
      <input
        type="checkbox"
        class="memory-candidate-card__select"
        :checked="selected"
        :disabled="busy || editing"
        aria-label="Vorschlag markieren"
        :aria-describedby="describedBy"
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
        <p v-else :id="textId" class="memory-candidate-card__text">{{ candidate.content }}</p>
        <p class="memory-candidate-card__evidence">
          <span v-if="candidate.allProjects" class="memory-candidate-card__scope">Alle Projekte</span>
          {{ evidence }}
        </p>
      </div>
    </div>
    <div class="memory-candidate-card__actions">
      <template v-if="editing">
        <button type="button" class="ai-button" :disabled="busy" :aria-describedby="describedBy" @click="cancelEdit">
          Abbrechen
        </button>
      </template>
      <template v-else>
        <button
          type="button"
          class="ai-button"
          :disabled="busy"
          title="Wird nicht mehr vorgeschlagen"
          :aria-describedby="describedBy"
          @click="emit('reject')"
        >
          Verwerfen
        </button>
        <button type="button" class="ai-button" :disabled="busy" :aria-describedby="describedBy" @click="startEdit">
          Bearbeiten
        </button>
      </template>
      <button
        v-if="!standalone && !candidate.allProjects"
        type="button"
        class="ai-button"
        :disabled="busy || !canSubmit"
        title="In allen Projekten nutzen; bleibt auf diesem Gerät"
        :aria-describedby="describedBy"
        @click="accept('user')"
      >
        Für alle Projekte
      </button>
      <button
        type="button"
        class="ai-button ai-button--primary"
        :disabled="busy || !canSubmit"
        :title="acceptTitle"
        :aria-describedby="describedBy"
        @click="accept(primaryTarget)"
      >
        {{ acceptLabel }}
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
.memory-candidate-card__scope {
  margin-right: 6px;
  padding: 0 6px;
  border: 1px solid var(--ai-accent);
  border-radius: 999px;
  color: var(--text-secondary, var(--ai-ink));
  font-family: var(--ai-font, inherit);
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
