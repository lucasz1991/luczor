import { runInNewContext } from 'node:vm'
import { compileScript, parse } from '@vue/compiler-sfc'
import { createRenderer, h, nextTick, type Component } from 'vue'
import * as VueRuntime from 'vue'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import source from '@/components/memory/SystemNoticeBanner.vue?raw'
import type { MemoryFreshStart, MemoryStorageProblem } from '@/services/memory/luczorMemory'

const PROBLEM_EVENT = 'luczor:memory-storage-problem'
const REQUESTS_EVENT = 'luczor:diagnostic-report-requests-changed'

const services = {
  problem: null as MemoryStorageProblem | null,
  requests: [] as { id: string; requestedAt: string; expiresAt: string }[],
  startFreshAfterDamage: vi.fn<() => Promise<MemoryFreshStart | null>>(),
  approve: vi.fn<(id: string) => Promise<string>>(),
  decline: vi.fn<(id: string) => Promise<void>>(),
  pushToast: vi.fn(),
}
const fakeWindow = new EventTarget()

const compiled = compileScript(parse(source, { filename: 'SystemNoticeBanner.vue' }).descriptor, {
  id: 'system-notice-banner-test',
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
    window: fakeWindow,
    require: (id: string) => {
      if (id === 'vue') return VueRuntime
      if (id === '@/services/debug')
        return {
          DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT: REQUESTS_EVENT,
          pendingDiagnosticReportRequests: () => services.requests,
          approveDiagnosticReportRequest: (id: string) => services.approve(id),
          declineDiagnosticReportRequest: (id: string) => services.decline(id),
        }
      if (id === '@/services/memory/luczorMemory')
        return {
          MEMORY_STORAGE_PROBLEM_EVENT: PROBLEM_EVENT,
          currentMemoryStorageProblem: () => services.problem,
          luczorMemory: { startFreshAfterDamage: () => services.startFreshAfterDamage() },
        }
      if (id === '@/services/toast') return { pushToast: services.pushToast }
      throw new Error(`Unexpected import ${id}`)
    },
  }
)
const SystemNoticeBanner = compiledModule.exports.default as Component

class HostNode {
  children: HostNode[] = []
  parent: HostNode | null = null
  props = new Map<string, unknown>()
  text = ''
  constructor(readonly tag: string) {}
}
function insert(child: HostNode, parent: HostNode, anchor?: HostNode | null): void {
  if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
  child.parent = parent
  const index = anchor ? parent.children.indexOf(anchor) : -1
  if (index >= 0) parent.children.splice(index, 0, child)
  else parent.children.push(child)
}
const renderer = createRenderer<HostNode, HostNode>({
  patchProp: (element, key, _previous, next) => element.props.set(key, next),
  insert,
  remove(child) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = null
  },
  createElement: tag => new HostNode(tag),
  createText: text => Object.assign(new HostNode('#text'), { text }),
  createComment: () => new HostNode('#comment'),
  setText(node, text) {
    node.text = text
  },
  setElementText(node, text) {
    node.children = []
    node.text = text
  },
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
  setScopeId: (node, id) => node.props.set(id, ''),
  insertStaticContent(content, parent, anchor) {
    const node = Object.assign(new HostNode('#static'), { text: content })
    insert(node, parent, anchor)
    return [node, node]
  },
})

const descendants = (node: HostNode): HostNode[] => node.children.flatMap(child => [child, ...descendants(child)])
const text = (node: HostNode): string => [node.text, ...node.children.map(text)].join('')
const buttons = (root: HostNode) => descendants(root).filter(node => node.tag === 'button')
const labels = (root: HostNode) => buttons(root).map(node => text(node).trim())
function button(root: HostNode, label: string): HostNode {
  const match = buttons(root).find(node => text(node).trim() === label)
  if (!match) throw new Error(`Button ${label} was not rendered`)
  return match
}
async function click(root: HostNode, label: string): Promise<void> {
  const handler = button(root, label).props.get('onClick')
  if (typeof handler !== 'function') throw new Error(`Button ${label} has no click handler`)
  await handler({})
  await settle()
}
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) {
    await Promise.resolve()
    await nextTick()
  }
}
function section(root: HostNode, kind: string): HostNode | undefined {
  return descendants(root).find(node => node.tag === 'section' && node.props.get('data-kind') === kind)
}

let unmount: (() => void) | undefined
function mount(problem: MemoryStorageProblem | null) {
  services.problem = problem
  const root = new HostNode('root')
  const app = renderer.createApp({ render: () => h(SystemNoticeBanner) })
  app.mount(root)
  unmount = () => app.unmount()
  return root
}
async function announce(problem: MemoryStorageProblem | null): Promise<void> {
  services.problem = problem
  fakeWindow.dispatchEvent(new CustomEvent(PROBLEM_EVENT, { detail: problem }))
  await settle()
}

beforeEach(() => {
  services.problem = null
  services.requests = []
  services.startFreshAfterDamage.mockReset()
  services.approve.mockReset()
  services.decline.mockReset()
  services.pushToast.mockReset()
})
afterEach(() => {
  unmount?.()
  unmount = undefined
})

describe('SystemNoticeBanner', () => {
  it('renders nothing without a problem or a request', () => {
    expect(mount(null).children.filter(node => node.tag !== '#comment')).toEqual([])
  })

  it.each([
    [{ kind: 'restored', preserved: 'luczor.memory.json.corrupt-1' }, 'aus der letzten Sicherung', ['Verstanden']],
    [{ kind: 'corrupt' }, 'keine lesbare Sicherung', ['Neu beginnen']],
    [{ kind: 'undecryptable' }, 'nicht entschlüsseln, auch nicht aus der Sicherung', ['Neu beginnen']],
    [{ kind: 'key_missing' }, 'luczor_memory_encryption_key_v1', ['Neu beginnen']],
    [{ kind: 'too_large' }, 'offene Vorschläge verwirfst', ['Verstanden']],
    [{ kind: 'too_large', unreadable: true }, 'zu groß, um sie zu laden', ['Verstanden']],
  ] as const)('explains %j and offers %#', (problem, phrase, actions) => {
    const root = mount(problem)
    const notice = section(root, problem.kind)
    expect(notice?.props.get('role')).toBe('alert')
    expect(text(notice!)).toContain(phrase)
    expect(labels(root)).toEqual(actions)
  })

  it('names the kept file of a restored memory', () => {
    const root = mount({ kind: 'restored', preserved: 'luczor.memory.json.unreadable-7' })
    expect(text(root)).toContain('„luczor.memory.json.unreadable-7“ im App-Datenordner')
  })

  it('tells how to restore a lost key before offering to start over', () => {
    const root = mount({ kind: 'key_missing' })
    expect(text(root)).toContain('Stelle den Eintrag aus einer Sicherung wieder her und starte Luczor neu')
    expect(text(root)).toContain('auch die Kontoprüfung schlägt so lange fehl')
  })

  it('explains what starting over after a lost key does and asks for a restart afterwards', async () => {
    const root = mount({ kind: 'key_missing' })
    await click(root, 'Neu beginnen')
    const hint = text(section(root, 'key_missing')!)
    expect(hint).toContain('Die alten Dateien werden umbenannt und bleiben im App-Datenordner')
    expect(hint).toContain('Luczor legt einen neuen Schlüssel an')
    expect(hint).toContain('bisherige Erinnerungen und archivierte Läufe')
    expect(hint).toContain('Das Konto wird beim nächsten Start online geprüft')
    expect(labels(root)).toEqual(['Ja, neu beginnen', 'Abbrechen'])
    expect(services.startFreshAfterDamage).not.toHaveBeenCalled()

    services.startFreshAfterDamage.mockImplementation(async () => {
      await announce(null)
      return { kind: 'key_missing', preserved: ['luczor.memory.json.key-lost-1'] }
    })
    await click(root, 'Ja, neu beginnen')
    expect(services.startFreshAfterDamage).toHaveBeenCalledTimes(1)
    expect(section(root, 'key_missing')).toBeUndefined()
    const restart = section(root, 'restart')
    expect(restart?.props.get('role')).toBe('status')
    expect(text(restart!)).toContain('Starte Luczor neu')
    await click(root, 'Verstanden')
    expect(section(root, 'restart')).toBeUndefined()
  })

  it('starts over from an undecryptable memory only after the confirmation and names the kept files', async () => {
    const root = mount({ kind: 'undecryptable' })
    await click(root, 'Neu beginnen')
    expect(text(root)).toContain('Die Datei und ihre Sicherung werden umbenannt')
    await click(root, 'Abbrechen')
    // the only way out stays visible: no "Verstanden" that would hide it
    expect(labels(root)).toEqual(['Neu beginnen'])
    expect(services.startFreshAfterDamage).not.toHaveBeenCalled()

    services.startFreshAfterDamage.mockResolvedValue({
      kind: 'undecryptable',
      preserved: ['luczor.memory.json.unreadable-1', 'luczor.memory.json.bak.unreadable-1'],
    })
    await click(root, 'Neu beginnen')
    await click(root, 'Ja, neu beginnen')
    expect(services.pushToast).toHaveBeenCalledWith(
      'Das Gedächtnis beginnt neu. Die unlesbaren Dateien bleiben als „luczor.memory.json.unreadable-1“, „luczor.memory.json.bak.unreadable-1“ im App-Datenordner.',
      'success'
    )
  })

  it('names the kept damaged file after starting over from a corrupt memory', async () => {
    const root = mount({ kind: 'corrupt' })
    services.startFreshAfterDamage.mockResolvedValue({ kind: 'corrupt', preserved: ['luczor.memory.json.corrupt-1'] })
    await click(root, 'Neu beginnen')
    await click(root, 'Ja, neu beginnen')
    expect(services.pushToast).toHaveBeenCalledWith(
      'Das Gedächtnis beginnt neu. Die beschädigte Datei bleibt als „luczor.memory.json.corrupt-1“ im App-Datenordner.',
      'success'
    )
  })

  it('reports a failed fresh start without claiming that anything changed, and does not retry by itself', async () => {
    const root = mount({ kind: 'corrupt' })
    services.startFreshAfterDamage.mockRejectedValue('memory_state_preserve_failed')
    await click(root, 'Neu beginnen')
    await click(root, 'Ja, neu beginnen')
    expect(text(root)).toContain('Neu beginnen ist gerade nicht möglich. Es wurde nichts gelöscht')
    expect(services.pushToast).not.toHaveBeenCalled()
    await click(root, 'Abbrechen')
    expect(services.startFreshAfterDamage).toHaveBeenCalledTimes(1)
    expect(labels(root)).toEqual(['Neu beginnen'])
  })

  it('says so when the lost key came back before the confirmation', async () => {
    const root = mount({ kind: 'key_missing' })
    services.startFreshAfterDamage.mockRejectedValue('memory_key_present')
    await click(root, 'Neu beginnen')
    await click(root, 'Ja, neu beginnen')
    expect(text(root)).toContain('Der Schlüssel ist wieder vorhanden')
  })

  it('hides a dismissed notice and follows problem changes', async () => {
    const root = mount({ kind: 'restored', preserved: 'luczor.memory.json.corrupt-1' })
    await click(root, 'Verstanden')
    expect(section(root, 'restored')).toBeUndefined()
    await announce({ kind: 'key_missing' })
    expect(section(root, 'key_missing')).toBeDefined()
    // memory that cannot be read cannot be dismissed: "Neu beginnen" must stay reachable
    expect(labels(root)).not.toContain('Verstanden')
    await announce(null)
    expect(section(root, 'key_missing')).toBeUndefined()
  })

  it('sends or declines a diagnostic report request only on the matching button', async () => {
    services.requests = [{ id: 'request-1', requestedAt: '2026-11-29T09:00:00Z', expiresAt: '2026-11-30T09:00:00Z' }]
    const root = mount(null)
    // Pending requests are loaded once the banner is mounted.
    await settle()
    expect(text(section(root, 'diagnostic')!)).toContain('keine Erinnerungstexte')
    expect(text(root)).not.toContain('request-1')
    services.approve.mockResolvedValue('uploaded')
    await click(root, 'Senden')
    expect(services.approve).toHaveBeenCalledWith('request-1')
    expect(services.decline).not.toHaveBeenCalled()
    expect(services.pushToast).toHaveBeenCalledWith('Der Diagnosebericht wurde gesendet.', 'success')

    services.decline.mockResolvedValue(undefined)
    await click(root, 'Ablehnen')
    expect(services.decline).toHaveBeenCalledWith('request-1')
    services.requests = []
    fakeWindow.dispatchEvent(new Event(REQUESTS_EVENT))
    await settle()
    expect(section(root, 'diagnostic')).toBeUndefined()
  })
})
