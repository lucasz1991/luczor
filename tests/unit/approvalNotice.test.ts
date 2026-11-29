import { describe, expect, it, vi } from 'vitest'

vi.mock('@/services/memory/luczorMemory', () => ({
  luczorMemory: {},
  getMemoryPrefs: vi.fn(),
  memoryUseServer: vi.fn(),
}))

import {
  EXTERNAL_RESULT_NOTICE,
  EXTERNAL_RESULT_WITHHELD_NOTICE,
  LOCAL_RESULT_NOTICE,
  MEMORY_REMEMBER_NOTICE,
  toolApprovalNotice,
} from '@/services/tools/approvalNotice'
import { isDeviceLocalResult, withholdsResultFromExternalModel } from '@/services/tools/externalEgress'
import { memoryTools } from '@/services/tools/memory'
import type { ToolDef } from '@/services/tools/types'

function tool(patch: Partial<ToolDef>): ToolDef {
  return {
    name: 'synthetic_read',
    category: 'project',
    description: 'Synthetic fixture',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    mutating: false,
    requiresApproval: true,
    execute: async () => ({}),
    ...patch,
  }
}

const recall = memoryTools.find(item => item.name === 'memory_recall')!
const remember = memoryTools.find(item => item.name === 'memory_remember')!
const analyze = memoryTools.find(item => item.name === 'memory_analyze')!

describe('tool approval notice', () => {
  it('keeps the exact local notice for device-local results and stays silent otherwise', () => {
    expect(LOCAL_RESULT_NOTICE).toBe(
      'Das lokale Ergebnis wird nur für diese laufende Modellrunde verwendet, danach redigiert und weder synchronisiert noch als Memory gespeichert.'
    )
    expect(toolApprovalNotice(tool({ dataHandling: 'ephemeral' }), { externalModel: false })).toBe(LOCAL_RESULT_NOTICE)
    expect(toolApprovalNotice(tool({}), { externalModel: false })).toBe('')
    expect(toolApprovalNotice(undefined, { externalModel: false })).toBe('')
  })

  it.each([false, true])('describes memory_remember as a durable active private memory (external: %s)', external => {
    const notice = toolApprovalNotice(remember, { externalModel: external })
    expect(notice).toBe(MEMORY_REMEMBER_NOTICE)
    expect(notice).toContain('dauerhaft')
    expect(notice).toContain('aktive private Erinnerung')
    expect(notice).toContain('diesem Gerät')
    expect(notice).not.toContain('nicht als Memory gespeichert')
  })

  it('names Claude when a result is sent to the external main model', () => {
    for (const sent of [tool({}), recall, tool({ dataHandling: 'ephemeral', externalSafe: true }), undefined])
      expect(toolApprovalNotice(sent, { externalModel: true })).toBe(EXTERNAL_RESULT_NOTICE)
    expect(EXTERNAL_RESULT_NOTICE).toContain('an Claude (das externe Hauptmodell) gesendet')
  })

  it('tells the truth when the agent loop keeps a result away from the external model', () => {
    for (const kept of [
      analyze,
      tool({ dataHandling: 'ephemeral' }),
      tool({ retentionPolicy: 'local_only' }),
      tool({ retentionPolicy: 'ephemeral' }),
    ])
      expect(toolApprovalNotice(kept, { externalModel: true })).toBe(EXTERNAL_RESULT_WITHHELD_NOTICE)
  })
})

describe('external egress predicate', () => {
  it('treats every non-syncable retention and the ephemeral flag as device-local', () => {
    expect(isDeviceLocalResult({})).toBe(false)
    expect(isDeviceLocalResult({ retentionPolicy: 'syncable' })).toBe(false)
    expect(isDeviceLocalResult({ retentionPolicy: 'syncable', dataHandling: 'ephemeral' })).toBe(true)
    expect(isDeviceLocalResult({ retentionPolicy: 'local_only' })).toBe(true)
    expect(isDeviceLocalResult({ retentionPolicy: 'ephemeral' })).toBe(true)
    expect(isDeviceLocalResult({ dataHandling: 'ephemeral' })).toBe(true)
  })

  it('releases a device-local result only from a tool with an explicit external branch', () => {
    expect(withholdsResultFromExternalModel({ retentionPolicy: 'local_only' })).toBe(true)
    expect(withholdsResultFromExternalModel({ retentionPolicy: 'local_only', externalSafe: true })).toBe(false)
    expect(withholdsResultFromExternalModel({})).toBe(false)
    expect(withholdsResultFromExternalModel(recall)).toBe(false)
    expect(withholdsResultFromExternalModel(analyze)).toBe(true)
  })
})
