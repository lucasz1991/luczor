import { describe, expect, it } from 'vitest'
import {
  isWithheldResult,
  LOCAL_FAILURE_WITHHELD_MESSAGE,
  LOCAL_RESULT_WITHHELD_CODE,
  LOCAL_RESULT_WITHHELD_MESSAGE,
  withheldResult,
  withoutQuotedObservations,
} from '@/services/tools/externalEgress'

const PRIVATE = 'PRIVATE-DEVICE-DATA-91c4'

describe('status-only copy of a device-local outcome', () => {
  it('keeps a success a success and says that the action ran', () => {
    const copy = withheldResult({ ok: true, output: { written: PRIVATE, path: `E:\\${PRIVATE}.md` } })
    expect(copy).toEqual({
      ok: true,
      output: { code: LOCAL_RESULT_WITHHELD_CODE, executed: true, message: LOCAL_RESULT_WITHHELD_MESSAGE },
    })
    expect(LOCAL_RESULT_WITHHELD_MESSAGE).toContain('ausgeführt')
    expect(JSON.stringify(copy)).not.toContain(PRIVATE)
  })

  it('marks the replay of an earlier success as already completed, without its result', () => {
    const copy = withheldResult({ ok: true, output: { alreadyCompleted: true, previousResult: { text: PRIVATE } } })
    expect(copy.output).toEqual({
      code: LOCAL_RESULT_WITHHELD_CODE,
      executed: true,
      alreadyCompleted: true,
      message: LOCAL_RESULT_WITHHELD_MESSAGE,
    })
    expect(JSON.stringify(copy)).not.toContain(PRIVATE)
  })

  it('keeps a failure a failure with its structured code only', () => {
    const copy = withheldResult({
      ok: false,
      error: `Zugriff verweigert: ${PRIVATE}`,
      output: { code: 'permission_denied', stderr: PRIVATE },
    })
    expect(copy).toEqual({
      ok: false,
      error: LOCAL_FAILURE_WITHHELD_MESSAGE,
      output: { code: LOCAL_RESULT_WITHHELD_CODE, error_code: 'permission_denied' },
    })
    expect(LOCAL_FAILURE_WITHHELD_MESSAGE).toContain('fehlgeschlagen')
    expect(JSON.stringify(copy)).not.toContain(PRIVATE)
  })

  it('prefers the host recovery classification, then the tool code, then the browser diagnostic', () => {
    const code = (output: unknown) => withheldResult({ ok: false, error: PRIVATE, output }).output
    expect(code({ code: 'tool_failed', recovery: { code: 'project_relative_path_required' } })).toMatchObject({
      error_code: 'project_relative_path_required',
    })
    expect(code({ browserFailure: { code: 'browser_ref_stale' } })).toMatchObject({ error_code: 'browser_ref_stale' })
  })

  it('never takes free text, paths or exit numbers for a code', () => {
    for (const output of [
      undefined,
      PRIVATE,
      { code: 1, stderr: PRIVATE },
      { code: `E:\\${PRIVATE}` },
      { code: 'Zugriff verweigert' },
      { code: 'x'.repeat(81) },
      { recovery: { code: `${PRIVATE} denied` } },
    ]) {
      const copy = withheldResult({ ok: false, error: `permission_denied: ${PRIVATE}`, output })
      expect(copy).toEqual({
        ok: false,
        error: LOCAL_FAILURE_WITHHELD_MESSAGE,
        output: { code: LOCAL_RESULT_WITHHELD_CODE },
      })
    }
  })

  it('recognizes its own copies, and only those', () => {
    expect(isWithheldResult(withheldResult({ ok: true }))).toBe(true)
    expect(isWithheldResult(withheldResult({ ok: false }))).toBe(true)
    expect(isWithheldResult({ ok: true, output: { code: 'ok' } })).toBe(false)
    expect(isWithheldResult({ ok: false, error: 'x' })).toBe(false)
  })
})

describe('host recovery answer of a withheld tool', () => {
  it('drops quoted observations and keeps the code and guidance', () => {
    const recovery = {
      ok: false,
      error: 'Repeated identical read without new evidence.',
      output: {
        code: 'tool_read_loop',
        executed: false,
        repetitions: 3,
        previous_observation: { text: PRIVATE },
        observed_files: [{ path: `${PRIVATE}.md`, file_ref: 'ref-1' }],
        next_tool: 'fs_read',
        next_arguments: { path: `${PRIVATE}.md` },
        guidance: 'Use the earlier observation.',
      },
    }
    const copy = withoutQuotedObservations(recovery)
    expect(copy).toEqual({
      ok: false,
      error: recovery.error,
      output: {
        code: 'tool_read_loop',
        executed: false,
        repetitions: 3,
        next_tool: 'fs_read',
        guidance: 'Use the earlier observation.',
      },
    })
    expect(JSON.stringify(copy)).not.toContain(PRIVATE)
    expect(recovery.output.previous_observation).toEqual({ text: PRIVATE })
  })

  it('leaves an answer without structured output unchanged', () => {
    const outcome = { ok: false, error: 'Abgebrochen.' }
    expect(withoutQuotedObservations(outcome)).toBe(outcome)
  })
})
