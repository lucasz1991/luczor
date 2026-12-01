<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { isTauri } from '@tauri-apps/api/core'
import type { CameraPreviewStatus, CameraStill } from '@/services/media/cameraPreview'
import { captureSupported, deviceInputOptions, deviceStartLabel, useDeviceInput } from '@/services/media/deviceInput'
import { useDevicePermissions, type DevicePermissionKind } from '@/services/media/devicePermissions'
import { recordDevices, RECORDING_MINUTES, type DeviceRecording } from '@/services/media/deviceRecording'

const props = defineProps<{ disabled?: boolean; onClipReady: (file: File) => void }>()
const emit = defineEmits<{ snapshot: [file: File] }>()
const native = typeof window !== 'undefined' && isTauri()
const supported = captureSupported(
  native,
  import.meta.env.TAURI_ENV_PLATFORM,
  typeof navigator === 'undefined' ? '' : navigator.platform
)
const devices = () => (supported ? navigator.mediaDevices : undefined)
const camera = useDeviceInput('video', devices)
const mic = useDeviceInput('audio', devices)
const permissions = useDevicePermissions(kind => (kind === 'camera' ? camera : mic).stop())
const permissionKinds: DevicePermissionKind[] = ['camera', 'microphone']
const permissionLabels = { camera: 'Kamera', microphone: 'Mikrofon' }
const decisionLabels = {
  prompt: 'Keine Entscheidung gespeichert',
  granted: 'Zugriff erlaubt',
  denied: 'Zugriff gesperrt',
}
const preview = ref<HTMLVideoElement | null>(null)
const frameReady = ref(false)
const meter = ref(0)
const meterUnavailable = ref(false)
const available = shallowRef<MediaDeviceInfo[]>([])
const deviceListError = ref('')
const mediaError = ref('')
const recording = shallowRef<DeviceRecording | null>(null)
const finishing = ref(false)
const cameras = computed(() => deviceInputOptions(available.value, 'videoinput'))
const mics = computed(() => deviceInputOptions(available.value, 'audioinput'))
const recordable = typeof MediaRecorder !== 'undefined'
let listVersion = 0
let alive = true

async function refreshDevices() {
  const version = ++listVersion
  try {
    const result = await devices()?.enumerateDevices?.()
    if (!alive || version !== listVersion) return
    available.value = result ?? []
    deviceListError.value = result ? '' : 'Die Geräteauswahl ist in dieser WebView nicht verfügbar.'
  } catch {
    if (alive && version === listVersion) deviceListError.value = 'Die Geräteliste konnte nicht geladen werden.'
  }
}

async function start(input: typeof camera) {
  if (props.disabled || document.hidden || recording.value || permissions.forgetting.value) return
  mediaError.value = ''
  await input.start()
  if (!alive) return
  if (native) void permissions.refresh()
  if (input.stream.value) await refreshDevices()
}

watch(
  [preview, camera.stream],
  ([video, stream]) => {
    frameReady.value = false
    if (!video) return
    video.srcObject = stream
    if (stream)
      void video.play().catch(() => {
        if (video.srcObject === stream && camera.stream.value === stream)
          camera.error.value = 'Die Livevorschau konnte nicht starten.'
      })
  },
  { flush: 'post' }
)

watch(mic.stream, (stream, _, onCleanup) => {
  meter.value = 0
  meterUnavailable.value = false
  if (!stream) return
  let context: AudioContext | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let analyser: AnalyserNode | undefined
  onCleanup(() => {
    clearInterval(timer)
    source?.disconnect()
    analyser?.disconnect()
    if (context && context.state !== 'closed') void context.close().catch(() => {})
  })
  try {
    context = new AudioContext()
    analyser = context.createAnalyser()
    analyser.fftSize = 512
    source = context.createMediaStreamSource(stream)
    source.connect(analyser)
    const data = new Uint8Array(analyser.fftSize)
    timer = setInterval(() => {
      if (!analyser || !context) return
      meterUnavailable.value = context.state !== 'running'
      analyser.getByteTimeDomainData(data)
      const power = data.reduce((sum, value) => sum + ((value - 128) / 128) ** 2, 0) / data.length
      meter.value = Math.round(Math.min(1, Math.sqrt(power)) * 100)
    }, 125)
    if (context.state === 'suspended') void context.resume().catch(() => {})
  } catch {
    meterUnavailable.value = true
  }
})

function stopAll() {
  finishRecording()
  camera.stop()
  mic.stop()
}
function finishRecording() {
  if (!recording.value) return
  finishing.value = true
  recording.value.finish()
}
watch([camera.stream, mic.stream], ([video, audio], [oldVideo, oldAudio]) => {
  if ((oldVideo && !video) || (oldAudio && !audio)) finishRecording()
})
function startRecording() {
  if (recording.value || props.disabled || document.hidden) return
  mediaError.value = ''
  const tracks = [...(camera.stream.value?.getTracks() ?? []), ...(mic.stream.value?.getTracks() ?? [])]
  // The last recorder chunk can arrive after the live tab has unmounted.
  const deliverClip = props.onClipReady
  try {
    recording.value = recordDevices(
      tracks,
      file => {
        recording.value = null
        finishing.value = false
        deliverClip(file)
      },
      message => {
        recording.value = null
        finishing.value = false
        mediaError.value = message
      }
    )
  } catch (error) {
    mediaError.value = error instanceof Error ? error.message : 'Aufnahme konnte nicht starten.'
  }
}
function currentFrame() {
  const video = preview.value
  const stream = camera.stream.value
  const track = stream?.getVideoTracks().find(track => track.readyState === 'live' && track.enabled && !track.muted)
  if (
    !alive ||
    props.disabled ||
    typeof document === 'undefined' ||
    document.hidden ||
    !frameReady.value ||
    !video ||
    !stream ||
    !track ||
    video.srcObject !== stream ||
    video.readyState < 2 ||
    !video.videoWidth ||
    !video.videoHeight
  )
    return
  return { video, stream, track }
}

function cameraStatus(): CameraPreviewStatus {
  const frame = currentFrame()
  const details = {
    permission: permissions.decisions.value?.camera ?? ('unknown' as const),
    availableInputs: cameras.value.length || null,
  }
  if (!supported || !devices()?.getUserMedia) return { ...details, state: 'unsupported' }
  if (props.disabled) return { ...details, state: 'blocked' }
  if (frame)
    return {
      ...details,
      state: 'live',
      device: frame.track.label.replace(/\p{Cc}/gu, '').slice(0, 100) || undefined,
      frame: { width: frame.video.videoWidth, height: frame.video.videoHeight },
    }
  if (camera.pending.value) return { ...details, state: 'starting' }
  if (camera.error.value) return { ...details, state: 'error', error: camera.error.value }
  return { ...details, state: camera.stream.value ? 'waiting_for_frame' : 'stopped' }
}

const activeCamera = computed(() => cameraStatus().device)

async function snapshot(maxEdge = Infinity, requireFocus = false): Promise<CameraStill | undefined> {
  const frame = currentFrame()
  if (!frame || (requireFocus && !document.hasFocus())) return
  const { video } = frame
  const scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight))
  const width = Math.max(1, Math.round(video.videoWidth * scale))
  const height = Math.max(1, Math.round(video.videoHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('camera_frame_unavailable')
  context.drawImage(video, 0, 0, width, height)
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
  if (currentFrame()?.stream !== frame.stream || (requireFocus && !document.hasFocus())) return
  if (!blob?.size) throw new Error('camera_frame_unavailable')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return { file: new File([blob], `Luczor-Standbild-${stamp}.png`, { type: 'image/png' }), width, height }
}

async function openSnapshot() {
  try {
    const frame = await snapshot()
    if (frame) emit('snapshot', frame.file)
  } catch {
    mediaError.value = 'Das aktuelle Bild konnte nicht übernommen werden.'
  }
}

defineExpose({ status: cameraStatus, capture: () => snapshot(1280, true) })
function visibilityChanged() {
  if (document.hidden) stopAll()
}
watch(
  () => props.disabled,
  value => {
    if (value) stopAll()
  },
  { flush: 'sync' }
)
onMounted(() => {
  void refreshDevices()
  if (native && supported) {
    void permissions.observe()
    window.addEventListener('focus', permissions.refresh)
  }
  devices()?.addEventListener?.('devicechange', refreshDevices)
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('pagehide', stopAll)
})
onBeforeUnmount(() => {
  alive = false
  permissions.dispose()
  window.removeEventListener('focus', permissions.refresh)
  devices()?.removeEventListener?.('devicechange', refreshDevices)
  document.removeEventListener('visibilitychange', visibilityChanged)
  window.removeEventListener('pagehide', stopAll)
  stopAll()
})
</script>

<template>
  <p v-if="!supported" role="status">
    Die Liveaufnahme mit Kamera und Mikrofon ist in dieser macOS-Version von Luczor nicht verfügbar. Mediendateien
    lassen sich im Medien-Tab öffnen.
  </p>
  <section v-else class="capture" aria-label="Kamera und Mikrofon">
    <div class="preview">
      <video
        v-show="camera.stream.value"
        ref="preview"
        muted
        autoplay
        playsinline
        aria-label="Livebild der gewählten Kamera"
        @loadeddata="
          frameReady = !!preview?.videoWidth && !!preview?.videoHeight && preview.srcObject === camera.stream.value
        "
      />
      <span v-if="!camera.stream.value" role="status">{{
        camera.pending.value ? deviceStartLabel('video', permissions.decisions.value?.camera) : 'Kamera aus'
      }}</span>
      <span v-else class="signal" role="status">{{
        camera.muted.value ? 'Kamerasignal pausiert' : frameReady ? 'Live' : 'Warte auf das erste Kamerabild…'
      }}</span>
    </div>
    <div class="controls">
      <div class="row">
        <label
          >Kamera
          <select
            v-model="camera.selected.value"
            :disabled="disabled || !!recording || camera.pending.value"
            @change="camera.stream.value && start(camera)"
          >
            <option value="">Systemstandard</option>
            <option v-for="device in cameras" :key="device.deviceId" :value="device.deviceId">
              {{ device.label }}
            </option>
          </select>
        </label>
        <button v-if="camera.stream.value || camera.pending.value" type="button" @click="camera.stop">
          {{ camera.pending.value ? 'Abbrechen' : 'Kamera stoppen' }}
        </button>
        <button
          v-else
          type="button"
          :disabled="disabled || !!recording || !!permissions.forgetting.value"
          @click="start(camera)"
        >
          Kamera starten
        </button>
      </div>
      <small v-if="activeCamera">Aktive Kamera · {{ activeCamera }}</small>
      <p v-if="camera.error.value" role="status">{{ camera.error.value }}</p>
      <div class="row">
        <label
          >Mikrofon
          <select
            v-model="mic.selected.value"
            :disabled="disabled || !!recording || mic.pending.value"
            @change="mic.stream.value && start(mic)"
          >
            <option value="">Systemstandard</option>
            <option v-for="device in mics" :key="device.deviceId" :value="device.deviceId">
              {{ device.label }}
            </option>
          </select>
        </label>
        <button v-if="mic.stream.value || mic.pending.value" type="button" @click="mic.stop">
          {{ mic.pending.value ? 'Abbrechen' : 'Mikrofon stoppen' }}
        </button>
        <button
          v-else
          type="button"
          :disabled="disabled || !!recording || !!permissions.forgetting.value"
          @click="start(mic)"
        >
          Mikrofon starten
        </button>
      </div>
      <small v-if="mic.pending.value" role="status">{{
        deviceStartLabel('audio', permissions.decisions.value?.microphone)
      }}</small>
      <p v-if="mic.error.value" role="status">{{ mic.error.value }}</p>
      <div v-if="mic.stream.value" class="level">
        <span>{{
          mic.muted.value
            ? 'Mikrofon stumm'
            : meterUnavailable
              ? 'Mikrofon aktiv · Pegel nicht verfügbar'
              : 'Mikrofonpegel'
        }}</span>
        <meter v-if="!meterUnavailable" aria-label="Mikrofonpegel" :value="meter" min="0" max="100" />
      </div>
      <div class="actions">
        <button type="button" @click="refreshDevices">Geräte aktualisieren</button>
        <button
          type="button"
          :disabled="disabled || !frameReady || !camera.stream.value || !!recording"
          @click="openSnapshot"
        >
          Standbild öffnen
        </button>
        <button v-if="recording" type="button" :disabled="finishing" @click="finishRecording">
          {{ finishing ? 'Aufnahme wird geöffnet…' : 'Aufnahme beenden und öffnen' }}
        </button>
        <button
          v-else
          type="button"
          :disabled="
            disabled ||
            !recordable ||
            camera.pending.value ||
            mic.pending.value ||
            (!camera.stream.value && !mic.stream.value)
          "
          @click="startRecording"
        >
          Aufnahme starten
        </button>
      </div>
      <small v-if="recording" role="status"
        >Aufnahme läuft · maximal {{ RECORDING_MINUTES }} Minuten. Beim Verlassen der Liveansicht wird der Clip beendet
        und im Medien-Tab abgelegt.</small
      >
      <small v-else-if="!recordable">Aufnahmen werden von dieser WebView nicht unterstützt.</small>
      <p v-if="deviceListError || mediaError" role="status">{{ mediaError || deviceListError }}</p>
      <details
        v-if="native"
        class="permissions"
        @toggle="($event.currentTarget as HTMLDetailsElement).open && permissions.refresh()"
      >
        <summary>Gerätefreigaben</summary>
        <small
          >Gespeicherte Entscheidungen in diesem Luczor-Profil. Beim Gerätestart kann das Betriebssystem zusätzlich
          nachfragen.</small
        >
        <div v-for="kind in permissionKinds" :key="kind" class="permissions__row">
          <span
            >{{ permissionLabels[kind] }} ·
            {{ permissions.decisions.value ? decisionLabels[permissions.decisions.value[kind]] : 'Unbekannt' }}</span
          >
          <button
            v-if="permissions.decisions.value && permissions.decisions.value[kind] !== 'prompt'"
            type="button"
            :aria-label="permissionLabels[kind] + '-Freigabe zurücksetzen'"
            :disabled="!!permissions.forgetting.value"
            @click="permissions.forget(kind)"
          >
            Zurücksetzen
          </button>
        </div>
        <p v-if="permissions.error.value" role="status">{{ permissions.error.value }}</p>
      </details>
    </div>
  </section>
</template>

<style scoped>
.capture {
  display: grid;
  grid-template-columns: minmax(140px, 1.3fr) minmax(200px, 1fr);
  gap: 14px;
  padding: 12px;
  box-sizing: border-box;
  height: 100%;
  min-height: 0;
  overflow: auto;
  align-content: start;
  color: var(--ai-ink);
  font: 12px/1.45 var(--ai-font);
}
.preview {
  position: relative;
  aspect-ratio: 16/9;
  display: grid;
  place-items: center;
  align-self: start;
  border: 1px solid var(--ai-line);
  border-radius: 7px;
  background: #131419;
  color: #d9dae1;
  overflow: hidden;
}
.preview video {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
  object-fit: contain;
}
.signal {
  position: absolute;
  top: 8px;
  left: 8px;
  padding: 2px 7px;
  background: #121419;
  color: #fff;
  border-radius: 4px;
}
.controls,
.controls label {
  display: grid;
  gap: 5px;
  min-width: 0;
}
.controls {
  align-content: start;
  gap: 10px;
}
.row {
  display: flex;
  align-items: end;
  gap: 6px;
}
.row label {
  flex: 1;
}
.actions,
.level {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
select,
button {
  min-width: 0;
  border: 1px solid var(--ai-line);
  border-radius: 5px;
  padding: 5px 8px;
  background: var(--ai-surface);
  color: var(--ai-ink);
  font: inherit;
}
.capture button {
  cursor: pointer;
}
.capture button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.capture button:focus-visible,
.capture select:focus-visible {
  outline: 2px solid var(--ai-accent);
}
.capture p {
  margin: 0;
  color: var(--ai-red, #ef9a9a);
}
.capture small,
.level {
  color: var(--ai-muted);
}
.permissions summary {
  cursor: pointer;
  width: fit-content;
}
.permissions small {
  display: block;
  margin: 5px 0;
}
.permissions__row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 4px;
}
@media (max-width: 720px) {
  .capture {
    grid-template-columns: 1fr;
  }
}
</style>
