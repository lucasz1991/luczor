import { runInNewContext } from 'node:vm'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createRenderer, defineComponent, effectScope, h, nextTick, type Component } from 'vue'
import * as VueRuntime from 'vue'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const memory = vi.hoisted(() => ({
  inspectLocal: vi.fn(),
  recall: vi.fn(),
  maintenanceSnapshot: vi.fn(),
  acceptCandidate: vi.fn(),
  rejectCandidate: vi.fn(),
  forgetRecord: vi.fn(),
  retireRecord: vi.fn(),
  restoreRecord: vi.fn(),
  demoteRecord: vi.fn(),
  correctRecord: vi.fn(),
}))
const confirmation = vi.hoisted(() => vi.fn())
const toasts = vi.hoisted(() => vi.fn())
vi.mock('@/services/memory/luczorMemory', () => ({ luczorMemory: memory }))
vi.mock('@/services/confirmation', () => ({ requestConfirmation: confirmation }))
vi.mock('@/services/toast', () => ({ pushToast: toasts }))

import contextInspectorSource from '@/components/ContextInspector.vue?raw'
import candidateCardSource from '@/components/memory/MemoryCandidateCard.vue?raw'
import candidateInboxSource from '@/components/memory/MemoryCandidateInbox.vue?raw'
import fragmentActionsSource from '@/components/memory/MemoryFragmentActions.vue?raw'
import recordActionsSource from '@/features/memory/MemoryRecordActions.vue?raw'
import * as aiTypes from '@/components/ai/types'
import * as candidateInboxModule from '@/features/memory/candidateInbox'
import { createMemoryCandidateInbox, type CandidateInboxService } from '@/features/memory/candidateInbox'
import * as contextInspectorModule from '@/services/contextInspector'
import {
  fragmentTitle,
  fragmentTrustLabel,
  isCandidateMemoryFragment,
  memoryFragmentRecordId,
  stalenessLabel,
  taskTypeLabel,
  type ContextSnapshot,
} from '@/services/contextInspector'
import * as memoryUndoModule from '@/services/memory/memoryUndo'
import {
  MEMORY_UNDO_MS,
  memoryUndoState,
  resetMemoryUndoForTests,
  undoMemoryAction,
} from '@/services/memory/memoryUndo'
import * as promptAssembler from '@/services/prompt/promptContextAssembler'
import type { PromptFragment } from '@/services/prompt/promptContextAssembler'

/**
 * Vitest compiles SFCs for the server renderer; interaction needs client render functions, so the
 * components are compiled here with their imports wired to test doubles (the repository's pattern).
 */
function compileComponent(source: string, filename: string, modules: Map<string, unknown>): Component {
  const descriptor = parse(source, { filename }).descriptor
  const compiled = compileScript(descriptor, { id: filename, inlineTemplate: true, templateOptions: { ssr: false } })
  const compiledModule: { exports: Record<string, unknown> } = { exports: {} }
  runInNewContext(
    ts.transpileModule(compiled.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    {
      exports: compiledModule.exports,
      module: compiledModule,
      require: (id: string) => {
        if (id === 'vue') return VueRuntime
        if (modules.has(id)) return modules.get(id)
        throw new Error(`Unexpected import ${id}`)
      },
    }
  )
  return compiledModule.exports.default as Component
}

const memoryExplorerData = {
  forget: (id: string) => memory.forgetRecord(id),
  retire: (id: string) => memory.retireRecord(id),
  restore: (id: string) => memory.restoreRecord(id),
  demote: (id: string) => memory.demoteRecord(id),
  correct: (id: string, content: string) => memory.correctRecord(id, content),
  accept: (id: string) => memory.acceptCandidate(id),
}
const iconStub = { default: defineComponent({ render: () => h('svg', { 'aria-hidden': 'true' }) }) }
const MemoryFragmentActions = compileComponent(
  fragmentActionsSource,
  'MemoryFragmentActions.vue',
  new Map<string, unknown>([
    ['@/services/memory/luczorMemory', { luczorMemory: memory }],
    ['@/services/memory/memoryUndo', memoryUndoModule],
    ['@/services/toast', { pushToast: toasts }],
    [
      '@/services/chatNavigation',
      { isStandaloneChat: (project?: { kind?: string }) => project?.kind === 'standalone-chat' },
    ],
    [
      '@/state/store',
      {
        state: {
          projects: [
            { id: 'p1', kind: 'project' },
            { id: 'solo', kind: 'standalone-chat' },
          ],
        },
      },
    ],
  ])
)
const ContextInspector = compileComponent(
  contextInspectorSource,
  'ContextInspector.vue',
  new Map<string, unknown>([
    ['./ai/AiIcon.vue', iconStub],
    ['./memory/MemoryFragmentActions.vue', { default: MemoryFragmentActions }],
    ['./ai/types', aiTypes],
    ['@/services/prompt/promptContextAssembler', promptAssembler],
    ['@/services/contextInspector', contextInspectorModule],
    ['@/services/memory/memoryUndo', memoryUndoModule],
  ])
)
const MemoryRecordActions = compileComponent(
  recordActionsSource,
  'MemoryRecordActions.vue',
  new Map<string, unknown>([
    ['@/services/confirmation', { requestConfirmation: confirmation }],
    ['@/services/memory/memoryUndo', memoryUndoModule],
    ['./explorerData', { memoryExplorerData }],
  ])
)
const MemoryCandidateCard = compileComponent(
  candidateCardSource,
  'MemoryCandidateCard.vue',
  new Map<string, unknown>([['@/features/memory/candidateInbox', candidateInboxModule]])
)
const MemoryCandidateInbox = compileComponent(
  candidateInboxSource,
  'MemoryCandidateInbox.vue',
  new Map<string, unknown>([['./MemoryCandidateCard.vue', { default: MemoryCandidateCard }]])
)

/** Minimal host tree: enough for props, events, v-model and template refs without a DOM. */
class Node {
  children: Node[] = []
  parent: Node | null = null
  props = new Map<string, unknown>()
  listeners = new Map<string, (event: unknown) => void>()
  text = ''
  value = ''
  constructor(readonly tag: string) {}
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, listener)
  }
  removeEventListener(type: string) {
    this.listeners.delete(type)
  }
  focus() {}
}
function insert(node: Node, parent: Node, anchor: Node | null = null) {
  if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
  const index = anchor ? parent.children.indexOf(anchor) : -1
  if (index < 0) parent.children.push(node)
  else parent.children.splice(index, 0, node)
  node.parent = parent
}
const renderer = createRenderer<Node, Node>({
  createElement: tag => new Node(tag),
  createText: text => Object.assign(new Node('#text'), { text }),
  createComment: () => new Node('#comment'),
  insert,
  remove(node) {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
  },
  setText(node, text) {
    node.text = text
  },
  setElementText(node, text) {
    node.text = text
    node.children = []
  },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  patchProp: (node, key, _previous, value) => {
    node.props.set(key, value)
  },
  setScopeId() {},
})
const textOf = (node: Node): string => (node.tag === '#comment' ? '' : node.text + node.children.map(textOf).join(''))
const allNodes = (node: Node): Node[] => [node, ...node.children.flatMap(allNodes)]
const disposals: Array<() => void> = []

function mount(component: Component, props: Record<string, unknown>) {
  const root = new Node('root')
  const app = renderer.createApp({ render: () => h(component, props) })
  app.mount(root)
  disposals.push(() => app.unmount())
  const buttons = () => allNodes(root).filter(node => node.tag === 'button')
  const button = (label: string) => buttons().find(node => textOf(node).trim() === label)
  const click = async (label: string) => {
    const target = button(label)
    if (!target) throw new Error(`Missing button ${label}`)
    await (target.props.get('onClick') as (() => unknown) | undefined)?.()
    await nextTick()
  }
  const type = async (value: string) => {
    const field = allNodes(root).find(node => node.tag === 'textarea')!
    field.value = value
    field.listeners.get('input')?.({ target: field })
    await nextTick()
  }
  const submit = async () => {
    const form = allNodes(root).find(node => node.tag === 'form')!
    await (form.props.get('onSubmit') as (event: unknown) => unknown)({ preventDefault() {} })
    await nextTick()
  }
  return { root, text: () => textOf(root), buttons, button, click, type, submit }
}

const flush = async () => {
  for (let round = 0; round < 5; round++) await Promise.resolve()
  await nextTick()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  // v-model reads the focused element when a field and its model disagree.
  vi.stubGlobal('document', { activeElement: null })
  resetMemoryUndoForTests()
  confirmation.mockResolvedValue({ approved: true })
})
afterEach(() => {
  disposals.splice(0).forEach(dispose => dispose())
  resetMemoryUndoForTests()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('context inspector labels', () => {
  const memoryFragment = (patch: Partial<PromptFragment> = {}): PromptFragment => ({
    id: 'memory-project-m1',
    source: 'memory',
    trust: 'untrusted_data',
    scope: 'project',
    egress: 'local_only',
    content: 'Synthetische Erinnerung',
    provenance: { recordId: 'm1', writeIntent: 'confirmed', staleness: 'current' },
    ...patch,
  })

  it('shows German labels for raw values and confirmed records', () => {
    expect(stalenessLabel('current')).toBe('aktuell')
    expect(stalenessLabel('aging')).toBe('älter')
    expect(stalenessLabel('stale')).toBe('veraltet')
    expect(stalenessLabel('unknown')).toBe('Alter unbekannt')
    expect(stalenessLabel('custom')).toBe('custom')
    expect(taskTypeLabel('coding.fix_bug')).toBe('Code · Fehler beheben')
    expect(taskTypeLabel('server.custom')).toBe('server.custom')
    expect(fragmentTrustLabel(memoryFragment())).toBe('bestätigt')
    expect(fragmentTrustLabel(memoryFragment({ provenance: { recordId: 'm1', writeIntent: 'explicit' } }))).toBe(
      'bestätigt'
    )
    expect(fragmentTrustLabel(memoryFragment({ provenance: { recordId: 'm1', writeIntent: 'automatic' } }))).toBe(
      'Daten'
    )
    expect(fragmentTrustLabel(memoryFragment({ source: 'repository' }))).toBe('Daten')
  })

  it('finds the record behind memory fragments and tells suggestions apart', () => {
    expect(memoryFragmentRecordId(memoryFragment())).toBe('m1')
    expect(memoryFragmentRecordId(memoryFragment({ provenance: undefined }))).toBeUndefined()
    expect(memoryFragmentRecordId(memoryFragment({ source: 'repository' }))).toBeUndefined()
    const hint = memoryFragment({
      id: 'session-memory-candidate:c1',
      source: 'history',
      provenance: { recordId: 'c1', writeIntent: 'automatic', type: 'unconfirmed_chat_excerpt' },
    })
    expect(memoryFragmentRecordId(hint)).toBe('c1')
    expect(isCandidateMemoryFragment(hint)).toBe(true)
    expect(fragmentTitle(hint)).toBe('Unbestätigter Hinweis aus einem anderen Chat')
    expect(isCandidateMemoryFragment(memoryFragment())).toBe(false)
    expect(isCandidateMemoryFragment(memoryFragment({ provenance: { recordId: 'm1', writeIntent: 'inferred' } }))).toBe(
      true
    )
  })

  it('renders memory actions, German labels and hides the text of a forgotten memory', async () => {
    const fragments: PromptFragment[] = [
      {
        id: 'memory-project-m1',
        source: 'memory',
        trust: 'untrusted_data',
        scope: 'project',
        egress: 'local_only',
        content: 'Bestätigte synthetische Regel',
        priority: 80,
        provenance: { recordId: 'm1', writeIntent: 'confirmed', staleness: 'aging', confidence: 0.9 },
      },
      {
        id: 'session-memory-candidate:c1',
        source: 'history',
        trust: 'untrusted_data',
        scope: 'project',
        egress: 'local_only',
        content: 'Unbestätigter synthetischer Hinweis',
        priority: 90,
        provenance: { recordId: 'c1', writeIntent: 'automatic' },
      },
    ]
    const pkg = {
      target: 'local_llama_cpp' as const,
      scopeKey: { principalId: 'p', serverInstance: 's', projectId: 'p1', sessionId: 'chat', taskType: 'chat' },
      text: 'Bestätigte synthetische Regel',
      selected: fragments.map(fragment => ({ id: fragment.id, contentHash: 'h' })),
      omitted: [],
      charCount: 30,
      budget: { maxChars: 8000, maxFragments: 16, maxFragmentChars: 1800 },
    }
    const snapshot = {
      kind: 'run',
      at: 1,
      projectId: 'p1',
      conversationId: 'chat',
      taskType: 'chat.general',
      prompt: 'Frage',
      fragments,
      local: pkg,
      external: pkg,
      retrieval: { memoryDiagnostics: { enabled: true, active: 1, conversationExcerpts: 1, contextual: false } },
    } as unknown as ContextSnapshot
    const view = mount(ContextInspector, { snapshot, emptyHint: 'leer' })
    expect(view.text()).toContain('bestätigt')
    expect(view.text()).toContain('älter')
    expect(view.text()).not.toContain('aging')
    expect(view.text()).toContain('unbestätigte Nutzerhinweise aus anderen Chats')
    expect(view.buttons().filter(button => textOf(button).trim() === 'Stimmt nicht – vergessen')).toHaveLength(2)
    expect(view.buttons().filter(button => textOf(button).trim() === 'Übernehmen')).toHaveLength(1)

    // The confirmed memory is forgotten after the undo window; its text disappears from the view.
    await view.click('Stimmt nicht – vergessen')
    expect(memory.forgetRecord).not.toHaveBeenCalled()
    expect(view.text()).toContain('Wird gleich vergessen')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(memory.forgetRecord).toHaveBeenCalledWith('m1')
    expect(view.text()).not.toContain('Bestätigte synthetische Regel')
    expect(view.text()).toContain('Vergessen – der Inhalt wird hier nicht mehr angezeigt.')
    expect(view.text()).toContain('Enthält vergessene Erinnerungen')
  })
})

describe('context view memory actions', () => {
  it('dismisses a wrong suggestion for good once the undo window closed', async () => {
    memory.rejectCandidate.mockResolvedValue(true)
    const view = mount(MemoryFragmentActions, { recordId: 'c1', candidate: true, projectId: 'p1' })
    await view.click('Stimmt nicht – vergessen')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(memory.rejectCandidate).toHaveBeenCalledWith('c1')
    expect(memory.forgetRecord).not.toHaveBeenCalled()
    expect(view.text()).toContain('Vergessen')
  })

  it('keeps the memory when "Rückgängig" is used', async () => {
    const view = mount(MemoryFragmentActions, { recordId: 'm1', candidate: false, projectId: 'p1' })
    await view.click('Stimmt nicht – vergessen')
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    await flush()
    expect(memory.forgetRecord).not.toHaveBeenCalled()
    expect(view.button('Stimmt nicht – vergessen')).toBeDefined()
  })

  it('accepts a suggestion for the project, or for all chats in a standalone chat', async () => {
    memory.acceptCandidate.mockResolvedValue({ id: 'c1' })
    const project = mount(MemoryFragmentActions, { recordId: 'c1', candidate: true, projectId: 'p1' })
    await project.click('Übernehmen')
    await flush()
    expect(memory.acceptCandidate).toHaveBeenLastCalledWith('c1', {})
    expect(project.text()).toContain('Übernommen')
    expect(project.button('Übernehmen')).toBeUndefined()

    const standalone = mount(MemoryFragmentActions, { recordId: 'c2', candidate: true, projectId: 'solo' })
    await standalone.click('Übernehmen')
    await flush()
    expect(memory.acceptCandidate).toHaveBeenLastCalledWith('c2', { target: 'user' })

    memory.acceptCandidate.mockResolvedValueOnce(null)
    const gone = mount(MemoryFragmentActions, { recordId: 'c3', candidate: true, projectId: 'p1' })
    await gone.click('Übernehmen')
    await flush()
    expect(gone.text()).toContain('Dieser Vorschlag ist nicht mehr offen.')
  })
})

describe('knowledge space memory actions', () => {
  const active = {
    id: 'm1',
    content: 'Synthetische aktive Erinnerung',
    status: 'active',
    synced: false,
    visibility: 'private',
  }

  it('retires with an undo that restores the record', async () => {
    const select = vi.fn()
    memory.retireRecord.mockResolvedValue({ id: 'm1' })
    memory.restoreRecord.mockResolvedValue({ id: 'm1' })
    const view = mount(MemoryRecordActions, { record: active, select })
    await view.click('Nicht mehr gültig')
    await flush()
    expect(memory.retireRecord).toHaveBeenCalledWith('m1')
    expect(memoryUndoState.items).toEqual([expect.objectContaining({ kind: 'undo', recordIds: ['m1'] })])
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(memory.restoreRecord).toHaveBeenCalledWith('m1')
  })

  it('corrects the text, selects the new version and undoes by restoring the original', async () => {
    const select = vi.fn()
    memory.correctRecord.mockResolvedValue({ id: 'm2', provenance: { replaces: 'm1' } })
    memory.restoreRecord.mockResolvedValue({ id: 'm1' })
    const view = mount(MemoryRecordActions, { record: active, select })
    await view.click('Text korrigieren')
    await view.type('Korrigierte synthetische Erinnerung')
    await view.submit()
    await flush()
    expect(memory.correctRecord).toHaveBeenCalledWith('m1', 'Korrigierte synthetische Erinnerung')
    expect(select).toHaveBeenLastCalledWith('m2')
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(memory.restoreRecord).toHaveBeenCalledWith('m1')
    expect(memory.forgetRecord).toHaveBeenCalledWith('m2')
    expect(select).toHaveBeenLastCalledWith('m1')
  })

  it('demotes to a suggestion with an undo that accepts it again', async () => {
    memory.demoteRecord.mockResolvedValue({ id: 'm9' })
    memory.acceptCandidate.mockResolvedValue({ id: 'm9' })
    const view = mount(MemoryRecordActions, { record: active, select: vi.fn() })
    await view.click('Zurück zu Vorschlag')
    await flush()
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(memory.acceptCandidate).toHaveBeenCalledWith('m9')
  })

  it('forgets only after confirmation and the undo window, naming the server copy when synced', async () => {
    const view = mount(MemoryRecordActions, { record: { ...active, synced: true }, select: vi.fn() })
    await view.click('Vergessen')
    await flush()
    expect(confirmation).toHaveBeenCalledWith(
      expect.stringContaining('die synchronisierte Kopie auf dem Server'),
      'Luczor – Erinnerung vergessen'
    )
    expect(memory.forgetRecord).not.toHaveBeenCalled()
    expect(view.text()).toContain('Wird gleich vergessen')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(memory.forgetRecord).toHaveBeenCalledWith('m1')

    confirmation.mockResolvedValueOnce({ approved: false })
    const declined = mount(MemoryRecordActions, { record: { ...active, id: 'm3' }, select: vi.fn() })
    await declined.click('Vergessen')
    await flush()
    expect(memoryUndoState.items).toHaveLength(0)
  })

  it('lets a protected record be forgotten without showing or editing its content', async () => {
    const view = mount(MemoryRecordActions, {
      record: { ...active, id: 'secret', content: '[Geschützter Inhalt]' },
      select: vi.fn(),
    })
    expect(view.button('Text korrigieren')).toBeUndefined()
    expect(view.button('Zurück zu Vorschlag')).toBeUndefined()
    await view.click('Vergessen')
    await flush()
    const message = confirmation.mock.calls[0]![0] as string
    expect(message).toContain('Diese geschützte Erinnerung vergessen?')
    expect(message).not.toContain('[Geschützter Inhalt]')
  })

  it('offers "Wieder gültig" for a record the user retired and shows a German error on failure', async () => {
    memory.restoreRecord.mockRejectedValue(new Error('A newer version of this memory is active.'))
    const view = mount(MemoryRecordActions, {
      record: { ...active, status: 'superseded', restorable: true },
      select: vi.fn(),
    })
    expect(view.button('Nicht mehr gültig')).toBeUndefined()
    await view.click('Wieder gültig')
    await flush()
    expect(view.text()).toContain('Eine neuere Fassung dieser Erinnerung ist bereits aktiv.')
  })
})

describe('review inbox panel', () => {
  it('renders true counts, author chips, paging and the standalone accept label', async () => {
    const records = Array.from({ length: 23 }, (_, index) => ({
      id: `c${index}`,
      content: `Synthetischer Vorschlag ${index}`,
      source: index < 5 ? 'user' : 'assistant',
      updatedAt: 1,
      provenance: index === 0 ? { observation_count: 3 } : {},
    }))
    const service = {
      listCandidatePage: vi.fn(async (_project: string, options: { offset?: number; limit?: number } = {}) => ({
        records: records.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 20)),
        total: records.length,
        totals: { user: 5, assistant: 18 },
      })),
    } as unknown as CandidateInboxService
    const scope = effectScope()
    disposals.push(() => scope.stop())
    const inbox = scope.run(() =>
      createMemoryCandidateInbox({ projectId: () => 'solo', standalone: () => true, service })
    )!
    await inbox.refresh()
    const view = mount(MemoryCandidateInbox, { inbox, standalone: true })
    const text = view.text()
    expect(text).toContain('Alle23')
    expect(text).toContain('Von mir5')
    expect(text).toContain('Assistent18')
    expect(text).toContain('3× gesagt')
    expect(text).toContain('in allen deinen Chats und Projekten genutzt werden')
    expect(view.button('Weitere laden3')).toBeDefined()
    expect(view.buttons().filter(button => textOf(button).trim() === 'Übernehmen (für alle Chats)')).toHaveLength(20)
    expect(view.button('Für alle Projekte')).toBeUndefined()
    const dismiss = view.button('Verwerfen')!
    expect(dismiss.props.get('title')).toBe('Wird nicht mehr vorgeschlagen')
  })
})
