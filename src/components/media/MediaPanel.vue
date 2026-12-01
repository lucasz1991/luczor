<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch, watchEffect } from 'vue'
import AiIcon from '@/components/ai/AiIcon.vue'
import { cameraPreviewStatus, type CameraPreview } from '@/services/media/cameraPreview'
import DeviceCapture from './DeviceCapture.vue'
import { createLocalMediaFiles } from './mediaFiles'

const props = withDefaults(
  defineProps<{
    active?: boolean
    disabled?: boolean
    workspace?: ReturnType<typeof createLocalMediaFiles>
    allowChatImage?: boolean
  }>(),
  { active: true, disabled: false, workspace: undefined, allowChatImage: false }
)
const { files, selected, current, open, close, dispose, chatImage, imageForChat } =
  props.workspace ?? createLocalMediaFiles()
const selectableImage = computed(() => (current.value ? imageForChat(current.value.id) : undefined))
const deviceCapture = ref<InstanceType<typeof DeviceCapture> | null>(null)
const prefix = useId()
const picker = ref<HTMLInputElement | null>(null)
const player = ref<HTMLMediaElement | null>(null)
const tablist = ref<HTMLElement | null>(null)
const notice = ref('')
const playbackError = ref('')
const labels = { video: 'Video', audio: 'Audio', image: 'Bild' }
const tabs = computed(() => [
  { id: 'live', title: 'Kamera & Mikrofon' },
  ...files.value.map(item => ({ id: item.id, title: item.name })),
])
const panelId = computed(() => prefix + '-panel-' + selected.value)

watchEffect(onCleanup => {
  const workspace = props.workspace
  if (!workspace || !props.active) return
  const liveCapture = () => (props.active && selected.value === 'live' && !props.disabled ? deviceCapture.value : null)
  const camera: CameraPreview = {
    status: () => liveCapture()?.status() ?? cameraPreviewStatus(props.active && props.disabled ? 'blocked' : 'closed'),
    capture: async () => {
      const input = liveCapture()
      if (!input) return
      const frame = await input.capture()
      if (liveCapture() === input) return frame
    },
  }
  workspace.camera.value = camera
  onCleanup(() => {
    if (workspace.camera.value === camera) workspace.camera.value = null
  })
})

function picked(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  const { added, rejected } = open(Array.from(input.files ?? []))
  input.value = ''
  notice.value = rejected.length ? 'Keine Medienvorschau für ' + rejected.join(', ') : ''
  if (added.length) void focusSelected()
}

function captureReady(file: File) {
  const { added } = open([file], true)
  notice.value = added.length
    ? file.name + ' ist im eigenen Tab verfügbar.'
    : file.name + ' konnte nicht als Medientab geöffnet werden.'
}

async function focusSelected() {
  await nextTick()
  tablist.value?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
}

function removeSelected() {
  close(selected.value)
  notice.value = ''
  void focusSelected()
}

function navigate(event: KeyboardEvent, index: number) {
  const count = tabs.value.length
  switch (event.key) {
    case 'ArrowLeft':
      index = (index + count - 1) % count
      break
    case 'ArrowRight':
      index = (index + 1) % count
      break
    case 'Home':
      index = 0
      break
    case 'End':
      index = count - 1
      break
    case 'Delete':
      if (selected.value === 'live') return
      event.preventDefault()
      removeSelected()
      return
    default:
      return
  }
  event.preventDefault()
  selected.value = tabs.value.at(index)!.id
  void focusSelected()
}

function failed(event: Event) {
  const target = event.currentTarget as HTMLElement
  if (target.dataset.mediaId !== selected.value) return
  playbackError.value =
    current.value?.kind === 'image'
      ? 'Das Bild konnte nicht geladen werden. Prüfe die Datei und ihr Bildformat.'
      : 'Die Datei konnte nicht abgespielt werden. Prüfe die Datei und die auf diesem Gerät verfügbaren Codecs.'
}

watch(
  [selected, () => props.active],
  () => {
    player.value?.pause()
    playbackError.value = ''
  },
  { flush: 'sync' }
)

onBeforeUnmount(() => {
  player.value?.pause()
  if (!props.workspace) dispose()
})
</script>

<template>
  <section class="media-workspace" aria-label="Medien">
    <div class="media-workspace__bar">
      <div ref="tablist" class="media-workspace__tabs" role="tablist" aria-label="Geöffnete Medien">
        <button
          v-for="(tab, index) in tabs"
          :id="prefix + '-tab-' + tab.id"
          :key="tab.id"
          class="media-workspace__tab"
          type="button"
          role="tab"
          :title="tab.title"
          :aria-selected="selected === tab.id"
          :aria-controls="selected === tab.id ? panelId : undefined"
          :tabindex="selected === tab.id ? 0 : -1"
          @click="selected = tab.id"
          @keydown="navigate($event, index)"
        >
          {{ tab.title }}
        </button>
      </div>
      <button class="media-workspace__open" type="button" @click="picker?.click()">
        <AiIcon name="folder" :size="14" /> Dateien öffnen
      </button>
      <input
        ref="picker"
        type="file"
        hidden
        multiple
        accept="image/*,audio/*,video/*,.mkv,.heic,.opus,.oga,.weba"
        @change="picked"
      />
    </div>
    <p class="media-workspace__notice" role="status">{{ notice }}</p>
    <section
      :id="panelId"
      class="media-workspace__panel"
      role="tabpanel"
      :aria-labelledby="prefix + '-tab-' + selected"
    >
      <template v-if="active">
        <template v-if="selected === 'live'">
          <p v-if="disabled" class="media-workspace__status">Kamera und Mikrofon sind hier zurzeit gesperrt.</p>
          <DeviceCapture v-else ref="deviceCapture" :on-clip-ready="captureReady" @snapshot="captureReady" />
        </template>
        <template v-else-if="current">
          <header class="media-workspace__details">
            <span>{{ labels[current.kind] }}</span>
            <strong :title="current.name">{{ current.name }}</strong>
            <button
              v-if="allowChatImage && selectableImage"
              type="button"
              :aria-pressed="chatImage === selectableImage"
              :disabled="disabled"
              @click="chatImage = chatImage === selectableImage ? null : (selectableImage ?? null)"
            >
              {{ chatImage === selectableImage ? 'Bildauswahl aufheben' : 'Für Chat auswählen' }}
            </button>
            <a v-if="current.captured" :href="current.url" :download="current.name">Datei speichern</a>
            <button type="button" title="Dateitab schließen" aria-label="Dateitab schließen" @click="removeSelected">
              <AiIcon name="close" :size="15" />
            </button>
          </header>
          <div :key="current.id" class="media-workspace__preview">
            <p v-if="playbackError" class="media-workspace__status" role="alert">{{ playbackError }}</p>
            <img
              v-else-if="current.kind === 'image'"
              :data-media-id="current.id"
              :src="current.url"
              :alt="current.name"
              @error="failed"
            />
            <video
              v-else-if="current.kind === 'video'"
              ref="player"
              :data-media-id="current.id"
              :src="current.url"
              :aria-label="current.name"
              playsinline
              controls
              preload="metadata"
              @error="failed"
            />
            <audio
              v-else
              ref="player"
              :data-media-id="current.id"
              :src="current.url"
              :aria-label="current.name"
              controls
              preload="metadata"
              @error="failed"
            />
          </div>
        </template>
      </template>
    </section>
  </section>
</template>

<style scoped>
.media-workspace {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  color: var(--ai-ink);
  background: var(--ai-page);
  font: 12px/1.45 var(--ai-font);
}
.media-workspace__bar,
.media-workspace__details {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  padding: 4px 12px;
  border-bottom: 1px solid var(--ai-line);
}
.media-workspace__tabs {
  display: flex;
  flex: 1;
  min-width: 0;
  gap: 4px;
  overflow-x: auto;
  scrollbar-width: thin;
}
.media-workspace button,
.media-workspace__details a {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 4px 8px;
  background: transparent;
  color: var(--ai-muted);
  font: inherit;
  cursor: pointer;
}
.media-workspace .media-workspace__tab {
  display: block;
  max-width: 22ch;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.media-workspace button[aria-selected='true'] {
  background: var(--ai-surface);
  color: var(--ai-ink);
  border-color: var(--ai-line);
}
.media-workspace .media-workspace__open,
.media-workspace__details a {
  border-color: var(--ai-line);
  color: var(--ai-ink);
  text-decoration: none;
}
.media-workspace button:hover,
.media-workspace__details a:hover {
  background: var(--ai-hover);
}
.media-workspace :is(button, a):focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: -2px;
}
.media-workspace__notice,
.media-workspace__status {
  margin: 0;
  padding: 6px 12px;
  color: var(--ai-muted);
  overflow-wrap: anywhere;
}
.media-workspace__notice:empty {
  padding: 0;
}
.media-workspace__panel {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
}
.media-workspace__details {
  color: var(--ai-muted);
  font-size: 11px;
}
.media-workspace__details strong {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ai-ink);
}
.media-workspace__preview {
  flex: 1;
  min-height: 60px;
  display: grid;
  place-items: center;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  overflow: hidden;
  background: var(--ai-inset, var(--ai-page));
}
.media-workspace__preview :is(img, video) {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.media-workspace__preview audio {
  width: min(90%, 540px);
}
</style>
