import { describe, it, expect } from 'vitest'
import { focusedTools, cleanLocalHistory } from '@/services/inference/focusedTools'
import type { WireMessage } from '@/services/inference/types'
import {
  holdRuntimeStatusPrefix,
  isRuntimeStatusEcho,
  withoutRuntimeStatusParagraphs,
} from '@/services/inference/localResponseGuard'
import { isTextToolOutput, textToolNames } from '@/services/inference/textToolGuard'
import { toOpenAITools } from '@/services/tools/registry'

const pool = [
  'project_get_state',
  'workspace_get',
  'fs_list',
  'fs_read',
  'fs_search',
  'fs_write',
  'workflow_get',
  'goal_report',
  'agent_assist_status',
  'os_environment',
  'browser_status',
  'browser_open',
  'browser_dom_read',
  'browser_dom_scan',
].map(name => ({ type: 'function' as const, function: { name, description: name, parameters: { type: 'object' } } }))
describe('focused local tool context', () => {
  it('reuses an equivalent empty catalog search and keeps explicit selection available', async () => {
    const focus = focusedTools('Kamera prüfen')
    focus.select(pool)
    const context = { projectId: 'project' }
    expect(await focus.selector.execute({ query: 'kamera webcam' }, context)).toMatchObject({
      total: 0,
      code: 'tool_catalog_no_match',
      nextOffset: null,
    })
    expect(await focus.selector.execute({ query: 'camera' }, context)).toMatchObject({
      total: 0,
      code: 'tool_catalog_no_match',
      reused: true,
    })
    expect(await focus.selector.execute({ names: ['browser_status'] }, context)).toMatchObject({
      selected: ['browser_status'],
    })
  })
  it.each([6, 8])('keeps opening and scanning available for an internal browser task at budget %s', budget => {
    const delegation = ['agent_assist', 'agent_assist_status', 'agent_assist_stop'].map(name => ({
      type: 'function' as const,
      function: { name, description: 'Delegate browser tasks', parameters: { type: 'object' } },
    }))
    const selected = focusedTools('Internen Browser und dessen Tools testen bitte', () => [])
      .select([...toOpenAITools(), ...delegation], [], budget)
      .map(tool => tool.function.name)
    expect(selected).toContain('browser_open')
    expect(selected).toContain('browser_dom_scan')
    expect(selected).toHaveLength(budget + 2)
    expect(selected.some(name => name.startsWith('os_'))).toBe(false)
  })
  it.each([6, 8])('prioritizes an eligible recovery tool over stale selected reads at budget %s', budget => {
    const requested = ['browser_status', 'browser_dom_scan', 'browser_dom_read', 'os_environment', 'fs_list', 'fs_read']
    const focus = focusedTools('Internen Browser und dessen Tools testen bitte', () => [], requested)
    const selected = focus.select(pool, [], budget, ['browser_open']).map(tool => tool.function.name)
    expect(selected[0]).toBe('browser_open')
    expect(selected).toHaveLength(budget + 2)
    expect(focus.selected()).toEqual(requested)
  })
  it('reserves browser prerequisites when five pinned tools and highly ranked reads compete for eight slots', () => {
    const objective = 'Internen Browser und dessen Tools testen bitte'
    const pinned = ['agent_assist', 'agent_assist_status', 'agent_assist_stop', 'goal_report', 'goal_read_result']
    const definitions = [
      ...pool.map(tool => ({
        ...tool,
        function: {
          ...tool.function,
          description: ['browser_status', 'browser_dom_read'].includes(tool.function.name)
            ? objective
            : tool.function.description,
        },
      })),
      ...pinned
        .filter(name => !pool.some(tool => tool.function.name === name))
        .map(name => ({
          type: 'function' as const,
          function: { name, description: name, parameters: { type: 'object' } },
        })),
      {
        type: 'function' as const,
        function: { name: 'browser_screenshot', description: objective, parameters: { type: 'object' } },
      },
    ]
    const selected = focusedTools(objective, () => [])
      .select(definitions)
      .map(tool => tool.function.name)
    expect(selected).toEqual(expect.arrayContaining([...pinned, 'browser_open', 'browser_dom_scan']))
    expect(selected).toHaveLength(10)
  })
  it('bounds recovery priority to two distinct eligible browser tools without persisting it as a user selection', () => {
    const focus = focusedTools('Read files', () => [], ['fs_read'])
    const selected = focus
      .select(pool, [], 3, [
        'fs_write',
        'browser_missing',
        'browser_open',
        'browser_open',
        'browser_dom_scan',
        'browser_status',
      ])
      .map(tool => tool.function.name)
    expect(selected).toEqual(['browser_open', 'browser_dom_scan', 'fs_read', 'context_read_history', 'tools_select'])
    expect(focus.selected()).toEqual(['fs_read'])
    expect(focus.select(pool, [], 3).map(tool => tool.function.name)[0]).toBe('fs_read')
  })
  it('never restores a browser prerequisite or recovery action removed from the eligible pool', () => {
    const eligible = pool.filter(tool => tool.function.name !== 'browser_open')
    const focus = focusedTools('Internen Browser und dessen Tools testen bitte', () => [])
    const selected = focus.select(eligible, [], 6, ['browser_open']).map(tool => tool.function.name)
    expect(selected).not.toContain('browser_open')
    expect(selected).toContain('browser_dom_scan')
    expect(focus.select([], [], 6, ['browser_open'])).toEqual([])
  })
  it.each([
    'Recherchiere bitte die aktuellen Strompreise',
    'Kannst du im Internet nach WebView2 suchen?',
    'Google mal nach der Adresse',
    'Mach eine Websuche zu Tauri 3',
  ])('offers search and reading first for the research request "%s"', objective => {
    for (const budget of [6, 8]) {
      const selected = focusedTools(objective, () => [])
        .select(toOpenAITools(), [], budget)
        .map(tool => tool.function.name)
      expect(selected).toEqual(expect.arrayContaining(['web_search', 'web_read']))
      expect(selected.some(name => name.startsWith('os_'))).toBe(false)
    }
  })
  it('keeps a web lookup available for questions that never mention the web, behind every better match', () => {
    const usage = toOpenAITools()
      .filter(tool => tool.function.name.startsWith('fs_'))
      .map(tool => ({ name: tool.function.name, calls: 50, successes: 50, failures: 0, durationMs: 1 }))
    expect(usage.length).toBeGreaterThan(6)
    for (const budget of [6, 8]) {
      const selected = focusedTools('Wer hat gestern in der Bundesliga gewonnen?', () => [])
        .select(toOpenAITools(), usage, budget)
        .map(tool => tool.function.name)
      expect(selected).toEqual(expect.arrayContaining(['web_search', 'web_read']))
    }
    const files = focusedTools('Lies die Datei README', () => [])
      .select([...pool, ...toOpenAITools().filter(tool => tool.function.name.startsWith('web_'))])
      .map(tool => tool.function.name)
    expect(files).toContain('fs_read')
    expect(files.slice(0, files.indexOf('fs_read'))).not.toContain('web_search')
  })
  it('finds web research through the tool catalog', async () => {
    const focus = focusedTools('Hallo', () => [])
    focus.select(toOpenAITools())
    for (const query of ['recherche', 'recherchieren', 'websuche', 'research online'])
      expect(await focus.selector.execute({ query }, { projectId: 'project' })).toMatchObject({
        available: expect.arrayContaining([expect.objectContaining({ name: 'web_search' })]),
      })
  })
  it('does not offer an external OS browser just because its description mentions the internal browser', () => {
    const definitions = [
      ...pool,
      {
        type: 'function' as const,
        function: {
          name: 'os_open_url',
          description: 'Internen Browser und dessen Tools testen bitte',
          parameters: {},
        },
      },
    ]
    const implicit = focusedTools('Internen Browser und dessen Tools testen bitte', () => [])
      .select(definitions)
      .map(tool => tool.function.name)
    expect(implicit).not.toContain('os_open_url')
    const explicit = focusedTools('Internen Browser und dessen Tools testen bitte', () => [], ['os_open_url'])
      .select(definitions)
      .map(tool => tool.function.name)
    expect(explicit).toContain('os_open_url')
  })
  describe('page controls', () => {
    const all = toOpenAITools()
    const offered = (objective: string, history: WireMessage[] = [], budget = 8) =>
      focusedTools(objective, () => history)
        .select(all, [], budget)
        .map(tool => tool.function.name)
    const controls = [
      'browser_open',
      'browser_dom_scan',
      'browser_click',
      'browser_fill',
      'browser_select',
      'browser_dom_read',
    ]
    const browserResult = (name: string, id: string): WireMessage[] => [
      { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] },
      { role: 'tool', name, tool_call_id: id, content: '{"ok":true}' },
    ]
    const opened: WireMessage[] = [
      { role: 'user', content: 'Öffne example.com' },
      ...browserResult('browser_open', 'c1'),
      { role: 'assistant', content: 'Die Seite ist offen.' },
    ]

    // A task that names a page but none of the words browser, web or Seite got no way to click or type.
    it.each([
      'Melde mich auf http://127.0.0.1:8080/ für den Newsletter an: E-Mail test@example.com, Land Österreich.',
      'Gehe auf http://127.0.0.1:8080/ und lege den Bohrhammer in den Warenkorb.',
      'Fülle das Kontaktformular auf https://example.org/kontakt/index.html aus und sende es ab.',
      'Wähle im Shop www.werkzeugwelt.de die Sortierung "Preis aufsteigend" aus.',
      'Bestelle bei shop.example.de den Newsletter ab.',
      'Öffne die Website example.com und klicke auf Kontakt.',
      'Suche im Browser nach einem Akkuschrauber.',
    ])('offers every page control for "%s"', objective => {
      const names = offered(objective)
      expect(names).toEqual(expect.arrayContaining(controls))
      expect(names.some(name => name.startsWith('os_'))).toBe(false)
      expect(names).toHaveLength(10)
    })

    it('offers the plain reader next to the controls when a page is named', () => {
      expect(offered('Fasse https://example.com/artikel zusammen.')).toEqual(
        expect.arrayContaining(['web_read', 'browser_open', 'browser_dom_read'])
      )
      // A search task keeps both lookup tools in front.
      expect(offered('Recherchiere auf https://example.com die aktuellen Preise').slice(0, 2)).toEqual([
        'web_search',
        'web_read',
      ])
    })

    it('keeps the controls on offer while a browser session is open', () => {
      const followUp = ['browser_dom_scan', 'browser_click', 'browser_fill', 'browser_select']
      for (const objective of ['Klick auf Kontakt.', 'Wähle Österreich aus.', 'Und jetzt absenden.'])
        expect(offered(objective, opened).slice(0, 4)).toEqual(followUp)
      expect(offered('Klick auf Kontakt.')).not.toContain('browser_click')
      // A status query opens nothing, and closing ends the session.
      expect(offered('Und jetzt absenden.', [...opened, ...browserResult('browser_status', 'c2')]).slice(0, 4)).toEqual(
        followUp
      )
      expect(offered('Und jetzt absenden.', browserResult('browser_status', 'c1'))).not.toContain('browser_click')
      expect(offered('Und jetzt absenden.', [...opened, ...browserResult('browser_close', 'c2')])).not.toContain(
        'browser_click'
      )
      // Twelve messages later the session no longer decides.
      const later = Array.from({ length: 12 }, (_, index): WireMessage => ({ role: 'user', content: `Notiz ${index}` }))
      expect(offered('Und jetzt absenden.', [...opened, ...later])).not.toContain('browser_click')
    })

    it('leaves another kind of task its tools although a browser session is open', () => {
      const file = offered('Lies die Datei README.md im Projekt.', opened)
      expect(file).toContain('fs_read')
      expect(file.some(name => name.startsWith('browser_'))).toBe(false)
      const desktop = offered('Mach einen Screenshot vom Desktop.', opened)
      expect(desktop).not.toContain('browser_fill')
      expect(offered('Recherchiere die aktuellen Strompreise', opened).slice(0, 2)).toEqual(['web_search', 'web_read'])
    })

    it('does not take a file task or an e-mail address for a page', () => {
      const edit = offered('Ersetze in config.ts die URL https://api.example.com durch https://api2.example.com')
      expect(edit).toContain('fs_search')
      expect(edit).not.toContain('browser_click')
      expect(offered('Lade https://example.com/data.json herunter und speichere es im Projektordner')).not.toContain(
        'browser_fill'
      )
      expect(offered('Erstelle eine Webseite mit HTML und CSS als Datei index.html')).not.toContain('browser_click')
      const mail = offered('Schreibe eine Mail an max@firma.de mit dem Betreff Angebot')
      expect(mail.some(name => name.startsWith('browser_'))).toBe(false)
      // An external browser is reached through the desktop, not through the internal page controls.
      const external = offered('Öffne https://example.com in Chrome und klicke auf Kontakt')
      expect(external).not.toContain('browser_fill')
      expect(external.some(name => name.startsWith('os_'))).toBe(true)
    })

    const programs = ['os_app_open', 'os_list_windows', 'os_ui_read', 'os_ui_action', 'os_window_control']
    it.each([
      'Öffne den Editor und schreibe eine Notiz',
      'Starte Excel',
      'Klicke im Programm Lager auf Speichern',
      'Minimiere alle Fenster',
      'Verschiebe das Fenster auf den anderen Bildschirm',
    ])('offers the program controls together: %s', objective => {
      for (const budget of [6, 8]) expect(offered(objective, [], budget)).toEqual(expect.arrayContaining(programs))
    })

    it('offers the system terminal when the task names it', () => {
      expect(offered('Zeige mir per PowerShell die freien Laufwerke', [], 6)).toContain('os_terminal_run')
      expect(offered('Führe im Terminal den Befehl ipconfig aus')).toContain('os_terminal_run')
    })

    it('continues in the opened program and leaves other tasks alone', () => {
      const program: WireMessage[] = [...opened, ...browserResult('os_ui_read', 'c3')]
      expect(offered('Und jetzt auf Speichern klicken.', program)).toEqual(expect.arrayContaining(programs))
      expect(offered('Und jetzt auf Speichern klicken.', opened)).not.toContain('os_ui_action')
      expect(offered('Schreibe ein Programm in Python')).not.toContain('os_ui_action')
      expect(offered('Öffne example.com und klicke auf Anmelden')).not.toContain('os_app_open')
    })

    it('fits opening, scanning, clicking and typing into the small budget', () => {
      const names = offered('Melde mich auf http://127.0.0.1:8080/ für den Newsletter an.', [], 6)
      expect(names.slice(0, 4)).toEqual(['browser_open', 'browser_dom_scan', 'browser_click', 'browser_fill'])
      expect(names).toHaveLength(8)
      expect(offered('Klick auf Kontakt.', opened, 6).slice(0, 3)).toEqual([
        'browser_dom_scan',
        'browser_click',
        'browser_fill',
      ])
    })
  })
  it('offers DOM scanning for web tasks before visual fallback', () => {
    const selected = focusedTools('browser web website', () => [])
      .select(pool)
      .map(tool => tool.function.name)
    expect(selected).toContain('browser_dom_scan')
    expect(selected).not.toContain('browser_screenshot')
  })
  it('keeps delegation start, status and stop when requested file tools fill the budget', async () => {
    const names = [
      'agent_assist',
      'agent_assist_status',
      'agent_assist_stop',
      'goal_report',
      'goal_read_result',
      ...Array.from({ length: 20 }, (_, index) => `fs_read_${index}`),
    ]
    const definitions = names.map(name => ({
      type: 'function' as const,
      function: { name, description: 'file project read', parameters: { type: 'object' } },
    }))
    const focus = focusedTools('Read all project files', () => [])
    focus.select(definitions)
    await focus.selector.execute({ names: names.slice(5, 10) }, { projectId: 'p' })
    const selected = focus.select(definitions).map(tool => tool.function.name)
    expect(selected).toEqual(expect.arrayContaining(names.slice(0, 5)))
    expect(selected).toContain('tools_select')
    expect(selected).toContain('context_read_history')
    expect(selected).toHaveLength(10)
  })
  it('finds exact archive indices without exposing system instructions or guessing offsets', async () => {
    const archive: WireMessage[] = [
      { role: 'system', content: 'Needle private policy' },
      ...Array.from({ length: 10 }, (_, index) => ({
        role: 'user' as const,
        content: `Needle /exact/file-${index}.txt`,
      })),
    ]
    const focus = focusedTools('history', () => archive)
    const first = await focus.reader.execute({ query: 'needle' }, { projectId: 'p' })
    expect(first).toMatchObject({
      matches: Array.from({ length: 8 }, (_, index) => ({ index: index + 1, role: 'user' })),
      nextOffset: 9,
    })
    expect(JSON.stringify(first)).not.toContain('private policy')
    expect(JSON.stringify(first)).not.toContain('/exact/')
    expect(await focus.reader.execute({ query: 'needle', offset: 9 }, { projectId: 'p' })).toMatchObject({
      matches: [{ index: 9 }, { index: 10 }],
      nextOffset: null,
    })
    expect(await focus.reader.execute({ index: 10 }, { projectId: 'p' })).toMatchObject({
      text: 'Needle /exact/file-9.txt',
    })
    await expect(focus.reader.execute({ index: 0 }, { projectId: 'p' })).rejects.toThrow('gültige Indizes')
    await expect(focus.reader.execute({ index: 1, query: 'needle' }, { projectId: 'p' })).rejects.toThrow('wählen')
    await expect(focus.reader.execute({ offset: -1 }, { projectId: 'p' })).rejects.toThrow('Archivsuche')
  })
  it('retains exact selected IDs on resume but drops permissions revoked from the current pool', () => {
    const focus = focusedTools('read', undefined, ['fs_write', 'does_not_exist'])
    const names = focus.select(pool).map(tool => tool.function.name)
    expect(names).toContain('fs_write')
    expect(names).not.toContain('does_not_exist')
    expect(focus.selected()).toEqual(['fs_write'])
    focus.select(pool.filter(tool => tool.function.name !== 'fs_write'))
    expect(focus.selected()).toEqual([])
  })
  it('searches and retrieves original tool arguments even with empty assistant prose', async () => {
    const calls = [
      { id: 'exact', type: 'function' as const, function: { name: 'fs_write', arguments: '{"path":"src/Ä.ts"}' } },
    ]
    const focus = focusedTools('read', () => [{ role: 'assistant', content: '', tool_calls: calls }])
    expect(await focus.reader.execute({ query: 'src/Ä.ts' }, { projectId: 'p' })).toMatchObject({
      matches: [{ index: 0 }],
    })
    const original = (await focus.reader.execute({ index: 0 }, { projectId: 'p' })) as { text: string }
    expect(JSON.parse(original.text)).toEqual({ content: '', tool_calls: calls })
  })
  it('retrieves huge JSON and long Unicode lines exactly through bounded explicit fragments', async () => {
    const path = '/projekte/' + 'nested/'.repeat(700) + 'e\u0301📁.ts'
    const json = JSON.stringify({ path, output: 'x'.repeat(9000) })
    const prose = `first line\n${path}\nlast line`
    const focus = focusedTools('read', () => [
      { role: 'tool', tool_call_id: 'a', content: json },
      { role: 'assistant', content: prose },
    ])
    for (const [index, expected] of [json, prose].entries()) {
      let offset: number | null = 0
      let result = ''
      do {
        const page = (await focus.reader.execute({ index, offset, limit: 4000 }, { projectId: 'p' })) as {
          text: string
          nextOffset: number | null
          fragmentOnly: boolean
        }
        expect(page.text.length).toBeLessThanOrEqual(4000)
        expect(page.fragmentOnly).toBe(true)
        expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]/u)
        result += page.text
        offset = page.nextOffset
      } while (offset !== null)
      expect(result).toBe(expected)
    }
    await expect(focus.reader.execute({ index: 0, limit: 90000 }, { projectId: 'p' })).rejects.toThrow(
      'Abschnittsgröße'
    )
  })
  it.each([
    'Die nächste Modellrunde wurde unterbrochen: Tokenzählung und Kontextprüfung · HTTP 200: erfolgreich. Tokenbudget: Eingabe (gezählt) 28.000 · Kontext 43.000 · Ausgabelimit 7.000.',
    'Die lokale Modellrunde 2 wurde vor dem Abschluss unterbrochen: HTTP 400\nDer bisherige Arbeitsfortschritt bleibt erhalten (1 Tool-Aufruf erfolgreich).',
    'Der Auftrag wurde in einen bereinigten Fortsetzungsstatus überführt.',
    'Die lokale Modellrunde 1 wurde vor dem Abschluss Untergrenze erreicht: Tokenzählung und Kontextprüfung · HTTP 503: Nicht ausreichend Ressourcen. Der Tokenbudgetstand ist: Eingabe (gezählt) 25.750 · Kontext 40.000 · Ausgabe 6.000.',
    'Der Auftrag wurde in einen bereinigten Fortsetzungsrunde überführt.',
  ])('removes a status-shaped assistant echo from requests, but never user or tool evidence: %s', content => {
    const receipt: WireMessage = {
      role: 'assistant',
      content,
      tool_calls: [{ id: 'receipt', type: 'function', function: { name: 'project_get_state', arguments: '{}' } }],
    }
    const input: WireMessage[] = [
      { role: 'assistant', content },
      { role: 'user', content },
      { role: 'tool', content, tool_call_id: 'receipt' },
      receipt,
    ]
    expect(isRuntimeStatusEcho(content)).toBe(true)
    expect(cleanLocalHistory(input)).toEqual(input.slice(1))
    expect(input).toHaveLength(4)
    for (let end = 1; end <= content.length; end++) expect(holdRuntimeStatusPrefix(content.slice(0, end))).toBe(true)
  })
  it('keeps quoted status explanations and releases normal sentence prefixes', () => {
    expect(isRuntimeStatusEcho('Die nächste Modellrunde verwendet den vorhandenen Kontext.')).toBe(false)
    expect(isRuntimeStatusEcho('> Die nächste Modellrunde wurde unterbrochen: HTTP 200')).toBe(false)
    expect(isRuntimeStatusEcho('Die Meldung bedeutet nicht, dass der Auftrag erfolgreich war.')).toBe(false)
    expect(holdRuntimeStatusPrefix('Die Antwort lautet: 42.')).toBe(false)
  })
  it('recognizes paraphrased diagnostics after ordinary commentary, but not fenced or quoted examples', () => {
    const status =
      'Die lokale Modellrunde 1 wurde vor dem Abschluss Untergrenze erreicht: Tokenzählung und Kontextprüfung · HTTP 503: Nicht ausreichend Ressourcen.'
    const mixed = `Ich prüfe das.\n\n${status}`
    expect(isRuntimeStatusEcho(mixed)).toBe(true)
    expect(holdRuntimeStatusPrefix(mixed)).toBe(true)
    expect(isRuntimeStatusEcho(`Beispiel:\n\n\x60\x60\x60text\n${status}\n\nFortsetzung\n\x60\x60\x60`)).toBe(false)
    expect(isRuntimeStatusEcho(`Das ist ein Zitat:\n\n> ${status}`)).toBe(false)
    expect(
      isRuntimeStatusEcho('Die lokale Modellrunde verarbeitet den vorhandenen Kontext und gibt eine Antwort aus.')
    ).toBe(false)
    const messages: WireMessage[] = [
      { role: 'user', content: 'so jetzt aber' },
      { role: 'assistant', content: mixed },
    ]
    // The diagnostic is removed; the model's own sentence before it stays in the history.
    expect(cleanLocalHistory(messages)).toEqual([messages[0], { role: 'assistant', content: 'Ich prüfe das.' }])
  })
  it('keeps the partial work of an interrupted answer and drops only the host diagnostic and its notes', () => {
    const interrupted = [
      'Ich lese zuerst die Datei.',
      'Die Datei enthält drei Fehler.',
      'Die lokale Modellrunde 2 wurde vor dem Abschluss unterbrochen: Antwortgenerierung: Das Modell hat keinen gültigen, vollständig abgeschlossenen Werkzeugaufruf geliefert.',
      'Diagnose: runtime_tool_contract_rejected; Abschluss: stop; Dauer: 3.0 s; öffentliche Zeichen: 10.',
      'Tool fs_read wurde erfolgreich ausgeführt.\nErgebnis: {"ok":true}',
      'Der bisherige Arbeitsfortschritt bleibt erhalten (1 Tool-Aufrufe erfolgreich, 0 fehlgeschlagen).',
      'Du kannst direkt weiterarbeiten; Luczor liest dabei den aktuellen Zustand erneut ein und wiederholt bereits erfolgreiche Änderungen nicht.',
    ].join('\n\n')
    const messages: WireMessage[] = [
      { role: 'user', content: 'Behebe die Fehler in index.php' },
      { role: 'assistant', content: interrupted },
      { role: 'user', content: 'weiter' },
    ]
    expect(cleanLocalHistory(messages)).toEqual([
      messages[0],
      {
        role: 'assistant',
        content:
          'Ich lese zuerst die Datei.\n\nDie Datei enthält drei Fehler.\n\nTool fs_read wurde erfolgreich ausgeführt.\nErgebnis: {"ok":true}',
      },
      messages[2],
    ])
    // Without a status paragraph nothing is removed.
    const note = 'Du kannst direkt weiterarbeiten; Luczor liest dabei den aktuellen Zustand erneut ein.'
    expect(withoutRuntimeStatusParagraphs(note)).toBe(note)
  })
  it('removes a status paragraph but keeps fenced and quoted copies and the model’s own earlier text', () => {
    const status = 'Die lokale Modellrunde 1 wurde vor dem Abschluss unterbrochen: HTTP 503'
    const ownAnalysis = 'Diagnose: Der Fehler liegt im fehlenden Index der Tabelle orders.'
    const fenced = `\x60\x60\x60text\n${status}\n\x60\x60\x60`
    const quoted = `> ${status}`
    const text = [
      ownAnalysis,
      'Beispiel:',
      fenced,
      quoted,
      status,
      'Diagnose: runtime_stream_failed; Abschluss: stop; Dauer: 1.0 s; öffentliche Zeichen: 3.',
    ].join('\n\n')
    // The model's own "Diagnose:" paragraph comes before the status and stays; the host note after it goes.
    expect(withoutRuntimeStatusParagraphs(text)).toBe([ownAnalysis, 'Beispiel:', fenced, quoted].join('\n\n'))
  })
  it('recognizes XML function-call wrappers without converting arguments into actions', () => {
    const xml =
      '<output>\n<function-call>\n<name>project_get_state</name>\n<arguments>{"include_goals":true}</arguments>\n</function-call>\n</output>'
    expect(isTextToolOutput(xml)).toBe(true)
    expect(textToolNames(xml, ['project_get_state'])).toEqual(['project_get_state'])
    expect(textToolNames(xml, [])).toEqual([])
    expect(isTextToolOutput('Ich prüfe den Zustand mit project_get_state.')).toBe(false)
  })
  it('cleans unsolicited historical protocol text but preserves requested examples and quotations', () => {
    const xml = '<output><function-call><name>project_get_state</name></function-call></output>'
    const status = 'Die nächste Modellrunde wurde unterbrochen: HTTP 200'
    const unsolicited: WireMessage[] = [
      { role: 'user', content: '???' },
      { role: 'assistant', content: xml },
    ]
    expect(cleanLocalHistory(unsolicited)).toEqual([unsolicited[0]])
    const requested: WireMessage[] = [
      { role: 'user', content: 'Erkläre das XML-Beispiel' },
      { role: 'assistant', content: xml },
      { role: 'user', content: `Zitiere wörtlich: ${status}` },
      { role: 'assistant', content: status },
    ]
    expect(cleanLocalHistory(requested)).toEqual(requested)
  })
  it('bounds definitions and allows later selection only from the permitted pool', async () => {
    const focus = focusedTools('Repo und Dateien prüfen')
    expect(focus.select(pool).length).toBeLessThanOrEqual(10)
    expect(focus.select(pool).map(tool => tool.function.name)).toContain('fs_read')
    await focus.selector.execute({ names: ['workflow_get', 'fs_write'] }, { projectId: 'test' })
    expect(focus.select(pool).map(tool => tool.function.name)).toEqual(
      expect.arrayContaining(['workflow_get', 'fs_write', 'goal_report'])
    )
    await expect(focus.selector.execute({ names: ['forbidden'] }, { projectId: 'test' })).rejects.toThrow()
    expect(
      focus.select(pool.filter(tool => tool.function.name !== 'fs_write')).map(tool => tool.function.name)
    ).not.toContain('fs_write')
    expect(focus.select([])).toEqual([])
  })
  it('prioritizes the requested file tools when a small local window limits schemas', () => {
    const selected = focusedTools('Bitte Dateien im Projekt lesen', () => [])
      .select(pool, [], 6)
      .map(tool => tool.function.name)
    expect(selected).toEqual(
      expect.arrayContaining(['fs_list', 'fs_read', 'fs_search', 'context_read_history', 'tools_select'])
    )
    expect(selected).toHaveLength(8)
  })
  it('exposes discovery without silently executing anything', async () => {
    const focus = focusedTools('hi')
    focus.select(pool)
    const catalog = await focus.selector.execute({}, { projectId: 'test' })
    expect(catalog).toMatchObject({
      selected: [],
      available: [...pool.map(tool => ({ name: tool.function.name })), { name: 'tools_select' }],
    })
  })
  it('accepts and discovers an already advertised history reader without duplicate schemas', async () => {
    const focus = focusedTools('history', () => [{ role: 'user', content: 'Original request' }])
    focus.select(pool)
    const page = await focus.selector.execute({ query: 'context_read_history' }, { projectId: 'test' })
    expect(page).toMatchObject({
      available: expect.arrayContaining([
        {
          name: 'context_read_history',
          description: expect.any(String),
          category: expect.any(String),
          path: expect.any(String),
        },
      ]),
    })
    await expect(
      focus.selector.execute({ names: ['context_read_history', 'tools_select'] }, { projectId: 'test' })
    ).resolves.toMatchObject({ selected: ['context_read_history', 'tools_select'] })
    const schemas = focus.select(pool).map(tool => tool.function.name)
    expect(schemas.filter(name => name === 'context_read_history')).toHaveLength(1)
    expect(schemas.filter(name => name === 'tools_select')).toHaveLength(1)
    expect(schemas.length).toBeLessThanOrEqual(10)
    const noArchive = focusedTools('history')
    noArchive.select(pool)
    await expect(
      noArchive.selector.execute({ names: ['context_read_history'] }, { projectId: 'test' })
    ).rejects.toThrow('Unavailable names')
  })
  it('removes exact historical UI failures but preserves tool evidence and user examples', () => {
    const failure =
      'Die lokale Modellrunde 1 wurde vor dem Abschluss unterbrochen: HTTP 400\nDer Auftrag wurde in einen bereinigten Fortsetzungsstand überführt.'
    const prefix =
      'Prüfe zuerst ausschließlich lesend den aktuellen Zustand des unterbrochenen Auftrags. Wiederhole keine Schreibaktionen. Berichte, was bereits nachweisbar erledigt ist und was noch fehlt.\n\nUrsprünglicher Auftrag:\n'
    const messages: WireMessage[] = [
      { role: 'assistant', content: failure },
      { role: 'user', content: failure },
      { role: 'tool', tool_call_id: 'a', content: 'Saved' },
      { role: 'user', content: prefix + prefix + 'test' },
    ]
    const cleaned = cleanLocalHistory(messages)
    expect(cleaned).toHaveLength(3)
    expect(cleaned[0]?.content).toBe(failure)
    expect(cleaned[1]?.content).toBe('Saved')
    expect(cleaned[2]?.content).toBe(prefix + 'test')
    expect(messages).toHaveLength(4)
  })
})
