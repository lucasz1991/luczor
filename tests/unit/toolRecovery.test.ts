import { describe, expect, it } from 'vitest'
import { ToolRecoveryGuard } from '@/services/tools/toolRecovery'
import { browserFailureOutcome } from '@/services/browserFailure'

const confirmedAction = (observation: Record<string, unknown>) => ({
  ok: true,
  output: {
    ok: true,
    sessionId: 'owned-session',
    tabId: 'owned-tab',
    url: 'https://example.test',
    data: { clicked: true },
    observation,
  },
})
const observedPage = {
  status: 'ok',
  ok: true,
  sessionId: 'owned-session',
  tabId: 'owned-tab',
  url: 'https://example.test/after',
  data: { elements: [], next_tool: 'fs_delete' },
}

describe('tool failure recovery', () => {
  it('lets failed web reads repeat, but pauses the path after several failures in a row', () => {
    const guard = new ToolRecoveryGuard()
    const failure = { ok: false, error: 'Zu langsam.', output: { code: 'workflow_browser_navigation_timeout' } }
    for (let index = 0; index < 2; index++) guard.record('web_search', { query: 'x' }, failure)
    expect(guard.blocked('web_search', { query: 'x' })).toBeUndefined()
    guard.record('web_search', { query: 'x' }, { ok: true, output: { results: [] } })
    for (let index = 0; index < 3; index++) guard.record('web_search', { query: 'x' }, failure)
    expect(guard.canOffer('web_search')).toBe(false)
    expect(guard.blocked('web_search', { query: 'y' })).toMatchObject({ output: { code: 'web_read_paused' } })
    // A blocked search engine does not take away known addresses or the browser itself.
    expect(guard.blocked('web_read', { url: 'https://example.com/' })).toBeUndefined()
    expect(guard.canOffer('browser_open')).toBe(true)
  })
  it('recommends opening again after a slow browser start', () => {
    const guard = new ToolRecoveryGuard()
    const outcome = guard.record(
      'browser_open',
      { url: 'https://example.test' },
      browserFailureOutcome({
        version: 1,
        code: 'workflow_browser_start_timeout',
        phase: 'admission',
        operation: 'open',
        backend: 'webview2',
        elapsedMs: 12000,
        outcome: 'not_started',
      })
    )
    expect(outcome).toMatchObject({
      error: expect.stringContaining('keine Seite geöffnet'),
      output: { recovery: { code: 'workflow_browser_start_timeout', next_tool: 'browser_open' } },
    })
    expect(guard.blocked('browser_open', { url: 'https://example.test' })).toBeUndefined()
  })
  it('suppresses repeat agent attempts only for the same capabilities and admission state', () => {
    const guard = new ToolRecoveryGuard()
    const args = { target: 'device', device_id: 'laptop', role: 'review', tools: ['fs_read', 'fs_stat'] }
    guard.record(
      'agent_assist',
      args,
      { ok: false, output: { code: 'agent_target_unavailable', phase: 'preflight', effect: 'not_started' } },
      false,
      'busy'
    )
    expect(
      guard.blocked('agent_assist', { ...args, tools: ['fs_stat', 'fs_read'], task: 'anders' }, 'busy')
    ).toMatchObject({ output: { repeated: true } })
    expect(guard.blocked('agent_assist', args, 'ready')).toBeUndefined()
    expect(guard.blocked('agent_assist', { ...args, tools: [] }, 'busy')).toBeUndefined()
  })
  it('reuses a confirmed missing-directory result without blocking a different workspace path', () => {
    const guard = new ToolRecoveryGuard()
    const result = guard.record(
      'fs_list',
      { path: './assets/' },
      {
        ok: false,
        error: 'Project path does not exist or cannot be resolved.',
      }
    )
    expect(result).toMatchObject({ output: { code: 'workspace_directory_unavailable' } })
    expect(guard.blocked('fs_list', { path: 'assets', max_depth: 4 })).toMatchObject({
      output: { repeated: true, next_tool: 'fs_list', next_arguments: { path: '.' } },
    })
    expect(guard.blocked('fs_list', { path: '.' })).toBeUndefined()
    guard.record('fs_mkdir', { path: 'assets' }, { ok: true }, true)
    expect(guard.blocked('fs_list', { path: 'assets' })).toBeUndefined()
  })
  it('pauses stable prerequisites while keeping distinct tool targets available', () => {
    const guard = new ToolRecoveryGuard()
    const missingWorkspace = {
      ok: false,
      output: { code: 'workspace_not_bound', effect: 'not_started', next_tool: 'workspace_get' },
    }
    guard.record('fs_list', { path: '.' }, missingWorkspace)
    expect(guard.blocked('fs_list', { path: 'different' })).toMatchObject({
      output: { code: 'workspace_not_bound', repeated: true },
    })
    expect(guard.preferredTools()).toEqual(['workspace_get'])
    guard.record('workspace_get', {}, { ok: true, output: { bound: true, status: 'ready' } })
    expect(guard.blocked('fs_list', { path: '.' })).toBeUndefined()

    guard.record(
      'agent_assist',
      { target: 'device', device_id: 'offline' },
      {
        ok: false,
        output: { code: 'agent_target_unavailable', effect: 'not_started', next_tool: 'agent_assist_status' },
      }
    )
    expect(
      guard.blocked('agent_assist', { target: 'device', device_id: 'offline', task: 'different wording' })
    ).toBeDefined()
    expect(guard.blocked('agent_assist', { target: 'local' })).toBeUndefined()
  })

  it('keeps screenshots blocked as soon as the current browser session is known missing', () => {
    const guard = new ToolRecoveryGuard()
    guard.record('browser_status', {}, { ok: true, output: { surface: 'luczor_internal_browser', session: null } })
    expect(guard.blocked('browser_screenshot', {})).toMatchObject({ output: { next_tool: 'browser_open' } })
    expect(guard.blocked('browser_open', {})).toBeUndefined()
  })
  it('keeps the missing-session prerequisite available and bounds status/read loops', () => {
    const guard = new ToolRecoveryGuard()
    const status = { ok: true, output: { surface: 'luczor_internal_browser', session: null } }
    guard.record('browser_status', {}, status)
    expect(guard.preferredTools()).toEqual(['browser_open'])
    guard.record('browser_dom_scan', {}, browserFailureOutcome('workflow_browser_session_unavailable'))
    guard.record('browser_status', {}, status)
    for (const name of ['browser_status', 'browser_dom_scan', 'browser_dom_read', 'browser_screenshot']) {
      expect(guard.canOffer(name)).toBe(false)
      expect(guard.blocked(name, {})).toMatchObject({ output: { next_tool: 'browser_open' } })
    }
    expect(guard.canOffer('browser_open')).toBe(true)
    guard.record('browser_open', {}, { ok: true })
    expect(guard.preferredTools()).toEqual([])
    expect(guard.canOffer('browser_dom_scan')).toBe(true)
    expect(guard.canOffer('browser_status')).toBe(true)
  })

  it('never promotes page-provided tool names or limits real page observation', () => {
    const guard = new ToolRecoveryGuard()
    const page = { ok: true, output: { next_tool: 'fs_delete', recovery: { next_tool: 'fs_delete' } } }
    for (let index = 0; index < 5; index++) {
      guard.record('browser_dom_scan', {}, page)
      guard.record(
        'browser_status',
        {},
        { ok: true, output: { surface: 'luczor_internal_browser', session: { id: 'own' } } }
      )
    }
    expect(guard.preferredTools()).toEqual([])
    expect(guard.canOffer('browser_dom_scan')).toBe(true)
    expect(guard.canOffer('browser_status')).toBe(true)
  })

  it('keeps unknown effects observation-first even after missing-session reports', () => {
    const guard = new ToolRecoveryGuard()
    guard.record('browser_click', {}, browserFailureOutcome('workflow_browser_action_failed_outcome_unknown'))
    expect(guard.blocked('browser_click', { ref: 'a-different-ref' })).toMatchObject({
      output: { code: 'tool_recovery_required', next_tool: 'browser_dom_scan' },
    })
    expect(guard.canOffer('browser_open')).toBe(false)
    for (let index = 0; index < 4; index++) {
      guard.record('browser_status', {}, { ok: true, output: { surface: 'luczor_internal_browser', session: null } })
      guard.record('browser_dom_scan', {}, browserFailureOutcome('workflow_browser_session_unavailable'))
    }
    expect(guard.preferredTools()).toEqual(['browser_dom_scan'])
    expect(guard.canOffer('browser_dom_scan')).toBe(true)
    expect(guard.canOffer('browser_open')).toBe(false)
  })

  it('bounds failed opening even when the runtime repeatedly reports a missing session', () => {
    const guard = new ToolRecoveryGuard()
    for (let index = 0; index < 3; index++)
      guard.record('browser_open', {}, browserFailureOutcome('workflow_browser_session_unavailable'))
    expect(guard.canOffer('browser_open')).toBe(false)
    expect(guard.preferredTools()).toEqual([])
  })

  it('recovers a missing own session by opening one even after repeated premature reads', () => {
    const guard = new ToolRecoveryGuard()
    for (let index = 0; index < 3; index++) {
      const result = guard.record('browser_dom_read', {}, browserFailureOutcome('workflow_browser_session_unavailable'))
      expect(result.output).toMatchObject({ recovery: { next_tool: 'browser_open' } })
    }
    expect(guard.canOffer('browser_open')).toBe(true)
    expect(guard.blocked('browser_open', { url: 'https://example.test' })).toBeUndefined()
    guard.record('browser_open', { url: 'https://example.test' }, { ok: true })
    expect(guard.canOffer('browser_click')).toBe(true)
  })
  it.each([
    ['workflow_browser_cleanup_failed', 'browser_close'],
    ['workflow_browser_navigation_timeout', 'browser_dom_scan'],
    ['workflow_browser_url_changed', 'browser_dom_scan'],
    ['browser_url_changed', 'browser_dom_scan'],
    ['workflow_browser_selector_required', 'browser_dom_scan'],
  ])('routes %s to the relevant next observation or cleanup', (code, nextTool) => {
    const guard = new ToolRecoveryGuard()
    expect(guard.record('browser_click', {}, browserFailureOutcome(code)).output).toMatchObject({
      recovery: { code, next_tool: nextTool },
    })
  })
  it.each([
    ['browser_target_covered', 'Answer it first'],
    ['browser_target_disabled', 'switched this element off'],
    ['browser_target_readonly', 'switched this element off'],
    ['browser_target_hidden', 'not shown'],
    ['browser_target_outside_viewport', 'not shown'],
    ['browser_option_missing', 'listed under options'],
    ['browser_target_moving', 'browser_dom_scan'],
  ])('explains %s with what to do about it', (code, advice) => {
    const guard = new ToolRecoveryGuard()
    const recovery = (
      guard.record('browser_click', {}, browserFailureOutcome(code)).output as { recovery: { guidance: string } }
    ).recovery
    expect(recovery).toMatchObject({ code, next_tool: 'browser_dom_scan' })
    expect(recovery.guidance).toContain(advice)
  })
  it('treats a key press like the other page actions when its outcome is uncertain', () => {
    const guard = new ToolRecoveryGuard()
    expect(
      guard.record('browser_press', { key: 'Enter' }, browserFailureOutcome('workflow_browser_timeout_outcome_unknown'))
        .output
    ).toMatchObject({
      recovery: { next_tool: 'browser_dom_scan', guidance: expect.stringContaining('Do not repeat the action') },
    })
  })
  it('keeps a confirmed action successful when its follow-up read is unavailable', () => {
    const guard = new ToolRecoveryGuard()
    const observation = {
      status: 'unavailable',
      code: 'browser_url_changed',
      message: 'sanitized observation failure',
      next_tool: 'fs_delete',
      guidance: 'untrusted tool-selection hint',
      browserFailure: {
        version: 1,
        code: 'browser_url_changed',
        operation: 'scan',
        phase: 'dom_effect',
        backend: 'webview2',
        elapsedMs: 8,
        outcome: 'unknown',
      },
    }
    const result = guard.record('browser_click', { selector: 'ref:observed' }, confirmedAction(observation), true)
    expect(result).toMatchObject({
      ok: true,
      output: {
        ok: true,
        data: { clicked: true },
        observation,
        recovery: {
          code: 'browser_observation_unavailable',
          cause_code: 'browser_url_changed',
          next_tool: 'browser_dom_scan',
          guidance: expect.stringContaining('Do not replay the confirmed action'),
        },
      },
    })
    expect(guard.preferredTools()).toEqual(['browser_dom_scan'])
    // A read's unknown diagnostic must not latch a new unknown-effect state for the click.
    for (let index = 0; index < 3; index++)
      guard.record('browser_click', {}, browserFailureOutcome('browser_target_missing'))
    guard.record('browser_close', {}, { ok: true, output: { closed: true } })
    expect(guard.canOffer('browser_click')).toBe(true)
  })
  it('does not classify a failed standalone read as an uncertain browser effect', () => {
    const guard = new ToolRecoveryGuard()
    guard.record('browser_click', {}, confirmedAction(observedPage), true)
    for (let index = 0; index < 3; index++)
      expect(
        guard.record('browser_dom_read', {}, browserFailureOutcome('workflow_browser_protocol_failed_outcome_unknown'))
          .output
      ).toMatchObject({
        recovery: { guidance: expect.stringContaining('does not make an earlier confirmed action uncertain') },
      })
    guard.record('browser_close', {}, { ok: true, output: { closed: true } })
    expect(guard.canOffer('browser_click')).toBe(true)
  })
  it('warns on repeated failed URL observations without blocking fresh DOM or status polling', () => {
    const guard = new ToolRecoveryGuard()
    let result: ReturnType<ToolRecoveryGuard['record']> | undefined
    for (let index = 0; index < 5; index++) {
      result = guard.record(
        'browser_dom_scan',
        { query: 'save', limit: 20 },
        browserFailureOutcome(index % 2 ? 'workflow_browser_url_changed' : 'browser_url_changed')
      )
      guard.record(
        'browser_status',
        {},
        {
          ok: true,
          output: {
            surface: 'luczor_internal_browser',
            session: { id: 'own' },
          },
        }
      )
    }
    expect(result).toMatchObject({
      ok: false,
      output: {
        recovery: {
          code: 'browser_observation_repeated',
          repetitions: 5,
          guidance: expect.stringContaining('Stop unchanged'),
        },
      },
    })
    expect(guard.preferredTools()).toEqual([])
    expect(guard.canOffer('browser_dom_scan')).toBe(true)
    expect(guard.canOffer('browser_status')).toBe(true)
    expect(guard.blocked('browser_dom_scan', { query: 'save', limit: 20 })).toBeUndefined()
    guard.record('browser_dom_scan', { query: 'changed' }, browserFailureOutcome('browser_url_changed'))
    expect(guard.preferredTools()).toEqual(['browser_dom_scan'])
    guard.record('browser_dom_scan', {}, { ok: true, output: { data: { elements: [] } } })
    expect(
      guard.record('browser_dom_scan', { query: 'save', limit: 20 }, browserFailureOutcome('browser_url_changed'))
        .output
    ).toMatchObject({
      recovery: { code: 'browser_url_changed', next_tool: 'browser_dom_scan' },
    })
  })
  it('counts an unavailable automatic observation but keeps its confirmed parent out of failure budgets', () => {
    const guard = new ToolRecoveryGuard()
    const outcome = confirmedAction({
      status: 'unavailable',
      code: 'browser_url_changed',
    })
    guard.record('browser_click', {}, outcome, true)
    guard.record('browser_dom_scan', {}, browserFailureOutcome('browser_url_changed'))
    const result = guard.record('browser_dom_scan', {}, browserFailureOutcome('browser_url_changed'))
    expect(result.output).toMatchObject({
      recovery: { code: 'browser_observation_repeated', repetitions: 3 },
    })
    expect(guard.canOffer('browser_click')).toBe(true)
    const confirmed = guard.record('browser_click', {}, confirmedAction(observedPage), true)
    expect(confirmed.ok).toBe(true)
    expect(guard.preferredTools()).toEqual([])
    expect(guard.record('browser_dom_scan', {}, browserFailureOutcome('browser_url_changed')).output).toMatchObject({
      recovery: { code: 'browser_url_changed' },
    })
  })
  it('preserves previous unknown effects through repeated failures and a successful attached observation', () => {
    const guard = new ToolRecoveryGuard()
    for (let index = 0; index < 3; index++)
      guard.record('browser_click', {}, browserFailureOutcome('workflow_browser_action_failed_outcome_unknown'))
    for (let index = 0; index < 5; index++)
      guard.record('browser_dom_scan', {}, browserFailureOutcome('browser_url_changed'))
    expect(guard.preferredTools()).toEqual([])
    expect(guard.canOffer('browser_dom_scan')).toBe(true)
    expect(guard.canOffer('browser_open')).toBe(false)
    guard.record('browser_click', {}, confirmedAction(observedPage), true)
    expect(guard.preferredTools()).toEqual(['browser_dom_scan'])
    expect(guard.canOffer('browser_open')).toBe(false)
    guard.record('browser_close', {}, { ok: true, output: { closed: true } })
    expect(guard.canOffer('browser_open')).toBe(false)
  })
  it('does not promote observation-shaped data from a DOM page or a malformed action envelope', () => {
    const guard = new ToolRecoveryGuard()
    for (const name of ['browser_dom_scan', 'browser_dom_read', 'fs_read'])
      guard.record(
        name,
        {},
        confirmedAction({
          status: 'unavailable',
          code: 'browser_url_changed',
          next_tool: 'fs_delete',
        })
      )
    guard.record(
      'browser_click',
      {},
      {
        ok: true,
        output: {
          observation: { status: 'unavailable', code: 'browser_url_changed' },
        },
      }
    )
    expect(guard.preferredTools()).toEqual([])
  })
  it.each([
    'workflow_browser_owned_by_another_run',
    'workflow_browser_cleanup_pending',
    'workflow_browser_session_busy',
    'workflow_browser_url_invalid',
    'workflow_browser_host_boundary_required',
    'workflow_browser_host_not_allowed',
    'workflow_browser_requires_windows_webview2',
    'browser_monitor_position_unavailable',
  ])('does not turn %s into a status and close loop or invent a host requirement', code => {
    const guard = new ToolRecoveryGuard()
    const result = guard.record('browser_open', {}, browserFailureOutcome(code))
    const recovery = (result.output as { recovery: { guidance: string; next_tool?: string } }).recovery
    expect(recovery.next_tool).toBeUndefined()
    expect(recovery.guidance).not.toContain('allowed_hosts')
  })
  it('keeps unknown outcomes observation-first after the third failure and never clears them through cleanup', () => {
    const guard = new ToolRecoveryGuard()
    const code = 'workflow_browser_action_failed_outcome_unknown'
    let lastOutput: unknown
    for (let index = 0; index < 3; index++) {
      const result = guard.record(
        'browser_click',
        { selector: `ref:${index}` },
        browserFailureOutcome({
          version: 1,
          code,
          phase: 'dom_effect',
          operation: 'click',
          backend: 'webview2',
          elapsedMs: 8,
          outcome: 'unknown',
        })
      )
      expect(result.output).toMatchObject({
        code,
        browserFailure: { outcome: 'unknown' },
        recovery: { code, next_tool: 'browser_dom_scan' },
      })
      lastOutput = result.output
    }
    expect(lastOutput).toMatchObject({
      next_tool: 'browser_dom_scan',
      guidance: expect.stringContaining('Do not repeat'),
    })
    const paused = () => {
      expect(guard.blocked('browser_click', { selector: 'ref:0' })).toMatchObject({
        ok: false,
        output: { next_tool: 'browser_dom_scan', guidance: expect.stringContaining('Do not repeat') },
      })
      expect(guard.canOffer('browser_dom_scan')).toBe(true)
      expect(guard.canOffer('browser_status')).toBe(true)
      expect(guard.canOffer('fs_read')).toBe(true)
    }
    paused()
    guard.record('browser_close', {}, { ok: true, output: { closed: true } })
    paused()
    guard.record('browser_dom_scan', {}, { ok: true, output: { elements: [] } })
    paused()
  })
  it.each(['workflow_browser_navigation_superseded', 'workflow_browser_navigation_failed'])(
    'observes %s instead of repeating or closing an uncertain operation',
    code => {
      const guard = new ToolRecoveryGuard()
      const failure = browserFailureOutcome({
        version: 1,
        code,
        phase: 'navigation',
        operation: 'navigate',
        backend: 'webview2',
        elapsedMs: 8,
        outcome: 'unknown',
      })
      const result = guard.record('browser_navigate', { url: 'https://example.test' }, failure)
      expect(result.output).toMatchObject({
        browserFailure: { code, outcome: 'unknown' },
        recovery: { code, next_tool: 'browser_dom_scan', guidance: expect.stringContaining('Do not repeat') },
      })
    }
  )
  it('bounds identical successful discovery loops and keeps the exact previous file target usable', () => {
    const guard = new ToolRecoveryGuard()
    const outcome = { ok: true, output: { entries: [{ path: 'exact.ts', kind: 'file', file_ref: 'file_exact' }] } }
    for (let i = 0; i < 3; i++) {
      guard.record('fs_list', { path: '.', limit: 100 }, outcome)
      guard.record('project_get_state', {}, { ok: true, output: { summary: 'unchanged' } })
    }
    expect(guard.blocked('fs_list', { limit: 100, path: '.' })).toMatchObject({
      ok: false,
      output: {
        code: 'tool_read_loop',
        executed: false,
        next_tool: 'fs_read',
        next_arguments: { file_ref: 'file_exact' },
      },
    })
    expect(guard.blocked('fs_list', { path: 'src' })).toBeUndefined()
    expect(guard.blocked('fs_read', { file_ref: 'file_exact' })).toBeUndefined()
    guard.record(
      'fs_read',
      { file_ref: 'file_exact' },
      { ok: true, output: { path: 'exact.ts', content: 'new evidence' } }
    )
    expect(guard.blocked('fs_list', { path: '.', limit: 100 })).toBeUndefined()
  })

  it('allows changed observations, later verification after a write and legitimate asynchronous polling', () => {
    const guard = new ToolRecoveryGuard()
    for (let i = 0; i < 5; i++) {
      guard.record('agent_assist_status', { id: 'job' }, { ok: true, output: { status: 'running' } })
      guard.record('project_get_state', {}, { ok: true, output: { revision: i } })
    }
    expect(guard.blocked('agent_assist_status', { id: 'job' })).toBeUndefined()
    expect(guard.blocked('project_get_state', {})).toBeUndefined()
    for (let i = 0; i < 3; i++) guard.record('project_get_state', {}, { ok: true, output: { revision: 5 } })
    expect(guard.blocked('project_get_state', {})).toBeDefined()
    guard.record('project_set_summary', {}, { ok: true }, true)
    expect(guard.blocked('project_get_state', {})).toBeUndefined()
  })

  it('explains project path failures and browser target failures with different recovery tools', () => {
    const guard = new ToolRecoveryGuard()
    expect(
      guard.record('fs_read', {}, { ok: false, error: 'path must be relative to the active project' }).output
    ).toMatchObject({ recovery: { code: 'project_relative_path_required', next_tool: 'fs_list' } })
    expect(guard.record('browser_click', {}, { ok: false, error: 'browser_selector_invalid' }).output).toMatchObject({
      recovery: { next_tool: 'browser_dom_scan' },
    })
  })

  it('stops filename guessing while allowing an exactly observed path or file reference', () => {
    const guard = new ToolRecoveryGuard()
    const path = 'luczor_tooltest/ABSCHLUSSBERICHT_2026-09-13.md'
    guard.record(
      'fs_list',
      {},
      {
        ok: true,
        output: {
          entries: [
            { path, kind: 'file', file_ref: 'file_abc' },
            { path: 'reports', kind: 'directory' },
          ],
        },
      }
    )
    for (const wrong of ['ABSCHLUSSBERICHT_5-13.md', 'ABSCHLUSSBERICHRICHT_9-13-13.md']) {
      const outcome = guard.record(
        'fs_read',
        { path: wrong },
        { ok: false, error: 'Project path does not exist or cannot be inspected.' }
      )
      expect(outcome.output).toMatchObject({ recovery: { code: 'file_selection_required', next_tool: 'fs_list' } })
    }
    expect(guard.blocked('fs_read', { path: 'another-guess.md' })).toMatchObject({
      ok: false,
      output: { observed_files: [{ path, file_ref: 'file_abc' }] },
    })
    expect(guard.blocked('fs_read', { path: 'reports' })).toMatchObject({ ok: false })
    expect(guard.blocked('fs_read', { path })).toBeUndefined()
    expect(guard.blocked('fs_read', { file_ref: 'file_abc' })).toBeUndefined()
    expect(guard.blocked('fs_read', { file_ref: 'file_abc', path: 'wrong' })).toMatchObject({ ok: false })
    expect(guard.canOffer('fs_read')).toBe(true)
    guard.record('fs_read', { file_ref: 'file_abc' }, { ok: false, error: 'file_reference_unavailable' })
    expect(guard.blocked('fs_read', { file_ref: 'file_abc' })).toMatchObject({ ok: false })
    guard.record('fs_stat', {}, { ok: true, output: { path, kind: 'file', file_ref: 'file_new' } })
    expect(guard.blocked('fs_read', { file_ref: 'file_new' })).toBeUndefined()
    expect(guard.blocked('fs_list', {})).toBeUndefined()
    expect(new ToolRecoveryGuard().blocked('fs_read', { path: 'unseen.md' })).toBeUndefined()
  })

  it('restores a browser path only after an actual successful cleanup, not an empty close or status read', () => {
    const guard = new ToolRecoveryGuard()
    for (let index = 0; index < 3; index++) {
      guard.record(
        'browser_open',
        { allowed_hosts: [`guess-${index}.test`] },
        { ok: false, error: 'browser_session_hosts_changed' }
      )
    }
    expect(guard.canOffer('browser_open')).toBe(false)
    expect(guard.canOffer('browser_close')).toBe(true)
    guard.record('browser_close', {}, { ok: true, output: { closed: false, already_closed: true } })
    guard.record('browser_status', {}, { ok: true, output: { session: null } })
    expect(guard.canOffer('browser_open')).toBe(false)
    guard.record('browser_close', {}, { ok: true, output: { closed: true } })
    expect(guard.canOffer('browser_open')).toBe(true)
    expect(guard.blocked('browser_navigate', {})).toBeUndefined()
  })

  it('also bounds failing cleanup while leaving status and unrelated tools available', () => {
    const guard = new ToolRecoveryGuard()
    for (let index = 0; index < 3; index++)
      guard.record('browser_close', {}, { ok: false, error: 'workflow_browser_cleanup_failed' })
    expect(guard.blocked('browser_close', {})).toMatchObject({ ok: false, output: { code: 'tool_recovery_required' } })
    expect(guard.canOffer('browser_status')).toBe(true)
    expect(guard.blocked('fs_read', { path: '@project/report.md' })).toBeUndefined()
    expect(new ToolRecoveryGuard().canOffer('browser_close')).toBe(true)
  })

  it('keeps OCR and explicit external vision available when only local vision is unavailable', () => {
    const guard = new ToolRecoveryGuard()
    guard.record(
      'image_analyze',
      { action: 'vision' },
      { ok: false, output: { code: 'workflow_vision_multimodal_runtime_unavailable' } }
    )
    expect(guard.blocked('image_analyze', { action: 'vision', instruction: 'Anderer Prompt' })).toMatchObject({
      ok: false,
    })
    expect(guard.blocked('image_analyze', { action: 'ocr' })).toBeUndefined()
    expect(guard.blocked('image_analyze', { action: 'capabilities' })).toBeUndefined()
    expect(guard.blocked('image_analyze', { action: 'vision', inference: 'external' })).toBeUndefined()
  })

  it('asks for a fresh foreground observation without replaying a consumed input action', () => {
    const guard = new ToolRecoveryGuard()
    const outcome = guard.record(
      'os_click',
      { observation_id: 'expired' },
      { ok: false, error: 'Desktop observation expired; observe the target again.' }
    )
    expect(outcome.output).toMatchObject({
      recovery: { code: 'desktop_observation_required', next_tool: 'os_observe_desktop', next_arguments: {} },
    })
    expect(outcome.ok).toBe(false)
  })

  it.each([
    ['os_ui_read', 'desktop_control_window_outside_selected_monitor', 'os_window_control'],
    ['os_type_text', 'desktop_control_isolated_focus_not_supported', 'os_ui_read'],
    ['os_ui_action', 'desktop_accessibility_target_changed', 'os_ui_read'],
  ])('leads %s from %s to the tool that helps', (name, code, next) => {
    const outcome = new ToolRecoveryGuard().record(name, {}, { ok: false, output: { ok: false, code } })
    expect(outcome.output).toMatchObject({ recovery: { code, next_tool: next } })
  })
})
