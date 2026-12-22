<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import AiIcon from '@/components/ai/AiIcon.vue'
import type { ProjectWorkspaceBinding } from '@/services/projectWorkspace'

const props = defineProps<{
  name: string
  cloud: boolean
  workspace: ProjectWorkspaceBinding | null
  loading: boolean
  busy: boolean
  error: string
}>()
const emit = defineEmits<{ close: []; confirm: [deleteDirectory: boolean]; clearError: [] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const deleteDirectory = ref(false)
const available = computed(
  () =>
    props.workspace?.status === 'ready' &&
    props.workspace.supportsDirectoryDeletion === true &&
    Number.isSafeInteger(props.workspace.updatedAt)
)
const removeFiles = computed(() => available.value && deleteDirectory.value)
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog
    ref="dialog"
    class="delete-project"
    aria-labelledby="delete-project-title"
    aria-describedby="delete-project-description"
    @keydown.esc.stop
    @cancel.prevent="!busy && emit('close')"
  >
    <header>
      <AiIcon name="trash" :size="19" />
      <h2 id="delete-project-title">Projekt löschen?</h2>
    </header>
    <p id="delete-project-description">
      Du löschst <strong>„{{ name }}“</strong> mit allen zugehörigen Chats von diesem Gerät. Das lässt sich in Luczor
      nicht rückgängig machen.
    </p>
    <p v-if="cloud">Die Cloud-Kopie und die Daten auf anderen Geräten bleiben erhalten.</p>
    <p v-if="loading && !error" role="status">Projektverzeichnis wird geprüft …</p>
    <section v-else-if="!loading" :class="{ destructive: removeFiles }">
      <label>
        Projektverzeichnis mitlöschen
        <input
          v-model="deleteDirectory"
          type="checkbox"
          role="switch"
          :aria-describedby="workspace ? 'delete-directory-path delete-directory-effect' : 'delete-directory-effect'"
          :disabled="busy || !available"
          @change="emit('clearError')"
        />
      </label>
      <code v-if="workspace" id="delete-directory-path" dir="ltr">{{ workspace.rootPath }}</code>
      <p id="delete-directory-effect" aria-live="polite">
        <template v-if="removeFiles">Der Ordner und alle Dateien darin werden endgültig gelöscht.</template>
        <template v-else-if="!workspace">Diesem Projekt ist kein lokaler Ordner zugeordnet.</template>
        <template v-else-if="!available">Der Ordner ist zum Löschen nicht verfügbar und bleibt unverändert.</template>
        <template v-else>Der Ordner und alle Dateien darin bleiben erhalten.</template>
      </p>
    </section>
    <p v-if="error" role="alert">{{ error }}</p>
    <footer>
      <button type="button" autofocus :disabled="busy" @click="emit('close')">Abbrechen</button>
      <button type="button" class="confirm" :disabled="busy || loading" @click="emit('confirm', removeFiles)">
        {{ busy ? 'Wird gelöscht …' : removeFiles ? 'Projekt und Ordner löschen' : 'Projekt löschen' }}
      </button>
    </footer>
  </dialog>
</template>

<style scoped>
.delete-project {
  width: min(450px, calc(100vw - 32px));
  box-sizing: border-box;
  margin: auto;
  padding: 24px;
  border: 1px solid var(--ai-line-strong);
  border-radius: 16px;
  background: var(--ai-surface);
  color: var(--ai-ink);
  box-shadow: var(--shadow-panel);
  font: 13px/1.55 var(--ai-font);
  overflow-wrap: anywhere;
}
.delete-project::backdrop {
  background: #0008;
}
header,
label,
footer {
  display: flex;
  align-items: center;
  gap: 10px;
}
header > svg,
[role='alert'],
.destructive p {
  color: var(--danger-soft, var(--ai-red));
}
h2 {
  margin: 0;
  font-size: 17px;
}
p {
  margin: 12px 0 0;
  color: var(--ai-muted);
}
strong {
  color: var(--ai-ink);
}
section {
  margin-top: 18px;
  padding: 14px;
  border: 1px solid var(--ai-line-strong);
  background: var(--ai-inset);
  border-radius: 10px;
}
section.destructive {
  border-color: var(--ai-red);
}
label {
  justify-content: space-between;
  cursor: pointer;
  font-weight: 600;
}
label:has(input:disabled) {
  cursor: default;
  color: var(--ai-muted);
}
code,
section p {
  display: block;
  margin-top: 7px;
  font-size: 12px;
}
code {
  white-space: pre-wrap;
  unicode-bidi: isolate;
}
input {
  position: relative;
  appearance: none;
  flex: none;
  width: 38px;
  height: 22px;
  margin: 0;
  border-radius: 11px;
  background: var(--ai-faint);
  cursor: pointer;
}
input::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: white;
}
input:checked,
.confirm {
  background: #b52e40;
}
input:checked::after {
  transform: translateX(16px);
}
footer {
  justify-content: flex-end;
  flex-wrap: wrap;
  margin-top: 22px;
}
button {
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  padding: 8px 13px;
  border: 1px solid var(--ai-line-strong);
  border-radius: 8px;
}
.confirm {
  color: white;
}
button:hover:enabled {
  background: var(--ai-hover);
}
.confirm:hover:enabled {
  background: #a22334;
}
:is(button, input):disabled {
  opacity: 0.5;
  cursor: default;
}
:is(button, input):focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: 3px;
}
</style>
