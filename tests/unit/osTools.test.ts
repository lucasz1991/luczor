import { beforeEach, describe, expect, it, vi } from 'vitest'

/* Native desktop coordinates intentionally use x/y. */
/* eslint id-length: ['error', { exceptions: ['x', 'y'] }] */

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))

import { lastScreenshot, osTools } from '@/services/tools/os'
import { executionGate, updateExecutionControls } from '@/services/executionGate'

const CONTEXT = { projectId: 'computer-test' }
const MONITORS = [
  { id: 7, name: 'Left', x: -1920, y: 0, width: 1920, height: 1080, scale_factor: 1, primary: false },
  { id: 9, name: 'Main', x: 0, y: 0, width: 3840, height: 2160, scale_factor: 1.5, primary: true },
]
const READY_CONTROL = {
  config: { revision: 17, monitor: { id: 7, name: 'Left' } },
  monitors: MONITORS,
  selectedAvailable: true,
  captureBlocker: null,
}

function execute(name: string, args: Record<string, unknown> = {}) {
  const tool = osTools.find(candidate => candidate.name === name)
  if (!tool) throw new Error(`Unknown test tool: ${name}`)
  return tool.execute(args, CONTEXT)
}

describe('native computer perception and input contracts', () => {
  beforeEach(() => {
    mocks.invoke.mockReset()
    lastScreenshot.value = null
  })

  it('allows guarded diagnostics in observe mode and omits process data on request', async () => {
    updateExecutionControls({ mode: 'observe', killSwitch: false, scope: 'computer-test' })
    mocks.invoke.mockImplementation(async command =>
      command === 'system_diagnostics' ? { status: 'partial', processes_included: false } : undefined
    )
    expect(await execute('os_system_diagnostics', { include_processes: false })).toMatchObject({
      status: 'partial',
      processes_included: false,
    })
    expect(mocks.invoke).toHaveBeenCalledWith('system_diagnostics', {
      payload: { includeProcesses: false, execution: expect.any(Object) },
    })
    expect(osTools.find(tool => tool.name === 'os_system_diagnostics')).toMatchObject({
      mutating: false,
      requiresApproval: true,
      dataHandling: 'ephemeral',
    })
  })

  it('rejects configurable diagnostic commands or paths before native admission', async () => {
    for (const args of [{ command: 'whoami' }, { path: 'C:/' }, { include_processes: 'true' }])
      await expect(execute('os_system_diagnostics', args)).rejects.toThrow('Only the boolean')
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('rejects results if the execution scope changes during diagnostics', async () => {
    updateExecutionControls({ mode: 'observe', killSwitch: false, scope: 'computer-test' })
    mocks.invoke.mockImplementation(async command => {
      if (command === 'system_diagnostics') executionGate.invalidate()
      return { status: 'ready' }
    })
    await expect(execute('os_system_diagnostics')).rejects.toThrow()
  })

  it('reports native multi-monitor geometry without screenshots or CSS screen assumptions', async () => {
    mocks.invoke.mockImplementation(async command => {
      if (command === 'list_monitors') return MONITORS
      if (command === 'list_windows') return [{ id: 32, title: 'Editor', x: -1800, focused: true }]
      if (command === 'system_metrics') return { cpu_percent: 17 }
      throw new Error(`Unexpected command: ${command}`)
    })

    const result = await execute('os_environment')

    expect(result).toMatchObject({
      ok: true,
      status: 'ready',
      sources: { windows: 'ready', monitors: 'ready', metrics: 'ready' },
      screenshot: false,
      coordinate_space: 'native_desktop_pixels',
      monitors: MONITORS,
      screen: { x: 0, y: 0, width: 3840, height: 2160, scale_factor: 1.5 },
    })
    expect(mocks.invoke).toHaveBeenCalledTimes(3)
    expect(mocks.invoke).not.toHaveBeenCalledWith('capture_screen')
  })

  it('distinguishes an unavailable source from a valid empty window list', async () => {
    mocks.invoke.mockImplementation(async command => {
      if (command === 'list_windows') return []
      if (command === 'list_monitors') return MONITORS
      throw new Error('Native metrics temporarily unavailable')
    })

    expect(await execute('os_environment')).toMatchObject({
      ok: false,
      status: 'partial',
      sources: { windows: 'ready', monitors: 'ready', metrics: 'unavailable' },
      windows: [],
      metrics: null,
      monitors: MONITORS,
    })
  })

  it('reports unavailable rather than success when all native calls fail', async () => {
    mocks.invoke.mockRejectedValue(new Error('Native bridge unavailable'))

    expect(await execute('os_environment')).toMatchObject({
      ok: false,
      status: 'unavailable',
      sources: { windows: 'unavailable', monitors: 'unavailable', metrics: 'unavailable' },
      windows: null,
      metrics: null,
      monitors: null,
      screen: null,
    })
  })

  it('does not read window titles when they are excluded', async () => {
    mocks.invoke.mockImplementation(async command => {
      if (command === 'list_monitors') return MONITORS
      if (command === 'system_metrics') return { cpu_percent: 2 }
      throw new Error(`Unexpected command: ${command}`)
    })

    expect(await execute('os_environment', { include_windows: false })).toMatchObject({
      ok: true,
      status: 'ready',
      sources: { windows: 'skipped', monitors: 'ready', metrics: 'ready' },
      windows: [],
    })
    expect(mocks.invoke).not.toHaveBeenCalledWith('list_windows')
  })

  it('selects an explicit monitor but keeps image bytes out of model output', async () => {
    const screenshot = {
      base64: 'aW1hZ2U=',
      mime: 'image/png',
      width: 1920,
      height: 1080,
      monitor: MONITORS[0],
    }
    mocks.invoke.mockImplementation(async command =>
      command === 'desktop_control_status' ? READY_CONTROL : command === 'capture_screen' ? screenshot : undefined
    )

    const result = await execute('os_screen_capture', { monitor_id: 7 })

    expect(mocks.invoke).toHaveBeenCalledWith('capture_screen', {
      payload: { monitorId: 7, expectedRevision: 17, execution: expect.any(Object) },
    })
    expect(result).toEqual({
      captured: true,
      width: 1920,
      height: 1080,
      monitor: MONITORS[0],
      coordinate_space: 'native_desktop_pixels',
    })
    expect(JSON.stringify(result)).not.toContain('aW1hZ2U=')
    expect(lastScreenshot.value).toBe('data:image/png;base64,aW1hZ2U=')
  })

  it('clears an old screenshot if the selected monitor disappears', async () => {
    lastScreenshot.value = 'data:image/png;base64,older-image'
    mocks.invoke.mockImplementation(async command =>
      command === 'desktop_control_status'
        ? { ...READY_CONTROL, selectedAvailable: false, captureBlocker: 'desktop_control_monitor_unavailable' }
        : undefined
    )

    await expect(execute('os_screen_capture', { monitor_id: 7 })).resolves.toMatchObject({
      ok: false,
      code: 'desktop_control_monitor_unavailable',
      phase: 'preflight',
      effect: 'not_started',
    })
    expect(mocks.invoke.mock.calls.some(([name]) => name === 'capture_screen')).toBe(false)
    expect(lastScreenshot.value).toBeNull()
  })

  it('keeps the native preflight reason if the binding changes after the advisory status', async () => {
    mocks.invoke.mockImplementation(async command => {
      if (command === 'desktop_control_status') return READY_CONTROL
      if (command === 'capture_screen')
        throw Object.assign(new Error('Binding changed'), {
          code: 'desktop_control_config_changed',
          phase: 'preflight',
          effect: 'not_started',
        })
    })
    await expect(execute('os_screen_capture')).resolves.toMatchObject({
      ok: false,
      code: 'desktop_control_config_changed',
      phase: 'preflight',
      executed: false,
    })
    expect(lastScreenshot.value).toBeNull()
  })

  it.each([
    { monitor_id: -1 },
    { monitor_id: 1.5 },
    { monitor_id: '7' },
    { monitor_id: 4294967296 },
    { monitor_id: 7, monitor: 'primary' },
    { monitor: 'first' },
  ])('rejects an invalid monitor selector without capture: %j', async args => {
    await expect(execute('os_screen_capture', args)).rejects.toThrow()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it.each([
    ['os_move_mouse', { x: null, y: 0 }],
    ['os_move_mouse', { x: false, y: 0 }],
    ['os_move_mouse', { x: '', y: 0 }],
    ['os_move_mouse', { x: Number.NaN, y: 0 }],
    ['os_move_mouse', { x: 100_001, y: 0 }],
    ['os_click', { x: 12 }],
    ['os_click', { x: null, y: null }],
    ['os_click', { button: 'typo', x: 12, y: 10 }],
    ['os_click', { double: 'false' }],
    ['os_scroll', { amount: 0.4 }],
    ['os_scroll', { amount: '4' }],
  ] as Array<[string, Record<string, unknown>]>)('rejects malformed %s before input: %j', async (name, args) => {
    await expect(execute(name, args)).rejects.toThrow()
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('retains negative monitor coordinates and rounds valid fractional positions', async () => {
    mocks.invoke.mockResolvedValue(undefined)
    updateExecutionControls({ mode: 'act', killSwitch: false, scope: 'computer-test' })
    await execute('os_click', { x: -1700.6, y: 80.4, button: 'right', observation_id: 'observed-window' })

    expect(mocks.invoke).toHaveBeenCalledWith('mouse_click', {
      payload: {
        button: 'right',
        x: -1701,
        y: 80,
        double: false,
        observationId: 'observed-window',
        execution: { sessionId: executionGate.sessionId, generation: executionGate.snapshot().generation },
      },
    })
  })

  describe('programs, windows, controls and terminal', () => {
    const execution = expect.any(Object)
    beforeEach(() => {
      mocks.invoke.mockResolvedValue({ ok: true })
      updateExecutionControls({ mode: 'act', killSwitch: false, scope: 'computer-test' })
    })

    it.each<[string, Record<string, unknown>, string, Record<string, unknown>]>([
      ['os_app_open', { name: 'Editor' }, 'desktop_app_open', { name: 'Editor' }],
      [
        'os_window_control',
        { window_id: 5, action: 'move', x: -10, y: 20 },
        'desktop_window_control',
        { windowId: 5, action: 'move', x: -10, y: 20 },
      ],
      ['os_ui_read', { window_id: 5 }, 'desktop_accessibility_observe', { windowId: 5, offset: 0, maxNodes: 60 }],
      [
        'os_ui_action',
        { observation_id: 'o', ref: 'e1', action: 'set_text', value: '' },
        'desktop_accessibility_action',
        { observationId: 'o', nodeId: 'e1', action: 'set_text', value: '' },
      ],
      ['os_terminal_run', { command: 'dir' }, 'system_shell_run', { command: 'dir', timeoutSeconds: 60 }],
      ['os_write_clipboard', { text: 'a' }, 'write_clipboard', { text: 'a' }],
      [
        'os_drag',
        { from_x: 1, from_y: 2, to_x: 3, to_y: 4, observation_id: 'o' },
        'mouse_drag',
        { fromX: 1, fromY: 2, toX: 3, toY: 4, observationId: 'o' },
      ],
    ])('passes %s to its native command', async (name, args, command, payload) => {
      expect(await execute(name, args)).toMatchObject({ ok: true })
      expect(mocks.invoke).toHaveBeenCalledWith(command, { payload: { ...payload, execution } })
    })

    it.each<[string, Record<string, unknown>]>([
      ['os_app_open', {}],
      ['os_app_open', { name: 'Editor', path: 'C:/a.exe' }],
      ['os_window_control', { window_id: 5, action: 'kill' }],
      ['os_window_control', { window_id: 5, action: 'move', x: 1 }],
      ['os_window_control', { window_id: 5, action: 'close', x: 1, y: 1 }],
      ['os_ui_read', { window_id: '5' }],
      ['os_ui_action', { observation_id: 'o', ref: 'e1', action: 'set_text' }],
      ['os_ui_action', { observation_id: 'o', ref: 'e1', action: 'invoke', value: 'x' }],
      ['os_terminal_run', { command: ' ' }],
      ['os_terminal_run', { command: 'dir', timeout_seconds: 601 }],
      ['os_drag', { from_x: 1, from_y: 2, to_x: 3 }],
    ])('rejects malformed %s before native admission: %j', async (name, args) => {
      await expect(execute(name, args)).rejects.toThrow()
      expect(mocks.invoke).not.toHaveBeenCalled()
    })

    it('changes nothing in observe mode', async () => {
      updateExecutionControls({ mode: 'observe', killSwitch: false, scope: 'computer-test' })
      await expect(execute('os_terminal_run', { command: 'dir' })).rejects.toThrow()
      await expect(execute('os_app_open', { name: 'Editor' })).rejects.toThrow()
      const commands = mocks.invoke.mock.calls.map(([command]) => command)
      expect(commands).not.toContain('system_shell_run')
      expect(commands).not.toContain('desktop_app_open')
    })

    it('separates a proven refusal, an unconfirmed effect and an unknown failure', async () => {
      const click = { observation_id: 'o', ref: 'e1', action: 'invoke' }
      mocks.invoke.mockRejectedValueOnce('desktop_control_target_elevated')
      expect(await execute('os_ui_action', click)).toMatchObject({ ok: false, executed: false })
      mocks.invoke.mockRejectedValueOnce('desktop_control_delivery_unconfirmed_do_not_repeat_without_observation')
      const unclear = await execute('os_ui_action', click)
      expect(unclear).toMatchObject({ ok: false, next_tool: 'os_ui_read' })
      expect(unclear).not.toHaveProperty('executed')
      mocks.invoke.mockRejectedValueOnce('something new')
      await expect(execute('os_ui_action', click)).rejects.toBe('something new')
    })

    it('treats a failed command as a known result', async () => {
      mocks.invoke.mockResolvedValueOnce({ ok: false, exitCode: 1, stderr: 'x' })
      expect(await execute('os_terminal_run', { command: 'dir' })).toMatchObject({ exitCode: 1, settled: true })
    })
  })
})
