<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  appUpdateAvailable,
  createActivityTracker,
  createAppUpdater,
  nativeAppUpdate,
  type AppUpdateView,
} from '@/services/appUpdate'

const props = defineProps<{ busy: boolean }>()
const view = ref<AppUpdateView | null>(null)
const dismissed = ref<string | null>(null)
const showNotes = ref(false)
let updater: ReturnType<typeof createAppUpdater> | undefined
let activity: ReturnType<typeof createActivityTracker> | undefined
const wake = () => void updater?.wake()

onMounted(() => {
  if (!appUpdateAvailable()) return
  activity = createActivityTracker()
  updater = createAppUpdater({
    native: nativeAppUpdate,
    isBusy: () => props.busy,
    isIdle: () => activity?.isIdle() ?? false,
    onChange: next => {
      view.value = next
    },
  })
  window.addEventListener('luczor:app-update-wake', wake)
  void updater.start()
})
onBeforeUnmount(() => {
  window.removeEventListener('luczor:app-update-wake', wake)
  updater?.stop()
  activity?.stop()
})

const version = computed(() => view.value?.info?.version ?? '')
// After a Linux/macOS install the restart notice of InstallStateNotice takes over.
const visible = computed(() => {
  const phase = view.value?.phase
  if (!phase || !['available', 'downloading', 'ready', 'installing', 'failed'].includes(phase)) return false
  if (phase === 'installing' || phase === 'downloading') return true
  return dismissed.value !== `${version.value}:${phase}`
})
const percent = computed(() => {
  const progress = view.value?.progress
  return progress?.total ? Math.min(100, Math.round((progress.received / progress.total) * 100)) : null
})
const megabytes = computed(() => Math.round((view.value?.progress?.received ?? 0) / 1024 / 1024))
const platformHint = computed(() => {
  switch (view.value?.platform) {
    case 'windows':
      return 'Luczor wird dafür beendet und danach neu gestartet. Laufende Aufträge werden vorher gesichert.'
    case 'linux':
      return 'Die Installation fragt einmal nach dem Administratorpasswort.'
    case 'macos':
      return 'Nach der Installation startet Luczor neu.'
    default:
      return ''
  }
})

function later() {
  const current = view.value
  if (!current) return
  dismissed.value = `${version.value}:${current.phase}`
  if (current.phase === 'ready') void updater?.installLater()
}
</script>

<template>
  <aside v-if="view && visible" class="update-notice" role="status" aria-live="polite">
    <template v-if="view.phase === 'failed'">
      <strong>Update auf Luczor {{ version }} fehlgeschlagen</strong>
      <p>{{ view.error }}</p>
      <div class="update-notice__actions">
        <button type="button" class="update-notice__primary" @click="updater?.install()">Erneut versuchen</button>
        <button type="button" @click="later">Schließen</button>
      </div>
    </template>
    <template v-else-if="view.phase === 'downloading'">
      <strong>Luczor {{ version }} wird heruntergeladen …</strong>
      <div
        class="update-notice__bar"
        role="progressbar"
        :aria-valuenow="percent ?? undefined"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <span :style="{ width: `${percent ?? 5}%` }"></span>
      </div>
      <p>{{ percent === null ? `${megabytes} MB` : `${percent} %` }}</p>
    </template>
    <template v-else-if="view.phase === 'installing'">
      <strong>Luczor {{ version }} wird installiert …</strong>
      <p v-if="view.platform === 'linux'">Bitte im Systemdialog mit dem Administratorpasswort bestätigen.</p>
      <p v-else-if="view.platform === 'windows'">Luczor wird beendet, sobald laufende Aufträge gesichert sind.</p>
    </template>
    <template v-else>
      <strong>{{ view.phase === 'ready' ? 'Update bereit' : 'Neue Version verfügbar' }}: Luczor {{ version }}</strong>
      <p>Installiert ist {{ view.currentVersion }}. {{ platformHint }}</p>
      <p v-if="view.phase === 'ready' && view.installOnExit">
        Das Update wird spätestens beim nächsten Beenden über das Tray-Menü installiert.
      </p>
      <template v-if="view.info?.notes">
        <button type="button" class="update-notice__link" :aria-expanded="showNotes" @click="showNotes = !showNotes">
          {{ showNotes ? 'Änderungen ausblenden' : 'Änderungen anzeigen' }}
        </button>
        <p v-if="showNotes" class="update-notice__notes">{{ view.info.notes }}</p>
      </template>
      <p v-if="props.busy && view.platform === 'windows'" class="update-notice__warning">
        Es läuft noch ein Auftrag. Die Installation beendet ihn wie „Beenden“ im Tray-Menü.
      </p>
      <div class="update-notice__actions">
        <button type="button" class="update-notice__primary" @click="updater?.install()">
          {{ view.platform === 'windows' ? 'Installieren und neu starten' : 'Jetzt installieren' }}
        </button>
        <button type="button" @click="later">Später</button>
      </div>
    </template>
  </aside>
</template>

<style scoped>
.update-notice {
  position: fixed;
  top: 1rem;
  left: 50%;
  z-index: 10000;
  width: min(27rem, calc(100vw - 2rem));
  padding: 1rem;
  transform: translateX(-50%);
  border: 1px solid var(--border, #3b424c);
  border-radius: 12px;
  background: var(--panel, #1d2026);
  color: var(--text, #e9edf3);
  box-shadow: 0 10px 32px #0004;
  font-size: 0.82rem;
  line-height: 1.5;
}
.update-notice p {
  margin: 0.4rem 0 0;
  color: var(--muted, #aeb7c5);
}
.update-notice .update-notice__warning {
  color: var(--ai-orange, #e5a35a);
}
.update-notice .update-notice__notes {
  max-height: 10rem;
  overflow: auto;
  white-space: pre-wrap;
}
.update-notice__bar {
  height: 0.4rem;
  margin-top: 0.6rem;
  overflow: hidden;
  border-radius: 999px;
  background: #ffffff14;
}
.update-notice__bar span {
  display: block;
  height: 100%;
  background: #70c9dc;
  transition: width 0.3s ease;
}
.update-notice__actions {
  display: flex;
  gap: 0.5rem;
  margin-top: 0.8rem;
}
.update-notice button {
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--border, #3b424c);
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.update-notice .update-notice__primary {
  border-color: #70c9dc;
  background: #70c9dc22;
}
.update-notice .update-notice__link {
  margin-top: 0.4rem;
  padding: 0;
  border: 0;
  color: #70c9dc;
}
.update-notice button:focus-visible {
  outline: 2px solid #70c9dc;
  outline-offset: 3px;
}
@media (prefers-reduced-motion: reduce) {
  .update-notice__bar span {
    transition: none;
  }
}
</style>
