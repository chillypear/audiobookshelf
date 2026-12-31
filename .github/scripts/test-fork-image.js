/**
 * Checks that the fork's image can take over from the official image, and hand back to it.
 *
 * 1. Set up a server with the official image, using generated books, as Unraid would run it
 * 2. Start the fork's image on the same folders. Logins, data and API responses must be the same
 * 3. Organize the books
 * 4. Start the official image again. It must find the books, the progress and nothing to rescan
 *
 * Needs root, to give files the owner that Unraid uses. Only touches a new temp folder.
 *
 * Usage: node test-fork-image.js <fork image> <official image>
 */
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const [forkImage, officialImage] = process.argv.slice(2)
assert(forkImage && officialImage, 'Usage: node test-fork-image.js <fork image> <official image>')

const CONTAINER = 'abs-image-test'
const PORT = 13378
const BASE_URL = `http://127.0.0.1:${PORT}/audiobookshelf`
const UNRAID_UID = 99
const UNRAID_GID = 100

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abs-image-'))
const dirs = ['config', 'metadata', 'new', 'audiobooks']
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let token = null

async function request(method, url, body, headers = {}) {
  const response = await fetch(BASE_URL + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body && JSON.stringify(body)
  })
  const text = await response.text()
  let data = text
  try {
    data = JSON.parse(text)
  } catch {}
  return { status: response.status, data }
}

async function api(method, url, body, headers) {
  const { status, data } = await request(method, url, body, headers)
  assert(status < 300, `${method} ${url} returned ${status}: ${JSON.stringify(data).slice(0, 300)}`)
  return data
}

function stop() {
  if (!docker('ps', '-aq', '--filter', `name=^${CONTAINER}$`).trim()) return
  docker('stop', CONTAINER)
  docker('rm', CONTAINER)
}

async function start(image) {
  stop()
  // Every folder is its own mount, so moving between them has to copy
  docker('run', '-d', '--name', CONTAINER, '-p', `${PORT}:80`, ...dirs.flatMap((dir) => ['-v', `${root}/${dir}:/${dir}`]), image)
  for (let i = 0; i < 60; i++) {
    const isUp = await fetch(`${BASE_URL}/healthcheck`).then(
      (response) => response.ok,
      () => false
    )
    if (isUp) return
    await sleep(1000)
  }
  throw new Error(`${image} did not start:\n${docker('logs', CONTAINER)}`)
}

/** Replaces values by their type, because times and versions of a response may differ */
function shapeOf(value) {
  if (Array.isArray(value)) return value.map(shapeOf)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, entry]) => [key, shapeOf(entry)])
    )
  return value === null ? 'null' : typeof value
}

/** Responses that third-party apps depend on */
async function getResponses(libraryId, itemIds) {
  const urls = [
    '/status',
    '/ping',
    '/api/me',
    '/api/me/progress/' + itemIds[0],
    '/api/me/items-in-progress',
    '/api/libraries',
    `/api/libraries/${libraryId}`,
    `/api/libraries/${libraryId}/items?limit=0`,
    `/api/libraries/${libraryId}/series`,
    `/api/libraries/${libraryId}/authors`,
    `/api/libraries/${libraryId}/personalized`,
    `/api/libraries/${libraryId}/search?q=quick`,
    ...itemIds.map((id) => `/api/items/${id}?expanded=1&include=progress`)
  ]
  const responses = {}
  for (const url of urls) {
    const { status, data } = await request('GET', url)
    responses[url] = { status, shape: shapeOf(data) }
  }
  return responses
}

/** Upstream removed this library setting after 3.0.1. Delete this function once the official image is newer. */
function withoutRemovedSettings(responses) {
  return JSON.parse(JSON.stringify(responses), (key, value) => (key === 'epubsAllowScriptedContent' ? undefined : value))
}

async function scan(libraryId) {
  const logDir = `${root}/metadata/logs/scans`
  const count = () => (fs.existsSync(logDir) ? fs.readdirSync(logDir).length : 0)
  const before = count()
  await api('POST', `/api/libraries/${libraryId}/scan`)
  for (let i = 0; i < 60 && count() === before; i++) await sleep(500)
  assert(count() > before, 'The scan did not finish')
  await sleep(500)
  const newest = fs
    .readdirSync(logDir)
    .map((name) => ({ name, time: fs.statSync(`${logDir}/${name}`).mtimeMs }))
    .sort((a, b) => b.time - a.time)[0].name
  return fs.readFileSync(`${logDir}/${newest}`, 'utf8').match(/Scan completed\. (\d+ Added \| \d+ Updated \| \d+ Missing)/)?.[1]
}

async function play(item) {
  const session = await api('POST', `/api/items/${item.id}/play`, { deviceInfo: { clientName: 'image-test' }, supportedMimeTypes: ['audio/mp4'], mediaPlayer: 'test' })
  const url = session.audioTracks[0].contentUrl.replace(/^\/audiobookshelf/, '')
  const response = await fetch(BASE_URL + url, { headers: { authorization: `Bearer ${token}`, range: 'bytes=0-99' } })
  assert.equal(response.status, 206)
  assert.equal((await response.arrayBuffer()).byteLength, 100)
  await api('POST', `/api/session/${session.id}/close`, {})
}

function makeBook(file, title, author) {
  const target = `${root}/new/${file}`
  fs.mkdirSync(path.dirname(target), { recursive: true })
  docker('run', '--rm', '-v', `${root}/new:/new`, '--entrypoint', 'ffmpeg', forkImage, '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=20', '-metadata', `title=${title}`, '-metadata', `artist=${author}`, '-metadata', `album=${title}`, `/new/${file}`)
}

async function main() {
  dirs.forEach((dir) => fs.mkdirSync(`${root}/${dir}`))
  makeBook('rip/qs_final.m4b', 'Quicksilver', 'Callie Hart')
  fs.writeFileSync(`${root}/new/rip/notes.txt`, 'notes')
  makeBook('Loose Book.m4b', 'Loose Book', 'Sam Sample')
  execFileSync('chown', ['-R', `${UNRAID_UID}:${UNRAID_GID}`, root])

  console.log(`Official image: ${officialImage}`)
  await start(officialImage)
  await api('POST', '/init', { newRoot: { username: 'root', password: 'image-test' } })
  const login = await api('POST', '/login', { username: 'root', password: 'image-test' }, { 'x-return-tokens': 'true' })
  token = login.user.accessToken
  const library = await api('POST', '/api/libraries', { name: 'Books', mediaType: 'book', provider: 'google', folders: [{ fullPath: '/new' }, { fullPath: '/audiobooks' }] })
  await scan(library.id)
  const items = (await api('GET', `/api/libraries/${library.id}/items?limit=0`)).results
  assert.equal(items.length, 2)
  const quicksilver = items.find((item) => item.media.metadata.title === 'Quicksilver')
  await api('PATCH', `/api/items/${quicksilver.id}/media`, { metadata: { series: [{ id: 'new-1', name: 'Fae & Alchemy', sequence: '1' }] } })
  for (const item of items) await api('PATCH', `/api/me/progress/${item.id}`, { currentTime: 7, duration: 20, progress: 0.35 })
  await scan(library.id)
  const ids = items.map((item) => item.id)
  const officialResponses = await getResponses(library.id, ids)

  console.log(`Fork image: ${forkImage}`)
  await start(forkImage)
  // The token is from the official image, so apps stay signed in
  assert.deepEqual(await getResponses(library.id, ids), withoutRemovedSettings(officialResponses))
  assert.equal(await scan(library.id), '0 Added | 0 Updated | 0 Missing')
  // The official web client answers 404 here. This one checks the sign-in first.
  const { status: clientStatus } = await request('POST', '/internal-api/items/none/organize/preview', {})
  assert.equal(clientStatus, 401, 'The image does not have the web client with the organize tool')
  const destination = library.folders.find((folder) => folder.fullPath === '/audiobooks')
  for (const item of items) {
    const preview = await api('POST', `/api/tools/item/${item.id}/organize/preview`, { libraryFolderId: destination.id })
    assert.deepEqual(preview.errors, [])
    const result = await api('POST', `/api/tools/item/${item.id}/organize`, { libraryFolderId: destination.id })
    assert.equal(result.isMoved, true)
    assert.deepEqual(result.warnings, [])
    await play(item)
  }
  const expectedFiles = ['Callie Hart/Fae & Alchemy/1 - Quicksilver/Quicksilver.m4b', 'Callie Hart/Fae & Alchemy/1 - Quicksilver/notes.txt', 'Sam Sample/Loose Book/Loose Book.m4b']
  const found = fs.readdirSync(`${root}/audiobooks`, { recursive: true }).sort()
  assert.deepEqual(
    found.filter((name) => fs.statSync(`${root}/audiobooks/${name}`).isFile()),
    expectedFiles
  )
  assert.deepEqual(fs.readdirSync(`${root}/new`), [])
  for (const name of found) {
    const { uid, gid } = fs.statSync(`${root}/audiobooks/${name}`)
    assert.deepEqual([name, uid, gid], [name, UNRAID_UID, UNRAID_GID])
  }
  assert.equal(await scan(library.id), '0 Added | 0 Updated | 0 Missing')

  // The official image must not mind that this setting is in its database
  assert.deepEqual((await api('PATCH', '/api/tools/organize/settings', { template: '{author}/{title}' })).examples, ['Callie Hart/Quicksilver', 'Jane Doe/Alone'])

  // What the web client does after a match. The new layout moves the books again
  await api('PATCH', '/api/tools/organize/settings', { organizeAfterMatch: true, destinations: { [library.id]: destination.id } })
  const getOrganized = async () => (await api('GET', `/api/libraries/${library.id}/items?limit=0&filter=organize.${encodeURIComponent(Buffer.from('organized').toString('base64'))}`)).results.map((item) => item.id)
  assert.deepEqual(await getOrganized(), [items.find((item) => item !== quicksilver).id])
  await api('POST', `/api/tools/item/${quicksilver.id}/organize/queue`)
  for (let i = 0; i < 90 && (await getOrganized()).length < 2; i++) await sleep(1000)
  assert.equal((await getOrganized()).length, 2)
  assert(fs.existsSync(`${root}/audiobooks/Callie Hart/Quicksilver/Quicksilver.m4b`))

  console.log('Back to the official image')
  await start(officialImage)
  assert.equal(await scan(library.id), '0 Added | 0 Updated | 0 Missing')
  for (const item of items) {
    const current = await api('GET', `/api/items/${item.id}?expanded=1`)
    assert(current.path.startsWith('/audiobooks/'))
    assert.equal(current.isMissing, false)
    assert.equal((await api('GET', `/api/me/progress/${item.id}`)).currentTime, 7)
    await play(item)
  }
  console.log('The fork image can replace the official image and hand back to it')
}

main()
  .catch((error) => {
    console.error(error)
    try {
      console.error(docker('logs', '--tail', '80', CONTAINER))
    } catch {}
    process.exitCode = 1
  })
  .finally(() => {
    stop()
    fs.rmSync(root, { recursive: true, force: true })
  })
