// Fixed native-owned code in an isolated WebView2/WebKitGTK world. Arguments are data.
async function luczorWorkflowBrowser(p) {
  const fail = code => ({ ok: false, code })
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const documentUrl = location.href
  const documentUrlMatchesBrowser = documentUrl === p.expectedUrl
  const observeCurrentDocument = p.observeCurrentDocument === true && ['scan', 'read'].includes(p.action)
  if (!documentUrlMatchesBrowser && !observeCurrentDocument) return fail('browser_url_changed')
  const normalize = text =>
    String(text || '')
      .replace(/\s+/gu, ' ')
      .trim()
  const attr = (el, key) => el?.getAttribute?.(key) || ''
  const tag = el => String(el?.tagName || '').toLowerCase()
  const doc = el => el.ownerDocument || document
  const view = el => doc(el).defaultView || globalThis
  const style = el => view(el).getComputedStyle(el)
  const rendered = el => {
    if (!el || el.isConnected === false || el.closest?.('[hidden],[inert],[aria-hidden="true"]')) return false
    const r = el.getBoundingClientRect(),
      s = style(el)
    return (
      r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.visibility !== 'collapse' && s.display !== 'none'
    )
  }
  // Custom checkboxes and radio buttons hide the control and show its label instead.
  const proxy = el => {
    if (tag(el) !== 'input' || !['checkbox', 'radio'].includes(el.type) || rendered(el)) return null
    return Array.from(el.labels || []).find(rendered) || null
  }
  const visible = el => rendered(el) || !!proxy(el)
  // The element a person would point at to reach this control.
  const surface = el => proxy(el) || el
  const disabled = el => el.disabled || el.matches?.(':disabled') || el.closest?.('[aria-disabled="true"],[inert]')
  const role = el =>
    attr(el, 'role').split(' ')[0] ||
    {
      button: 'button',
      a: attr(el, 'href') ? 'link' : '',
      area: attr(el, 'href') ? 'link' : '',
      select: 'combobox',
      textarea: 'textbox',
      h1: 'heading',
      h2: 'heading',
      h3: 'heading',
      h4: 'heading',
      h5: 'heading',
      h6: 'heading',
      summary: 'button',
      dialog: 'dialog',
      iframe: 'frame',
      canvas: 'canvas',
      img: 'img',
    }[tag(el)] ||
    (tag(el) === 'input'
      ? {
          checkbox: 'checkbox',
          radio: 'radio',
          range: 'slider',
          number: 'spinbutton',
          button: 'button',
          submit: 'button',
          reset: 'button',
          image: 'button',
          file: 'file',
        }[el.type] || 'textbox'
      : el.isContentEditable
        ? 'textbox'
        : '')
  // Roles whose visible content is their name.
  const namedByContent = new Set([
    'button',
    'link',
    'heading',
    'option',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'treeitem',
    'checkbox',
    'radio',
    'switch',
  ])
  const ownText = el => {
    const text = normalize(el.innerText || el.textContent)
    if (text) return text
    // A link or button that only shows a picture is named by that picture.
    const media = el.querySelector?.('img[alt]:not([alt=""]),[aria-label]:not([aria-label=""]),svg title,[title]')
    return media
      ? normalize(
          attr(media, 'alt') ||
            attr(media, 'aria-label') ||
            (tag(media) === 'title' ? media.textContent : '') ||
            attr(media, 'title')
        )
      : ''
  }
  // A label that wraps its control must not take the control's options or value as its own text.
  const labelText = label => {
    if (!label.childNodes) return label.textContent || ''
    let text = ''
    const visit = node => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) text += child.nodeValue
        else if (
          child.nodeType === 1 &&
          !['select', 'textarea', 'input', 'button', 'script', 'style'].includes(tag(child))
        )
          visit(child)
      }
    }
    visit(label)
    return text
  }
  const textEntry = el =>
    tag(el) === 'textarea' ||
    !!el.isContentEditable ||
    (tag(el) === 'input' &&
      !['file', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'hidden'].includes(el.type))
  const name = el => {
    const root = el.getRootNode?.() || doc(el)
    const labelled = attr(el, 'aria-labelledby')
      .split(/\s+/u)
      .filter(Boolean)
      .map(id => root.getElementById?.(id)?.textContent || '')
      .join(' ')
    // The caption of a submit or reset control is its label, not a value somebody typed.
    const caption =
      tag(el) === 'input' && ['submit', 'button', 'reset'].includes(el.type)
        ? el.value || { submit: 'Submit', reset: 'Reset' }[el.type] || ''
        : ''
    return normalize(
      labelled ||
        attr(el, 'aria-label') ||
        Array.from(el.labels || [])
          .map(labelText)
          .join(' ') ||
        attr(el, 'alt') ||
        attr(el, 'title') ||
        attr(el, 'placeholder') ||
        (namedByContent.has(role(el)) ? ownText(el) : '') ||
        caption
    )
  }
  const fingerprint = el => JSON.stringify([tag(el), role(el), name(el), attr(el, 'href'), attr(el, 'type')])
  const state = () => {
    if (!globalThis.__luczorDomV1 || globalThis.__luczorDomV1.document !== document) {
      // A ref only has to be unknown to every other document of this session; a short one is
      // copied correctly by small models.
      const random = new Uint32Array(1)
      crypto.getRandomValues(random)
      globalThis.__luczorDomV1 = {
        document,
        nonce: random[0].toString(36).padStart(7, '0'),
        sequence: 0,
        refs: new Map(),
        elements: new WeakMap(),
        prepared: null,
        blocker: null,
      }
    }
    return globalThis.__luczorDomV1
  }
  const observe = el => {
    const s = state(),
      print = fingerprint(el),
      previous = s.elements.get(el)
    if (previous && s.refs.get(previous)?.fingerprint === print) return previous
    const ref = `ref:${s.nonce}_${++s.sequence}`
    s.refs.set(ref, { el, fingerprint: print, url: location.href, document: doc(el) })
    s.elements.set(el, ref)
    while (s.refs.size > 2000) s.refs.delete(s.refs.keys().next().value)
    return ref
  }
  const fromRef = ref => {
    const entry = state().refs.get(ref)
    if (
      !entry ||
      !entry.el.isConnected ||
      entry.url !== location.href ||
      doc(entry.el) !== entry.document ||
      (entry.document.defaultView && entry.document.defaultView.document !== entry.document) ||
      fingerprint(entry.el) !== entry.fingerprint
    )
      throw new Error('browser_ref_stale')
    return entry.el
  }
  // Bounded walk through open shadow roots and same-origin frames, preserving exact refs.
  const walk = roots => {
    const nodes = [],
      frames = [],
      seen = new Set(),
      stack = [...roots].reverse()
    let visited = 0
    while (stack.length && visited < 20000) {
      const el = stack.pop()
      // Several scan roots may contain each other; list every element once.
      if (!el || seen.has(el) || tag(el) === 'luczor-browser-pointer') continue
      seen.add(el)
      visited++
      if (el.nodeType === 1) nodes.push(el)
      const children = Array.from(el.children || [])
      if (el.shadowRoot) children.push(...Array.from(el.shadowRoot.children || []))
      if (tag(el) === 'iframe' || tag(el) === 'frame') {
        try {
          if (el.contentDocument?.body) children.push(el.contentDocument.body)
          else if (frames.length < 40)
            frames.push({ name: name(el), status: 'dom_unavailable', reason: 'cross_origin_or_not_loaded' })
        } catch {
          if (frames.length < 40) frames.push({ name: name(el), status: 'dom_unavailable', reason: 'cross_origin' })
        }
      }
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
    }
    return { nodes, frames, traversalLimited: stack.length > 0, visited }
  }
  const resolveAll = selector => {
    if (selector?.startsWith('ref:')) return [fromRef(selector)]
    if (!selector) return document.body ? [document.body] : []
    const semantic = /^(role|label|text)=([\s\S]+)$/u.exec(selector)
    if (!semantic) return Array.from(document.querySelectorAll(selector))
    const { nodes } = walk([document.body]),
      type = semantic[1],
      value = semantic[2]
    let matches
    if (type === 'role') {
      const parsed = /^([a-z]+)(?:\[name=("(?:[^"\\]|\\.)*")\])?$/u.exec(value)
      if (!parsed) throw new Error('browser_selector_invalid')
      const expected = parsed[2] ? JSON.parse(parsed[2]) : undefined
      matches = nodes.filter(
        el => visible(el) && role(el) === parsed[1] && (expected === undefined || name(el) === expected)
      )
    } else if (type === 'label') {
      matches = nodes.filter(
        el => visible(el) && ['input', 'select', 'textarea'].includes(tag(el)) && name(el) === normalize(value)
      )
    } else {
      matches = nodes.filter(el => visible(el) && normalize(el.innerText || el.textContent) === normalize(value))
      matches = matches.filter(el => !matches.some(child => child !== el && el.contains(child)))
    }
    return matches
  }
  // Reading one element, waiting for it or acting on it needs exactly one target.
  const resolve = selector => {
    const matches = resolveAll(selector)
    if (matches.length > 1) throw new Error('browser_target_ambiguous')
    return matches[0] || null
  }
  const locate = () => resolve(p.selector)
  // Keyboard input without a target goes to the focused element, like a real key press.
  const focused = () => {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    try {
      while (el && ['iframe', 'frame'].includes(tag(el)) && el.contentDocument?.activeElement)
        el = el.contentDocument.activeElement
    } catch {
      /* A cross-origin frame keeps its own focus. */
    }
    return el || document.body
  }
  const pointOf = el => {
    const w = view(el),
      rects = el.getClientRects?.(),
      // A link that wraps over several lines is hit in its first line, not in the gap between them.
      r = rects && rects.length > 1 ? rects[0] : el.getBoundingClientRect()
    return {
      w,
      x: Math.max(0, r.left) + (Math.min(w.innerWidth, r.left + r.width) - Math.max(0, r.left)) / 2,
      y: Math.max(0, r.top) + (Math.min(w.innerHeight, r.top + r.height) - Math.max(0, r.top)) / 2,
    }
  }
  // Null when a pointer reaches the target; otherwise what is in its way.
  const obstruction = el => {
    const target = surface(el),
      { w, x, y } = pointOf(target)
    if (x < 0 || y < 0 || x >= w.innerWidth || y >= w.innerHeight) return { outside: true }
    let hit = doc(target).elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const next = hit.shadowRoot.elementFromPoint?.(x, y)
      if (!next || next === hit) break
      hit = next
    }
    if (!hit) return { outside: true }
    if (
      hit !== target &&
      !target.contains(hit) &&
      // A click on its own label reaches the control as well.
      !Array.from(el.labels || []).some(label => label === hit || label.contains?.(hit))
    )
      return { hit, target }
    const frame = w.frameElement
    return frame ? obstruction(frame) : null
  }
  const hitTarget = el => !obstruction(el)
  // The outermost element around the obstacle that does not also contain the target.
  const layerOf = blocked => {
    let layer = blocked.hit
    for (let node = blocked.hit; node && node.nodeType === 1 && !node.contains?.(blocked.target);) {
      layer = node
      node = node.parentElement || node.getRootNode?.().host
    }
    return layer
  }
  const frameUnreadable = frame => {
    try {
      return !frame.contentDocument?.body
    } catch {
      return true
    }
  }
  // What a banner or dialog offers, so that it can be answered without a further search.
  const layerSummary = layer => {
    const frame = ['iframe', 'frame'].includes(tag(layer)) ? layer : layer.querySelector?.('iframe')
    const controls = walk([layer])
      .nodes.filter(node => visible(node) && ['button', 'link', 'checkbox', 'textbox'].includes(role(node)))
      .slice(0, 8)
    return {
      role: role(layer) || 'overlay',
      name: (name(layer) || normalize(layer.innerText || layer.textContent)).slice(0, 160),
      elements: controls.map(node => ({ ref: observe(node), role: role(node), name: name(node).slice(0, 120) })),
      ...(frame && frameUnreadable(frame) ? { uncontrollableFrame: true } : {}),
    }
  }
  // A fixed banner or dialog over the page: found by asking what lies on top at nine viewport points.
  const findOverlay = () => {
    const w = globalThis,
      d = document
    if (!d.elementFromPoint || !w.innerWidth || !w.innerHeight) return null
    const counts = new Map()
    for (const fx of [0.2, 0.5, 0.8]) {
      for (const fy of [0.2, 0.5, 0.8]) {
        let layer = null
        for (
          let node = d.elementFromPoint(w.innerWidth * fx, w.innerHeight * fy);
          node && node.nodeType === 1 && node !== d.body && node !== d.documentElement;
          node = node.parentElement
        ) {
          if (
            style(node).position === 'fixed' ||
            tag(node) === 'dialog' ||
            attr(node, 'aria-modal') === 'true' ||
            ['dialog', 'alertdialog'].includes(attr(node, 'role'))
          )
            layer = node
        }
        if (layer) counts.set(layer, (counts.get(layer) || 0) + 1)
      }
    }
    let best = null,
      hits = 0
    for (const [layer, count] of counts) {
      if (count > hits) {
        best = layer
        hits = count
      }
    }
    if (!best || hits < 3) return null
    const r = best.getBoundingClientRect(),
      semantic = tag(best) === 'dialog' || attr(best, 'aria-modal') === 'true' || /dialog$/u.test(attr(best, 'role'))
    // A page header that stays at the top is part of the page, not something in front of it.
    if (!semantic && r.top <= 0 && r.bottom < w.innerHeight * 0.4) return null
    return { layer: best, coversCenter: hits >= 5 }
  }
  // Elements without a role that the page still treats as a button.
  const clickable = el => {
    if (!el.hasAttribute || !el.closest || !el.querySelector) return false
    if (['html', 'body', 'label', 'option', 'optgroup'].includes(tag(el))) return false
    if (!el.hasAttribute('onclick')) {
      if (style(el).cursor !== 'pointer') return false
      // The cursor is inherited; only the element that sets it is the control.
      if (el.parentElement && style(el.parentElement).cursor === 'pointer') return false
    }
    if (el.parentElement?.closest('a[href],button,summary,label,[role="button"],[role="link"],[onclick]')) return false
    return !el.querySelector('a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[tabindex]')
  }
  const interactiveRoles = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'option',
    'checkbox',
    'radio',
    'switch',
    'slider',
    'spinbutton',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'treeitem',
    'gridcell',
    'file',
  ])
  // Not operable, but needed to understand the page: headings, open dialogs, messages, frames.
  const contextRoles = new Set(['heading', 'dialog', 'alertdialog', 'alert', 'status', 'frame', 'canvas'])
  const listedRole = node => {
    const r = role(node)
    if (r === 'heading') {
      // A headline that is itself a link is listed once, as the link that can be followed.
      const link = node.closest?.('a[href]') || node.querySelector?.('a[href]')
      if (link && name(node) && name(link).includes(name(node))) return ''
    }
    if (interactiveRoles.has(r) || contextRoles.has(r)) return r
    // Pictures inside a link or button already name that control.
    if (r === 'img') return name(node) && !node.closest?.('a[href],button,[role="button"],[role="link"]') ? r : ''
    if (node.isContentEditable || (node.hasAttribute?.('tabindex') && attr(node, 'tabindex') !== '-1'))
      return r || 'element'
    return !r && clickable(node) ? 'clickable' : ''
  }
  const pointerSequence = el => {
    const { w, x, y } = pointOf(el),
      Mouse = w.MouseEvent,
      Pointer = w.PointerEvent
    if (typeof Mouse !== 'function') return
    const init = { bubbles: true, cancelable: true, composed: true, view: w, clientX: x, clientY: y, button: 0 }
    const pointer = { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }
    const fire = (Kind, type, extra) => {
      if (typeof Kind !== 'function') return true
      try {
        return el.dispatchEvent(new Kind(type, { ...(Kind === Mouse ? init : pointer), ...extra }))
      } catch {
        return true
      }
    }
    fire(Pointer, 'pointerover', { buttons: 0 })
    fire(Mouse, 'mouseover', { buttons: 0 })
    fire(Pointer, 'pointermove', { buttons: 0 })
    fire(Mouse, 'mousemove', { buttons: 0 })
    fire(Pointer, 'pointerdown', { buttons: 1 })
    // Menus and custom widgets often open on mousedown; a page may also cancel the focus change.
    if (fire(Mouse, 'mousedown', { buttons: 1, detail: 1 })) {
      try {
        el.focus?.({ preventScroll: true })
      } catch {
        /* Not focusable. */
      }
    }
    fire(Pointer, 'pointerup', { buttons: 0 })
    fire(Mouse, 'mouseup', { buttons: 0, detail: 1 })
  }
  const keys = {
    Enter: 13,
    Escape: 27,
    Tab: 9,
    Space: 32,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
  }
  // Scripted key events reach the page's handlers but trigger no built-in behavior, so the
  // behavior people rely on (Enter submits, Space toggles) is carried out here.
  const pressKey = (el, key) => {
    const w = view(el),
      Keyboard = w.KeyboardEvent
    const init = {
      key: key === 'Space' ? ' ' : key,
      code: key,
      keyCode: keys[key],
      which: keys[key],
      bubbles: true,
      cancelable: true,
      composed: true,
      view: w,
    }
    const fire = type => (typeof Keyboard === 'function' ? el.dispatchEvent(new Keyboard(type, init)) : true)
    const allowed = fire('keydown')
    let effect = 'key_events'
    if (allowed) {
      if (key === 'Enter' || key === 'Space') fire('keypress')
      const r = role(el)
      if (key === 'Enter' && tag(el) === 'input' && textEntry(el) && el.form) {
        const button = Array.from(
          el.form.querySelectorAll('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]')
        ).find(candidate => !disabled(candidate))
        if (button) button.click()
        else if (el.form.requestSubmit) el.form.requestSubmit()
        else el.form.submit()
        effect = 'form_submitted'
      } else if (
        (key === 'Enter' && ['button', 'link'].includes(r)) ||
        (key === 'Space' && ['button', 'checkbox', 'radio', 'switch'].includes(r))
      ) {
        surface(el).click()
        effect = 'activated'
      } else if (key === 'Escape') {
        const dialog = el.closest?.('dialog[open]') || doc(el).querySelector?.('dialog[open]')
        if (dialog?.close && dialog.dispatchEvent(new w.Event('cancel', { cancelable: true }))) {
          dialog.close()
          effect = 'dialog_closed'
        }
      } else if (['PageDown', 'PageUp', 'Home', 'End'].includes(key) && !textEntry(el)) {
        // Scroll what a person would scroll: the nearest scrolling area around the target.
        let area = null
        for (let node = el; node && node.nodeType === 1 && !area; node = node.parentElement) {
          const overflow = style(node).overflowY
          if (['auto', 'scroll'].includes(overflow) && node.scrollHeight > node.clientHeight + 1) area = node
        }
        const page = doc(el).scrollingElement || doc(el).documentElement,
          box = area || page,
          step = (area ? area.clientHeight : w.innerHeight) * 0.85,
          before = box.scrollTop
        box.scrollTop =
          key === 'Home' ? 0 : key === 'End' ? box.scrollHeight : before + (key === 'PageDown' ? step : -step)
        effect = box.scrollTop === before ? 'scroll_end_reached' : 'scrolled'
      }
    }
    fire('keyup')
    return effect
  }
  const markPointer = el => {
    const d = doc(el),
      w = view(el)
    if (p.showCursor !== true) {
      d.querySelector?.('luczor-browser-pointer')?.remove()
      return
    }
    let host = d.querySelector('luczor-browser-pointer')
    if (!host) {
      host = d.createElement('luczor-browser-pointer')
      host.setAttribute('aria-hidden', 'true')
      host.style.cssText =
        'all:initial!important;position:fixed!important;z-index:2147483647!important;pointer-events:none!important;width:26px!important;height:34px!important;display:block!important'
      host.attachShadow({ mode: 'closed' }).innerHTML =
        '<style>:host{pointer-events:none}svg{filter:drop-shadow(0 1px 2px #0008)}span:after{content:"Luczor";font:11px system-ui;color:white;background:#1764c5;border-radius:4px;padding:2px 5px;position:absolute;left:19px;top:24px}</style><svg width="25" height="32" viewBox="0 0 25 32"><path d="M2 2L2 25L8 20L13 30L18 27L13 18L23 18Z" fill="#398cff" stroke="white" stroke-width="2"/></svg><span></span>'
      d.documentElement.append(host)
    }
    const r = el.getBoundingClientRect()
    host.style.setProperty('left', `${Math.max(0, Math.min(w.innerWidth - 26, r.left + r.width / 2))}px`, 'important')
    host.style.setProperty('top', `${Math.max(0, Math.min(w.innerHeight - 34, r.top + r.height / 2))}px`, 'important')
  }
  try {
    if (p.action === 'wait') {
      const deadline = Date.now() + p.timeoutMs
      do {
        if (location.href !== p.expectedUrl) return fail('browser_url_changed')
        if (document.readyState !== 'loading' && (!p.selector || visible(locate()))) return { ok: true, ready: true }
        await sleep(50)
      } while (Date.now() < deadline)
      return fail('browser_wait_timeout')
    }
    if (p.action === 'settle') {
      // Pages keep building after they report ready; wait until their content stops changing.
      const Observer = globalThis.MutationObserver
      if (typeof Observer !== 'function' || !document.documentElement) return { ok: true, settled: false }
      const deadline = Date.now() + (p.timeoutMs || 1500),
        quiet = p.quietMs || 200
      let changed = Date.now()
      const observer = new Observer(() => (changed = Date.now()))
      observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
      try {
        while (Date.now() < deadline) {
          await sleep(50)
          if (document.readyState !== 'loading' && Date.now() - changed >= quiet) return { ok: true, settled: true }
        }
        return { ok: true, settled: false }
      } finally {
        observer.disconnect()
      }
    }
    if (document.readyState === 'loading') return fail('browser_page_not_ready')
    const operation = p.operation || p.action
    // A scan only lists elements, so its selector is a filter and may match many of them or none.
    const roots =
      p.action === 'scan' ? resolveAll(p.selector) : [operation === 'press' && !p.selector ? focused() : locate()]
    const el = roots[0]
    if (!el && !(p.action === 'scan' && p.selector)) return fail('browser_target_missing_or_ambiguous')
    if (p.action === 'scan') {
      const found = walk(roots),
        query = normalize(p.query).toLocaleLowerCase(),
        offset = p.offset || 0,
        limit = p.limit || 80
      const semanticCounts = new Map()
      if (documentUrlMatchesBrowser && el === document.body && !found.traversalLimited) {
        for (const node of found.nodes) {
          if (!visible(node)) continue
          const candidateRole = role(node),
            candidateName = name(node)
          if (!/^[a-z]+$/u.test(candidateRole) || !candidateName) continue
          const key = JSON.stringify([candidateRole, candidateName])
          semanticCounts.set(key, (semanticCounts.get(key) || 0) + 1)
        }
      }
      const roleOf = new Map()
      const matches = found.nodes.filter(node => {
        if (!visible(node)) return false
        const r = listedRole(node)
        if (!r) return false
        roleOf.set(node, r)
        return (
          !query ||
          `${r} ${name(node)} ${attr(node, 'id')} ${attr(node, 'placeholder')}`.toLocaleLowerCase().includes(query)
        )
      })
      // Menus of header, footer and sidebars are many and rarely the goal: list them after the
      // content, so that a short list shows the fields, buttons and links that matter.
      const chromeLink = node => {
        if (roleOf.get(node) !== 'link' || !node.closest) return false
        if (node.closest('nav,aside,[role="navigation"],[role="complementary"]')) return true
        const edge = node.closest('header,footer,[role="banner"],[role="contentinfo"]')
        return !!edge && !edge.closest('main,article,section,[role="main"]')
      }
      const menu = matches.filter(chromeLink)
      if (menu.length && menu.length < matches.length) {
        const last = new Set(menu),
          content = matches.filter(node => !last.has(node))
        matches.splice(0, matches.length, ...content, ...menu)
      }
      const navigationFrom = menu.length && menu.length < matches.length ? matches.length - menu.length : null
      let responseBytes = 0
      const candidates = matches.slice(offset, offset + limit).map(node => {
        const listed = roleOf.get(node)
        const result = {
          // Error documents remain inspectable but cannot offer action references.
          ...(documentUrlMatchesBrowser ? { ref: observe(node) } : {}),
          role: listed,
          // Messages and controls without a role are described by what they show.
          name: name(node) || (['clickable', 'alert', 'status'].includes(listed) ? ownText(node).slice(0, 200) : ''),
          tag: tag(node),
          disabled: !!disabled(node),
          editable: !node.readOnly && !disabled(node) && textEntry(node),
        }
        if (result.name.length > 1000) {
          result.name = ''
          result.nameOmitted = true
        }
        if (
          listed === role(node) &&
          result.name &&
          semanticCounts.get(JSON.stringify([result.role, result.name])) === 1
        ) {
          const selector = `role=${result.role}[name=${JSON.stringify(result.name)}]`
          if (selector.length <= 300) result.selector = selector
        }
        if (!result.name && !result.nameOmitted) {
          // An unlabelled control is still told apart by its field name or id.
          const hint = normalize(attr(node, 'name') || attr(node, 'id')).slice(0, 60)
          if (hint) result.hint = hint
        }
        const kind = tag(node) === 'input' ? node.type : ''
        if (kind && textEntry(node) && kind !== 'text') result.type = kind
        if (['checkbox', 'radio', 'switch'].includes(listed))
          result.checked = node.checked !== undefined ? !!node.checked : attr(node, 'aria-checked') === 'true'
        // Whether a field holds something is state; what it holds stays on the page.
        if (textEntry(node) || tag(node) === 'select')
          result.filled = !!(node.isContentEditable ? normalize(node.textContent) : node.value)
        if (node.required) result.required = true
        if (attr(node, 'aria-expanded')) result.expanded = attr(node, 'aria-expanded') === 'true'
        if (attr(node, 'href') && attr(node, 'href').length <= 4096) result.href = attr(node, 'href')
        if (tag(node) === 'select') {
          result.options = Array.from(node.options)
            .slice(0, 40)
            .map(option => ({ value: option.value, label: option.label, disabled: option.disabled }))
          result.optionsTruncated = node.options.length > 40
          // The current choice is one of the listed options, not something a person typed.
          const chosen = node.selectedOptions?.[0] || node.options[node.selectedIndex]
          if (chosen) result.selected = normalize(chosen.label).slice(0, 120)
        }
        return result
      })
      const elements = []
      for (const candidate of candidates) {
        if (JSON.stringify(candidate).length > 8000) {
          delete candidate.options
          delete candidate.href
          candidate.detailsOmitted = true
        }
        const length = JSON.stringify(candidate).length
        if (responseBytes + length > 24000 && elements.length) break
        elements.push(candidate)
        responseBytes += length
      }
      const nextOffset = offset + elements.length < matches.length ? offset + elements.length : null
      const wholePage = documentUrlMatchesBrowser && el === document.body
      const remembered = state().blocker
      // The element that stopped the last click is reported even when it is not a fixed layer.
      const blocking =
        remembered && remembered.isConnected && visible(remembered) ? { layer: remembered, coversCenter: true } : null
      if (!blocking) state().blocker = null
      const overlay = wholePage ? blocking || findOverlay() : null
      // A short look at the content tells whether an action had the intended result.
      const main = wholePage
        ? Array.from(document.querySelectorAll?.('main,[role="main"],article') || []).find(rendered) || document.body
        : null
      return {
        ok: true,
        version: 1,
        url: documentUrl,
        documentUrl,
        browserUrl: p.expectedUrl,
        documentUrlMatchesBrowser,
        observationOnly: !documentUrlMatchesBrowser,
        title: document.title,
        ...(overlay ? { overlay: { ...layerSummary(overlay.layer), coversCenter: overlay.coversCenter } } : {}),
        ...(main ? { excerpt: normalize(main.innerText || main.textContent).slice(0, 400) } : {}),
        elements,
        total: matches.length,
        // From this position on the list holds menu links only.
        ...(navigationFrom !== null ? { navigationFrom } : {}),
        offset,
        nextOffset,
        truncated: nextOffset !== null || found.traversalLimited,
        visited: found.visited,
        frames: found.frames,
        limitations: [
          'closed_shadow_roots_not_exposed',
          ...(found.traversalLimited ? ['scan_visit_limit_use_selector_or_query'] : []),
        ],
        vision: {
          automatic: false,
          availableVia: 'browser_screenshot + image_analyze',
          reason: found.frames.length
            ? 'inaccessible_frame'
            : found.nodes.some(node => tag(node) === 'canvas' && visible(node))
              ? 'canvas_present'
              : null,
        },
      }
    }
    if (p.action === 'read') {
      const text = String(el.innerText || el.textContent || ''),
        max = p.maxChars || 20000,
        offset = Math.min(p.offset || 0, text.length)
      let end = Math.min(text.length, offset + max)
      // Prefer whole lines while still advancing across a long unbroken paragraph.
      if (end < text.length) {
        const boundary = text.lastIndexOf('\n', end)
        if (boundary > offset) end = boundary + 1
        // A JSON string must not end halfway through an astral Unicode character.
        if (end > offset && /[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) {
          end = end - 1 > offset ? end - 1 : Math.min(text.length, end + 1)
        }
      }
      let first = 2166136261,
        second = 5381
      for (let index = 0; index < text.length; index++) {
        const unit = text.charCodeAt(index)
        first = Math.imul(first ^ unit, 16777619)
        second = Math.imul(second, 33) ^ unit
      }
      const links = []
      const seen = new Set()
      for (const anchor of document.querySelectorAll('a[href]')) {
        try {
          const url = new URL(anchor.getAttribute('href'), document.baseURI)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || seen.has(url.href))
            continue
          seen.add(url.href)
          links.push({ url: url.href, title: normalize(anchor.innerText || anchor.textContent).slice(0, 300) })
          if (links.length >= 200) break
        } catch {
          /* Malformed page links are data, not failed research. */
        }
      }
      const meta = name =>
        document.querySelector(`meta[property="${name}"],meta[name="${name}"]`)?.content?.slice(0, 160) || null
      return {
        ok: true,
        url: documentUrl,
        documentUrl,
        browserUrl: p.expectedUrl,
        documentUrlMatchesBrowser,
        observationOnly: !documentUrlMatchesBrowser,
        title: document.title,
        text: text.slice(offset, end),
        truncated: end < text.length,
        offset,
        totalChars: text.length,
        nextOffset: end < text.length ? end : null,
        snapshotId: `${text.length}:${first >>> 0}:${second >>> 0}`,
        links,
        publishedAt: meta('article:published_time') || meta('datePublished') || meta('date'),
        updatedAt: meta('article:modified_time') || meta('dateModified'),
      }
    }
    // Say why a target cannot be used, so that the next step can deal with exactly that.
    if (!visible(el)) return fail('browser_target_hidden')
    if (disabled(el)) return fail('browser_target_disabled')
    if (!['click', 'press'].includes(operation) && (el.readOnly || attr(el, 'aria-readonly') === 'true'))
      return fail('browser_target_readonly')
    const target = surface(el)
    const blockedCode = () => {
      const blocked = obstruction(el)
      if (!blocked) return null
      state().blocker = blocked.hit ? layerOf(blocked) : null
      return blocked.outside ? 'browser_target_outside_viewport' : 'browser_target_covered'
    }
    const boundsOf = () => {
      const r = target.getBoundingClientRect()
      return JSON.stringify([r.left, r.top, r.width, r.height])
    }
    if (p.action === 'prepare') {
      if (operation === 'click') target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      const s = state(),
        print = fingerprint(el),
        signature = boundsOf(),
        previous = s.prepared
      s.prepared = { el, signature, fingerprint: print, operation }
      markPointer(target)
      if (operation === 'click') {
        const code = blockedCode()
        if (code) return fail(code)
        // Two equal measurements in a row: the target has stopped moving.
        if (!previous || previous.el !== el || previous.signature !== signature || previous.fingerprint !== print)
          return fail('browser_target_moving')
        s.blocker = null
      }
      return { ok: true, ready: true, ref: observe(el) }
    }
    if (p.action === 'click') {
      const code = blockedCode()
      if (code) return fail(code)
      if (p.prepared) {
        const previous = state().prepared
        if (
          !previous ||
          previous.el !== el ||
          previous.signature !== boundsOf() ||
          previous.fingerprint !== fingerprint(el)
        )
          return fail('browser_target_moving')
      }
      // No await between native admission and effect; never auto-retry this phase.
      markPointer(target)
      if (!el.isConnected || !visible(el) || disabled(el) || !hitTarget(el))
        return fail('browser_target_not_actionable')
      pointerSequence(target)
      target.click()
      return { ok: true, clicked: true }
    }
    if (p.action === 'press') {
      if (!Object.hasOwn(keys, p.key)) return fail('browser_key_unsupported')
      markPointer(target)
      return { ok: true, pressed: p.key, effect: pressKey(el, p.key) }
    }
    if (p.action === 'fill' || p.action === 'select') {
      const w = view(el),
        select = el instanceof w.HTMLSelectElement,
        editable = el.isContentEditable
      if (
        p.action === 'select'
          ? !select
          : !(el instanceof w.HTMLInputElement || el instanceof w.HTMLTextAreaElement || editable)
      )
        return fail('browser_target_type_invalid')
      if (
        el instanceof w.HTMLInputElement &&
        ['file', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type)
      )
        return fail('browser_target_type_invalid')
      let value = p.value
      if (select) {
        // An option is chosen by its value or, as a person would, by its visible label.
        const usable = Array.from(el.options).filter(option => !option.disabled && !option.parentElement?.disabled),
          wanted = normalize(p.value).toLocaleLowerCase(),
          option =
            usable.find(candidate => candidate.value === p.value) ||
            usable.find(candidate => normalize(candidate.label).toLocaleLowerCase() === wanted)
        if (!option) return fail('browser_option_missing')
        value = option.value
      }
      markPointer(el)
      try {
        el.focus?.({ preventScroll: true })
      } catch {
        /* Not focusable. */
      }
      if (editable) {
        // Rich-text editors track typed input, not replaced nodes: insert the text as an edit first.
        let inserted = false
        try {
          const d = doc(el),
            selection = w.getSelection?.(),
            range = d.createRange?.()
          if (selection && range && d.execCommand) {
            range.selectNodeContents(el)
            selection.removeAllRanges()
            selection.addRange(range)
            inserted = p.value ? d.execCommand('insertText', false, p.value) : d.execCommand('delete')
          }
        } catch {
          inserted = false
        }
        if (!inserted || normalize(el.innerText || el.textContent) !== normalize(p.value)) el.textContent = p.value
      } else {
        const prototype = select
          ? w.HTMLSelectElement.prototype
          : el instanceof w.HTMLInputElement
            ? w.HTMLInputElement.prototype
            : w.HTMLTextAreaElement.prototype
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
        if (!setter) return fail('browser_setter_unavailable')
        setter.call(el, value)
      }
      el.dispatchEvent(new w.Event('input', { bubbles: true, composed: true }))
      el.dispatchEvent(new w.Event('change', { bubbles: true, composed: true }))
      const applied = editable ? normalize(el.innerText || el.textContent) === normalize(p.value) : el.value === value
      if (!applied) return { ok: false, applied, code: 'browser_value_not_applied' }
      // The usual way to send a search box or login form: Enter in the field just filled.
      return { ok: true, applied, ...(p.submit === true && !select ? { submitted: pressKey(el, 'Enter') } : {}) }
    }
    return fail('browser_action_unknown')
  } catch (error) {
    return fail(/^browser_[a-z_]+$/u.test(error.message) ? error.message : 'browser_selector_invalid')
  }
}
