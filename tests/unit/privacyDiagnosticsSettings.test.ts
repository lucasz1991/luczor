import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pending: [] as { id: string; requestedAt: string; expiresAt: string }[],
}))

vi.mock('@/services/debug', () => ({
  DIAGNOSTIC_REPORT_REQUESTS_CHANGED_EVENT: 'luczor:diagnostic-report-requests-changed',
  approveDiagnosticReportRequest: vi.fn(),
  clearDebugData: vi.fn(),
  declineDiagnosticReportRequest: vi.fn(),
  loadDebugCollectionEnabled: vi.fn(async () => true),
  pendingDiagnosticReportRequests: () => mocks.pending,
  setDebugCollectionEnabled: vi.fn(),
}))
vi.mock('@/services/debugTrace', () => ({
  setTraceEnabled: vi.fn(),
  traceEnabled: vi.fn(async () => false),
}))

import PrivacyDiagnosticsSettings from '@/components/PrivacyDiagnosticsSettings.vue'

const render = () => renderToString(createSSRApp({ render: () => h(PrivacyDiagnosticsSettings) }))
const button = (html: string, label: string) =>
  // `label` is a literal from the tests below, never external input.
  // eslint-disable-next-line security/detect-non-literal-regexp
  new RegExp(`<button[^>]*>\\s*${label}\\s*</button>`).exec(html)?.[0] ?? null

describe('privacy diagnostics settings', () => {
  it('says that switching diagnostics off ends the chat trace and deletes local data', async () => {
    mocks.pending = []
    const html = await render()
    expect(html).toContain(
      'Ausschalten beendet auch die ausführliche Chat-Diagnose und löscht alle lokalen Diagnosedaten'
    )
    expect(html).toContain('Jeder Bericht wird erst gesendet, wenn du die Anfrage bestätigst.')
    expect(html).toContain('Kontextdaten wie Erinnerungen bleiben nur mit Kennung, Herkunft, Länge und')
    expect(html).not.toContain('id="diagnostic-requests-title"')
  })

  it('offers each pending administrator request with explicit send and decline actions', async () => {
    mocks.pending = [
      { id: 'request-secret-id', requestedAt: '2026-11-29T09:00:00.000Z', expiresAt: '2026-11-30T09:00:00.000Z' },
    ]
    const html = await render()
    expect(html).toMatch(/<h4 id="diagnostic-requests-title"[^>]*>Diagnoseanfragen der Administration<\/h4>/)
    expect(html).toContain('Nichts wird ohne deine Bestätigung gesendet.')
    expect(html).toContain('Unbeantwortete Anfragen verfallen nach 24 Stunden.')
    expect(button(html, 'Senden')).not.toContain('disabled')
    expect(button(html, 'Ablehnen')).not.toContain('disabled')
    expect(html).not.toContain('request-secret-id')
  })
})
