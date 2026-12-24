import { compactToolOutput } from '@/services/inference/contextBudget'
import { getBrowserFailure } from '@/services/browserFailure'
import { desktopControlFailure } from '@/services/desktopControl'
import { isWebRead } from './webReads'

type Outcome = { ok: boolean; error?: string; output?: unknown }
type Recovery = {
  code: string
  guidance: string
  next_tool?: string
  next_arguments?: Record<string, unknown>
  cause_code?: string
  repetitions?: number
}

function missingBrowserSession(): Recovery {
  return {
    code: 'workflow_browser_session_unavailable',
    guidance:
      'This run has no browser session. Use browser_open with the URL or local file from the task, then browser_dom_scan. For an internal-browser smoke test without a destination, browser_open {} starts a blank page; it does not test forms or links. Status and close cannot create a missing session. Do not invent a destination.',
    next_tool: 'browser_open',
  }
}

function details(output: unknown): Record<string, unknown> | undefined {
  return output && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : undefined
}

/** Only the host's confirmed action envelope can carry an automatic observation. */
function actionObservation(name: string, output: unknown): { status: 'ok' | 'unavailable'; code?: string } | undefined {
  if (
    !['browser_open', 'browser_navigate', 'browser_click', 'browser_fill', 'browser_select', 'browser_press'].includes(
      name
    )
  )
    return undefined
  const action = details(output)
  const observation = details(action?.observation)
  if (action?.ok !== true || typeof action.sessionId !== 'string' || !action.sessionId || !observation) return undefined
  if (
    observation.status === 'ok' &&
    observation.ok === true &&
    observation.sessionId === action.sessionId &&
    typeof action.tabId === 'string' &&
    observation.tabId === action.tabId &&
    typeof observation.url === 'string' &&
    details(observation.data)
  )
    return { status: 'ok' }
  if (observation.status !== 'unavailable') return undefined
  const code = getBrowserFailure(observation.browserFailure)?.code ?? observation.code
  return {
    status: 'unavailable',
    code:
      typeof code === 'string' && /^(?:workflow_browser_|browser_)[a-z0-9_]{1,80}$/u.test(code)
        ? code
        : 'browser_observation_unavailable',
  }
}

function recovery(name: string, outcome: Outcome): Recovery | undefined {
  const output = details(outcome.output)
  const error = `${outcome.error ?? ''} ${typeof output?.code === 'string' ? output.code : ''}`
  if (output?.code === 'tool_arguments_invalid')
    return {
      code: 'tool_arguments_invalid',
      guidance:
        'No action ran. Use validation.field and validation.expected to correct the arguments. Do not retry unchanged input.',
    }
  if (name.startsWith('fs_') && /path must be relative|path must not contain|path is invalid/u.test(error))
    return {
      code: 'project_relative_path_required',
      guidance:
        'No action ran. The path must be relative to the bound project, never an absolute path, parent traversal, CSS selector or @project alias. List the project root and copy the returned identity. Do not guess or silently rewrite a write target.',
      next_tool: 'fs_list',
      next_arguments: { path: '.', max_depth: 1 },
    }
  if (
    name === 'fs_read' &&
    /Project path does not exist|Project read path must be a regular file|file_reference_|path is empty/u.test(error)
  ) {
    return {
      code: 'file_selection_required',
      guidance:
        'The file target was invalid or unavailable. This does not prove fs_read is broken. Do not guess spelling or dates. Use fs_list, select an entry with kind=file, then call fs_read with its exact file_ref and omit path. Use fs_list for directories. Error counts describe attempted inputs, not general tool availability.',
      next_tool: 'fs_list',
      next_arguments: { path: '.', max_depth: 2 },
    }
  }
  if (name.startsWith('browser_')) {
    const diagnostic = getBrowserFailure(output?.browserFailure)
    // Friendly text may itself name browser_dom_scan. Prefer the native machine code.
    const declaredCode =
      typeof output?.code === 'string' && /^(?:workflow_browser_|browser_)[a-z0-9_]+$/u.test(output.code)
        ? output.code
        : undefined
    const code =
      diagnostic?.code ??
      declaredCode ??
      error.match(/\b(?:workflow_browser_[a-z_]+|browser_[a-z_]+)\b/u)?.[0] ??
      'browser_action_failed'
    if (
      diagnostic?.outcome === 'unknown' ||
      code.endsWith('_outcome_unknown') ||
      code === 'workflow_browser_navigation_superseded' ||
      code === 'workflow_browser_navigation_changed'
    ) {
      return {
        code,
        guidance: browserEffects.has(name)
          ? 'The previous operation was not confirmed. Do not repeat the action or close the session to retry it. Read the current page with browser_dom_scan and verify its state before deciding what remains necessary.'
          : 'The browser observation did not return confirmed page evidence. This does not make an earlier confirmed action uncertain. Do not replay earlier input. Use browser_dom_scan to inspect the current page; report the observation blocker if reading remains unavailable.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    }
    if (code === 'workflow_browser_session_unavailable') return missingBrowserSession()
    if (code === 'browser_target_covered')
      return {
        code,
        guidance:
          'No action ran: something lies over the target, usually a cookie or consent banner or a dialog. browser_dom_scan reports that layer as overlay with its buttons. Answer it first (click one of its buttons, or browser_press Escape), then repeat the action.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    if (code === 'browser_target_disabled' || code === 'browser_target_readonly')
      return {
        code,
        guidance:
          'No action ran: the page has switched this element off. It usually becomes usable once required fields are filled or an option is chosen. Check the page with browser_dom_scan; do not repeat the same action unchanged.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    if (code === 'browser_target_hidden' || code === 'browser_target_outside_viewport')
      return {
        code,
        guidance:
          'No action ran: the element exists but is not shown, for example inside a closed menu, tab or section. Open what contains it first; browser_dom_scan lists what is visible now.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    if (code === 'browser_option_missing')
      return {
        code,
        guidance:
          'No action ran: the select field has no such option. Use one of the labels listed under options for this field in browser_dom_scan.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    const targetError = /browser_(ref_stale|target_|selector_|page_not_ready)/u.test(code)
    if (
      targetError ||
      code === 'browser_url_changed' ||
      /workflow_browser_(navigation_failed|navigation_timeout|url_changed)$/u.test(code)
    )
      return {
        code,
        guidance:
          'Read the current page with browser_dom_scan and use exact observed refs. Verify what happened before deciding whether another action is needed; do not guess selectors or retry uncertain writes. Use screenshot and image_analyze only for an explicit visual exception.',
        next_tool: 'browser_dom_scan',
        next_arguments: {},
      }
    if (code === 'workflow_browser_cleanup_failed')
      return {
        code,
        guidance:
          "Cleanup of this run's session failed. Use browser_close {} to retry cleanup within the recovery budget. Closing does not verify earlier uncertain actions.",
        next_tool: 'browser_close',
        next_arguments: {},
      }
    if (code === 'workflow_browser_owned_by_another_run')
      return {
        code,
        guidance:
          'Another run owns the internal browser. Continue independent work or wait for that owner to finish; this run cannot close or take over its session.',
      }
    if (code === 'workflow_browser_cleanup_pending' || code === 'workflow_browser_session_busy')
      return {
        code,
        guidance:
          'Wait for the current browser operation to finish. Do not start another action or repeatedly open and close the session.',
      }
    if (code === 'workflow_browser_url_invalid')
      return {
        code,
        guidance:
          "Use the task's HTTP(S) URL, file URL or absolute local file path without embedded credentials. Correct the invalid URL before another attempt; status and cleanup cannot repair it.",
      }
    if (code === 'workflow_browser_start_timeout')
      return {
        code,
        guidance:
          'The browser engine started too slowly; no page was opened. Repeat the same browser_open call once. If it fails again, report this code instead of trying other tools.',
        next_tool: 'browser_open',
      }
    if (/host_|hosts_|monitor_|requires_windows_webview2/u.test(code))
      return {
        code,
        guidance:
          'Report the native browser runtime or compatibility failure with its code. Current internal DOM browsing supports HTTP(S) domains and local files without host lists or a selected screen. Do not change domains, screen settings or external browser windows to work around this failure.',
      }
    return {
      code,
      guidance:
        "Use the reported browser error to identify the blocker. browser_status reads only this run's session metadata, not native readiness. Do not loop through status, close and open or replay an unconfirmed action.",
    }
  }
  if (name === 'image_analyze' && error.includes('workflow_vision_multimodal_runtime_unavailable')) {
    return {
      code: 'workflow_vision_multimodal_runtime_unavailable',
      guidance:
        'Diese Runtime hat keine lokale Vision-Fähigkeit. capabilities prüfen; OCR ist nur Texterkennung. Keine automatische externe Übertragung.',
      next_tool: 'image_analyze',
      next_arguments: { action: 'capabilities' },
    }
  }
  const refusal = name.startsWith('os_') ? desktopControlFailure(output?.code) : undefined
  if (refusal)
    return {
      code: refusal.code,
      guidance: refusal.error,
      ...('next_tool' in refusal && refusal.next_tool ? { next_tool: refusal.next_tool } : {}),
    }
  if (name.startsWith('os_') && /Desktop observation|Desktop focus|visible foreground window/u.test(error)) {
    return {
      code: 'desktop_observation_required',
      guidance:
        'Es wurde keine Eingabe gesendet. Das gewünschte sichtbare Fenster muss fokussiert sein. Dann os_observe_desktop erneut ausführen und die neue observation_id genau einmal sofort für die Eingabe verwenden. Alte IDs nicht wiederholen.',
      next_tool: 'os_observe_desktop',
      next_arguments: {},
    }
  }
  return undefined
}

const repeatedReads = new Set([
  'fs_list',
  'fs_search',
  'project_get_state',
  'workspace_get',
  'context_read_history',
  'repository_search',
  'camera_status',
])
const browserEffects = new Set([
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_fill',
  'browser_select',
  'browser_press',
  'browser_download',
  'browser_close',
])
function stableData(value: unknown): string {
  return (
    JSON.stringify(value, (_key, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
        : item
    ) ?? 'null'
  )
}

const screenBlockers = new Set([
  'desktop_control_config_changed',
  'desktop_control_monitor_required',
  'desktop_control_monitor_unavailable',
  'desktop_control_monitor_ambiguous',
  'desktop_control_monitors_unavailable',
  'desktop_control_capture_outside_selected_monitor',
  'desktop_portal_consent_required',
  'desktop_portal_monitor_unverified',
])

function prerequisiteKey(name: string, args: Record<string, unknown>, assistanceState: string): string | undefined {
  if (name.startsWith('fs_')) return 'workspace'
  if (name === 'os_screen_capture' || (name === 'image_analyze' && args.action === 'capture')) return 'screen'
  if (name === 'agent_assist')
    return stableData([
      'assistance',
      args.target,
      args.device_id,
      args.role,
      [...new Set(Array.isArray(args.tools) ? args.tools : [])].sort(),
      assistanceState,
    ])
  return undefined
}

function listingPath(args: Record<string, unknown>): string {
  return (
    (typeof args.path === 'string' ? args.path.trim().split(/[\\/]+/u) : [])
      .filter(component => component && component !== '.')
      .join('/') || '.'
  )
}

/** Per-run recovery budget. Argument guessing does not reset a failing browser path. */
export class ToolRecoveryGuard {
  private readonly prerequisiteBlocks = new Map<string, Outcome>()
  private readonly unavailableListings = new Map<string, Outcome>()
  private browserFailures = 0
  private browserRecovery?: Recovery
  private missingSessionObservations = 0
  private browserOpenFailures = 0
  // Closing or observing a session does not establish whether an earlier input took effect.
  private uncertainBrowserOutcome = false
  private closeFailures = 0
  /** Consecutive failures per tool. A failed page read may be repeated, but not without end. */
  private webFailures = new Map<string, number>()
  private localVisionUnavailable = false
  private fileSelectionFailures = 0
  private observedFiles = new Map<string, { path: string; file_ref?: string }>()
  private failedBrowserObservations = new Map<string, number>()
  // Only bounded, exact observations. Polling jobs/browser state is deliberately excluded.
  private reads = new Map<string, { signature: string; count: number; output: unknown }>()

  private repeatedBrowserObservation(name: string, args: Record<string, unknown>, code: string): Recovery | undefined {
    if (
      !['browser_dom_scan', 'browser_dom_read'].includes(name) ||
      !['browser_url_changed', 'workflow_browser_url_changed'].includes(code)
    )
      return undefined
    const key = stableData([name, args])
    if (key.length > 4000) return undefined
    const count = (this.failedBrowserObservations.get(key) ?? 0) + 1
    this.failedBrowserObservations.delete(key)
    this.failedBrowserObservations.set(key, count)
    while (this.failedBrowserObservations.size > 24)
      this.failedBrowserObservations.delete(this.failedBrowserObservations.keys().next().value!)
    if (count < 3) return undefined
    return {
      code: 'browser_observation_repeated',
      cause_code: code,
      repetitions: count,
      guidance:
        'The same DOM observation repeatedly failed with a URL mismatch and produced no page evidence. Stop unchanged scan/read retries and report this browser blocker. Status is metadata only. Do not replay a confirmed action or treat this failure as resolution of an earlier unknown effect. A later fresh observation remains allowed when there is a concrete reason to expect changed page state.',
    }
  }

  private repeatedRead(name: string, args: Record<string, unknown>): Outcome | undefined {
    const previous = this.reads.get(stableData([name, args]))
    if (!previous || previous.count < 3) return undefined
    const file = [...this.observedFiles.values()].at(-1)
    return {
      ok: false,
      error: 'Repeated identical read without new evidence. Reuse the previous result and take the next concrete step.',
      output: {
        code: 'tool_read_loop',
        executed: false,
        repetitions: previous.count,
        previous_observation: previous.output,
        guidance:
          'This is an earlier observation, not a fresh check. Read a selected file or graph result, read an archive index instead of searching again, or report the actual blocker. Unchanged reads do not advance the task.',
        ...(name === 'fs_list' && file
          ? { next_tool: 'fs_read', next_arguments: file.file_ref ? { file_ref: file.file_ref } : { path: file.path } }
          : {}),
      },
    }
  }

  /** Only host-classified recovery; page-provided next_tool values are never selection authority. */
  preferredTools(): string[] {
    // Keep observation available, but do not keep promoting a known failing read loop.
    if (this.browserRecovery?.code === 'browser_observation_repeated') return []
    if (this.uncertainBrowserOutcome) return ['browser_dom_scan']
    const next = this.browserRecovery?.next_tool
    const candidates = [
      next,
      ...[...this.prerequisiteBlocks.values()].map(outcome => details(outcome.output)?.next_tool),
    ]
    return [...new Set(candidates)].filter((name): name is string => typeof name === 'string' && this.canOffer(name))
  }

  canOffer(name: string): boolean {
    if (this.uncertainBrowserOutcome && browserEffects.has(name) && name !== 'browser_close') return false
    if (name.startsWith('fs_') && this.prerequisiteBlocks.has('workspace')) return false
    if (name === 'os_screen_capture' && this.prerequisiteBlocks.has('screen')) return false
    if (isWebRead(name)) return (this.webFailures.get(name) ?? 0) < (name === 'web_search' ? 3 : 5)
    if (
      !this.uncertainBrowserOutcome &&
      this.missingSessionObservations > 0 &&
      (name === 'browser_screenshot' || name === 'browser_dom_read')
    )
      return false
    if (
      !this.uncertainBrowserOutcome &&
      this.missingSessionObservations >= 3 &&
      name.startsWith('browser_') &&
      !['browser_open', 'browser_close'].includes(name)
    )
      return false
    if (name === 'browser_status' || name === 'browser_dom_scan') return true
    if (name === 'browser_close') return this.closeFailures < 3
    if (
      name === 'browser_open' &&
      this.browserRecovery?.code === 'workflow_browser_session_unavailable' &&
      !this.uncertainBrowserOutcome
    )
      return this.browserOpenFailures < 3
    return !name.startsWith('browser_') || this.browserFailures < 3
  }

  blocked(name: string, args: Record<string, unknown>, assistanceState = ''): Outcome | undefined {
    const prerequisite = prerequisiteKey(name, args, assistanceState)
    const blocker = prerequisite ? this.prerequisiteBlocks.get(prerequisite) : undefined
    if (blocker) {
      return {
        ...blocker,
        output: {
          ...details(blocker.output),
          repeated: true,
          guidance: 'Die Voraussetzung fehlt weiterhin. Für diesen Lauf denselben Aufruf nicht wiederholen.',
        },
      }
    }
    if (name === 'fs_list') {
      const previous = this.unavailableListings.get(listingPath(args))
      if (previous) return { ...previous, output: { ...details(previous.output), executed: false, repeated: true } }
    }
    const repeated = this.repeatedRead(name, args)
    if (repeated) return repeated
    if (isWebRead(name) && !this.canOffer(name))
      return {
        ok: false,
        error: 'Dieser Webzugriff ist nach mehreren Fehlschlägen in Folge für den Auftrag pausiert.',
        output: {
          code: 'web_read_paused',
          executed: false,
          guidance:
            'Answer from the pages already read, or report that the web research failed together with the last error code. Do not present remembered facts as researched.',
        },
      }
    if (name === 'fs_read' && this.fileSelectionFailures >= 2) {
      const observed = [...this.observedFiles.values()].some(file =>
        args.file_ref !== undefined
          ? args.file_ref === file.file_ref && (args.path === undefined || args.path === file.path)
          : args.path === file.path
      )
      if (!observed)
        return {
          ok: false,
          error:
            'File selection paused after repeated invalid targets. Run fs_list and use a returned file_ref; do not invent another filename.',
          output: {
            code: 'file_selection_required',
            next_tool: 'fs_list',
            next_arguments: { path: '.', max_depth: 2 },
            observed_files: [...this.observedFiles.values()].slice(-8),
          },
        }
    }
    const vision =
      name === 'image_analyze' &&
      args.action === 'vision' &&
      args.inference !== 'external' &&
      this.localVisionUnavailable
    if (!vision && this.canOffer(name)) return undefined
    if (!vision && name.startsWith('browser_') && this.uncertainBrowserOutcome) {
      return {
        ok: false,
        error:
          'Browser actions are paused for this run after unconfirmed operations. Observe the current page; do not replay input.',
        output: {
          code: 'tool_recovery_required',
          blocked_tool: name,
          next_tool: 'browser_dom_scan',
          next_arguments: {},
          guidance:
            'Do not repeat the uncertain actions. Use a fresh DOM observation to verify the current state. Closing the session or reading its status does not resolve unknown effects or reopen the paused action path in this run.',
        },
      }
    }
    const browserNext = this.browserRecovery?.next_tool
    const usableBrowserNext = browserNext && this.canOffer(browserNext) ? browserNext : undefined
    return {
      ok: false,
      error: vision
        ? 'Lokale Bildanalyse ist für diese Runtime bereits als nicht verfügbar bestätigt. capabilities oder OCR verwenden; andere Arbeit kann weiterlaufen.'
        : 'Dieser Browserweg ist nach wiederholten Versuchen ohne Fortschritt für den Auftrag pausiert. Die gemeldete Ursache beheben oder den Blocker berichten. Andere Werkzeuge bleiben nutzbar.',
      output: {
        code: 'tool_recovery_required',
        blocked_tool: name,
        ...(vision
          ? { next_tool: 'image_analyze', next_arguments: { action: 'capabilities' } }
          : usableBrowserNext
            ? {
                next_tool: usableBrowserNext,
                ...(this.browserRecovery?.next_arguments
                  ? { next_arguments: this.browserRecovery.next_arguments }
                  : {}),
              }
            : {}),
        guidance: vision
          ? 'Die lokalen Bildanalysefähigkeiten prüfen; keine automatische externe Übertragung.'
          : `${this.browserRecovery?.guidance ?? 'Report the browser blocker before trying another action.'} The failed action path is paused; unchanged status reads do not resolve it.`,
      },
    }
  }

  record(
    name: string,
    args: Record<string, unknown>,
    outcome: Outcome,
    mutating = false,
    assistanceState = ''
  ): Outcome {
    if (isWebRead(name)) {
      if (outcome.ok) this.webFailures.delete(name)
      else this.webFailures.set(name, (this.webFailures.get(name) ?? 0) + 1)
    }
    if (outcome.ok) {
      const readiness = details(outcome.output)
      if (name === 'workspace_get' && readiness?.bound === true && readiness.status === 'ready')
        this.prerequisiteBlocks.delete('workspace')
      if (name === 'os_control_status' && readiness?.selectedAvailable === true && !readiness.code)
        this.prerequisiteBlocks.delete('screen')
      const observation = actionObservation(name, outcome.output)
      if (['browser_dom_scan', 'browser_dom_read'].includes(name) || observation?.status === 'ok')
        this.failedBrowserObservations.clear()
      // A status call is successful even when it proves there is no native session.
      // Count that exact prerequisite loop, never unchanged DOM or asynchronous job data.
      const status = name === 'browser_status' ? details(outcome.output) : undefined
      if (status?.surface === 'luczor_internal_browser' && status.session === null) {
        this.missingSessionObservations++
        if (!this.uncertainBrowserOutcome) this.browserRecovery = missingBrowserSession()
      } else if (status?.surface === 'luczor_internal_browser' && typeof details(status.session)?.id === 'string') {
        this.missingSessionObservations = 0
        if (this.browserRecovery?.code === 'workflow_browser_session_unavailable') this.browserRecovery = undefined
      }
      if (mutating || name === 'fs_read') this.reads.clear()
      if (mutating) this.unavailableListings.clear()
      if (repeatedReads.has(name)) {
        const key = stableData([name, args])
        const signature = stableData(outcome.output)
        // Large responses remain governed by context budgeting; never retain an
        // unbounded duplicate or compare only a prefix and call it identical.
        if (signature.length <= 100_000 && key.length <= 4000) {
          const previous = this.reads.get(key)
          const count = previous?.signature === signature ? previous.count + 1 : 1
          this.reads.delete(key)
          this.reads.set(key, { signature, count, output: compactToolOutput(outcome.output, 1600) })
          while (this.reads.size > 24) this.reads.delete(this.reads.keys().next().value!)
          if (count >= 3)
            outcome = {
              ...outcome,
              output: {
                ...details(outcome.output),
                recovery: {
                  code: 'tool_read_repeated',
                  guidance:
                    'This read succeeded three times with identical data. Use the returned evidence to continue; do not repeat the same call. Job-status polling remains available.',
                },
              },
            }
        }
      }
      if (['fs_list', 'fs_search', 'fs_stat', 'fs_read'].includes(name)) {
        const result = details(outcome.output)
        const entries = name === 'fs_list' ? result?.entries : name === 'fs_search' ? result?.matches : [result]
        if (Array.isArray(entries))
          for (const value of entries) {
            const entry = details(value)
            if (!entry || typeof entry.path !== 'string' || (entry.kind !== undefined && entry.kind !== 'file'))
              continue
            this.observedFiles.delete(entry.path)
            this.observedFiles.set(entry.path, {
              path: entry.path,
              ...(typeof entry.file_ref === 'string' ? { file_ref: entry.file_ref } : {}),
            })
            while (this.observedFiles.size > 512) this.observedFiles.delete(this.observedFiles.keys().next().value!)
          }
        if (name === 'fs_read') this.fileSelectionFailures = 0
      }
      if (name === 'browser_close' && details(outcome.output)?.closed === true) {
        if (!this.uncertainBrowserOutcome) this.browserFailures = 0
        this.closeFailures = 0
        this.missingSessionObservations = 0
        this.browserOpenFailures = 0
        this.browserRecovery = undefined
      } else if (name.startsWith('browser_') && !['browser_status', 'browser_close'].includes(name)) {
        if (!this.uncertainBrowserOutcome) this.browserFailures = 0
        this.missingSessionObservations = 0
        this.browserRecovery = undefined
        if (name === 'browser_open') this.browserOpenFailures = 0
      }
      if (observation?.status === 'unavailable') {
        // A failed read cannot revoke confirmation of its parent action or make that action uncertain.
        const code = observation.code!
        const next = this.repeatedBrowserObservation('browser_dom_scan', {}, code) ?? {
          code: 'browser_observation_unavailable',
          cause_code: code,
          guidance:
            'The browser action succeeded; only its follow-up DOM observation failed. Do not replay the confirmed action. Use browser_dom_scan once to inspect the current page, then report the observation blocker if no fresh page evidence is available.',
          next_tool: 'browser_dom_scan',
          next_arguments: {},
        }
        this.browserRecovery = next
        return {
          ...outcome,
          output: { ...details(outcome.output), recovery: next },
        }
      }
      return outcome
    }
    if (name === 'fs_list' && outcome.error === 'Project path does not exist or cannot be resolved.') {
      const path = listingPath(args)
      const unavailable = {
        ok: false,
        error: 'Dieses Verzeichnis fehlt im zugeordneten Projektordner.',
        output: {
          code: 'workspace_directory_unavailable',
          phase: 'preflight',
          effect: 'not_started',
          ...(path !== '.' ? { next_tool: 'fs_list', next_arguments: { path: '.' } } : {}),
        },
      }
      if (this.unavailableListings.size >= 16)
        this.unavailableListings.delete(this.unavailableListings.keys().next().value!)
      this.unavailableListings.set(path, unavailable)
      return unavailable
    }
    const output = details(outcome.output)
    const key = prerequisiteKey(name, args, assistanceState)
    const code = output?.code
    if (
      key &&
      output?.effect === 'not_started' &&
      ((key === 'workspace' && (code === 'workspace_not_bound' || code === 'workspace_unavailable')) ||
        (key === 'screen' && typeof code === 'string' && screenBlockers.has(code)) ||
        (name === 'agent_assist' && code === 'agent_target_unavailable'))
    ) {
      if (this.prerequisiteBlocks.size >= 16)
        this.prerequisiteBlocks.delete(this.prerequisiteBlocks.keys().next().value!)
      this.prerequisiteBlocks.set(key, outcome)
    }
    const classified = recovery(name, outcome)
    if (!classified) return outcome
    const next = this.repeatedBrowserObservation(name, args, classified.code) ?? classified
    if (name.startsWith('browser_') && name !== 'browser_status') this.browserRecovery = next
    if (name.startsWith('browser_') && next.code === 'workflow_browser_session_unavailable')
      this.missingSessionObservations++
    if (name === 'browser_open') this.browserOpenFailures++
    if (
      browserEffects.has(name) &&
      (getBrowserFailure(details(outcome.output)?.browserFailure)?.outcome === 'unknown' ||
        next.code.endsWith('_outcome_unknown'))
    )
      this.uncertainBrowserOutcome = true
    if (next.code === 'file_selection_required') {
      this.fileSelectionFailures++
      for (const [path, file] of this.observedFiles)
        if (args.path === path || (typeof args.file_ref === 'string' && args.file_ref === file.file_ref))
          this.observedFiles.delete(path)
    }
    if (name === 'browser_close') this.closeFailures++
    else if (name.startsWith('browser_') && name !== 'browser_status') this.browserFailures++
    if (
      args.inference !== 'external' &&
      [
        'workflow_vision_multimodal_runtime_unavailable',
        'local_vision_model_unsupported',
        'local_vision_runtime_unavailable',
        'local_vision_resources_unavailable',
        'local_vision_projector_unavailable',
      ].includes(next.code)
    )
      this.localVisionUnavailable = true
    const blockedOutput = this.blocked(name, args)?.output as object | undefined
    const preserveBrowserFailure = name.startsWith('browser_') && this.uncertainBrowserOutcome
    return {
      ...outcome,
      output: {
        ...(preserveBrowserFailure ? blockedOutput : undefined),
        ...(details(outcome.output) ?? {}),
        recovery: next,
        ...(next.code === 'file_selection_required'
          ? { observed_files: [...this.observedFiles.values()].slice(-8) }
          : {}),
        ...(!preserveBrowserFailure ? blockedOutput : undefined),
      },
    }
  }
}
