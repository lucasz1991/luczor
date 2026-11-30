const assert = require('node:assert/strict')
const test = require('node:test')

test('managed Claude runtime selects the matching native profile', async () => {
  const { managedClaudeRuntimeProfile, supportsManagedClaudeRuntime } = await import('./agent-runtime-platform.mjs')
  assert.equal(supportsManagedClaudeRuntime('win32', 'x64'), true)
  assert.deepEqual(managedClaudeRuntimeProfile('win32', 'x64'), {
    packageName: '@anthropic-ai/claude-agent-sdk-win32-x64',
    cliExecutable: 'claude.exe',
    nodeExecutable: 'node.exe',
    platform: 'win32',
    arch: 'x64',
    libc: undefined,
  })
  assert.equal(supportsManagedClaudeRuntime('linux', 'x64'), true)
  assert.deepEqual(managedClaudeRuntimeProfile('linux', 'x64'), {
    packageName: '@anthropic-ai/claude-agent-sdk-linux-x64',
    cliExecutable: 'claude',
    nodeExecutable: 'node',
    platform: 'linux',
    arch: 'x64',
    libc: 'glibc',
  })
  assert.equal(
    managedClaudeRuntimeProfile('linux', 'x64', 'x86_64-unknown-linux-musl').packageName,
    '@anthropic-ai/claude-agent-sdk-linux-x64-musl'
  )
  assert.equal(supportsManagedClaudeRuntime('darwin', 'arm64'), true)
  assert.equal(supportsManagedClaudeRuntime('win32', 'arm64'), false)
  assert.equal(supportsManagedClaudeRuntime('win32', 'x64', 'x86_64-unknown-linux-gnu'), false)
  assert.equal(supportsManagedClaudeRuntime('win32', 'x64', 'x86_64-pc-windows-msvc'), true)
  assert.equal(supportsManagedClaudeRuntime('win32', 'x64', 'aarch64-pc-windows-msvc'), false)
})

test('the runtime build script exits cleanly for an unsupported host', () => {
  const { spawnSync } = require('node:child_process')
  const root = require('node:path').join(__dirname, '..')
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `Object.defineProperties(process, { platform: { value: 'freebsd' }, arch: { value: 'x64' } });
       await import('./scripts/build-agent-runtime.mjs')`,
    ],
    { cwd: root, encoding: 'utf8' }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /skipped for freebsd\/x64/u)
})

test('the runtime build script keeps a Linux build usable when its optional package is absent', t => {
  const { spawnSync } = require('node:child_process')
  const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'luczor-runtime-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const scripts = join(root, 'scripts')
  mkdirSync(scripts)
  for (const script of ['build-agent-runtime.mjs', 'agent-runtime-platform.mjs']) {
    copyFileSync(join(__dirname, script), join(scripts, script))
  }
  for (const name of ['typescript', '@anthropic-ai/claude-agent-sdk']) {
    const stub = join(root, 'node_modules', name)
    mkdirSync(stub, { recursive: true })
    writeFileSync(join(stub, 'index.js'), 'module.exports = {}')
  }

  const runLinuxBuild = `
    Object.defineProperties(process, { platform: { value: 'linux' }, arch: { value: 'x64' } })
    process.env.TAURI_ENV_TARGET_TRIPLE = 'x86_64-unknown-linux-gnu'
    await import('./scripts/build-agent-runtime.mjs')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', runLinuxBuild], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /optional package .*linux-x64 is not installed/u)
})
