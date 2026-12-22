import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toasts = vi.hoisted(() => vi.fn())
vi.mock('@/services/toast', () => ({ pushToast: toasts }))

import { createGracefulQuit } from '@/services/gracefulQuit'
import {
  commitPendingMemoryActions,
  deferMemoryForget,
  forgottenMemoryIds,
  resetMemoryUndoForTests,
} from '@/services/memory/memoryUndo'

const requestId = '11111111-1111-4111-8111-111111111111'
const app = readFileSync('src/App.vue', 'utf8')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { resolve, promise }
}

/** The first statement of App.vue's script that starts at `marker`, as plain JavaScript. */
function statementAt(marker: string): string {
  const start = app.indexOf(marker)
  expect(start).toBeGreaterThan(0)
  const parsed = ts.createSourceFile('slice.ts', app.slice(start), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  return ts.transpileModule(parsed.statements[0]!.getText(parsed), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

describe('memory changes waiting in the undo window when Luczor quits', () => {
  beforeEach(() => {
    toasts.mockClear()
    resetMemoryUndoForTests()
  })
  afterEach(() => {
    resetMemoryUndoForTests()
    vi.useRealTimers()
  })

  it('are carried out after the final save and before the commit, while saving still starts at once', async () => {
    const order: string[] = []
    const settling = deferred()
    const quit = createGracefulQuit({
      begin: () => order.push('begin'),
      save: async () => {
        order.push('save')
      },
      drain: async () => {
        order.push('drain')
      },
      settle: async () => {
        order.push('settle')
        await settling.promise
        order.push('settled')
      },
      commit: async () => {
        order.push('commit')
      },
    })
    const result = quit({ requestId })
    expect(order).toEqual(['begin', 'save', 'drain'])
    await Promise.resolve()
    await Promise.resolve()
    expect(order).not.toContain('commit')
    settling.resolve()
    await result
    // The state after cancellation is saved first; waiting memory actions run before the commit.
    expect(order.lastIndexOf('save')).toBeLessThan(order.indexOf('settled'))
    expect(order.at(-1)).toBe('commit')
  })

  it('never let slow memory actions hold up the commit beyond their short budget', async () => {
    vi.useFakeTimers()
    try {
      const commit = vi.fn(async () => undefined)
      const quit = createGracefulQuit({
        begin: vi.fn(),
        save: async () => undefined,
        drain: async () => undefined,
        // e.g. an account check against a hanging server
        settle: () => new Promise<void>(() => undefined),
        commit,
      })
      const result = quit({ requestId })
      await vi.advanceTimersByTimeAsync(3_900)
      expect(commit).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(200)
      await result
      expect(commit).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('never block quitting when carrying them out fails', async () => {
    const commit = vi.fn(async () => undefined)
    const failed = vi.fn()
    const quit = createGracefulQuit({
      begin: vi.fn(),
      save: async () => undefined,
      drain: async () => undefined,
      settle: async () => {
        throw new Error('memory unavailable')
      },
      commit,
      failed,
    })
    await quit({ requestId })
    expect(commit).toHaveBeenCalledExactlyOnceWith(requestId)
    expect(failed).not.toHaveBeenCalled()
  })

  it('erase a memory the user confirmed instead of dropping it with the window', async () => {
    vi.useFakeTimers()
    const forget = vi.fn(async () => undefined)
    const commit = vi.fn(async () => undefined)
    deferMemoryForget('Erinnerung wird in 10 Sekunden vergessen.', forget, ['m1'])
    const quit = createGracefulQuit({
      begin: vi.fn(),
      save: async () => undefined,
      drain: async () => undefined,
      settle: commitPendingMemoryActions,
      commit,
    })
    await quit({ requestId })
    expect(forget).toHaveBeenCalledTimes(1)
    expect(forget.mock.invocationCallOrder[0]!).toBeLessThan(commit.mock.invocationCallOrder[0]!)
    expect(forgottenMemoryIds.has('m1')).toBe(true)
  })
})

describe('App memory wiring', () => {
  it('settles waiting memory changes in the graceful quit', () => {
    expect(app).toMatch(/const gracefulQuit = createGracefulQuit\(\{[\s\S]*?settle: commitPendingMemoryActions,/)
  })

  it("gives the mini chat the main card's data notice for a main-window approval", () => {
    expect(app).toMatch(/mainDecision: \(\) => \{[\s\S]*?notice: approvalDataNotice\(call\),[\s\S]*?decideMain:/)
  })

  it('drops context snapshots of the previous account when the account changes', () => {
    expect(app).toContain("window.addEventListener('luczor:api-identity-changing', resetContextSnapshots)")
    const context = {
      contextPreviewGeneration: 4,
      contextPreviewTimer: 7,
      clearTimeout: vi.fn(),
      lastRunContext: { value: { kind: 'run' } as unknown },
      contextPreview: { value: { kind: 'preview' } as unknown },
      contextPreviewBusy: { value: true },
      contextPreviewError: { value: 'Fehler' },
      showContext: { value: false },
      setTimeout: vi.fn(() => 9),
      refreshContextPreview: vi.fn(),
    }
    const reset = runInNewContext(
      `${statementAt('const resetContextSnapshots = () => {')}\nresetContextSnapshots`,
      context
    ) as () => void
    reset()
    expect(context.lastRunContext.value).toBeNull()
    expect(context.contextPreview.value).toBeNull()
    expect(context.contextPreviewBusy.value).toBe(false)
    expect(context.contextPreviewError.value).toBe('')
    // A preview still being assembled for the previous account is discarded when it arrives.
    expect(context.contextPreviewGeneration).toBe(5)
    expect(context.clearTimeout).toHaveBeenCalledWith(7)
    // A hidden context panel needs no preview.
    expect(context.setTimeout).not.toHaveBeenCalled()

    // With the panel open, a change that never completes (no 'changed' event) still gets a fresh
    // preview after a grace period instead of an empty panel.
    context.showContext.value = true
    reset()
    expect(context.setTimeout).toHaveBeenCalledWith(expect.any(Function), 3_000)
    expect(context.contextPreviewTimer).toBe(9)
    const [[rebuild]] = context.setTimeout.mock.calls as unknown as [[() => void]]
    rebuild()
    expect(context.refreshContextPreview).toHaveBeenCalledOnce()
  })

  it.each([
    { interrupted: undefined, handoff: undefined, remembered: true },
    { interrupted: { code: 'user_stopped' }, handoff: undefined, remembered: false },
    { interrupted: undefined, handoff: { state: 'offered' }, remembered: false },
    { selectedImage: true, interrupted: undefined, handoff: undefined, remembered: false },
    { dialog: true, interrupted: undefined, handoff: undefined, remembered: false },
  ])(
    'refreshes the review list at turn end without the exchange capture: %j',
    ({ selectedImage, dialog, interrupted, handoff, remembered }) => {
      const rememberExchange = vi.fn(async () => undefined)
      const refreshMemoryCandidates = vi.fn(async () => undefined)
      runInNewContext(
        statementAt("if (!dialog && !captured.selectedImage && !interrupted && turnHandoff?.state !== 'offered')"),
        {
          dialog,
          interrupted,
          turnHandoff: handoff,
          rememberExchange,
          refreshMemoryCandidates,
          pid: 'p1',
          conversationId: 'chat',
          resume: undefined,
          goalInput: undefined,
          captured: {
            userMessageId: 'u1',
            selectedImage: selectedImage ? new File(['pixels'], 'image.png', { type: 'image/png' }) : undefined,
          },
          assistant: { id: 'a1' },
          checkpointMemoryPrincipal: 'device-local',
          turnExecution: {},
          canPersistData: () => true,
          continuation: undefined,
          workingContext: undefined,
          ephemeralDataUsed: false,
        }
      )
      expect(rememberExchange).toHaveBeenCalledTimes(remembered ? 1 : 0)
      expect(refreshMemoryCandidates).toHaveBeenCalledTimes(remembered ? 0 : 1)
    }
  )

  it('refreshes the review list as soon as the submitted message stored a suggestion', () => {
    const start = app.indexOf("phase: 'submitted',")
    expect(start).toBeGreaterThan(0)
    expect(app.slice(start, start + 600)).toMatch(
      /\.then\(stored => \{\s*if \(stored\) void refreshMemoryCandidates\(\)\s*\}\)\s*\.catch\(\(\) => undefined\)/
    )
  })
})
