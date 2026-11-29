<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import {
  DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT,
  approveDiagnosticReportRequest,
  clearDebugData,
  declineDiagnosticReportRequest,
  loadDebugCollectionEnabled,
  pendingDiagnosticReportRequests,
  setDebugCollectionEnabled,
  type DebugCollectionResult,
  type DiagnosticReportRequest,
} from '@/services/debug'
import { traceEnabled, setTraceEnabled } from '@/services/debugTrace'

type StatusMessage = { ok: boolean; text: string }

const enabled = ref(false)
const detailed = ref(false)
const loaded = ref(false)
const busy = ref(false)
const status = ref<StatusMessage | null>(null)
const requests = ref<DiagnosticReportRequest[]>(pendingDiagnosticReportRequests())
const answering = ref<{ id: string; approve: boolean } | null>(null)

const requestTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' })

const APPROVAL_RESULTS = new Map<DebugCollectionResult, StatusMessage>([
  ['uploaded', { ok: true, text: 'Der Diagnosebericht wurde an die Server-Administration gesendet.' }],
  ['pending', { ok: true, text: 'Der Diagnosebericht wird bereits gesendet.' }],
  [
    'failed',
    {
      ok: false,
      text: 'Der Diagnosebericht konnte nicht gesendet werden. Die Anfrage bleibt offen; du kannst es erneut versuchen.',
    },
  ],
  [
    'disabled',
    {
      ok: false,
      text: 'Es wurde nichts gesendet: Die Diagnosefreigabe ist aus oder die Anfrage gehört zu einem anderen Konto.',
    },
  ],
  ['unconfigured', { ok: false, text: 'Es wurde nichts gesendet: Keine Serververbindung eingerichtet.' }],
  ['expired', { ok: false, text: 'Diese Diagnoseanfrage ist abgelaufen. Es wurde nichts gesendet.' }],
])

function formatRequestTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : requestTime.format(date)
}

function refreshRequests(): void {
  requests.value = pendingDiagnosticReportRequests()
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? `${fallback} ${error.message}` : fallback
}

async function loadPreference(): Promise<void> {
  busy.value = true
  status.value = null
  try {
    enabled.value = await loadDebugCollectionEnabled()
    detailed.value = await traceEnabled()
    loaded.value = true
  } catch (error) {
    enabled.value = false
    status.value = { ok: false, text: errorMessage(error, 'Die Diagnosefreigabe konnte nicht geladen werden.') }
  } finally {
    busy.value = false
  }
}

async function toggleDiagnostics(): Promise<void> {
  if (busy.value || !loaded.value) return
  const next = !enabled.value
  busy.value = true
  status.value = null
  try {
    await setDebugCollectionEnabled(next)
    enabled.value = next
    detailed.value = await traceEnabled()
    status.value = {
      ok: true,
      text: next
        ? 'Diagnose ist freigegeben. Fordert die Administration einen Bericht an, wird er erst nach deiner Bestätigung gesendet; der Inhalt richtet sich nach der Chat-Diagnose unten.'
        : 'Diagnose ist ausgeschaltet. Die ausführliche Chat-Diagnose wurde ebenfalls ausgeschaltet und alle lokalen Diagnosedaten wurden gelöscht.',
    }
  } catch (error) {
    status.value = { ok: false, text: errorMessage(error, 'Die Diagnosefreigabe konnte nicht gespeichert werden.') }
    // Switching off saves the flags before deleting; show what is actually stored.
    enabled.value = await loadDebugCollectionEnabled().catch(() => enabled.value)
    detailed.value = await traceEnabled()
  } finally {
    refreshRequests()
    busy.value = false
  }
}

async function answerRequest(request: DiagnosticReportRequest, approve: boolean): Promise<void> {
  if (answering.value) return
  answering.value = { id: request.id, approve }
  status.value = null
  try {
    if (approve) {
      const result = await approveDiagnosticReportRequest(request.id)
      status.value = APPROVAL_RESULTS.get(result) ?? {
        ok: false,
        text: 'Diese Diagnoseanfrage ist nicht mehr offen. Es wurde nichts gesendet.',
      }
    } else {
      await declineDiagnosticReportRequest(request.id)
      status.value = { ok: true, text: 'Die Diagnoseanfrage wurde abgelehnt. Es wurde nichts übertragen.' }
    }
  } catch (error) {
    status.value = { ok: false, text: errorMessage(error, 'Die Diagnoseanfrage konnte nicht beantwortet werden.') }
  } finally {
    answering.value = null
    refreshRequests()
  }
}

async function clearDiagnostics(): Promise<void> {
  if (busy.value) return
  busy.value = true
  status.value = null
  try {
    await clearDebugData()
    status.value = { ok: true, text: 'Alle lokalen Diagnosedaten wurden gelöscht.' }
  } catch (error) {
    status.value = { ok: false, text: errorMessage(error, 'Die lokalen Diagnosedaten konnten nicht gelöscht werden.') }
  } finally {
    busy.value = false
  }
}

async function toggleDetailed(): Promise<void> {
  busy.value = true
  try {
    await setTraceEnabled(!detailed.value)
    detailed.value = !detailed.value
    status.value = {
      ok: true,
      text: detailed.value
        ? 'Ausführliche Chat-Diagnose ab jetzt aktiv. Übertragung nur nach deiner Bestätigung einer Admin-Anfrage.'
        : 'Ausführliche Chat-Diagnose ausgeschaltet.',
    }
  } catch (error) {
    status.value = { ok: false, text: errorMessage(error, 'Chat-Diagnose konnte nicht gespeichert werden.') }
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  window.addEventListener(DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT, refreshRequests)
  refreshRequests()
  void loadPreference()
})
onBeforeUnmount(() => window.removeEventListener(DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT, refreshRequests))
</script>

<template>
  <div class="privacy-stack">
    <section class="privacy-card" aria-labelledby="diagnostics-title">
      <div class="privacy-card__head">
        <div>
          <h4 id="diagnostics-title">Optionale Diagnosefreigabe</h4>
          <p>
            Standardmäßig aus. Erst nach deiner Freigabe speichert Luczor minimierte Fehlerereignisse und zeigt
            Diagnoseanfragen der Administration an. Jeder Bericht wird erst gesendet, wenn du die Anfrage bestätigst.
          </p>
          <p>
            Ausschalten beendet auch die ausführliche Chat-Diagnose und löscht alle lokalen Diagnosedaten, wie
            „Diagnosedaten löschen“.
          </p>
        </div>
        <button
          type="button"
          class="privacy-switch"
          :class="{ 'is-on': enabled }"
          role="switch"
          :aria-checked="enabled"
          :aria-label="enabled ? 'Diagnosefreigabe ausschalten' : 'Diagnosefreigabe einschalten'"
          :disabled="busy || !loaded"
          @click="toggleDiagnostics"
        >
          <span />
        </button>
      </div>

      <div class="privacy-boundary">
        <strong>Basisbericht:</strong> Arten und Anzahl technischer Fehler, Runtime-Status und aggregierte Zähler.
        <strong>Ohne Chat-Diagnose:</strong> Keine Chat-Inhalte, Projektnamen, IDs, Server-Adressen, Tokens, Schlüssel,
        lokalen Pfade oder Fehlermeldungstexte.
      </div>
    </section>

    <section class="privacy-card" aria-labelledby="chat-diagnostics-title">
      <div class="privacy-card__head">
        <div>
          <h4 id="chat-diagnostics-title">Ausführliche Chat- und Tool-Diagnose</h4>
          <p>
            Speichert ab Aktivierung Modellanfragen, öffentliche Antworten, Tool-Argumente, Ergebnisse, Fehler und
            Laufzeiten. Diese Inhalte können Chat- und Projekttexte enthalten und werden nur übertragen, wenn du eine
            Diagnoseanfrage deiner Server-Administration bestätigst.
          </p>
          <p>
            Kontextdaten wie Erinnerungen bleiben nur mit Kennung, Herkunft, Länge und Prüfsumme erhalten, Inhalte
            lokaler Werkzeuge (z. B. Gedächtnis, Dateien, Bildschirm) nur mit Name, Status und Größe, die
            Gedächtnispflege im Leerlauf nur mit Zählern, Laufzeit und Fehlercodes. Was das Modell davon in einer
            Antwort wiedergibt, bleibt Teil dieser Antwort.
          </p>
          <p>
            Erkannte Zugangsdaten, private Denkkanäle und Binärdaten werden entfernt. Bis zu 500 Ereignisse / 4 MiB;
            gekürzte Inhalte und entfernte alte Ereignisse werden im Export ausgewiesen.
          </p>
        </div>
        <button
          type="button"
          class="privacy-switch"
          :class="{ 'is-on': detailed && enabled }"
          role="switch"
          :aria-checked="detailed && enabled"
          aria-label="Ausführliche Chat-Diagnose"
          :disabled="busy || !enabled || !loaded"
          @click="toggleDetailed"
        >
          <span />
        </button>
      </div>
    </section>
    <section v-if="requests.length" class="privacy-card is-request" aria-labelledby="diagnostic-requests-title">
      <div>
        <h4 id="diagnostic-requests-title">Diagnoseanfragen der Administration</h4>
        <p>
          Nichts wird ohne deine Bestätigung gesendet. „Senden“ überträgt den Basisbericht{{
            detailed && enabled ? ' und die ausführliche Chat-Diagnose' : ''
          }}. Unbeantwortete Anfragen verfallen nach 24 Stunden.
        </p>
      </div>
      <ul class="privacy-requests">
        <li v-for="request in requests" :key="request.id" class="privacy-request">
          <span>
            Angefragt {{ formatRequestTime(request.requestedAt) }} · gültig bis
            {{ formatRequestTime(request.expiresAt) }}
          </span>
          <div class="privacy-actions">
            <button
              type="button"
              class="privacy-button is-primary"
              :disabled="answering !== null || busy"
              @click="answerRequest(request, true)"
            >
              {{ answering?.id === request.id && answering.approve ? 'Bitte warten …' : 'Senden' }}
            </button>
            <button
              type="button"
              class="privacy-button is-neutral"
              :disabled="answering !== null || busy"
              @click="answerRequest(request, false)"
            >
              Ablehnen
            </button>
          </div>
        </li>
      </ul>
    </section>
    <section class="privacy-card" aria-labelledby="local-diagnostics-title">
      <div>
        <h4 id="local-diagnostics-title">Lokale Diagnosedaten</h4>
        <p>Entfernt ausschließlich den lokalen Diagnosespeicher. Chats, Projekte und Einstellungen bleiben erhalten.</p>
      </div>
      <div class="privacy-actions">
        <button type="button" class="privacy-button" :disabled="busy" @click="clearDiagnostics">
          {{ busy ? 'Bitte warten …' : 'Diagnosedaten löschen' }}
        </button>
      </div>
    </section>

    <p
      v-if="status"
      class="privacy-status"
      :class="status.ok ? 'is-ok' : 'is-error'"
      :role="status.ok ? 'status' : 'alert'"
      aria-live="polite"
    >
      {{ status.text }}
    </p>
  </div>
</template>

<style scoped>
.privacy-stack {
  display: flex;
  flex-direction: column;
  gap: var(--s4);
}

.privacy-card {
  display: flex;
  flex-direction: column;
  gap: var(--s3);
  padding: var(--s4);
  background: var(--surface-2);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-lg);
}

.privacy-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s4);
}

.privacy-card h4 {
  margin: 0;
  color: var(--text-primary);
  font-size: var(--fs-sm);
  font-weight: 700;
}

.privacy-card p {
  margin: 4px 0 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.55;
}

.privacy-switch {
  position: relative;
  width: 48px;
  height: 28px;
  flex: none;
  padding: 0;
  border: 1px solid var(--border-soft);
  border-radius: var(--r-pill);
  background: var(--bg-sunken);
  cursor: pointer;
  transition:
    background var(--dur),
    border-color var(--dur),
    box-shadow var(--dur);
}

.privacy-switch span {
  position: absolute;
  top: 4px;
  left: 4px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--text-muted);
  transition:
    transform var(--dur) var(--ease),
    background var(--dur);
}

.privacy-switch.is-on {
  border-color: var(--border-strong);
  background: var(--cy-16);
  box-shadow: var(--glow-xs);
}

.privacy-switch.is-on span {
  transform: translateX(20px);
  background: var(--cy-soft);
}

.privacy-switch:focus-visible,
.privacy-button:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.privacy-switch:disabled,
.privacy-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.privacy-boundary {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 5px 8px;
  padding: var(--s3);
  color: var(--text-muted);
  font-size: 11.5px;
  line-height: 1.5;
  background: var(--bg-sunken);
  border: 1px solid var(--border-hair);
  border-radius: var(--r-md);
}

.privacy-boundary strong {
  color: var(--text-secondary);
}

.privacy-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--s2);
}

.privacy-button {
  min-height: 38px;
  padding: 0 16px;
  color: var(--danger-soft);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 600;
  background: var(--danger-wash);
  border: 1px solid rgba(244, 63, 94, 0.38);
  border-radius: var(--r-sm);
  cursor: pointer;
  transition:
    border-color var(--dur),
    box-shadow var(--dur),
    color var(--dur);
}

.privacy-button:hover:not(:disabled) {
  border-color: rgba(244, 63, 94, 0.65);
  box-shadow: var(--glow-danger);
}

.privacy-button.is-primary {
  color: var(--cy-soft);
  background: var(--cy-16);
  border-color: var(--border-strong);
}

.privacy-button.is-neutral {
  color: var(--text-secondary);
  background: var(--bg-sunken);
  border-color: var(--border-soft);
}

.privacy-button.is-primary:hover:not(:disabled),
.privacy-button.is-neutral:hover:not(:disabled) {
  border-color: var(--border-strong);
  box-shadow: var(--glow-xs);
}

.privacy-card.is-request {
  border-color: var(--border-strong);
}

.privacy-requests {
  display: flex;
  flex-direction: column;
  gap: var(--s2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.privacy-request {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--s2) var(--s3);
  padding: var(--s3);
  color: var(--text-secondary);
  font-size: 12px;
  background: var(--bg-sunken);
  border: 1px solid var(--border-hair);
  border-radius: var(--r-md);
}

.privacy-status {
  margin: 0;
  padding: 10px 12px;
  font-size: var(--fs-sm);
  border: 1px solid;
  border-radius: var(--r-md);
}

.privacy-status.is-ok {
  color: var(--success-soft);
  background: var(--success-wash);
  border-color: rgba(52, 211, 153, 0.35);
}

.privacy-status.is-error {
  color: var(--danger-soft);
  background: var(--danger-wash);
  border-color: rgba(244, 63, 94, 0.4);
}

@media (max-width: 640px) {
  .privacy-card__head {
    align-items: center;
  }

  .privacy-boundary {
    grid-template-columns: 1fr;
  }
}
</style>
