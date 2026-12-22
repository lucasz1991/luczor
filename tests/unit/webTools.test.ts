import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ acquire: vi.fn(), close: vi.fn(), find: vi.fn(), reveal: vi.fn() }))
vi.mock('@/services/tools/toolSessionCoordinator', () => ({
  acquireBrowserToolSession: mocks.acquire,
  closeToolSession: mocks.close,
  findToolSession: mocks.find,
}))
vi.mock('@/services/tools/browser', () => ({ revealRunBrowser: mocks.reveal }))
vi.mock('@/services/executionGate', () => ({ executionGate: { assert: vi.fn(), capture: vi.fn() } }))

import { canAutoExecuteTool } from '@/services/executionPolicy'
import { withholdsResultFromExternalModel } from '@/services/tools/externalEgress'
import type { ToolContext } from '@/services/tools/types'
import { webTools } from '@/services/tools/web'

const controller = () => new AbortController()
function context(runId = 'run', signal = controller().signal): ToolContext {
  return {
    projectId: 'project',
    signal,
    execution: { sessionId: 'session', generation: 1, signal, scope: { projectId: 'project', runId } },
  }
}
const run = (name: string, args: Record<string, unknown>, ctx = context()) =>
  webTools.find(tool => tool.name === name)!.execute(args, ctx) as Promise<Record<string, unknown>>
const hit = (url: string) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}&rut=abc`
const page = (fields: Record<string, unknown> = {}) => ({
  ok: true,
  url: 'https://example.com/article',
  documentUrlMatchesBrowser: true,
  title: 'Artikel',
  text: 'Belegter Inhalt. '.repeat(30),
  truncated: false,
  offset: 0,
  nextOffset: null as number | null,
  totalChars: 510,
  snapshotId: '510:1:2',
  links: [] as unknown[],
  ...fields,
})
const timeout = {
  version: 1,
  code: 'workflow_browser_navigation_timeout',
  phase: 'readiness',
  operation: 'open',
  backend: 'webview2',
  elapsedMs: 30000,
  outcome: 'unknown',
}
function harness() {
  const browser = {
    open: vi.fn(async (url: string) => ({ ok: true, url, data: {} })),
    scan: vi.fn(),
    read: vi.fn(async () => page()),
  }
  const session = { meta: { id: 'web-session' }, browser }
  mocks.acquire.mockResolvedValue(session)
  return { browser, session }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.find.mockReturnValue(undefined)
  mocks.close.mockResolvedValue(true)
})

describe('web research tools', () => {
  it('keeps the approval, mode and egress rules of a browser action', () => {
    for (const tool of webTools) {
      expect(tool).toMatchObject({
        mutating: true,
        requiresApproval: true,
        dataHandling: 'ephemeral',
        risk: 'sensitive',
      })
      expect(canAutoExecuteTool({ autoExecuteMutatingTools: true }, { mode: 'act', ...tool })).toBe(false)
      expect(withholdsResultFromExternalModel(tool)).toBe(true)
    }
  })

  it('merges title, address line and snippet of a hit and drops ads and private addresses', async () => {
    const { browser } = harness()
    const address = 'https://example.com/report'
    browser.scan.mockResolvedValue({
      url: 'https://html.duckduckgo.com/html/?q=strom',
      data: {
        nextOffset: null,
        elements: [
          { href: '/html/', name: 'DuckDuckGo' },
          { href: '//duckduckgo.com/y.js?ad_domain=shop.example.com', name: 'Anzeige' },
          { href: hit(address), name: 'Strompreise 2026' },
          { href: hit(address), name: '' },
          { href: hit(address), name: 'example.com/report' },
          { href: hit(address), name: 'Der Durchschnittspreis lag bei 31 Cent.' },
          { href: hit('http://192.168.0.1/admin'), name: 'Router' },
        ],
      },
    })
    const result = await run('web_search', { query: 'strompreise & kosten' })
    expect(browser.open).toHaveBeenCalledWith(
      'https://html.duckduckgo.com/html/?q=strompreise%20%26%20kosten',
      expect.anything()
    )
    expect(result).toMatchObject({
      ok: true,
      evidence: false,
      next_tool: 'web_read',
      results: [{ title: 'Strompreise 2026', url: address, snippet: 'Der Durchschnittspreis lag bei 31 Cent.' }],
    })
    expect(mocks.close).toHaveBeenCalledWith('web-session')
  })

  it('distinguishes an empty search from a search engine that demands confirmation', async () => {
    const { browser } = harness()
    browser.scan.mockResolvedValue({
      url: 'https://html.duckduckgo.com/html/',
      data: { elements: [], nextOffset: null },
    })
    browser.read.mockResolvedValueOnce(page({ text: 'No results found for qzx' }))
    await expect(run('web_search', { query: 'qzx' })).resolves.toMatchObject({ ok: true, results: [] })
    browser.read.mockResolvedValueOnce(page({ text: 'Unfortunately, bots use DuckDuckGo too.' }))
    await expect(run('web_search', { query: 'qzx' })).resolves.toMatchObject({
      ok: false,
      code: 'web_search_blocked',
      next_tool: 'browser_open',
      next_arguments: { url: 'https://html.duckduckgo.com/html/?q=qzx' },
      guidance: expect.stringContaining('Never solve or bypass'),
    })
  })

  it('returns bounded page text with its real address, continuation and public links', async () => {
    const { browser } = harness()
    browser.read.mockResolvedValue(
      page({
        url: 'https://example.com/final#top',
        nextOffset: 12000,
        links: [
          { url: 'https://example.com/final#section', title: 'Abschnitt' },
          { url: 'https://example.com/next', title: 'Weiter' },
          { url: 'http://localhost:3000/', title: 'Lokal' },
          { url: 'https://example.com/icon', title: '' },
        ],
      })
    )
    await expect(run('web_read', { url: 'https://example.com/start' })).resolves.toMatchObject({
      ok: true,
      url: 'https://example.com/final',
      next_offset: 12000,
      snapshot_id: '510:1:2',
      links: [{ title: 'Weiter', url: 'https://example.com/next' }],
      guidance: expect.stringContaining('https://example.com/final'),
    })
    expect(browser.read).toHaveBeenCalledExactlyOnceWith(undefined, { offset: 0, maxChars: 12000 })
  })

  it('marks a continued page that changed in between', async () => {
    harness()
    const result = await run('web_read', { url: 'https://example.com/article', offset: 4000, snapshot_id: 'old' })
    expect(result).toMatchObject({ ok: true, page_changed: true })
    expect(result).not.toHaveProperty('links')
  })

  it.each(['file:///C:/secret.txt', 'http://127.0.0.1:8000/', 'http://nas.local/', 'https://user:pw@example.com/'])(
    'never opens %s',
    async url => {
      harness()
      await expect(run('web_read', { url })).resolves.toMatchObject({ ok: false, code: 'web_url_not_public' })
      expect(mocks.acquire).not.toHaveBeenCalled()
    }
  )

  it('returns no content after a redirect into the private network', async () => {
    const { browser } = harness()
    browser.read.mockResolvedValue(page({ url: 'http://192.168.0.1/', text: 'PRIVATE '.repeat(50) }))
    const result = await run('web_read', { url: 'https://example.com/' })
    expect(result).toMatchObject({ ok: false, code: 'web_redirect_not_public' })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  })

  it('still reads a page whose ads keep loading', async () => {
    const { browser } = harness()
    browser.open.mockRejectedValue(timeout)
    await expect(run('web_read', { url: 'https://example.com/article' })).resolves.toMatchObject({
      ok: true,
      still_loading: true,
    })
    browser.read.mockResolvedValue(page({ url: 'about:blank', text: '' }))
    await expect(run('web_read', { url: 'https://example.com/article' })).resolves.toMatchObject({
      ok: false,
      code: 'workflow_browser_navigation_timeout',
    })
  })

  it('waits once for text rendered after loading and reports a page without text', async () => {
    const { browser } = harness()
    browser.read.mockResolvedValueOnce(page({ text: '' })).mockResolvedValueOnce(page())
    await expect(run('web_read', { url: 'https://example.com/app' })).resolves.toMatchObject({ ok: true })
    browser.read.mockResolvedValue(page({ text: ' ' }))
    await expect(run('web_read', { url: 'https://example.com/file.pdf' })).resolves.toMatchObject({
      ok: false,
      code: 'web_page_empty',
    })
  })

  it('turns browser failures into a result, but keeps cancellation and permission errors', async () => {
    const { browser } = harness()
    browser.open.mockRejectedValue('workflow_browser_navigation_failed')
    await expect(run('web_read', { url: 'https://example.com/404' })).resolves.toMatchObject({
      ok: false,
      code: 'workflow_browser_navigation_failed',
      guidance: expect.stringContaining('another web_search result'),
    })
    expect(mocks.close).toHaveBeenCalledTimes(1)
    browser.open.mockRejectedValue(new Error('Not-Aus aktiv: Ausführung gesperrt.'))
    await expect(run('web_read', { url: 'https://example.com/' })).rejects.toThrow('Not-Aus')
    const cancel = controller()
    browser.open.mockImplementation(async () => {
      cancel.abort()
      throw timeout
    })
    await expect(run('web_read', { url: 'https://example.com/' }, context('run', cancel.signal))).rejects.toBeTruthy()
  })

  it('returns the text even when closing the page fails and does not reuse that session', async () => {
    const { session } = harness()
    mocks.close.mockRejectedValueOnce('workflow_browser_cleanup_pending')
    await expect(run('web_read', { url: 'https://example.com/article' })).resolves.toMatchObject({ ok: true })
    mocks.find.mockReturnValueOnce(session)
    await expect(run('web_read', { url: 'https://example.com/article' })).resolves.not.toHaveProperty(
      'replaced_browser_page'
    )
    expect(mocks.close).toHaveBeenCalledTimes(3)
  })

  it('uses a page the run opened itself and leaves it open', async () => {
    const { session } = harness()
    mocks.find.mockReturnValue(session)
    await expect(run('web_read', { url: 'https://example.com/article' })).resolves.toMatchObject({
      ok: true,
      replaced_browser_page: true,
    })
    expect(mocks.close).not.toHaveBeenCalled()
  })

  it('runs calls of one run in order without letting another run block its own owner', async () => {
    const { browser } = harness()
    const order: string[] = []
    let release!: () => void
    const waiting = new Promise<void>(resolve => (release = resolve))
    const owner = { meta: { id: 'owner' }, browser }
    mocks.acquire.mockImplementation(async (ctx: ToolContext) => {
      const id = ctx.execution!.scope!.runId!
      // The contender waits for the native browser that the owning run still holds.
      if (id === 'contender') await waiting
      order.push(id)
      return owner
    })
    const contender = run('web_read', { url: 'https://example.com/a' }, context('contender'))
    await run('web_read', { url: 'https://example.com/b' }, context('owner'))
    expect(order).toEqual(['owner'])
    release()
    await contender
    expect(order).toEqual(['owner', 'contender'])
  })
})
