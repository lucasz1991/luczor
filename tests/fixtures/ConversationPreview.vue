<script setup lang="ts">
// Isolated browser smoke test. Real Web Audio/VAD and controls, scripted transcripts and replies.
import { onBeforeUnmount, ref } from 'vue'
import { VoiceEngine } from '@/services/voice/voiceEngine'
import { createConversationSession } from '@/services/voice/conversationSession'
import PromptBar from '@/components/ai/PromptBar.vue'
import ConversationBar from '@/components/ai/ConversationBar.vue'
import '@/styles/ai-workspace.css'

const draft = ref('Privater Entwurf')
const setup = ref(false)
const history = ref<string[]>([])
const projectId = 'test'
const activeChat = ref(1)
let inputAudio: AudioContext | undefined
let destination: MediaStreamAudioDestinationNode | undefined
let transcript = ''
let timer: ReturnType<typeof setTimeout> | undefined
const track = ref('aus')
const stopOutput = () => clearTimeout(timer)
Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
  configurable: true,
  value: async () => {
    inputAudio = new AudioContext()
    destination = inputAudio.createMediaStreamDestination()
    const audioTrack = destination.stream.getAudioTracks()[0]!
    const stop = audioTrack.stop.bind(audioTrack)
    audioTrack.stop = () => {
      stop()
      track.value = audioTrack.readyState
      void inputAudio?.close()
    }
    track.value = audioTrack.readyState
    return destination.stream
  },
})
const session = createConversationSession({
  engine: new VoiceEngine(),
  prepare: async () => ({ principalId: 'test', language: 'de' }),
  scope: () => ({ projectId, conversationId: String(activeChat.value) }),
  hasOpenQuestion: () => true,
  transcribe: async () => transcript,
  submit: async turn => {
    history.value.push(turn.text)
    turn.bindAnswer('a-' + history.value.length)
    if (!turn.withVoice) return
    const reply = 'Ich habe verstanden. Wie viele Sitze?'
    session.playback(turn, { phase: 'playing', played: 'Ich habe verstanden.', pending: ' Wie viele Sitze?' })
    timer = setTimeout(() => session.playback(turn, { phase: 'completed', played: reply, pending: '' }), 12000)
  },
  output: { pause: () => {}, resume: () => {}, current: () => null, stop: stopOutput },
  stopRun: () => {},
  report: message => history.value.push(message),
})
const view = session.view
function send(text: string) {
  if (!inputAudio || !destination) return
  transcript = text
  const tone = inputAudio.createOscillator()
  tone.connect(destination)
  tone.start()
  tone.stop(inputAudio.currentTime + 0.32)
}
function end() {
  setup.value = false
  session.stop()
}
function start(voice: boolean) {
  setup.value = false
  void session.start(voice)
}
function changeChat() {
  end()
  activeChat.value++
}
onBeforeUnmount(end)
</script>
<template>
  <div class="ai-workspace" style="display: block; min-height: 100vh; overflow: auto; padding: 16px">
    <main style="width: min(780px, 100%); margin: 12px auto">
      <strong>Gesprächsmodus · Prüfansicht</strong>
      <p>Simulierter Ton und Antworttext · ohne echtes Mikrofon, Modell oder Datenversand</p>
      <p>
        Chat {{ activeChat }} · Tonspur {{ track }} · {{ history.length }} Beiträge ·
        {{ view.interrupted.size }} unterbrochen
      </p>
      <div style="display: flex; flex-wrap: wrap; gap: 4px">
        <button
          v-for="example in ['Ein Kombi.', 'Stopp, höchstens 18.000.', 'Fünf.', 'Gespräch beenden.']"
          :key="example"
          type="button"
          class="ai-button"
          :disabled="!view.active"
          @click="send(example)"
        >
          {{ example }}
        </button>
        <button class="ai-button" @click="changeChat">Chat wechseln</button>
      </div>
      <p>{{ history.join(' · ') }}</p>
      <div class="ai-main-composer">
        <ConversationBar
          v-if="view.active || setup"
          :view="view"
          @mute="session.toggleMute"
          @end="end"
          @start="start"
          @interrupt="session.interrupt"
        />
        <PromptBar
          v-model="draft"
          :dialog-control="view.active ? undefined : { open: setup, disabled: false }"
          :voice-busy="view.active"
          @dialog-toggle="setup = !setup"
        />
      </div>
    </main>
  </div>
</template>
