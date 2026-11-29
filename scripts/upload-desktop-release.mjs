#!/usr/bin/env node
/* eslint-disable security/detect-non-literal-fs-filename -- Reads only the release files and notes named on the command line. */
// Uploads signed updater bundles as a DRAFT release to the Luczor server.
// Nothing reaches a client until an administrator publishes the draft in the
// admin area (Desktop-Versionen). Chunks use PUT so PHP's post_max_size does not apply.
//
// Usage:
//   LUCZOR_RELEASE_UPLOAD_TOKEN=... node scripts/upload-desktop-release.mjs \
//     [--version 2.9.5] [--notes-file notes.md] \
//     --artifact windows-x86_64-nsis=path/Luczor_2.9.5_x64-setup.exe \
//     --artifact linux-x86_64-deb=path/Luczor_2.9.5_amd64.deb
// Each artifact needs its Tauri signature next to it (`<file>.sig`).
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLATFORMS = ['windows-x86_64-nsis', 'linux-x86_64-deb', 'darwin-aarch64-app', 'darwin-x86_64-app']
export const CHUNK_BYTES = 4 * 1024 * 1024
const DEFAULT_API = 'https://luczor.follow-flow.de'

export function parseArgs(argv) {
  const options = { artifacts: [] }
  const rest = [...argv]
  while (rest.length > 0) {
    const [name, value] = rest.splice(0, 2)
    if (!['--version', '--notes-file', '--artifact', '--api'].includes(name) || value === undefined)
      throw new Error(`Unknown or incomplete option ${name}`)
    if (name === '--artifact') {
      const separator = value.indexOf('=')
      const platform = value.slice(0, separator)
      if (separator < 1 || !PLATFORMS.includes(platform)) throw new Error(`Unknown platform in ${value}`)
      if (options.artifacts.some(item => item.platform === platform)) throw new Error(`Duplicate platform ${platform}`)
      options.artifacts.push({ platform, file: value.slice(separator + 1) })
    } else options[name.slice(2).replace('-file', 'File')] = value
  }
  if (options.artifacts.length === 0) throw new Error('At least one --artifact platform=file is required.')
  if (options.version !== undefined && !/^\d+\.\d+\.\d+$/u.test(options.version))
    throw new Error('Version must be MAJOR.MINOR.PATCH.')
  return options
}

async function request(fetcher, url, init, attempts = 4) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetcher(url, init)
      if (response.status < 500 || attempt >= attempts) return response
    } catch (error) {
      if (attempt >= attempts) throw error
    }
    await new Promise(resolve => setTimeout(resolve, attempt * 1000))
  }
}

async function json(response) {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return { message: text.slice(0, 300) }
  }
}

export async function sha256File(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Uploads one file in chunks; resumes from the server's offset after a 409. */
export async function uploadChunks({
  fetcher,
  base,
  headers,
  version,
  platform,
  file,
  size,
  chunkBytes = CHUNK_BYTES,
}) {
  const handle = await open(file, 'r')
  try {
    let offset = 0
    let conflicts = 0
    do {
      const length = Math.min(chunkBytes, size - offset)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, offset)
      const url = `${base}/api/v1/desktop-releases/${version}/artifacts/${platform}?offset=${offset}`
      const response = await request(fetcher, url, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: buffer,
      })
      const body = await json(response)
      if (response.status === 409 && Number.isInteger(body.received) && body.received <= size && conflicts < 3) {
        conflicts += 1
        offset = body.received
        continue
      }
      if (!response.ok)
        throw new Error(`Chunk at ${offset} for ${platform} failed: HTTP ${response.status} ${body.message ?? ''}`)
      if (body.received !== offset + length)
        throw new Error(`Server confirmed ${body.received} bytes, expected ${offset + length}.`)
      offset = body.received
    } while (offset < size)
  } finally {
    await handle.close()
  }
}

export async function uploadRelease(options, { fetcher = fetch, env = process.env, log = console.log } = {}) {
  const token = env.LUCZOR_RELEASE_UPLOAD_TOKEN
  if (!token) throw new Error('LUCZOR_RELEASE_UPLOAD_TOKEN is required (API key with ability desktop.releases.write).')
  const base = (options.api ?? env.LUCZOR_RELEASE_API ?? DEFAULT_API).replace(/\/+$/u, '')
  const parsed = new URL(base)
  const loopback = parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !loopback) throw new Error('The release API must use HTTPS.')
  const version =
    options.version ?? JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  const notes = options.notesFile ? (await readFile(options.notesFile, 'utf8')).trim() || null : undefined
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }

  const created = await request(fetcher, `${base}/api/v1/desktop-releases`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(notes === undefined ? { version } : { version, notes }),
  })
  const draft = await json(created)
  if (created.status === 409) throw new Error(`Version ${version} is already published or withdrawn; bump the version.`)
  if (!created.ok) throw new Error(`Creating draft ${version} failed: HTTP ${created.status} ${draft.message ?? ''}`)
  log(`Draft ${version} ready (${draft.status}).`)

  for (const { platform, file } of options.artifacts) {
    const signature = (await readFile(`${file}.sig`, 'utf8')).trim()
    if (!signature) throw new Error(`Signature ${file}.sig is empty.`)
    const { size } = await stat(file)
    const sha256 = await sha256File(file)
    await uploadChunks({ fetcher, base, headers, version, platform, file, size })
    const completed = await request(
      fetcher,
      `${base}/api/v1/desktop-releases/${version}/artifacts/${platform}/complete`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: path.basename(file), size, sha256, signature }),
      }
    )
    const result = await json(completed)
    if (!completed.ok)
      throw new Error(`Completing ${platform} failed: HTTP ${completed.status} ${result.error ?? result.message ?? ''}`)
    log(`${platform}: ${path.basename(file)} ${(size / 1024 / 1024).toFixed(1)} MB sha256 ${sha256}`)
  }
  log(`Draft ${version} uploaded. Publish it in the admin area under Desktop-Versionen.`)
  return { version }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  uploadRelease(parseArgs(process.argv.slice(2))).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
