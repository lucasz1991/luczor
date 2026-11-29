import { runInNewContext } from 'node:vm'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createRenderer, h, nextTick, shallowReactive, shallowRef, type Component } from 'vue'
import * as VueRuntime from 'vue'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import source from '@/features/memory/MemoryDreamPanel.vue?raw'
import * as DreamApi from '@/services/memory/dreamTrace'
import * as FailureApi from '@/services/inference/localFailure'
import * as IdleRecoveryApi from '@/services/inference/idleRecovery'
import type { DreamView } from '@/features/memory/MemoryGraphView.vue'

const status = shallowRef<{ phase: string; reason: string | null }>({ phase: 'waiting', reason: 'activity' })
const idleApi = {
  idleOptimizationEnabled: shallowRef(true),
  idleOptimizationStatus: status,
  idleOptimizationBlocker: vi.fn(() => null),
  requestIdleOptimization: vi.fn(() => true),
  saveIdleOptimizationSetting: vi.fn(async () => undefined),
}
const compiled = compileScript(parse(source, { filename: 'MemoryDreamPanel.vue' }).descriptor, {
  id: 'dream-panel-idle-labels',
  inlineTemplate: true,
  templateOptions: { ssr: false },
})
const compiledModule: { exports: Record<string, unknown> } = { exports: {} }
runInNewContext(
  ts.transpileModule(compiled.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  {
    module: compiledModule,
    exports: compiledModule.exports,
    Date,
    setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
    clearInterval: (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
    require: (id: string) => {
      if (id === 'vue') return VueRuntime
      if (id === '@/services/memory/dreamTrace') return DreamApi
      if (id === '@/services/inference/localFailure') return FailureApi
      if (id === '@/services/inference/idleRecovery') return IdleRecoveryApi
      if (id === '@/services/agents/idleOptimization') return idleApi
      if (id === '@/services/agents/idleMaintenanceWorker')
        return { maintenanceProgress: shallowRef({ queued: 0, blocked: 0, checked: 0, changed: 0 }) }
      if (id === '@/services/memory/luczorMemory') return { luczorMemory: {} }
      if (id === '@/services/accountPrincipal') return { getVerifiedAccountSnapshot: vi.fn() }
      throw new Error(`Unexpected test module: ${id}`)
    },
  }
)
const Panel = compiledModule.exports.default as Component
class Node {
  children: Node[] = []
  parent: Node | null = null
  props = new Map<string, unknown>()
  text = ''
  constructor(readonly tag: string) {}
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
  insertStaticContent(content, parent, anchor) {
    const node = Object.assign(new Node('#static'), { text: content })
    insert(node, parent, anchor)
    return [node, node]
  },
})
const text = (node: Node): string => node.text + node.children.map(text).join('')
const nodes = (node: Node): Node[] => [node, ...node.children.flatMap(nodes)]
const disposals: Array<() => void> = []

/** Mounts the panel, requests a dream and settles one synthetic run with the given outcome. */
async function settle(outcome: 'failed' | 'interrupted', error: string, phase: string, reason: string) {
  const empty = new Set<string>()
  const props = shallowReactive<{ dream: DreamView; trace: DreamApi.DreamTrace; projectId: string }>({
    dream: { active: false, run: null, reading: empty, removing: empty, conflicts: empty, touched: empty },
    trace: { current: null, history: [], scan: null, lastSkip: null, offload: null },
    projectId: 'project',
  })
  const root = new Node('root')
  const app = renderer.createApp({ render: () => h(Panel, props) })
  app.mount(root)
  disposals.push(() => app.unmount())
  const button = nodes(root).find(node => node.tag === 'button' && text(node) === 'Jetzt träumen')!
  await (button.props.get('onClick') as () => Promise<void>)()
  await nextTick()
  const run: DreamApi.DreamRun = {
    id: 'run',
    startedAt: Date.now(),
    endedAt: Date.now(),
    jobKey: 'project:project',
    task: 'context',
    scope: 'project',
    steps: [],
    decisions: [],
    outcome,
    error,
  }
  props.trace = { ...props.trace, history: [run] }
  props.dream = { ...props.dream, run }
  await nextTick()
  status.value = { phase, reason }
  await nextTick()
  const message = nodes(root).find(node => node.props.get('class') === 'dream-panel__message')
  return { root: text(root), message: message ? text(message) : '' }
}

beforeEach(() => {
  status.value = { phase: 'waiting', reason: 'activity' }
  vi.clearAllMocks()
})
afterEach(() => {
  disposals.splice(0).forEach(dispose => dispose())
})

describe('dream panel labels for idle runtime scope outcomes', () => {
  it('explains a genuine idle start failure in German instead of the raw code', async () => {
    const panel = await settle('failed', 'runtime_start_failed', 'cooldown', 'failed')
    expect(panel.message).toContain(
      'Traum fehlgeschlagen: Lokales Modell konnte für die Pflege nicht übernommen werden'
    )
    expect(panel.message).not.toContain('fehlgeschlagen: runtime_start_failed')
    expect(panel.root).toContain('Fehlgeschlagen:')
    expect(panel.root).toContain('Modellstatus prüfen')
  })

  it('shows the scope mismatch as a wait for the resident project, not as a failure', async () => {
    const panel = await settle('interrupted', 'idle_scope_mismatch', 'paused', 'idle_scope_mismatch')
    expect(panel.message).toContain('Traum pausiert: Wartet auf das Projekt der geladenen Runtime')
    expect(panel.message).not.toContain('fehlgeschlagen')
    expect(panel.root).toContain('Pausiert · Wartet auf das Projekt der geladenen Runtime')
    expect(panel.root).not.toContain('· idle_scope_mismatch')
  })
})
