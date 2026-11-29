<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  approveDiagnosticReportRequest,
  declineDiagnosticReportRequest,
  DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT,
  pendingDiagnosticReportRequests,
  type DiagnosticReportRequest,
} from '@/services/debug'
import {
  currentMemoryStorageProblem,
  luczorMemory,
  MEMORY_STORAGE_PROBLEM_EVENT,
  type MemoryFreshStart,
  type MemoryStorageProblem,
} from '@/services/memory/luczorMemory'
import { pushToast } from '@/services/toast'

/**
 * App-wide notices that need a decision: problems with the local memory file and administrator
 * requests for a diagnostic report. Neither ever shows memory content.
 */
const problem = ref<MemoryStorageProblem | null>(currentMemoryStorageProblem())
const dismissedProblem = ref<MemoryStorageProblem['kind'] | null>(null)
const confirmFreshStart = ref(false)
const memoryBusy = ref(false)
const memoryError = ref('')
/** Shown after starting over with a new key, until the user closes it. */
const restartNotice = ref('')
const requests = ref<DiagnosticReportRequest[]>([])
const requestBusy = ref('')

const visibleProblem = computed(() =>
  problem.value && problem.value.kind !== dismissedProblem.value ? problem.value : null
)
const nextRequest = computed(() => requests.value[0] ?? null)
/** Memory that cannot be read can be set aside and begun anew; no file is ever deleted. */
const canStartFresh = computed(() => {
  const kind = visibleProblem.value?.kind
  return kind === 'corrupt' || kind === 'undecryptable' || kind === 'key_missing'
})
/**
 * Memory that cannot be read has no other way out than starting over, and this notice is the only
 * place offering it, so it stays until the problem is resolved (no "Verstanden" that would hide it).
 */
const canDismiss = computed(() => !!visibleProblem.value && !canStartFresh.value)

const problemText = computed(() => {
  const current = visibleProblem.value
  if (!current) return ''
  switch (current.kind) {
    case 'restored':
      return `Das Gedächtnis wurde aus der letzten Sicherung wiederhergestellt; Änderungen der letzten Minuten können fehlen.${
        current.preserved ? ` Die beschädigte Datei bleibt als „${current.preserved}“ im App-Datenordner erhalten.` : ''
      }`
    case 'corrupt':
      return 'Die Gedächtnisdatei ist beschädigt und es gibt keine lesbare Sicherung. Luczor liest und überschreibt sie nicht; Erinnerungen sind so lange nicht verfügbar.'
    case 'undecryptable':
      return 'Die Gedächtnisdatei lässt sich mit dem Schlüssel dieses Geräts nicht entschlüsseln, auch nicht aus der Sicherung: Sie wurde mit einem anderen Schlüssel verschlüsselt oder ist beschädigt. Luczor lässt sie unverändert; Erinnerungen sind so lange nicht verfügbar.'
    case 'too_large':
      return current.unreadable
        ? 'Die Gedächtnisdatei ist zu groß, um sie zu laden. Luczor lässt sie unverändert; Erinnerungen sind so lange nicht verfügbar.'
        : 'Das Gedächtnis hat die Größengrenze seiner Datei erreicht. Neue Erinnerungen und Vorschläge werden nicht gespeichert, bis du offene Vorschläge verwirfst oder nicht mehr benötigte Erinnerungen vergisst.'
    case 'key_missing':
      return 'Der Schlüssel des verschlüsselten Gedächtnisses fehlt im Schlüsselspeicher des Betriebssystems (Eintrag „luczor_memory_encryption_key_v1“, unter Windows in der Anmeldeinformationsverwaltung). Luczor lässt die Datei unverändert, kann sie aber nicht lesen; auch die Kontoprüfung schlägt so lange fehl. Stelle den Eintrag aus einer Sicherung wieder her und starte Luczor neu, oder beginne neu.'
  }
  return ''
})

/** What starting over does, shown before the user confirms it. */
const freshStartHint = computed(() => {
  switch (visibleProblem.value?.kind) {
    case 'key_missing':
      return 'Die alten Dateien werden umbenannt und bleiben im App-Datenordner; Luczor legt einen neuen Schlüssel an. Was mit dem alten Schlüssel verschlüsselt ist, bleibt unlesbar: bisherige Erinnerungen und archivierte Läufe. Kontozuordnung und offene Aufgaben-Wiederherstellungen beginnen neu: Das Konto wird beim nächsten Start online geprüft, ohne Konto zugeordnete Projektordner müssen neu gewählt werden.'
    case 'undecryptable':
      return 'Die Datei und ihre Sicherung werden umbenannt und bleiben im App-Datenordner. Alle bisherigen Erinnerungen dieses Geräts fehlen danach.'
    default:
      return 'Alle bisherigen Erinnerungen dieses Geräts fehlen danach.'
  }
})

function keptAs(names: readonly string[]): string {
  return names.map(name => `„${name}“`).join(', ')
}

function freshStartDone(result: MemoryFreshStart): void {
  if (result.kind === 'key_missing') {
    restartNotice.value =
      'Das Gedächtnis beginnt mit einem neuen Schlüssel; die alten Dateien bleiben im App-Datenordner. Starte Luczor neu, damit Kontoprüfung und Aufgaben-Wiederherstellung den neuen Schlüssel verwenden.'
    return
  }
  const what = result.kind === 'corrupt' ? 'Die beschädigte Datei bleibt' : 'Die unlesbaren Dateien bleiben'
  pushToast(
    result.preserved.length
      ? `Das Gedächtnis beginnt neu. ${what} als ${keptAs(result.preserved)} im App-Datenordner.`
      : 'Das Gedächtnis beginnt neu.',
    'success'
  )
}

function onProblem(event: Event) {
  const next = (event as CustomEvent<MemoryStorageProblem | null>).detail ?? null
  if (next?.kind !== problem.value?.kind) {
    confirmFreshStart.value = false
    memoryError.value = ''
  }
  problem.value = next
}

function refreshRequests() {
  requests.value = pendingDiagnosticReportRequests()
}

async function startFresh() {
  if (memoryBusy.value) return
  memoryBusy.value = true
  memoryError.value = ''
  try {
    const result = await luczorMemory.startFreshAfterDamage()
    confirmFreshStart.value = false
    if (result) freshStartDone(result)
  } catch (error) {
    memoryError.value = String(error instanceof Error ? error.message : error).includes('memory_key_present')
      ? 'Der Schlüssel ist wieder vorhanden; Luczor hat das Gedächtnis erneut geprüft.'
      : 'Neu beginnen ist gerade nicht möglich. Es wurde nichts gelöscht; versuche es später erneut.'
  } finally {
    memoryBusy.value = false
  }
}

async function sendReport(id: string) {
  if (requestBusy.value) return
  requestBusy.value = id
  try {
    const result = await approveDiagnosticReportRequest(id)
    pushToast(
      result === 'uploaded'
        ? 'Der Diagnosebericht wurde gesendet.'
        : 'Der Diagnosebericht konnte nicht gesendet werden.',
      result === 'uploaded' ? 'success' : 'error'
    )
  } catch {
    pushToast('Der Diagnosebericht konnte nicht gesendet werden.', 'error')
  } finally {
    requestBusy.value = ''
    refreshRequests()
  }
}

async function declineReport(id: string) {
  if (requestBusy.value) return
  requestBusy.value = id
  try {
    await declineDiagnosticReportRequest(id)
  } finally {
    requestBusy.value = ''
    refreshRequests()
  }
}

onMounted(() => {
  window.addEventListener(MEMORY_STORAGE_PROBLEM_EVENT, onProblem)
  window.addEventListener(DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT, refreshRequests)
  problem.value = currentMemoryStorageProblem()
  refreshRequests()
})
onBeforeUnmount(() => {
  window.removeEventListener(MEMORY_STORAGE_PROBLEM_EVENT, onProblem)
  window.removeEventListener(DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT, refreshRequests)
})
</script>

<template>
  <div v-if="visibleProblem || restartNotice || nextRequest" class="system-notice" aria-label="Hinweise">
    <section v-if="visibleProblem" class="system-notice__item" :data-kind="visibleProblem.kind" role="alert">
      <p class="system-notice__text">{{ problemText }}</p>
      <p v-if="memoryError" class="system-notice__error">{{ memoryError }}</p>
      <p v-if="canStartFresh && confirmFreshStart" class="system-notice__hint">{{ freshStartHint }}</p>
      <div class="system-notice__actions">
        <template v-if="canStartFresh && confirmFreshStart">
          <button type="button" class="system-notice__primary" :disabled="memoryBusy" @click="startFresh">
            {{ memoryBusy ? 'Beginnt neu …' : 'Ja, neu beginnen' }}
          </button>
          <button type="button" class="system-notice__plain" :disabled="memoryBusy" @click="confirmFreshStart = false">
            Abbrechen
          </button>
        </template>
        <template v-else>
          <button v-if="canStartFresh" type="button" class="system-notice__primary" @click="confirmFreshStart = true">
            Neu beginnen
          </button>
          <button
            v-if="canDismiss"
            type="button"
            class="system-notice__plain"
            @click="dismissedProblem = visibleProblem.kind"
          >
            Verstanden
          </button>
        </template>
      </div>
    </section>
    <section v-if="restartNotice" class="system-notice__item" data-kind="restart" role="status">
      <p class="system-notice__text">{{ restartNotice }}</p>
      <div class="system-notice__actions">
        <button type="button" class="system-notice__plain" @click="restartNotice = ''">Verstanden</button>
      </div>
    </section>
    <section v-if="nextRequest" class="system-notice__item" data-kind="diagnostic" role="status">
      <p class="system-notice__text">
        Die Server-Administration bittet um einen Diagnosebericht. Er enthält Fehlerprotokolle und, wenn der
        Chat-Mitschnitt an ist, Chatverläufe, aber keine Erinnerungstexte. Ohne deine Zustimmung wird nichts gesendet.
      </p>
      <div class="system-notice__actions">
        <button
          type="button"
          class="system-notice__primary"
          :disabled="!!requestBusy"
          @click="sendReport(nextRequest.id)"
        >
          {{ requestBusy === nextRequest.id ? 'Sendet …' : 'Senden' }}
        </button>
        <button
          type="button"
          class="system-notice__plain"
          :disabled="!!requestBusy"
          @click="declineReport(nextRequest.id)"
        >
          Ablehnen
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.system-notice {
  position: fixed;
  top: 12px;
  left: 50%;
  z-index: 2002;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(560px, calc(100vw - 32px));
  transform: translateX(-50%);
}
.system-notice__item {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--ai-line-strong, rgba(255, 255, 255, 0.12));
  border-left: 3px solid var(--ai-accent, #a78bfa);
  background: var(--ai-surface, #16161c);
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  color: var(--ai-ink, #edece6);
  font: 12.5px/1.5 var(--ai-font, inherit);
}
.system-notice__item[data-kind='corrupt'],
.system-notice__item[data-kind='undecryptable'],
.system-notice__item[data-kind='key_missing'] {
  border-left-color: var(--ai-red, #e06c75);
}
.system-notice__item[data-kind='restored'],
.system-notice__item[data-kind='too_large'] {
  border-left-color: var(--ai-orange, #e6a23c);
}
.system-notice__text,
.system-notice__error,
.system-notice__hint {
  margin: 0;
  overflow-wrap: anywhere;
}
.system-notice__error {
  color: var(--ai-red, #e06c75);
}
.system-notice__hint {
  color: var(--ai-muted, #9a9a9a);
}
.system-notice__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
.system-notice__primary,
.system-notice__plain {
  min-height: 28px;
  padding: 4px 12px;
  border-radius: 8px;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.system-notice__primary {
  border: 1px solid var(--ai-accent, #a78bfa);
  background: color-mix(in srgb, var(--ai-accent, #a78bfa) 18%, transparent);
  color: var(--ai-ink, #edece6);
}
.system-notice__plain {
  border: 1px solid var(--ai-line-strong, rgba(255, 255, 255, 0.12));
  background: transparent;
  color: var(--ai-ink, #edece6);
}
.system-notice__primary:disabled,
.system-notice__plain:disabled {
  cursor: progress;
  opacity: 0.6;
}
.system-notice__primary:focus-visible,
.system-notice__plain:focus-visible {
  outline: 2px solid var(--ai-accent, #a78bfa);
  outline-offset: 2px;
}
</style>
