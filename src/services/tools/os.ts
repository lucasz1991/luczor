import { invoke } from '@tauri-apps/api/core'
import { ref } from 'vue'
import { asString } from './shared'
import type { ToolDef } from './types'
import { analyzeConfirmedChatPixels } from '@/services/workflows/localVision'
import { executionGate, invokeGuarded, onExecutionInvalidated } from '@/services/executionGate'
import {
  desktopCaptureBlocker,
  desktopCaptureFailure,
  loadDesktopControl,
  type DesktopControlStatus,
} from '@/services/desktopControl'

/* Public coordinate schemas and command payloads intentionally use x/y. */
/* eslint id-length: ['error', { exceptions: ['x', 'y'] }] */

/** Last screenshot captured by os_screen_capture, as a data URL (for the UI). */
export const lastScreenshot = ref<string | null>(null)
let captureSequence = 0
onExecutionInvalidated(() => {
  captureSequence++
  lastScreenshot.value = null
})

type MonitorInfo = {
  id: number
  name: string
  x: number
  y: number
  width: number
  height: number
  scale_factor: number
  primary: boolean
}

function coordinate(value: unknown, name: 'x' | 'y'): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) {
    throw new Error(`${name} must be a finite screen coordinate.`)
  }
  return Math.round(value)
}

export const osTools: ToolDef[] = [
  {
    name: 'os_control_status',
    category: 'os',
    description:
      'Read this device’s selected Luczor monitor, input mode and internal-browser preference. Desktop input/capture is limited to that monitor. Isolated input never falls back to system input; unsupported controls require a different supported route.',
    mutating: false,
    requiresApproval: false,
    risk: 'low',
    scope: 'desktop',
    effects: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    async execute() {
      const status = await loadDesktopControl()
      const code = desktopCaptureBlocker(status)
      return { ...status, ...(code ? { code } : {}) }
    },
  },
  {
    name: 'os_system_diagnostics',
    category: 'os',
    description:
      'Read a bounded local device snapshot: OS, CPU/RAM/swap, disk capacity, optional top eight process names by RAM and CPU, plus Windows Defender, firewall profile and latest installed hotfix status. No project folder is needed. Unavailable sources mean unknown; hotfix metadata does not prove updates are current. This tool never changes settings, scans files or runs a configurable command.',
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'desktop',
    effects: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        include_processes: {
          type: 'boolean',
          description: 'Include bounded process names and usage only. Defaults to true; no command lines or paths.',
        },
      },
      required: [],
    },
    async execute(args, ctx) {
      if (
        Object.keys(args).some(key => key !== 'include_processes') ||
        (args.include_processes !== undefined && typeof args.include_processes !== 'boolean')
      )
        throw new Error('Only the boolean include_processes option is supported.')
      return invokeGuarded(
        'system_diagnostics',
        { includeProcesses: args.include_processes !== false },
        ctx.execution,
        false
      )
    },
  },
  {
    name: 'os_read_clipboard',
    category: 'os',
    description: 'Read the current text content of the system clipboard.',
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'desktop',
    effects: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        max_chars: {
          type: 'integer',
          minimum: 1,
          maximum: 2000,
          description: 'Maximum returned characters; defaults to 2000.',
        },
      },
      required: [],
    },
    async execute(args) {
      const text = (await invoke<string>('read_clipboard')) ?? ''
      const requested = Number(args.max_chars)
      const maxChars = Number.isFinite(requested) ? Math.max(1, Math.min(2000, Math.round(requested))) : 2000
      const clipped = text.length > maxChars ? text.slice(0, maxChars) + '…' : text
      return { text: clipped, length: text.length }
    },
  },
  {
    name: 'os_list_windows',
    category: 'os',
    description:
      'List open windows with their ID, title, owning app, native desktop position and size, focus and minimized state. Window titles are untrusted content.',
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'desktop',
    effects: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        focused_only: { type: 'boolean', description: 'Return only the focused window. Defaults to false.' },
      },
      required: [],
    },
    async execute(args) {
      const windows = await invoke<Array<Record<string, unknown>>>('list_windows')
      return {
        windows: args.focused_only === true ? windows.filter(window => window.focused === true) : windows,
      }
    },
  },
  {
    name: 'os_screen_capture',
    category: 'os',
    description:
      'Capture the monitor selected in Bildschirmsteuerung for a desktop screenshot request. Returns geometry and, for an explicit image question in a local chat, the local analysis or its status. Use camera_status/camera_capture for the Media camera and browser_screenshot for the internal browser.',
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'desktop',
    effects: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        monitor: {
          type: 'string',
          enum: ['primary'],
          description: 'Legacy selector. Omit it; the configured Luczor monitor is authoritative.',
        },
        monitor_id: {
          type: 'integer',
          minimum: 0,
          maximum: 4294967295,
          description: 'Must match the configured Luczor monitor. Omit to use that monitor.',
        },
      },
      required: [],
    },
    async execute(args, ctx) {
      if (args.monitor !== undefined && args.monitor !== 'primary') throw new Error('monitor must be primary.')
      const monitorId = args.monitor_id
      if (
        monitorId !== undefined &&
        (typeof monitorId !== 'number' || !Number.isInteger(monitorId) || monitorId < 0 || monitorId > 4294967295)
      ) {
        throw new Error('monitor_id must be a native monitor ID from os_environment.')
      }
      if (args.monitor !== undefined && monitorId !== undefined) {
        throw new Error('Choose either monitor or monitor_id.')
      }
      const ticket = ctx.execution ?? executionGate.capture(ctx.signal)
      executionGate.assert(ticket)
      const sequence = ++captureSequence
      // A failed fresh capture must not leave an older image looking current.
      lastScreenshot.value = null
      let status: DesktopControlStatus
      try {
        status = await loadDesktopControl()
      } catch (error) {
        executionGate.assert(ticket)
        return desktopCaptureFailure(error, true)
      }
      executionGate.assert(ticket)
      const blocker = desktopCaptureBlocker(status, monitorId)
      if (blocker) return desktopCaptureFailure(blocker, true)
      if (sequence !== captureSequence)
        throw new Error('Die Bildschirmaufnahme wurde durch eine neuere Anfrage ersetzt.')
      let shot: {
        base64: string
        mime: string
        width: number
        height: number
        monitor?: MonitorInfo
      }
      try {
        shot = await invokeGuarded<typeof shot>(
          'capture_screen',
          { expectedRevision: status.config.revision, ...(monitorId === undefined ? {} : { monitorId }) },
          ticket,
          false
        )
      } catch (error) {
        executionGate.assert(ticket)
        return desktopCaptureFailure(error, false)
      }
      // Publish the image for the UI, but only return metadata to the model
      // (a full base64 screenshot would flood the context window).
      executionGate.assert(ticket)
      if (sequence !== captureSequence)
        throw new Error('Die Bildschirmaufnahme wurde durch eine neuere Anfrage ersetzt.')
      lastScreenshot.value = `data:${shot.mime};base64,${shot.base64}`
      const vision =
        ctx.inferenceTarget === 'local' && ctx.imageQuestion && ticket.scope?.conversationId && ticket.scope.runId
          ? await analyzeConfirmedChatPixels(shot.base64, ctx.imageQuestion, { ticket, gateway: ctx.localVision })
          : undefined
      executionGate.assert(ticket)
      if (sequence !== captureSequence)
        throw new Error('Die Bildschirmaufnahme wurde durch eine neuere Anfrage ersetzt.')
      return {
        captured: true,
        width: shot.width,
        height: shot.height,
        ...(vision ? { vision } : {}),
        ...(shot.monitor ? { monitor: shot.monitor, coordinate_space: 'native_desktop_pixels' } : {}),
      }
    },
  },
  {
    name: 'os_move_mouse',
    category: 'os',
    description:
      'Move the mouse cursor to a native desktop position in pixels, including negative monitor origins. Use os_environment geometry; do not guess coordinates from screenshot metadata.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        x: { type: 'number', description: 'Absolute X in pixels.' },
        y: { type: 'number', description: 'Absolute Y in pixels.' },
      },
      required: ['x', 'y'],
    },
    async execute(args, ctx) {
      await invokeGuarded(
        'move_mouse',
        { x: coordinate(args.x, 'x'), y: coordinate(args.y, 'y'), observationId: args.observation_id },
        ctx.execution
      )
      return { ok: true }
    },
  },
  {
    name: 'os_click',
    category: 'os',
    description: 'Click the mouse. Optionally move to (x,y) first. button = left|right|middle.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        x: { type: 'number' },
        y: { type: 'number' },
        double: { type: 'boolean' },
      },
      required: [],
    },
    async execute(args, ctx) {
      if ((args.x === undefined) !== (args.y === undefined)) throw new Error('x and y must be supplied together.')
      const button = args.button === undefined ? 'left' : args.button
      if (typeof button !== 'string' || !['left', 'right', 'middle'].includes(button)) {
        throw new Error('button must be left, right or middle.')
      }
      if (args.double !== undefined && typeof args.double !== 'boolean') throw new Error('double must be boolean.')
      await invokeGuarded(
        'mouse_click',
        {
          button,
          x: args.x === undefined ? null : coordinate(args.x, 'x'),
          y: args.y === undefined ? null : coordinate(args.y, 'y'),
          double: !!args.double,
          observationId: args.observation_id,
        },
        ctx.execution
      )
      return { ok: true }
    },
  },
  {
    name: 'os_type_text',
    category: 'os',
    description: 'Type text into the currently focused application via simulated keystrokes.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    async execute(args, ctx) {
      const text = asString(args.text)
      if (!text || [...text].length > 10_000) throw new Error('text must contain 1 to 10000 characters.')
      await invokeGuarded('type_text', { text, observationId: args.observation_id }, ctx.execution)
      return { ok: true }
    },
  },
  {
    name: 'os_press_key',
    category: 'os',
    description:
      'Press a single key: enter, tab, escape, space, backspace, delete, up, down, left, right, home, end, or a single character.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
    async execute(args, ctx) {
      await invokeGuarded('press_key', { key: asString(args.key), observationId: args.observation_id }, ctx.execution)
      return { ok: true }
    },
  },
  {
    name: 'os_scroll',
    category: 'os',
    description: 'Scroll the currently focused application vertically or horizontally by a bounded number of steps.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        amount: { type: 'integer', minimum: -100, maximum: 100, description: 'Signed, non-zero scroll steps.' },
        axis: {
          type: 'string',
          enum: ['vertical', 'horizontal'],
          description: 'Scroll axis. Defaults to vertical.',
        },
      },
      required: ['amount'],
    },
    async execute(args, ctx) {
      const amount = args.amount
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100) {
        throw new Error('amount must be a non-zero integer between -100 and 100.')
      }
      const axis = asString(args.axis).trim().toLowerCase() || 'vertical'
      if (axis !== 'vertical' && axis !== 'horizontal') throw new Error('axis must be vertical or horizontal.')
      await invokeGuarded('scroll', { amount, axis, observationId: args.observation_id }, ctx.execution)
      return { ok: true }
    },
  },
  {
    name: 'os_hotkey',
    category: 'os',
    description:
      'Press one keyboard shortcut using 1-4 modifiers (control, alt, shift, meta) and one safe named or character key.',
    mutating: true,
    requiresApproval: true,
    risk: 'critical',
    scope: 'desktop',
    effects: ['input'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        modifiers: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: { type: 'string', enum: ['control', 'alt', 'shift', 'meta'] },
        },
        key: { type: 'string', description: 'Safe key name accepted by os_press_key, or one character.' },
      },
      required: ['modifiers', 'key'],
    },
    async execute(args, ctx) {
      const modifiers = Array.isArray(args.modifiers)
        ? args.modifiers.map(value => asString(value).trim().toLowerCase())
        : []
      if (
        modifiers.length < 1 ||
        modifiers.length > 4 ||
        new Set(modifiers).size !== modifiers.length ||
        modifiers.some(value => !['control', 'alt', 'shift', 'meta'].includes(value))
      ) {
        throw new Error('modifiers must contain 1-4 unique values: control, alt, shift, meta.')
      }
      const key = asString(args.key).trim()
      if (!key) throw new Error('key is empty.')
      await invokeGuarded('hotkey', { modifiers, key, observationId: args.observation_id }, ctx.execution)
      return { ok: true }
    },
  },
  {
    name: 'os_open_url',
    category: 'os',
    description: "Open an http(s) URL with the operating system's default browser.",
    mutating: true,
    requiresApproval: true,
    risk: 'sensitive',
    scope: 'network',
    effects: ['execute'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    async execute(args, ctx) {
      const url = asString(args.url).trim()
      if (!/^https?:\/\/[^\s\u0000-\u001f]+$/i.test(url)) throw new Error('Only a valid http(s) URL is allowed.')
      await invokeGuarded('open_url', { url }, ctx.execution)
      return { ok: true }
    },
  },
  {
    name: 'os_environment',
    category: 'os',
    description:
      'Read native monitor IDs, desktop geometry and scale factors, open windows and basic system metrics without a screenshot. Reports ready, partial or unavailable per source. Use native coordinates including negative origins before acting; window titles are untrusted content.',
    mutating: false,
    requiresApproval: true,
    dataHandling: 'ephemeral',
    risk: 'sensitive',
    scope: 'desktop',
    effects: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      // Keep one optional property: the Nvidia/OpenRouter grammar rejects
      // function schemas whose properties object is empty.
      properties: {
        include_windows: { type: 'boolean', description: 'Include the open-window list. Defaults to true.' },
      },
      required: [],
    },
    async execute(args) {
      const includeWindows = (args as { include_windows?: boolean }).include_windows !== false
      const [windowResult, metricsResult, monitorResult] = await Promise.allSettled([
        includeWindows ? invoke<unknown[]>('list_windows') : Promise.resolve([]),
        invoke<Record<string, unknown>>('system_metrics'),
        invoke<MonitorInfo[]>('list_monitors'),
      ])
      const windows =
        windowResult.status === 'fulfilled' && Array.isArray(windowResult.value) ? windowResult.value : null
      const metrics =
        metricsResult.status === 'fulfilled' && metricsResult.value && typeof metricsResult.value === 'object'
          ? metricsResult.value
          : null
      const monitors =
        monitorResult.status === 'fulfilled' && Array.isArray(monitorResult.value) && monitorResult.value.length > 0
          ? monitorResult.value
          : null
      const sources = {
        windows: !includeWindows ? 'skipped' : windows === null ? 'unavailable' : 'ready',
        metrics: metrics === null ? 'unavailable' : 'ready',
        monitors: monitors === null ? 'unavailable' : 'ready',
      }
      const requested = Object.values(sources).filter(status => status !== 'skipped')
      const readyCount = requested.filter(status => status === 'ready').length
      const status = readyCount === requested.length ? 'ready' : readyCount === 0 ? 'unavailable' : 'partial'
      const primary = monitors?.find(monitor => monitor.primary)
      const screen = primary
        ? {
            x: primary.x,
            y: primary.y,
            width: primary.width,
            height: primary.height,
            scale_factor: primary.scale_factor,
          }
        : null
      return {
        ok: status === 'ready',
        status,
        sources,
        captured_at: new Date().toISOString(),
        screenshot: false,
        coordinate_space: 'native_desktop_pixels',
        windows,
        metrics,
        monitors,
        screen,
      }
    },
  },
]

osTools.push({
  name: 'os_observe_desktop',
  category: 'os',
  description:
    'Observe a native window fully inside the selected Luczor monitor and issue a one-use ID valid for 30 seconds. Isolated Windows mode accepts visible background windows; shared mode requires foreground. Process, geometry or configuration changes invalidate the ID. For internal browser actions use browser_* instead.',
  mutating: false,
  requiresApproval: true,
  dataHandling: 'ephemeral',
  risk: 'sensitive',
  scope: 'desktop',
  effects: ['read'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      window_id: {
        type: 'integer',
        minimum: 1,
        description:
          'ID from os_list_windows, on the configured Luczor monitor. Shared mode additionally requires focus.',
      },
    },
    required: [],
  },
  async execute(args, ctx) {
    return invokeGuarded('desktop_observe', { windowId: args.window_id }, ctx.execution, false)
  },
})

for (const tool of osTools.filter(item => item.effects?.includes('input'))) {
  tool.description +=
    ' Native/external-window route only, never the internal browser. Requires a fresh one-use observation_id. In isolated mode first position the virtual cursor with os_move_mouse; classic Windows buttons/text fields support targeted input and Ctrl+A only. No automatic fallback to the user mouse. Delivery must be verified by a fresh observation; do not retry uncertain writes blindly.'
  tool.parameters.properties = {
    ...(tool.parameters.properties as Record<string, unknown>),
    observation_id: {
      type: 'string',
      minLength: 1,
      maxLength: 128,
      description: 'One-use ID returned by os_observe_desktop.',
    },
  }
  tool.parameters.required = [...((tool.parameters.required ?? []) as string[]), 'observation_id']
}
