/* eslint-disable security/detect-non-literal-fs-filename -- Fixtures live in a fresh mkdtemp directory removed after each test. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseArgs, sha256File, uploadChunks, uploadRelease } from './upload-desktop-release.mjs'

const response = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  text: async () => JSON.stringify(body),
})

async function fixture(context, bytes = Buffer.from('0123456789abcdef'.repeat(4))) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'luczor-upload-test-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'Luczor_2.9.5_amd64.deb')
  await writeFile(file, bytes)
  await writeFile(`${file}.sig`, ' dW50cnVzdGVkIGNvbW1lbnQ= \n')
  return { file, bytes }
}

/** A minimal stand-in for the server: drafts, chunk offsets and completion. */
function server({ failFirstChunk = false, conflictOnce = false, draftStatus = 201 } = {}) {
  const calls = []
  let received = 0
  let conflicted = false
  let failed = false
  const fetcher = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body })
    if (url.endsWith('/api/v1/desktop-releases')) return response(draftStatus, { status: 'draft' })
    if (init.method === 'PUT') {
      const offset = Number(new URL(url).searchParams.get('offset'))
      if (failFirstChunk && !failed) {
        failed = true
        return response(503, { message: 'busy' })
      }
      if (conflictOnce && !conflicted && offset > 0) {
        conflicted = true
        return response(409, { received })
      }
      if (offset !== received) return response(409, { received })
      received += init.body.length
      return response(200, { received })
    }
    return response(200, JSON.parse(init.body))
  }
  return { fetcher, calls, size: () => received }
}

test('parses artifacts per known platform and rejects unknown or duplicate ones', () => {
  const options = parseArgs(['--version', '2.9.5', '--artifact', 'linux-x86_64-deb=a.deb', '--notes-file', 'n.md'])
  assert.deepEqual(options, {
    version: '2.9.5',
    notesFile: 'n.md',
    artifacts: [{ platform: 'linux-x86_64-deb', file: 'a.deb' }],
  })
  for (const argv of [
    [],
    ['--artifact', 'linux-x86_64-rpm=a.rpm'],
    ['--artifact', 'linux-x86_64-deb=a', '--artifact', 'linux-x86_64-deb=b'],
    ['--version', '2.9.5-beta', '--artifact', 'linux-x86_64-deb=a'],
    ['--artifact'],
    ['--yes', 'x'],
  ])
    assert.throws(() => parseArgs(argv))
})

test('uploads a draft in chunks with the declared size, hash and trimmed signature', async context => {
  const { file, bytes } = await fixture(context)
  const fake = server()
  const logs = []
  await uploadRelease(
    { version: '2.9.5', artifacts: [{ platform: 'linux-x86_64-deb', file }] },
    { fetcher: fake.fetcher, env: { LUCZOR_RELEASE_UPLOAD_TOKEN: 'secret' }, log: line => logs.push(line) }
  )
  assert.equal(fake.size(), bytes.length)
  const complete = fake.calls.at(-1)
  assert.match(complete.url, /\/desktop-releases\/2\.9\.5\/artifacts\/linux-x86_64-deb\/complete$/u)
  assert.deepEqual(JSON.parse(complete.body), {
    filename: 'Luczor_2.9.5_amd64.deb',
    size: bytes.length,
    sha256: await sha256File(file),
    signature: 'dW50cnVzdGVkIGNvbW1lbnQ=',
  })
  assert.ok(fake.calls.every(call => call.headers.Authorization === 'Bearer secret'))
  assert.ok(fake.calls.every(call => call.url.startsWith('https://luczor.follow-flow.de/api/v1/')))
  assert.match(logs.at(-1), /admin area/u)
})

test('splits files into fixed chunks, retries server errors and resumes after an offset conflict', async context => {
  const { file, bytes } = await fixture(context)
  for (const options of [{ failFirstChunk: true }, { conflictOnce: true }]) {
    const fake = server(options)
    await uploadChunks({
      fetcher: fake.fetcher,
      base: 'https://example.test',
      headers: {},
      version: '2.9.5',
      platform: 'linux-x86_64-deb',
      file,
      size: bytes.length,
      chunkBytes: 10,
    })
    assert.equal(fake.size(), bytes.length)
    assert.ok(fake.calls.filter(call => call.method === 'PUT').every(call => call.body.length <= 10))
  }
})

test('refuses missing credentials, plain HTTP and an already published version', async context => {
  const { file } = await fixture(context)
  const options = { version: '2.9.5', artifacts: [{ platform: 'linux-x86_64-deb', file }] }
  await assert.rejects(uploadRelease(options, { fetcher: server().fetcher, env: {} }), /UPLOAD_TOKEN/u)
  await assert.rejects(
    uploadRelease(
      { ...options, api: 'http://luczor.example' },
      { fetcher: server().fetcher, env: { LUCZOR_RELEASE_UPLOAD_TOKEN: 'x' } }
    ),
    /HTTPS/u
  )
  await assert.rejects(
    uploadRelease(options, {
      fetcher: server({ draftStatus: 409 }).fetcher,
      env: { LUCZOR_RELEASE_UPLOAD_TOKEN: 'x' },
      log: () => {},
    }),
    /bump the version/u
  )
})
