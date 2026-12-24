import { describe, expect, it } from 'vitest'
import { browserModelView, browserTextView } from '@/services/tools/browserView'

const scan = (extra: Record<string, unknown> = {}) => ({
  ok: true,
  version: 1,
  url: 'https://shop.test/start',
  documentUrl: 'https://shop.test/start',
  browserUrl: 'https://shop.test/start',
  documentUrlMatchesBrowser: true,
  observationOnly: false,
  title: 'Shop',
  excerpt: 'Willkommen',
  elements: [
    {
      ref: 'ref:abc_1',
      role: 'textbox',
      name: 'E-Mail',
      tag: 'input',
      disabled: false,
      editable: true,
      selector: 'role=textbox[name="E-Mail"]',
      type: 'email',
      filled: true,
      required: true,
    },
    {
      ref: 'ref:abc_2',
      role: 'combobox',
      name: 'Land',
      tag: 'select',
      disabled: false,
      editable: false,
      filled: true,
      selected: 'Deutschland',
      options: [
        { value: 'de', label: 'Deutschland', disabled: false },
        { value: 'at', label: 'Österreich', disabled: false },
        { value: 'xx', label: 'Gesperrt', disabled: true },
      ],
      optionsTruncated: false,
    },
    {
      ref: 'ref:abc_3',
      role: 'link',
      name: 'Produkte',
      tag: 'a',
      disabled: false,
      editable: false,
      href: 'https://shop.test/produkte?seite=2',
    },
    {
      ref: 'ref:abc_4',
      role: 'link',
      name: 'Extern',
      tag: 'a',
      disabled: false,
      editable: false,
      href: 'https://other.test/x',
    },
    {
      ref: 'ref:abc_5',
      role: 'link',
      name: 'N'.repeat(300),
      tag: 'a',
      disabled: false,
      editable: false,
      href: `https://shop.test/${'p'.repeat(200)}`,
    },
    { ref: 'ref:abc_6', role: 'button', name: 'Senden', tag: 'button', disabled: true, editable: false },
  ],
  total: 30,
  navigationFrom: 20,
  offset: 0,
  nextOffset: 6,
  truncated: true,
  visited: 400,
  frames: [],
  limitations: ['closed_shadow_roots_not_exposed'],
  vision: { automatic: false, availableVia: 'browser_screenshot + image_analyze', reason: null },
  ...extra,
})
const envelope = (data: Record<string, unknown>, observed = scan()) => ({
  ok: true,
  sessionId: 'session',
  tabId: 'tab',
  url: 'https://shop.test/start',
  data,
  observation: {
    ok: true,
    sessionId: 'session',
    tabId: 'tab',
    url: 'https://shop.test/start',
    data: observed,
    status: 'ok',
  },
})
type Item = { name: string; href?: string; [key: string]: unknown }
type Layer = { elements: unknown[]; guidance: string; [key: string]: unknown }
type Data = { elements: Item[]; overlay: Layer; dialogs?: unknown; dialogGuidance: string; [key: string]: unknown }
type View = { data: Data; observation: { data: Data; [key: string]: unknown } }

describe('browser result as the model sees it', () => {
  it('keeps identity and state of each element and leaves out what repeats', () => {
    const view = browserModelView(envelope({ clicked: true, ok: true })) as unknown as View
    const [mail, land, products, external, long, send] = view.observation.data.elements as [
      Item,
      Item,
      Item,
      Item,
      Item,
      Item,
    ]
    expect(mail).toEqual({
      ref: 'ref:abc_1',
      role: 'textbox',
      name: 'E-Mail',
      type: 'email',
      required: true,
      filled: true,
    })
    expect(land).toEqual({
      ref: 'ref:abc_2',
      role: 'combobox',
      name: 'Land',
      filled: true,
      selected: 'Deutschland',
      options: ['Deutschland', 'Österreich'],
    })
    // Same-site targets are relative; a target that only costs context is left out.
    expect(products.href).toBe('/produkte?seite=2')
    expect(external.href).toBe('https://other.test/x')
    expect(long.href).toBeUndefined()
    expect(long.name).toHaveLength(100)
    expect(long.name.endsWith('…')).toBe(true)
    expect(send).toEqual({ ref: 'ref:abc_6', role: 'button', name: 'Senden', disabled: true })
    expect(view.observation.data).not.toHaveProperty('vision')
    expect(view.observation.data).not.toHaveProperty('limitations')
    expect(view.observation.data).not.toHaveProperty('documentUrl')
    expect(JSON.stringify(view).length).toBeLessThan(JSON.stringify(envelope({ clicked: true })).length * 0.6)
  })

  it('keeps the envelope that later steps check and the list position for paging', () => {
    const source = envelope({ clicked: true })
    const view = browserModelView(source) as unknown as View & Record<string, unknown>
    expect(view).toMatchObject({ ok: true, sessionId: 'session', tabId: 'tab', url: 'https://shop.test/start' })
    expect(view.observation).toMatchObject({ ok: true, status: 'ok', sessionId: 'session', tabId: 'tab' })
    expect(view.observation.data).toMatchObject({
      version: 1,
      title: 'Shop',
      excerpt: 'Willkommen',
      offset: 0,
      total: 30,
      nextOffset: 6,
      truncated: true,
      menuLinksNotShown: 10,
    })
    // The native result stays as it was for the session that produced it.
    expect(source.observation.data.elements[0]).toHaveProperty('selector')
  })

  it('says where menu links begin once the list reaches them', () => {
    const view = browserModelView({
      ok: true,
      sessionId: 's',
      tabId: 't',
      url: 'u',
      data: scan({ navigationFrom: 3 }),
    }) as {
      data: Record<string, unknown>
    }
    expect(view.data).toMatchObject({ menuLinksFrom: 3 })
    expect(view.data).not.toHaveProperty('menuLinksNotShown')
  })

  it('reports a document that is not the requested page, frames and visual-only content', () => {
    const view = browserModelView(
      envelope(
        { opened: true },
        scan({
          documentUrl: 'chrome-error://chromewebdata/',
          documentUrlMatchesBrowser: false,
          frames: [{}, {}],
          vision: { reason: 'inaccessible_frame' },
        })
      )
    ) as unknown as View
    expect(view.observation.data).toMatchObject({
      documentUrl: 'chrome-error://chromewebdata/',
      observationOnly: true,
      uncontrollableFrames: 2,
      visualOnly: 'inaccessible_frame',
    })
  })

  it('tells how to deal with a layer over the page', () => {
    const layer = (overlay: Record<string, unknown>) =>
      (browserModelView(envelope({ opened: true }, scan({ overlay }))) as unknown as View).observation.data.overlay
    const banner = layer({
      role: 'overlay',
      name: 'Wir verwenden Cookies.',
      coversCenter: false,
      elements: [{ ref: 'ref:abc_9', role: 'button', name: 'Alle akzeptieren' }],
    })
    expect(banner.elements).toEqual([{ ref: 'ref:abc_9', role: 'button', name: 'Alle akzeptieren' }])
    expect(banner.guidance).toContain('Answer it first')
    expect(banner).not.toHaveProperty('coversPage')
    const foreign = layer({ role: 'overlay', name: '', coversCenter: true, elements: [], uncontrollableFrame: true })
    expect(foreign).toMatchObject({ coversPage: true, elements: [] })
    expect(foreign.guidance).toContain('cannot operate it')
    expect(layer({ role: 'dialog', name: 'Hinweis', coversCenter: true, elements: [] }).guidance).toContain('Escape')
  })

  it('turns the waiting details of an action into what the model has to know', () => {
    const receipt = (data: Record<string, unknown>) => (browserModelView(envelope(data)) as unknown as View).data
    expect(receipt({ ok: true, clicked: true, settle: { navigated: false } })).toEqual({ clicked: true })
    expect(receipt({ clicked: true, settle: { navigated: true, arrived: true, loading: false } })).toEqual({
      clicked: true,
      pageChanged: true,
    })
    expect(receipt({ clicked: true, settle: { navigated: true, arrived: false, loading: true } })).toEqual({
      clicked: true,
      pageChanged: false,
      pageChangePending: true,
    })
    // A link that only starts a download changes no page and leaves nothing pending.
    expect(receipt({ clicked: true, settle: { navigated: true, arrived: false, loading: false } })).toEqual({
      clicked: true,
      pageChanged: false,
    })
    const refused = receipt({
      clicked: true,
      settle: { navigated: false },
      dialogs: [{ type: 'confirm', message: 'Wirklich löschen?', answer: 'cancelled' }],
    })
    expect(refused.dialogs).toEqual([{ type: 'confirm', message: 'Wirklich löschen?', answer: 'cancelled' }])
    expect(refused.dialogGuidance).toContain('accept_dialog true')
    expect(
      receipt({ clicked: true, dialogs: [{ type: 'alert', message: 'Gespeichert', answer: 'accepted' }] })
    ).not.toHaveProperty('dialogGuidance')
    expect(
      receipt({ clicked: true, dialogs: [{ type: 'prompt', message: 'Name?', answer: 'cancelled' }] }).dialogGuidance
    ).toContain('cannot answer')
  })

  it('leaves results without a page list untouched', () => {
    const closed = { ok: true, closed: true, already_closed: false }
    expect(browserModelView(closed)).toEqual(closed)
    const unavailable = {
      ok: true,
      sessionId: 's',
      tabId: 't',
      url: 'u',
      data: { clicked: true },
      observation: {
        status: 'unavailable',
        code: 'workflow_browser_timeout_outcome_unknown',
        next_tool: 'browser_dom_scan',
      },
    }
    expect(browserModelView(unavailable)).toEqual(unavailable)
    expect(browserModelView('text')).toBe('text')
  })

  it('returns page text in parts that can be continued', () => {
    const part = browserTextView({
      sessionId: 's',
      tabId: 't',
      url: 'https://shop.test/agb',
      title: 'AGB',
      text: 'Erster Teil',
      truncated: true,
      offset: 0,
      totalChars: 30000,
      nextOffset: 8000,
      links: [{ url: 'https://shop.test/a', title: 'A' }],
      snapshotId: '1:2:3',
      documentUrlMatchesBrowser: true,
    })
    expect(part).toEqual({
      ok: true,
      sessionId: 's',
      tabId: 't',
      url: 'https://shop.test/agb',
      title: 'AGB',
      text: 'Erster Teil',
      offset: 0,
      next_offset: 8000,
      total_chars: 30000,
      truncated: true,
      guidance: 'More text follows. Continue with offset set to next_offset.',
    })
    expect(browserTextView({ sessionId: 's', tabId: 't', url: 'u', text: 'Alles', truncated: false })).toEqual({
      ok: true,
      sessionId: 's',
      tabId: 't',
      url: 'u',
      text: 'Alles',
      offset: 0,
      next_offset: null,
      truncated: false,
    })
  })
})
