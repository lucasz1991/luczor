import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref, toRefs, watch } from 'vue'
import { awaitApproval, hasPendingApproval, rejectAllApprovals, resolveApproval } from '@/services/approvals'
import { executionAbortReason } from '@/services/inference/interruption'
import { getSafeRecordValue } from '@/services/safeRecord'
import { createConversationSession, type ConversationTurn } from '@/services/voice/conversationSession'
import type { VoiceEngineOptions } from '@/services/voice/voiceEngine'

// Use the actual session callbacks and watcher without mounting the Tauri shell.
const script = parse(readFileSync('src/App.vue', 'utf8')).descriptor.scriptSetup!.content
const app = ts.createSourceFile('App.ts', script, ts.ScriptTarget.ES2022, true)
const wiring = app.statements.filter(node =>
  ts.isVariableStatement(node)
    ? node.declarationList.declarations.some(decl => decl.name.getText() === 'voiceConversation')
    : ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) &&
      node.expression.expression.getText() === 'watch' &&
      node.getFullText().includes('Discard outstanding transcripts synchronously')
)
if (wiring.length !== 2) throw new Error('Missing App.vue conversation setup or watcher')
const js = ts.transpileModule(wiring.map(node => node.getText()).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText

const overlays = [
  'showSettings',
  'showPlanning',
  'showProjectSettings',
  'showWorkflows',
  'showCreateProject',
  'showDeviceCluster',
  'showCloudProjects',
  'showSystemPanel',
  'showAgentHub',
  'showToolCenter',
  'showMemoryExplorer',
  'modeConfirmationPending',
  'appQuitting',
]

async function setup() {
  const settings = reactive({
    ...Object.fromEntries(overlays.map(name => [name, false])),
    mode: 'observe',
    activeProjectId: 'project',
    activeConversationId: 'chat',
    deletion: null,
    route: 'local',
    claude: 'model',
    modelUsageSettings: { localModelId: 'local-model' },
    activeConversation: { autonomousGoal: { active: false } },
  })
  const hud = reactive({ killSwitch: false })
  const dialogSetup = ref(false)
  let input!: VoiceEngineOptions
  const stop = vi.fn()
  const chatRuns = { stop: vi.fn() }
  const send = vi.fn()
  const calls = [
    { id: 'tool', runId: 'run', status: 'proposed' },
    { id: 'other', runId: 'other-run', status: 'proposed' },
  ]
  const session: ReturnType<typeof createConversationSession> = runInNewContext(js + '\nvoiceConversation', {
    ...toRefs(settings),
    hud,
    dialogSetup,
    watch,
    createConversationSession,
    chatRuns,
    send,
    routeModeFor: () => settings.route,
    claudeModelFor: () => ({ id: settings.claude }),
    VoiceEngine: class {
      start(options: VoiceEngineOptions) {
        input = options
      }
      stop = stop
    },
    voiceInputSession: { stop: vi.fn() },
    claimVoiceInput: vi.fn(),
    ensureVoiceRuntime: vi.fn(),
    resolveWorkspacePrincipalId: () => 'account',
    getVoiceConfig: () => ({ localSttLanguage: 'de' }),
    localStt: async () => 'Öffne die Datei.',
    conversationBusy: ref(false),
    readAlongState: ref(null),
    pauseSpeechPlayback: vi.fn(),
    resumeSpeechPlayback: vi.fn(),
    stopVoiceOutput: vi.fn(),
    state: { pending: { toolCallsByProject: { project: calls } } },
    getSafeRecordValue,
    resolveApproval,
    executionAbortReason,
  })
  await session.start(true)
  expect(session.view.value.starting).toBe(false)
  expect(session.view.value.active).toBe(true)
  const dictate = async () => {
    input.conversation!.onSpeechStart()
    const text = await input.transcribe('audio', 'audio/wav')
    input.onCommand(text)
    input.conversation!.onSpeechEnd()
  }
  return { settings, hud, dialogSetup, session, stop, send, chatRuns, dictate }
}

describe('App conversation boundaries', () => {
  afterEach(rejectAllApprovals)

  it.each([
    ...overlays.map(name => [name, true] as const),
    ['activeProjectId', 'new-project'],
    ['activeConversationId', 'new-chat'],
    ['mode', 'unrestricted'],
    ['route', 'external'],
    ['claude', 'different-model'],
    ['modelUsageSettings', { localModelId: 'new-local' }],
    ['activeConversation', { autonomousGoal: { active: true } }],
    ['deletion', { project: 'project' }],
    ['killSwitch', true],
  ] as const)('discards pending speech synchronously on %s', async (name, value) => {
    const fixture = await setup()
    const pending = fixture.dictate()
    expect(fixture.session.view.value.hearing).toBe(true)
    fixture.dialogSetup.value = true
    Object.assign(name === 'killSwitch' ? fixture.hud : fixture.settings, { [name]: value })
    expect(fixture.stop).toHaveBeenCalledOnce()
    expect(fixture.session.view.value.active).toBe(false)
    expect(fixture.dialogSetup.value).toBe(false)
    await pending
    await Promise.resolve()
    expect(fixture.send).not.toHaveBeenCalled()
  })

  it.each([{ modeConfirmationPending: true }, { activeProjectId: 'next' }])(
    'rejects only the old approval on %j',
    async change => {
      const fixture = await setup()
      const approval = awaitApproval('tool')
      void awaitApproval('other')
      fixture.send.mockImplementation(async (_automatic, _resume, _mini, _goal, turn: ConversationTurn) => {
        turn.bindRun('run')
        await approval
      })
      await fixture.dictate()
      expect(fixture.send).toHaveBeenCalledExactlyOnceWith(
        true,
        undefined,
        undefined,
        undefined,
        expect.objectContaining({ text: 'Öffne die Datei.' })
      )
      expect(hasPendingApproval('tool')).toBe(true)
      Object.assign(fixture.settings, change)
      expect(fixture.chatRuns.stop).toHaveBeenCalledExactlyOnceWith('run', expect.anything())
      expect(hasPendingApproval('tool')).toBe(false)
      expect(hasPendingApproval('other')).toBe(true)
      resolveApproval('tool', true)
      await expect(approval).resolves.toBe(false)
    }
  )
})
