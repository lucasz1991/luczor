<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue'
import { requestConfirmation } from '@/services/confirmation'
import {
  MEMORY_UNDO_MS,
  deferMemoryForget,
  forgottenMemoryIds,
  isMemoryForgetPending,
  memoryActionError,
  offerMemoryUndo,
} from '@/services/memory/memoryUndo'
import { memoryExplorerData } from './explorerData'

/** The inventory shows this instead of sensitive text; nothing here reveals it. */
const PROTECTED_CONTENT = '[Geschützter Inhalt]'
const UNDO_SECONDS = MEMORY_UNDO_MS / 1000

const props = defineProps<{
  record: {
    id: string
    content: string
    status: string
    synced?: boolean
    visibility?: string
    truncated?: boolean
    restorable?: boolean
  }
  /** Moves the selection to a record id, also one that appears only with the next reload. */
  select: (recordId: string) => void
}>()
const busy = ref(false)
const error = ref('')
const editing = ref(false)
const draft = ref('')
const editor = ref<HTMLTextAreaElement | null>(null)
const editorId = useId()
const isProtected = computed(() => props.record.content === PROTECTED_CONTENT)
const active = computed(() => props.record.status === 'active')
const pending = computed(() => isMemoryForgetPending(props.record.id))
const forgotten = computed(() => forgottenMemoryIds.has(props.record.id))
// The inventory carries at most 4,000 characters; correcting a cut text would drop its tail.
const canCorrect = computed(() => active.value && !isProtected.value && !props.record.truncated)

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (cause) {
    error.value = memoryActionError(cause)
  } finally {
    busy.value = false
  }
}

function startEdit() {
  draft.value = props.record.content
  editing.value = true
  void nextTick(() => editor.value?.focus())
}

function cancelEdit() {
  editing.value = false
  draft.value = ''
}

const saveCorrection = () =>
  run(async () => {
    // An unchanged text is no correction: nothing to replace, nothing to undo.
    if (draft.value.trim() === props.record.content.trim()) {
      cancelEdit()
      return
    }
    const corrected = await memoryExplorerData.correct(props.record.id, draft.value)
    const original =
      typeof corrected.provenance?.replaces === 'string' ? corrected.provenance.replaces : props.record.id
    editing.value = false
    offerMemoryUndo(
      'Text korrigiert. Die neue Fassung ersetzt die alte.',
      async () => {
        // The original returns first (the correction steps back), then the correction is erased.
        const restored = await memoryExplorerData.restore(original)
        await memoryExplorerData.forget(corrected.id)
        props.select(restored.id)
      },
      [corrected.id, original]
    )
    props.select(corrected.id)
  })

const retire = () =>
  run(async () => {
    const retired = await memoryExplorerData.retire(props.record.id)
    offerMemoryUndo(
      'Erinnerung als nicht mehr gültig markiert.',
      async () => props.select((await memoryExplorerData.restore(retired.id)).id),
      [retired.id]
    )
    props.select(retired.id)
  })

const restore = () =>
  run(async () => {
    const restored = await memoryExplorerData.restore(props.record.id)
    offerMemoryUndo(
      'Erinnerung ist wieder gültig.',
      async () => props.select((await memoryExplorerData.retire(restored.id)).id),
      [restored.id]
    )
    props.select(restored.id)
  })

const demote = () =>
  run(async () => {
    const candidate = await memoryExplorerData.demote(props.record.id)
    offerMemoryUndo(
      'Erinnerung ist wieder ein ungeprüfter Vorschlag.',
      async () => {
        const accepted = await memoryExplorerData.accept(candidate.id)
        if (!accepted) throw new Error('Memory is no longer available.')
        props.select(accepted.id)
      },
      [candidate.id]
    )
    props.select(candidate.id)
  })

const forget = () =>
  run(async () => {
    const where = props.record.synced
      ? 'Gelöscht werden die Kopie auf diesem Gerät und die synchronisierte Kopie auf dem Server.'
      : props.record.visibility && props.record.visibility !== 'private'
        ? 'Gelöscht wird die Kopie auf diesem Gerät, ebenso eine eventuell schon übertragene Kopie auf dem Server.'
        : 'Gelöscht wird die Kopie auf diesem Gerät.'
    const question = isProtected.value
      ? 'Diese geschützte Erinnerung vergessen? Ihr Inhalt wird dabei nicht angezeigt.'
      : 'Diese Erinnerung vergessen?'
    const decision = await requestConfirmation(
      `${question}\n\n${where}\nDanach bleiben ${UNDO_SECONDS} Sekunden für „Rückgängig“; erst dann wird gelöscht.`,
      'Luczor – Erinnerung vergessen'
    )
    if (decision.error) error.value = decision.error
    if (!decision.approved) return
    const id = props.record.id
    const forgetNow = () => memoryExplorerData.forget(id)
    deferMemoryForget(`Erinnerung wird in ${UNDO_SECONDS} Sekunden vergessen.`, forgetNow, [id])
  })
</script>

<template>
  <section class="memory-actions" aria-label="Erinnerung ändern">
    <p v-if="forgotten" class="memory-actions__state" role="status">Vergessen.</p>
    <p v-else-if="pending" class="memory-actions__state" role="status">
      Wird gleich vergessen. Mit „Rückgängig“ in der Meldung bleibt sie erhalten.
    </p>
    <template v-else>
      <form v-if="editing" class="memory-actions__editor" @submit.prevent="saveCorrection">
        <label :for="editorId">Korrigierter Text</label>
        <textarea
          :id="editorId"
          ref="editor"
          v-model="draft"
          rows="5"
          maxlength="4000"
          :disabled="busy"
          @keydown.esc.prevent="cancelEdit"
        />
        <p class="memory-actions__hint">Die neue Fassung ersetzt die alte. Die alte bleibt wiederherstellbar.</p>
        <div class="memory-actions__row">
          <button type="submit" class="ai-button ai-button--primary" :disabled="busy || !draft.trim()">
            {{ busy ? 'Speichert …' : 'Korrektur speichern' }}
          </button>
          <button type="button" class="ai-button" :disabled="busy" @click="cancelEdit">Abbrechen</button>
        </div>
      </form>
      <div v-else class="memory-actions__row">
        <button v-if="canCorrect" type="button" class="ai-button" :disabled="busy" @click="startEdit">
          Text korrigieren
        </button>
        <button
          v-if="active"
          type="button"
          class="ai-button"
          :disabled="busy"
          title="Wird nicht mehr genutzt, bleibt aber wiederherstellbar"
          @click="retire"
        >
          Nicht mehr gültig
        </button>
        <button
          v-if="active && !isProtected"
          type="button"
          class="ai-button"
          :disabled="busy"
          title="Wird wieder ein ungeprüfter Vorschlag und nicht mehr genutzt"
          @click="demote"
        >
          Zurück zu Vorschlag
        </button>
        <button v-if="record.restorable" type="button" class="ai-button" :disabled="busy" @click="restore">
          Wieder gültig
        </button>
        <button type="button" class="ai-button memory-actions__danger" :disabled="busy" @click="forget">
          Vergessen
        </button>
      </div>
      <p v-if="active && !isProtected && record.truncated" class="memory-actions__hint">
        Sehr lange Erinnerung: Der Text lässt sich hier nicht korrigieren.
      </p>
    </template>
    <p v-if="error" class="memory-actions__error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.memory-actions {
  display: grid;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--ai-line);
  font-size: 12px;
}
.memory-actions p {
  margin: 0;
  line-height: 1.5;
}
.memory-actions__row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.memory-actions__row .ai-button {
  min-height: 28px;
  padding: 4px 9px;
  font-size: 11.5px;
}
.memory-actions__row .ai-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.memory-actions__danger {
  color: var(--ai-red, #e06c75);
}
.memory-actions__editor {
  display: grid;
  gap: 6px;
}
.memory-actions__editor label {
  color: var(--ai-muted);
  font-size: 11px;
}
.memory-actions__editor textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid var(--ai-line-strong);
  border-radius: 8px;
  background: var(--ai-surface);
  color: var(--ai-ink);
  font: inherit;
  line-height: 1.5;
  resize: vertical;
}
.memory-actions__editor textarea:focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: 2px;
}
.memory-actions__hint,
.memory-actions__state {
  color: var(--ai-muted);
  font-size: 11.5px;
}
.memory-actions__error {
  color: var(--ai-red, #e06c75);
  font-size: 11.5px;
}
</style>
