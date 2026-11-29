<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { luczorMemory } from '@/services/memory/luczorMemory'
import {
  MEMORY_UNDO_MS,
  deferMemoryForget,
  forgottenMemoryIds,
  memoryActionError,
  pendingMemoryChange,
  undoMemoryAction,
} from '@/services/memory/memoryUndo'
import { pushToast } from '@/services/toast'
import { isStandaloneChat } from '@/services/chatNavigation'
import { state } from '@/state/store'

/**
 * Corrections from the context view: "Stimmt nicht – vergessen" defers the erasure behind the shared
 * ten-second undo; an unconfirmed suggestion can be accepted right here.
 */
const props = defineProps<{ recordId: string; candidate: boolean; projectId: string }>()
const busy = ref(false)
const error = ref('')
const accepted = ref(false)
const undoButton = ref<HTMLButtonElement | null>(null)
const forgotten = computed(() => forgottenMemoryIds.has(props.recordId))
const waiting = computed(() => pendingMemoryChange(props.recordId))
// A standalone chat has no project beyond itself: accepting there reaches all chats.
const standalone = computed(() => isStandaloneChat(state.projects.find(project => project.id === props.projectId)))

function forget() {
  if (busy.value || forgotten.value || waiting.value) return
  error.value = ''
  const recordId = props.recordId
  // A wrong suggestion is dismissed for good, so automatic capture does not offer it again.
  const dismiss = props.candidate && !accepted.value
  deferMemoryForget(
    `Erinnerung wird in ${MEMORY_UNDO_MS / 1000} Sekunden vergessen (beim Beenden von Luczor sofort), auf diesem Gerät und, falls synchronisiert, auf dem Server. Bis dahin kann sie noch genutzt werden.`,
    async () => {
      if (dismiss && (await luczorMemory.rejectCandidate(recordId))) return true
      return luczorMemory.forgetRecord(recordId)
    },
    [recordId]
  )
  // The pressed button gives way to the waiting state; focus moves to its "Rückgängig".
  void nextTick(() => undoButton.value?.focus())
}

async function accept() {
  if (busy.value || accepted.value) return
  busy.value = true
  error.value = ''
  try {
    const record = await luczorMemory.acceptCandidate(props.recordId, standalone.value ? { target: 'user' } : {})
    if (!record) {
      error.value = 'Dieser Vorschlag ist nicht mehr offen.'
      return
    }
    accepted.value = true
    pushToast(
      standalone.value
        ? 'Übernommen. Die Erinnerung bleibt auf diesem Gerät und gilt in allen Chats.'
        : 'Übernommen. Die Erinnerung bleibt auf diesem Gerät und gilt in allen Chats dieses Projekts.',
      'success',
      4000
    )
  } catch (cause) {
    error.value = memoryActionError(cause)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="memory-fragment-actions">
    <span v-if="forgotten" class="memory-fragment-actions__state">Vergessen</span>
    <template v-else-if="waiting">
      <span class="memory-fragment-actions__state" role="status">{{ waiting.pendingLabel }}</span>
      <button
        ref="undoButton"
        type="button"
        class="ai-button"
        :disabled="waiting.busy"
        @click="undoMemoryAction(waiting.id)"
      >
        {{ waiting.busy ? (waiting.kind === 'forget' ? 'Wird vergessen …' : 'Wird geändert …') : 'Rückgängig' }}
      </button>
    </template>
    <template v-else>
      <span v-if="accepted" class="memory-fragment-actions__state">Übernommen</span>
      <button
        v-else-if="candidate"
        type="button"
        class="ai-button"
        :disabled="busy"
        :title="standalone ? 'In allen Chats nutzen' : 'In allen Chats dieses Projekts nutzen'"
        @click="accept"
      >
        {{ busy ? 'Übernimmt …' : 'Übernehmen' }}
      </button>
      <button
        type="button"
        class="ai-button"
        :disabled="busy"
        :title="`Wird nach ${MEMORY_UNDO_MS / 1000} Sekunden ohne „Rückgängig“ gelöscht`"
        @click="forget"
      >
        Stimmt nicht – vergessen
      </button>
    </template>
    <p v-if="error" class="memory-fragment-actions__error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.memory-fragment-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 7px 9px 9px;
  border-top: 1px solid var(--ai-line);
}
.memory-fragment-actions .ai-button {
  min-height: 26px;
  padding: 3px 9px;
  font-size: 11px;
}
.memory-fragment-actions .ai-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.memory-fragment-actions__state {
  color: var(--ai-muted);
  font-size: 11px;
}
.memory-fragment-actions__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--ai-orange);
  font-size: 11px;
  line-height: 1.45;
}
</style>
