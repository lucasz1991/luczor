<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import AiIcon from '@/components/ai/AiIcon.vue'
import {
  closeMemoryUndo,
  holdMemoryUndo,
  listenForMemoryUndoEvents,
  memoryUndoState,
  releaseMemoryUndo,
  undoMemoryAction,
  type MemoryUndoEntry,
} from '@/services/memory/memoryUndo'

/** Mounted once by the app shell, so a deferred erasure outlives the view it was started from. */
let stopListening: (() => void) | undefined
onMounted(() => {
  stopListening = listenForMemoryUndoEvents()
})
onBeforeUnmount(() => stopListening?.())

const BUSY_LABELS = new Map<MemoryUndoEntry['kind'], string>([
  ['undo', 'Wird rückgängig gemacht …'],
  ['forget', 'Wird vergessen …'],
  ['defer', 'Wird geändert …'],
])

/** Moving between the message's own buttons keeps the countdown held. */
function focusLeft(id: number, event: FocusEvent) {
  // Focus events target elements: the message itself and whatever receives focus next.
  const item = event.currentTarget as Node | null
  const next = event.relatedTarget as Node | null
  if (item && next && item.contains(next)) return
  releaseMemoryUndo(id, 'focus')
}
</script>

<template>
  <div
    class="memory-undo"
    :role="memoryUndoState.items.length ? 'region' : undefined"
    :aria-label="memoryUndoState.items.length ? 'Erinnerungen: Rückgängig' : undefined"
  >
    <!-- Hovering or focusing a message holds its countdown, so "Rückgängig" can be read and reached. -->
    <TransitionGroup name="memory-undo" tag="div" class="memory-undo__stack">
      <div
        v-for="item in memoryUndoState.items"
        :key="item.id"
        class="memory-undo__item"
        :data-kind="item.kind"
        role="status"
        aria-live="polite"
        @mouseenter="holdMemoryUndo(item.id, 'hover')"
        @mouseleave="releaseMemoryUndo(item.id, 'hover')"
        @focusin="holdMemoryUndo(item.id, 'focus')"
        @focusout="focusLeft(item.id, $event)"
      >
        <p class="memory-undo__message">{{ item.message }}</p>
        <button
          type="button"
          class="memory-undo__action"
          :disabled="item.busy"
          :aria-busy="item.busy"
          @click="undoMemoryAction(item.id)"
        >
          {{ item.busy ? BUSY_LABELS.get(item.kind) : 'Rückgängig' }}
        </button>
        <button
          v-if="item.kind === 'undo'"
          type="button"
          class="memory-undo__close"
          aria-label="Meldung schließen"
          :disabled="item.busy"
          @click="closeMemoryUndo(item.id)"
        >
          <AiIcon name="close" :size="11" />
        </button>
        <p v-if="item.error" class="memory-undo__error" role="alert">{{ item.error }}</p>
        <span
          v-else-if="!item.busy"
          class="memory-undo__bar"
          :class="{ 'is-paused': item.paused }"
          :style="{ animationDuration: `${item.duration}ms` }"
        />
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.memory-undo {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2001;
  pointer-events: none;
  display: flex;
  justify-content: flex-end;
}
.memory-undo__stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(380px, calc(100vw - 32px));
}
.memory-undo__item {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 12px;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--ai-line-strong, rgba(255, 255, 255, 0.12));
  background: var(--ai-surface, #16161c);
  box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  color: var(--ai-ink, #edece6);
  font: 12.5px/1.5 var(--ai-font, inherit);
  pointer-events: auto;
}
.memory-undo__message {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.memory-undo__action {
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--ai-accent, #a78bfa);
  border-radius: 8px;
  background: transparent;
  color: var(--ai-accent, #a78bfa);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}
.memory-undo__action:hover:not(:disabled) {
  background: color-mix(in srgb, var(--ai-accent, #a78bfa) 14%, transparent);
}
.memory-undo__action:disabled {
  cursor: progress;
  opacity: 0.6;
}
.memory-undo__close {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ai-muted, #9a9a9a);
  cursor: pointer;
}
.memory-undo__close:hover:not(:disabled) {
  color: var(--ai-ink, #edece6);
  background: var(--ai-hover, rgba(255, 255, 255, 0.06));
}
.memory-undo__action:focus-visible,
.memory-undo__close:focus-visible {
  outline: 2px solid var(--ai-accent, #a78bfa);
  outline-offset: 2px;
}
.memory-undo__error {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--ai-red, #e06c75);
  overflow-wrap: anywhere;
}
.memory-undo__bar {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 2px;
  width: 100%;
  background: var(--ai-accent, #a78bfa);
  transform-origin: left;
  animation: memory-undo-shrink linear forwards;
}
.memory-undo__bar.is-paused {
  animation-play-state: paused;
}
.memory-undo__item[data-kind='forget'] .memory-undo__bar,
.memory-undo__item[data-kind='defer'] .memory-undo__bar {
  background: var(--ai-orange, #e6a23c);
}
@keyframes memory-undo-shrink {
  from {
    transform: scaleX(1);
  }
  to {
    transform: scaleX(0);
  }
}
.memory-undo-move,
.memory-undo-enter-active,
.memory-undo-leave-active {
  transition:
    transform 260ms var(--ease, cubic-bezier(0.32, 0.72, 0, 1)),
    opacity 220ms ease;
}
.memory-undo-enter-from,
.memory-undo-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
@media (prefers-reduced-motion: reduce) {
  .memory-undo__bar {
    animation: none;
  }
  .memory-undo-move,
  .memory-undo-enter-active,
  .memory-undo-leave-active {
    transition: none;
  }
}
</style>
