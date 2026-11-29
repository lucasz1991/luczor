import { runInNewContext } from 'node:vm'
import { compileScript, parse } from '@vue/compiler-sfc'
import {
  createRenderer,
  defineComponent,
  effectScope,
  h,
  nextTick,
  type Component,
  type FunctionalComponent,
} from 'vue'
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
  restoreRecordDetailed: vi.fn(),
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
import undoToastSource from '@/components/memory/MemoryUndoToast.vue?raw'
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
  deferMemoryForget,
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
        if (modules.has(id)) return modules.get(id)
        if (id === 'vue') return VueRuntime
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
  restoreDetailed: (id: string) => memory.restoreRecordDetailed(id),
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
// Transitions need a DOM; the stack renders its children directly here.
const passThrough: FunctionalComponent = (_props, { slots }) => h('div', slots.default?.())
const MemoryUndoToast = compileComponent(
  undoToastSource,
  'MemoryUndoToast.vue',
  new Map<string, unknown>([
    ['vue', { ...VueRuntime, TransitionGroup: passThrough }],
    ['@/components/ai/AiIcon.vue', iconStub],
    ['@/services/memory/memoryUndo', memoryUndoModule],
  ])
)

/** Which host node received focus last (template refs call `focus()`). */
const focusState: { node: Node | null } = { node: null }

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
  focus() {
    // A template ref holds host nodes of this plain class as reactive proxies.
    focusState.node = VueRuntime.toRaw(this)
  }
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
  focusState.node = null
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
    // The user's own stated candidate: recall serves it as an automatic capture.
    expect(
      isCandidateMemoryFragment(memoryFragment({ provenance: { recordId: 'm1', writeIntent: 'automatic' } }))
    ).toBe(true)
    // An idle consolidation or a pulled server memory keeps 'inferred' but is active: no "Übernehmen".
    expect(isCandidateMemoryFragment(memoryFragment({ provenance: { recordId: 'm1', writeIntent: 'inferred' } }))).toBe(
      false
    )
    // A producer that passes the record's status decides it exactly.
    const withStatus = (status: string, writeIntent: string) =>
      memoryFragment({ provenance: { recordId: 'm1', writeIntent, status } as PromptFragment['provenance'] })
    expect(isCandidateMemoryFragment(withStatus('active', 'automatic'))).toBe(false)
    expect(isCandidateMemoryFragment(withStatus('candidate', 'inferred'))).toBe(true)
  })

  it('offers "Übernehmen" in the context view only for suggestions, not for active inferred memories', () => {
    const fragment = (id: string, writeIntent: string): PromptFragment => ({
      id: `memory-project-${id}`,
      source: 'memory',
      trust: 'untrusted_data',
      scope: 'project',
      egress: 'local_only',
      content: `Synthetische Erinnerung ${id}`,
      provenance: { recordId: id, writeIntent },
    })
    const fragments = [fragment('active-inferred', 'inferred'), fragment('stated', 'automatic')]
    const pkg = {
      target: 'local_llama_cpp' as const,
      scopeKey: { principalId: 'p', serverInstance: 's', projectId: 'p1', sessionId: 'chat', taskType: 'chat' },
      text: '',
      selected: fragments.map(item => ({ id: item.id, contentHash: 'h' })),
      omitted: [],
      charCount: 0,
      budget: { maxChars: 8000, maxFragments: 16, maxFragmentChars: 1800 },
    }
    const snapshot = {
      kind: 'preview',
      at: 1,
      projectId: 'p1',
      conversationId: 'chat',
      taskType: 'chat.general',
      prompt: 'Frage',
      fragments,
      local: pkg,
      external: pkg,
    } as unknown as ContextSnapshot
    const view = mount(ContextInspector, { snapshot, emptyHint: 'leer' })
    expect(view.buttons().filter(button => textOf(button).trim() === 'Übernehmen')).toHaveLength(1)
    expect(view.buttons().filter(button => textOf(button).trim() === 'Stimmt nicht – vergessen')).toHaveLength(2)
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

  it('puts "Rückgängig" in place of the pressed button and moves focus to it', async () => {
    const view = mount(MemoryFragmentActions, { recordId: 'm1', candidate: false, projectId: 'p1' })
    await view.click('Stimmt nicht – vergessen')
    await flush()
    const undo = view.button('Rückgängig')
    expect(undo).toBeDefined()
    expect(focusState.node).toBe(undo)
    expect(view.text()).toContain('Wird gleich vergessen.')
    expect(memoryUndoState.items[0]!.message).toContain('beim Beenden von Luczor sofort')
    await view.click('Rückgängig')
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
    expect(toasts).toHaveBeenLastCalledWith('Rückgängig gemacht.', 'success', 3000)

    // The store knew a server identity the inventory did not show: only a device-local copy returns.
    memory.restoreRecord.mockResolvedValue({ id: 'm1-device' })
    const again = mount(MemoryRecordActions, { record: active, select })
    await again.click('Nicht mehr gültig')
    await flush()
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(select).toHaveBeenLastCalledWith('m1-device')
    expect(toasts).toHaveBeenLastCalledWith(
      'Rückgängig gemacht. Die Erinnerung gilt wieder, aber nur noch auf diesem Gerät.',
      'success',
      6000
    )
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
    memory.restoreRecordDetailed.mockRejectedValue(new Error('A newer version of this memory is active.'))
    const view = mount(MemoryRecordActions, {
      record: { ...active, status: 'superseded', restorable: true },
      select: vi.fn(),
    })
    expect(view.button('Nicht mehr gültig')).toBeUndefined()
    await view.click('Wieder gültig')
    await flush()
    expect(view.text()).toContain('Eine neuere Fassung dieser Erinnerung ist bereits aktiv.')
  })

  it('undoes "Wieder gültig" on a corrected original by bringing the correction back', async () => {
    const select = vi.fn()
    memory.restoreRecordDetailed.mockResolvedValue({ record: { id: 'a' }, superseded: ['b'] })
    memory.restoreRecord.mockResolvedValue({ id: 'b' })
    const original = { ...active, id: 'a', status: 'superseded', restorable: true }
    const view = mount(MemoryRecordActions, { record: original, select })
    await view.click('Wieder gültig')
    await flush()
    expect(memory.restoreRecordDetailed).toHaveBeenCalledWith('a')
    expect(select).toHaveBeenLastCalledWith('a')
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    // The correction returns (which steps the original back again); retiring alone would leave none.
    expect(memory.restoreRecord).toHaveBeenCalledWith('b')
    expect(memory.retireRecord).not.toHaveBeenCalled()
    expect(select).toHaveBeenLastCalledWith('b')
    expect(toasts).toHaveBeenCalledWith('Rückgängig gemacht.', 'success', 3000)

    // A plain retirement has nothing that stepped back: the undo retires the record again.
    memory.restoreRecordDetailed.mockResolvedValue({ record: { id: 'c' }, superseded: [] })
    memory.retireRecord.mockResolvedValue({ id: 'c' })
    const plain = mount(MemoryRecordActions, { record: { ...original, id: 'c' }, select })
    await plain.click('Wieder gültig')
    await flush()
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(memory.retireRecord).toHaveBeenCalledWith('c')
  })

  it('says so when an undone version could only return on this device', async () => {
    memory.restoreRecordDetailed.mockResolvedValue({ record: { id: 'a' }, superseded: ['b'] })
    memory.restoreRecord.mockResolvedValue({ id: 'b-device' })
    const view = mount(MemoryRecordActions, {
      record: { ...active, id: 'a', status: 'superseded', restorable: true },
      select: vi.fn(),
    })
    await view.click('Wieder gültig')
    await flush()
    await undoMemoryAction(memoryUndoState.items[0]!.id)
    expect(toasts).toHaveBeenCalledWith(
      'Rückgängig gemacht. Die neuere Fassung gilt wieder, aber nur noch auf diesem Gerät.',
      'success',
      6000
    )
  })

  it('defers retiring a synchronized memory, so "Rückgängig" cancels it before the server copy is erased', async () => {
    const select = vi.fn()
    memory.retireRecord.mockResolvedValue({ id: 'm1' })
    const view = mount(MemoryRecordActions, { record: { ...active, synced: true }, select })
    expect(view.button('Nicht mehr gültig')!.props.get('title')).toContain('die Kopie auf dem Server wird gelöscht')
    await view.click('Nicht mehr gültig')
    await flush()
    expect(memory.retireRecord).not.toHaveBeenCalled()
    expect(memoryUndoState.items).toEqual([expect.objectContaining({ kind: 'defer', recordIds: ['m1'] })])
    expect(memoryUndoState.items[0]!.message).toContain('Die Kopie auf dem Server wird dabei gelöscht.')
    expect(view.text()).toContain('Wird gleich als nicht mehr gültig markiert.')
    expect(focusState.node).toBe(view.button('Rückgängig'))
    await view.click('Rückgängig')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    await flush()
    expect(memory.retireRecord).not.toHaveBeenCalled()
    expect(view.button('Nicht mehr gültig')).toBeDefined()

    // Without "Rückgängig" the change runs once the window closed; there is nothing to restore.
    await view.click('Nicht mehr gültig')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(memory.retireRecord).toHaveBeenCalledWith('m1')
    expect(memory.restoreRecord).not.toHaveBeenCalled()
    expect(toasts).toHaveBeenCalledWith('Erinnerung als nicht mehr gültig markiert.', 'success', 3000)
  })

  it('defers demoting a shared memory and follows the device-local suggestion afterwards', async () => {
    const select = vi.fn()
    memory.demoteRecord.mockResolvedValue({ id: 'm9' })
    const view = mount(MemoryRecordActions, { record: { ...active, visibility: 'syncable' }, select })
    await view.click('Zurück zu Vorschlag')
    await flush()
    expect(memory.demoteRecord).not.toHaveBeenCalled()
    expect(memoryUndoState.items[0]!.message).toContain('eventuell schon übertragene Kopie auf dem Server')
    expect(view.text()).toContain('Wird gleich wieder ein ungeprüfter Vorschlag.')
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(memory.demoteRecord).toHaveBeenCalledWith('m1')
    expect(memory.acceptCandidate).not.toHaveBeenCalled()
    expect(select).toHaveBeenLastCalledWith('m9')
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
    // A hidden separator keeps label and count apart for screen readers ("Alle: 23").
    expect(text).toContain('Alle: 23')
    expect(text).toContain('Von mir: 5')
    expect(text).toContain('Assistent: 18')
    expect(text).toContain('3× gesagt')
    expect(text).toContain('in allen deinen Chats und Projekten genutzt werden')
    expect(view.button('Weitere laden: 3')).toBeDefined()
    expect(view.buttons().filter(button => textOf(button).trim() === 'Übernehmen (für alle Chats)')).toHaveLength(20)
    expect(view.button('Für alle Projekte')).toBeUndefined()
    const dismiss = view.button('Verwerfen')!
    expect(dismiss.props.get('title')).toBe('Wird nicht mehr vorgeschlagen')
  })

  it('leaves a card with an open edit out of "Markierte übernehmen"', async () => {
    const records = Array.from({ length: 3 }, (_, index) => ({
      id: `c${index}`,
      content: `Synthetischer Vorschlag ${index}`,
      source: 'user',
      scope: 'project',
      updatedAt: 1,
      provenance: {},
    }))
    const service = {
      listCandidatePage: vi.fn(async () => ({
        records,
        total: records.length,
        totals: { user: 3, assistant: 0, allProjects: 0 },
      })),
      acceptCandidates: vi.fn(async (ids: readonly string[]) => records.filter(record => ids.includes(record.id))),
    }
    const scope = effectScope()
    disposals.push(() => scope.stop())
    const inbox = scope.run(() =>
      createMemoryCandidateInbox({
        projectId: () => 'p1',
        standalone: () => false,
        service: service as unknown as CandidateInboxService,
      })
    )!
    await inbox.refresh()
    const view = mount(MemoryCandidateInbox, { inbox })
    // The first card's edit opens; its draft lives only in the card.
    await view.click('Bearbeiten')
    expect(inbox.editing.has('c0')).toBe(true)
    const selectAll = allNodes(view.root).find(
      node => node.tag === 'input' && node.props.get('aria-label') !== 'Vorschlag markieren'
    )!
    ;(selectAll.props.get('onChange') as () => void)()
    await nextTick()
    await view.click('Markierte übernehmen')
    await flush()
    expect(service.acceptCandidates).toHaveBeenCalledWith(['c1', 'c2'], { target: 'project' })
    expect(allNodes(view.root).some(node => node.tag === 'textarea')).toBe(true)
  })
})

describe('suggestion cards', () => {
  const suggestion = (patch: Partial<candidateInboxModule.CandidateView> = {}): candidateInboxModule.CandidateView => ({
    id: 'c1',
    content: 'Synthetischer Vorschlag',
    fromUser: true,
    allProjects: false,
    observationCount: 1,
    updatedAt: 1,
    ...patch,
  })

  it('names the suggestion every control acts on', () => {
    const card = mount(MemoryCandidateCard, { candidate: suggestion() })
    const text = allNodes(card.root).find(node => node.tag === 'p' && textOf(node) === 'Synthetischer Vorschlag')!
    const textId = text.props.get('id')
    expect(textId).toEqual(expect.any(String))
    const checkbox = allNodes(card.root).find(node => node.tag === 'input')!
    expect(checkbox.props.get('aria-describedby')).toBe(textId)
    for (const label of ['Verwerfen', 'Bearbeiten', 'Für alle Projekte', 'Übernehmen'])
      expect(card.button(label)!.props.get('aria-describedby')).toBe(textId)
    // Cards of one list never share the reference.
    const cards: FunctionalComponent = () =>
      ['c2', 'c3'].map(id => h(MemoryCandidateCard, { key: id, candidate: suggestion({ id }) }))
    const list = mount(cards, {})
    const references = allNodes(list.root)
      .filter(node => node.tag === 'input')
      .map(node => node.props.get('aria-describedby'))
    expect(new Set(references).size).toBe(2)
  })

  it('marks a suggestion for all projects and offers only the accept that keeps it there', async () => {
    const onAccept = vi.fn()
    const card = mount(MemoryCandidateCard, { candidate: suggestion({ allProjects: true }), onAccept })
    expect(card.text()).toContain('Alle Projekte')
    expect(card.button('Für alle Projekte')).toBeUndefined()
    await card.click('Übernehmen (für alle Projekte)')
    expect(onAccept).toHaveBeenCalledWith('user', undefined)
  })

  it('reports an open edit and locks its checkbox meanwhile', async () => {
    const onEditing = vi.fn()
    const card = mount(MemoryCandidateCard, { candidate: suggestion(), onEditing })
    await card.click('Bearbeiten')
    expect(onEditing).toHaveBeenLastCalledWith(true)
    expect(
      allNodes(card.root)
        .find(node => node.tag === 'input')!
        .props.get('disabled')
    ).toBe(true)
    await card.click('Abbrechen')
    expect(onEditing).toHaveBeenLastCalledWith(false)
  })
})

describe('undo messages', () => {
  it('hold their countdown while hovered or focused and form a labelled region', async () => {
    const forget = vi.fn(async () => undefined)
    deferMemoryForget('Erinnerung wird vergessen.', forget, ['m1'])
    const view = mount(MemoryUndoToast, {})
    expect(view.root.children[0]!.props.get('role')).toBe('region')
    const item = allNodes(view.root).find(node => node.props.get('role') === 'status')!
    const handler = (name: string) => item.props.get(name) as (event?: unknown) => void
    handler('onMouseenter')()
    await nextTick()
    expect(allNodes(view.root).some(node => String(node.props.get('class') ?? '').includes('is-paused'))).toBe(true)
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(forget).not.toHaveBeenCalled()
    handler('onFocusin')()
    handler('onMouseleave')()
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS * 2)
    expect(forget).not.toHaveBeenCalled()
    handler('onFocusout')({ currentTarget: item, relatedTarget: null })
    await vi.advanceTimersByTimeAsync(MEMORY_UNDO_MS)
    await flush()
    expect(forget).toHaveBeenCalledTimes(1)
  })
})
