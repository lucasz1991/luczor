<script setup lang="ts">
import { computed } from 'vue'
import MemoryCandidateCard from './MemoryCandidateCard.vue'
import type { CandidateFilter, MemoryCandidateInbox } from '@/features/memory/candidateInbox'

const props = withDefaults(defineProps<{ inbox: MemoryCandidateInbox; standalone?: boolean }>(), {
  standalone: false,
})
const chips = computed<Array<{ value: CandidateFilter; label: string; count: number }>>(() => [
  { value: 'all', label: 'Alle', count: props.inbox.openCount },
  { value: 'user', label: 'Von mir', count: props.inbox.totals.user },
  { value: 'assistant', label: 'Assistent', count: props.inbox.totals.assistant },
])
const remaining = computed(() => Math.max(0, props.inbox.total - props.inbox.records.length))
const someSelected = computed(() => props.inbox.selected.size > 0 && !props.inbox.allSelected)
const reach = computed(() =>
  props.standalone
    ? 'in allen deinen Chats und Projekten genutzt werden.'
    : 'in allen Chats dieses Projekts genutzt werden, mit „Für alle Projekte“ in allen Projekten.'
)
const allProjectsSelected = computed(() =>
  props.inbox.records.some(record => record.allProjects && props.inbox.selected.has(record.id))
)
const acceptSelectedTitle = computed(() =>
  props.standalone
    ? 'Für alle Chats übernehmen'
    : allProjectsSelected.value
      ? 'Für alle Chats dieses Projekts übernehmen; Vorschläge für alle Projekte gelten in allen Projekten'
      : 'Für alle Chats dieses Projekts übernehmen'
)
</script>

<template>
  <section class="memory-inbox" aria-label="Vorschläge prüfen">
    <p class="memory-inbox__help">
      Vorschläge bleiben auf diesem Gerät, bis du sie prüfst. Übernommenes bleibt ebenfalls auf diesem Gerät und kann
      {{ reach }} Verworfenes wird nicht wieder vorgeschlagen.
      <template v-if="inbox.totals.allProjects">
        {{
          inbox.totals.allProjects === 1
            ? 'Ein Vorschlag gilt für alle Projekte und bleibt nach dem Übernehmen dort.'
            : `${inbox.totals.allProjects} Vorschläge gelten für alle Projekte und bleiben nach dem Übernehmen dort.`
        }}
      </template>
    </p>

    <div class="memory-inbox__filters" role="group" aria-label="Vorschläge filtern">
      <button
        v-for="chip in chips"
        :key="chip.value"
        type="button"
        class="memory-inbox__chip"
        :aria-pressed="inbox.filter === chip.value"
        @click="inbox.setFilter(chip.value)"
      >
        {{ chip.label }}<span class="ai-sr-only">: </span><span class="memory-inbox__count">{{ chip.count }}</span>
      </button>
    </div>

    <div v-if="inbox.records.length" class="memory-inbox__bulk">
      <label class="memory-inbox__select-all">
        <input
          type="checkbox"
          :checked="inbox.allSelected"
          :indeterminate="someSelected"
          :disabled="inbox.bulkBusy"
          @change="inbox.toggleAll()"
        />
        <span>{{ inbox.selected.size ? `${inbox.selected.size} markiert` : 'Alle markieren' }}</span>
      </label>
      <template v-if="inbox.selected.size">
        <button
          type="button"
          class="ai-button"
          :disabled="inbox.bulkBusy"
          title="Werden nicht mehr vorgeschlagen"
          @click="inbox.rejectSelected()"
        >
          Markierte verwerfen
        </button>
        <button
          type="button"
          class="ai-button ai-button--primary"
          :disabled="inbox.bulkBusy"
          :title="acceptSelectedTitle"
          @click="inbox.acceptSelected()"
        >
          Markierte übernehmen
        </button>
      </template>
    </div>

    <p v-if="inbox.bulkError" class="memory-inbox__error" role="alert">{{ inbox.bulkError }}</p>
    <p v-if="inbox.notice" class="memory-inbox__notice" role="status">{{ inbox.notice }}</p>
    <p v-if="inbox.listError" class="memory-inbox__error" role="alert">{{ inbox.listError }}</p>

    <div v-if="inbox.records.length" class="memory-inbox__list">
      <MemoryCandidateCard
        v-for="candidate in inbox.records"
        :key="candidate.id"
        :candidate="candidate"
        :standalone="standalone"
        :busy="inbox.busy.has(candidate.id)"
        :error="inbox.errors.get(candidate.id) ?? ''"
        :selected="inbox.selected.has(candidate.id)"
        @toggle="inbox.toggle(candidate.id)"
        @reject="inbox.reject(candidate.id)"
        @accept="(target, content) => inbox.accept(candidate.id, target, content)"
        @editing="open => inbox.setEditing(candidate.id, open)"
      />
    </div>
    <p v-else-if="inbox.loading" class="memory-inbox__empty" role="status">Vorschläge werden geladen …</p>
    <p v-else-if="!inbox.listError" class="memory-inbox__empty">
      {{ inbox.filter === 'all' ? 'Keine ungeprüften Erinnerungen.' : 'Keine offenen Vorschläge in dieser Auswahl.' }}
    </p>

    <button
      v-if="inbox.hasMore"
      type="button"
      class="ai-button memory-inbox__more"
      :disabled="inbox.loadingMore || inbox.loading"
      @click="inbox.loadMore()"
    >
      {{ inbox.loadingMore ? 'Lädt …' : 'Weitere laden' }}<span class="ai-sr-only">: </span
      ><span class="memory-inbox__count">{{ remaining }}</span>
    </button>
  </section>
</template>

<style scoped>
.memory-inbox {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.memory-inbox p {
  margin: 0;
}
.memory-inbox__help {
  color: var(--text-faint, var(--ai-faint));
  font-size: var(--fs-label, 11px);
  line-height: 1.45;
}
.memory-inbox__filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.memory-inbox__chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 2px 10px;
  border: 1px solid var(--border-hair, var(--ai-line));
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted, var(--ai-muted));
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.memory-inbox__chip[aria-pressed='true'] {
  border-color: var(--ai-accent);
  background: var(--ai-hover);
  color: var(--text-primary, var(--ai-ink));
}
.memory-inbox__chip:focus-visible,
.memory-inbox__select-all input:focus-visible {
  outline: 2px solid var(--ai-accent);
  outline-offset: 2px;
}
.memory-inbox__count {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  color: var(--text-faint, var(--ai-faint));
}
.memory-inbox__more .memory-inbox__count {
  margin-left: 6px;
}
.memory-inbox__bulk {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.memory-inbox__bulk .ai-button,
.memory-inbox__more {
  min-height: 28px;
  padding: 4px 9px;
  font-size: 11.5px;
}
.memory-inbox__bulk .ai-button:disabled,
.memory-inbox__more:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.memory-inbox__select-all {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-right: auto;
  color: var(--text-muted, var(--ai-muted));
  font-size: 11px;
  cursor: pointer;
}
.memory-inbox__select-all input {
  margin: 0;
  accent-color: var(--ai-accent);
}
/* The context column body scrolls; "Weitere laden" grows the list on request. */
.memory-inbox__list {
  display: grid;
  gap: 8px;
}
.memory-inbox__error {
  color: var(--danger-soft, var(--ai-red, #e06c75));
  font-size: var(--fs-label, 11px);
  line-height: 1.45;
}
.memory-inbox__notice {
  color: var(--text-muted, var(--ai-muted));
  font-size: var(--fs-label, 11px);
  line-height: 1.45;
}
.memory-inbox__empty {
  padding: 10px 12px;
  border: 1px dashed var(--border-hair, var(--ai-line));
  border-radius: var(--r-md, 10px);
  color: var(--text-muted, var(--ai-muted));
  font-size: var(--fs-sm, 12px);
}
.memory-inbox__more {
  justify-self: start;
}
</style>
