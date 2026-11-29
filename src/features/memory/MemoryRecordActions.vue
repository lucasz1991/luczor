<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId } from 'vue'
import { requestConfirmation } from '@/services/confirmation'
import {
  MEMORY_UNDO_MS,
  deferMemoryChange,
  deferMemoryForget,
  forgottenMemoryIds,
  memoryActionError,
  offerMemoryUndo,
  pendingMemoryChange,
  undoMemoryAction,
} from '@/services/memory/memoryUndo'
import { memoryExplorerData } from './explorerData'

/** The inventory shows this instead of sensitive text; nothing here reveals it. */
const PROTECTED_CONTENT = '[Geschützter Inhalt]'
const UNDO_SECONDS = MEMORY_UNDO_MS / 1000
/** An undo that could bring the memory back only as a device-local copy (new id) says so. */
const DEVICE_ONLY_UNDO = 'Rückgängig gemacht. Die Erinnerung gilt wieder, aber nur noch auf diesem Gerät.'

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
const undoButton = ref<HTMLButtonElement | null>(null)
const editorId = useId()
const isProtected = computed(() => props.record.content === PROTECTED_CONTENT)
const active = computed(() => props.record.status === 'active')
const waiting = computed(() => pendingMemoryChange(props.record.id))
const forgotten = computed(() => forgottenMemoryIds.has(props.record.id))
// The inventory carries at most 4,000 characters; correcting a cut text would drop its tail.
const canCorrect = computed(() => active.value && !isProtected.value && !props.record.truncated)
/**
 * The server may hold a copy (the store's own rule is broader, this is what the inventory shows).
 * Retiring or demoting erases it at once, and no undo brings it back.
 */
const serverCopy = computed(
  () => !!props.record.synced || (!!props.record.visibility && props.record.visibility !== 'private')
)
const serverNote = computed(() =>
  props.record.synced
    ? 'Die Kopie auf dem Server wird dabei gelöscht.'
    : 'Eine eventuell schon übertragene Kopie auf dem Server wird dabei gelöscht.'
)
// The record is selected in the inspector while this component is mounted (keyed by its id).
let mounted = true
onBeforeUnmount(() => {
  mounted = false
})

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

/** The pressed button gives way to the waiting state; focus moves to its "Rückgängig". */
function focusUndo() {
  void nextTick(() => undoButton.value?.focus())
}

/**
 * A change that erases a server copy waits for the window like "Vergessen": "Rückgängig" then
 * cancels it before anything happened, instead of returning only a device-local copy.
 */
function deferServerChange(
  message: string,
  labels: { pendingLabel: string; done: string },
  change: () => Promise<void>
) {
  deferMemoryChange(
    `${message} (beim Beenden von Luczor sofort). ${serverNote.value}`,
    change,
    [props.record.id],
    labels
  )
  focusUndo()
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
        // A synchronized original returns as a device-local copy; its server copy stays erased.
        if (restored.id !== original)
          return 'Rückgängig gemacht. Die alte Fassung gilt wieder, aber nur noch auf diesem Gerät.'
      },
      [corrected.id, original]
    )
    props.select(corrected.id)
  })

const retire = () =>
  run(async () => {
    const id = props.record.id
    if (serverCopy.value) {
      deferServerChange(
        `Erinnerung wird in ${UNDO_SECONDS} Sekunden als nicht mehr gültig markiert`,
        {
          pendingLabel: 'Wird gleich als nicht mehr gültig markiert.',
          done: 'Erinnerung als nicht mehr gültig markiert.',
        },
        async () => {
          await memoryExplorerData.retire(id)
        }
      )
      return
    }
    const retired = await memoryExplorerData.retire(id)
    offerMemoryUndo(
      'Erinnerung als nicht mehr gültig markiert.',
      async () => {
        const back = await memoryExplorerData.restore(retired.id)
        props.select(back.id)
        if (back.id !== retired.id) return DEVICE_ONLY_UNDO
      },
      [retired.id]
    )
    props.select(retired.id)
  })

const restore = () =>
  run(async () => {
    const { record: restored, superseded } = await memoryExplorerData.restoreDetailed(props.record.id)
    // Restoring an original steps its correction back; the exact undo brings that version back.
    const steppedBack = superseded[0]
    offerMemoryUndo(
      'Erinnerung ist wieder gültig.',
      async () => {
        if (!steppedBack) {
          props.select((await memoryExplorerData.retire(restored.id)).id)
          return
        }
        // Restoring the stepped-back version steps the restored one back again (one active version).
        const back = await memoryExplorerData.restore(steppedBack)
        props.select(back.id)
        if (back.id !== steppedBack)
          return 'Rückgängig gemacht. Die neuere Fassung gilt wieder, aber nur noch auf diesem Gerät.'
      },
      [restored.id, ...superseded]
    )
    props.select(restored.id)
  })

const demote = () =>
  run(async () => {
    const id = props.record.id
    if (serverCopy.value) {
      deferServerChange(
        `Erinnerung wird in ${UNDO_SECONDS} Sekunden wieder ein ungeprüfter Vorschlag`,
        {
          pendingLabel: 'Wird gleich wieder ein ungeprüfter Vorschlag.',
          done: 'Erinnerung ist wieder ein ungeprüfter Vorschlag.',
        },
        async () => {
          // The suggestion continues under a new, device-local id; the inspector follows it.
          const candidate = await memoryExplorerData.demote(id)
          if (mounted) props.select(candidate.id)
        }
      )
      return
    }
    const candidate = await memoryExplorerData.demote(id)
    offerMemoryUndo(
      'Erinnerung ist wieder ein ungeprüfter Vorschlag.',
      async () => {
        const accepted = await memoryExplorerData.accept(candidate.id)
        if (!accepted) throw new Error('Memory is no longer available.')
        props.select(accepted.id)
        // A new id means the store erased a server copy with the demotion.
        if (candidate.id !== id) return DEVICE_ONLY_UNDO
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
      `${question}\n\n${where}\nDanach bleiben ${UNDO_SECONDS} Sekunden für „Rückgängig“; erst dann wird gelöscht, beim Beenden von Luczor sofort. Bis dahin kann die Erinnerung noch genutzt werden.`,
      'Luczor – Erinnerung vergessen'
    )
    if (decision.error) error.value = decision.error
    if (!decision.approved) return
    const id = props.record.id
    const forgetNow = () => memoryExplorerData.forget(id)
    deferMemoryForget(
      `Erinnerung wird in ${UNDO_SECONDS} Sekunden vergessen (beim Beenden von Luczor sofort). Bis dahin kann sie noch genutzt werden.`,
      forgetNow,
      [id]
    )
    focusUndo()
  })
</script>

<template>
  <section class="memory-actions" aria-label="Erinnerung ändern">
    <p v-if="forgotten" class="memory-actions__state" role="status">Vergessen.</p>
    <div v-else-if="waiting" class="memory-actions__row">
      <p class="memory-actions__state" role="status">{{ waiting.pendingLabel }}</p>
      <button
        ref="undoButton"
        type="button"
        class="ai-button"
        :disabled="waiting.busy"
        @click="undoMemoryAction(waiting.id)"
      >
        {{ waiting.busy ? 'Wird ausgeführt …' : 'Rückgängig' }}
      </button>
    </div>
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
          :title="
            serverCopy
              ? 'Wird nicht mehr genutzt und bleibt auf diesem Gerät wiederherstellbar; die Kopie auf dem Server wird gelöscht'
              : 'Wird nicht mehr genutzt, bleibt aber wiederherstellbar'
          "
          @click="retire"
        >
          Nicht mehr gültig
        </button>
        <button
          v-if="active && !isProtected"
          type="button"
          class="ai-button"
          :disabled="busy"
          :title="
            serverCopy
              ? 'Wird wieder ein ungeprüfter Vorschlag auf diesem Gerät; die Kopie auf dem Server wird gelöscht'
              : 'Wird wieder ein ungeprüfter Vorschlag und nicht mehr genutzt'
          "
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
  align-items: center;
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
