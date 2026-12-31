const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const express = require('express')
const fs = require('fs')
const os = require('os')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const ApiRouter = require('../../../server/routers/ApiRouter')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')
const { ORGANIZE_ERROR_CODE } = require('../../../server/utils/organizePath')
const { OrganizeFiles } = require('../../../server/utils/organizeFiles')
const { buildLibraryFile } = require('../../../server/utils/scandir')
const { getFileTimestampsWithIno } = require('../../../server/utils/fileUtils')
const fsExtra = require('../../../server/libs/fsExtra')
const LibraryScan = require('../../../server/scanner/LibraryScan')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const OrganizeManager = require('../../../server/managers/OrganizeManager')
const OrganizeBatchManager = require('../../../server/managers/OrganizeBatchManager')
const OrganizeQueueManager = require('../../../server/managers/OrganizeQueueManager')
const ShareManager = require('../../../server/managers/ShareManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const TaskManager = require('../../../server/managers/TaskManager')
const libraryFilters = require('../../../server/utils/queries/libraryFilters')
const organizeFilters = require('../../../server/utils/queries/organizeFilters')
const Watcher = require('../../../server/Watcher')

describe('OrganizeController', () => {
  let root
  let newDir
  let booksDir
  let server
  let user
  let library
  let newFolder
  let booksFolder
  let originalIsWin
  let originalMetadataPath
  let managers

  /** Every path below root with its content, to prove that nothing changed */
  function snapshot(dir = root) {
    return fs
      .readdirSync(dir, { recursive: true })
      .sort()
      .map((name) => {
        const path = Path.join(dir, name)
        const stat = fs.lstatSync(path)
        return [name, stat.ino, stat.mtimeMs, stat.isFile() ? fs.readFileSync(path, 'utf8') : null]
      })
  }

  function writeFiles(dir, names) {
    for (const name of names) {
      const path = Path.join(dir, name)
      fs.mkdirSync(Path.dirname(path), { recursive: true })
      fs.writeFileSync(path, `content of ${path}`)
    }
  }

  /** Create a book on disk and in the database */
  async function addBook({ path = `${newDir}/rip`, files = ['qs_final.m4b', 'cover.jpg'], isFile = false, title = 'Quicksilver', authors = ['Callie Hart'], series = [['Fae & Alchemy', '1']], coverPath = null, ...rest } = {}) {
    if (isFile) writeFiles(Path.dirname(path), [Path.basename(path)])
    else writeFiles(path, files)
    const libraryFiles = (await buildLibraryFile(isFile ? Path.dirname(path) : path, isFile ? [Path.basename(path)] : files)).map((file) => file.toJSON())
    const audioFiles = libraryFiles.filter((file) => file.fileType === 'audio').map((file, i) => ({ index: i + 1, ino: file.ino, metadata: { ...file.metadata }, duration: 10, mimeType: 'audio/mp4' }))
    const ebook = libraryFiles.find((file) => file.fileType === 'ebook')
    const ebookFile = ebook ? { ino: ebook.ino, ebookFormat: 'epub', metadata: { ...ebook.metadata } } : null
    const stats = await getFileTimestampsWithIno(path)
    const folder = path.startsWith(`${booksDir}/`) ? booksFolder : newFolder

    const book = await Database.bookModel.create({ title, audioFiles, ebookFile, coverPath, tags: [], narrators: [], genres: [], chapters: [] })
    for (const name of authors) {
      const [author] = await Database.authorModel.findOrCreate({ where: { name, libraryId: library.id } })
      await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    }
    for (const [name, sequence] of series) {
      const [seriesRow] = await Database.seriesModel.findOrCreate({ where: { name, libraryId: library.id } })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: seriesRow.id, sequence })
    }
    return Database.libraryItemModel.create({
      path,
      relPath: Path.posix.relative(folder.path, path),
      isFile,
      isMissing: false,
      ino: stats.ino,
      mtime: stats.mtimeMs,
      ctime: stats.ctimeMs,
      birthtime: stats.birthtimeMs,
      libraryFiles,
      mediaId: book.id,
      mediaType: 'book',
      libraryId: library.id,
      libraryFolderId: folder.id,
      title,
      ...rest
    })
  }

  async function post(path, body, method = 'POST') {
    const response = await globalThis.fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, text, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null }
  }
  const preview = (id, body = { libraryFolderId: booksFolder.id }) => post(`/tools/item/${id}/organize/preview`, body)
  const organize = (id, body = { libraryFolderId: booksFolder.id }) => post(`/tools/item/${id}/organize`, body)

  const errorCodes = (result) => result.body.errors.map((error) => error.code)

  beforeEach(async () => {
    originalIsWin = global.isWin
    originalMetadataPath = global.MetadataPath
    global.isWin = process.platform === 'win32'
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    ;['info', 'debug', 'warn', 'error'].forEach((level) => sinon.stub(Logger, level))

    root = fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-organize-')))
    newDir = `${root}/new`
    booksDir = `${root}/audiobooks`
    fs.mkdirSync(newDir)
    fs.mkdirSync(booksDir)
    global.MetadataPath = `${root}/metadata`
    fs.mkdirSync(global.MetadataPath)

    library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', settings: Database.libraryModel.getDefaultLibrarySettingsForMediaType('book') })
    newFolder = await Database.libraryFolderModel.create({ path: newDir, libraryId: library.id })
    booksFolder = await Database.libraryFolderModel.create({ path: booksDir, libraryId: library.id })

    user = { username: 'admin', isAdminOrUp: true, checkCanAccessLibraryItem: () => true, checkCanAccessLibrary: () => true }
    managers = {
      playbackSessionManager: { sessions: [] },
      abMergeManager: { getPendingTaskByLibraryItemId: () => undefined },
      audioMetadataManager: { getIsLibraryItemQueuedOrProcessing: () => false }
    }
    const apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager(), ...managers })
    const app = express()
    app.use(express.json())
    app.use((req, res, next) => {
      req.user = user
      next()
    })
    app.use(apiRouter.router)
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    global.isWin = originalIsWin
    global.MetadataPath = originalMetadataPath
    sinon.restore()
    // Otherwise the timer keeps the paths of this test ignored during the next one
    clearTimeout(Watcher.removeFromIgnoreTimer)
    Watcher.ignoreDirs = []
    Watcher.pendingDirsToRemoveFromIgnore = []
    await Database.sequelize.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('returns the new path and every move, and changes nothing', async () => {
    const item = await addBook({ files: ['qs_final.m4b', 'cover.jpg', 'extras/map.pdf'] })
    const filesBefore = snapshot()
    const rowBefore = JSON.stringify(await Database.libraryItemModel.findAll({ raw: true, hooks: false }))

    const result = await preview(item.id)
    const newPath = `${booksDir}/Callie Hart/Fae & Alchemy/1 - Quicksilver`
    expect(result.status).to.equal(200)
    expect(result.body).to.deep.equal({
      libraryItemId: item.id,
      libraryFolderId: booksFolder.id,
      template: '{author}/{series}/{series_number - }{title}',
      currentPath: `${newDir}/rip`,
      newPath,
      newRelPath: 'Callie Hart/Fae & Alchemy/1 - Quicksilver',
      isOrganized: false,
      moves: [
        { from: `${newDir}/rip/cover.jpg`, to: `${newPath}/cover.jpg` },
        { from: `${newDir}/rip/extras/map.pdf`, to: `${newPath}/extras/map.pdf` },
        { from: `${newDir}/rip/qs_final.m4b`, to: `${newPath}/Quicksilver.m4b` }
      ],
      warnings: [],
      errors: []
    })

    expect(snapshot()).to.deep.equal(filesBefore)
    expect(JSON.stringify(await Database.libraryItemModel.findAll({ raw: true, hooks: false }))).to.equal(rowBefore)
  })

  it('previews a loose file', async () => {
    const item = await addBook({ path: `${newDir}/Loose.m4b`, isFile: true, title: 'Loose', authors: ['Sam'], series: [] })
    const result = await preview(item.id)
    expect(result.body.errors).to.deep.equal([])
    expect(result.body.moves).to.deep.equal([{ from: `${newDir}/Loose.m4b`, to: `${booksDir}/Sam/Loose/Loose.m4b` }])
  })

  it('uses a template from the request and reports a bad one', async () => {
    const item = await addBook()
    expect((await preview(item.id, { libraryFolderId: booksFolder.id, template: '{title}' })).body.newRelPath).to.equal('Quicksilver')
    expect(errorCodes(await preview(item.id, { libraryFolderId: booksFolder.id, template: '../{title}' }))).to.deep.equal([ORGANIZE_ERROR_CODE.invalidTemplate])
    expect((await preview(item.id, { libraryFolderId: booksFolder.id, template: 5 })).status).to.equal(400)
  })

  describe('settings', () => {
    const url = '/tools/organize/settings'
    const getSettings = (query = '') => post(url + query, undefined, 'GET')
    const save = (template) => post(url, { template }, 'PATCH')

    it('starts with the default template', async () => {
      const { body } = await getSettings()
      expect(body.template).to.equal('{author}/{series}/{series_number - }{title}')
      expect(body.examples).to.deep.equal(['Callie Hart/Fae & Alchemy/1 - Quicksilver', 'Jane Doe/Alone'])
    })

    it('shows examples of another template without saving it', async () => {
      const { body } = await getSettings(`?template=${encodeURIComponent('{nope}/{title}')}`)
      expect(body.error).to.be.a('string')
      const { body: valid } = await getSettings(`?template=${encodeURIComponent('{author}/{series}/{#series_number - }{title}')}`)
      expect(valid.examples[0]).to.equal('Callie Hart/Fae & Alchemy/#1 - Quicksilver')
      expect(valid.template).to.equal('{author}/{series}/{series_number - }{title}')
    })

    it('uses the saved template for every book, and a template in the request before it', async () => {
      const item = await addBook()
      expect((await save('{author}/{title}')).status).to.equal(200)
      expect((await getSettings()).body.template).to.equal('{author}/{title}')
      expect((await preview(item.id)).body.newRelPath).to.equal('Callie Hart/Quicksilver')
      expect((await preview(item.id, { libraryFolderId: booksFolder.id, template: '{title}' })).body.newRelPath).to.equal('Quicksilver')
      expect((await organize(item.id)).body.newRelPath).to.equal('Callie Hart/Quicksilver')
    })

    it('refuses a bad template and keeps the old one', async () => {
      await save('{author}/{title}')
      for (const template of ['', '../{title}', '{author}', '{nope}/{title}', 5, null]) expect((await save(template)).status).to.equal(400)
      expect((await getSettings()).body.template).to.equal('{author}/{title}')
    })

    it('stays out of the settings that apps and the official server read', async () => {
      await save('{title}')
      const { serverSettings, emailSettings, notificationSettings } = await Database.models.setting.getOldSettings()
      expect(JSON.stringify([serverSettings, emailSettings, notificationSettings])).to.not.include('{title}')
    })

    it('requires an admin', async () => {
      user.isAdminOrUp = false
      expect((await getSettings()).status).to.equal(403)
      expect((await save('{title}')).status).to.equal(403)
    })
  })

  describe('whole library', () => {
    const url = '/tools/organize/batch'
    const request = (body = {}) => ({ libraryId: library.id, libraryFolderId: booksFolder.id, ...body })
    const previewAll = (body) => post(`${url}/preview`, request(body))
    const status = async () => (await post(url, undefined, 'GET')).body.status
    const toBooks = (result) => result.body.books.filter((book) => book.newPath && !book.errors.length && !book.isOrganized).map(({ libraryItemId, newPath }) => ({ libraryItemId, newPath }))
    async function organizeAll(books, body) {
      const result = await post(url, request({ books, ...body }))
      while (OrganizeBatchManager.isRunning) await new Promise((resolve) => setTimeout(resolve, 10))
      return result
    }

    beforeEach(() => {
      sinon.stub(SocketAuthority, 'emitter')
      OrganizeBatchManager.status = null
    })

    it('previews every book without changing anything', async () => {
      await addBook()
      await addBook({ path: `${newDir}/noauthor`, title: 'No Author', authors: [] })
      await addBook({ path: `${booksDir}/Sam/Done`, files: ['Done.m4b'], title: 'Done', authors: ['Sam'], series: [] })
      await addBook({ path: `${newDir}/gone`, title: 'Gone', isMissing: true })
      const filesBefore = snapshot()

      const { body } = await previewAll()
      expect(body.total).to.equal(4)
      const byTitle = Object.fromEntries(body.books.map((book) => [book.title, book]))
      expect(byTitle.Quicksilver.newPath).to.equal(`${booksDir}/Callie Hart/Fae & Alchemy/1 - Quicksilver`)
      expect(byTitle.Done.isOrganized).to.equal(true)
      expect(byTitle['No Author'].errors).to.have.length(1)
      expect(byTitle.Gone.errors).to.have.length(1)
      expect(snapshot()).to.deep.equal(filesBefore)
    })

    it('previews in pages, and only one folder when asked', async () => {
      for (const n of [1, 2, 3]) await addBook({ path: `${newDir}/b${n}`, title: `Book ${n}`, series: [] })
      await addBook({ path: `${booksDir}/b4`, title: 'Book 4', series: [] })
      const titles = async (body) => (await previewAll(body)).body.books.map((book) => book.title)
      expect(await titles({ offset: 0, limit: 3 })).to.deep.equal(['Book 4', 'Book 1', 'Book 2'])
      expect(await titles({ offset: 3, limit: 3 })).to.deep.equal(['Book 3'])
      expect(await titles({ fromFolderId: booksFolder.id })).to.deep.equal(['Book 4'])
    })

    it('moves every book and reports the ones it could not move', async () => {
      const items = []
      for (const n of [1, 2, 3]) items.push(await addBook({ path: `${newDir}/b${n}`, title: `Book ${n}`, series: [] }))
      const books = toBooks(await previewAll())
      // Edited after the preview, and taken after the preview
      await Database.bookModel.update({ title: 'Renamed' }, { where: { id: items[1].mediaId } })
      fs.mkdirSync(`${booksDir}/Callie Hart/Book 3`, { recursive: true })

      expect((await organizeAll(books)).status).to.equal(202)
      const { problems, ...rest } = await status()
      expect(rest).to.deep.equal({ libraryId: library.id, isRunning: false, isCanceled: false, isStopped: false, total: 3, done: 3, moved: 1 })
      expect(problems.map((problem) => problem.libraryItemId)).to.deep.equal([items[1].id, items[2].id])
      expect(problems[0].message).to.include('changed since the preview')
      expect(problems[1].message).to.include('already exists')
      expect(fs.existsSync(`${booksDir}/Callie Hart/Book 1/Book 1.m4b`)).to.equal(true)
      expect(fs.existsSync(`${newDir}/b2/qs_final.m4b`)).to.equal(true)
      expect(fs.existsSync(`${newDir}/b3/qs_final.m4b`)).to.equal(true)
    })

    it('changes the layout of books that are already organized, and back', async () => {
      for (const n of [1, 2]) await addBook({ path: `${booksDir}/Sam/Book ${n}`, files: [`Book ${n}.m4b`], title: `Book ${n}`, authors: ['Sam'], series: [['Saga', String(n)]] })
      const layout = () =>
        fs
          .readdirSync(booksDir, { recursive: true })
          .filter((name) => name.endsWith('.m4b'))
          .sort()
      const before = layout()
      const withTemplate = async (template) => organizeAll(toBooks(await previewAll({ template })), { template })
      await withTemplate('{author}/{series}/{title}')
      expect(layout()).to.deep.equal(['Sam/Saga/Book 1/Book 1.m4b', 'Sam/Saga/Book 2/Book 2.m4b'])
      await withTemplate('{author}/{title}')
      expect(layout()).to.deep.equal(before)
      expect(fs.readdirSync(`${booksDir}/Sam`).sort()).to.deep.equal(['Book 1', 'Book 2'])
    })

    it('never puts two books in one folder', async () => {
      const first = await addBook({ path: `${newDir}/copy1` })
      const second = await addBook({ path: `${newDir}/copy2` })
      await organizeAll(toBooks(await previewAll()))
      const result = await status()
      expect(result.moved).to.equal(1)
      expect(result.problems.map((problem) => problem.libraryItemId)).to.deep.equal([second.id])
      expect((await Database.libraryItemModel.findByPk(first.id)).path).to.include(booksDir)
    })

    it('moves a series whose first book is directly in the series folder', async () => {
      const root = `${booksDir}/Matt/Carl`
      const second = await addBook({ path: `${booksDir}/Carl 2`, files: ['b.m4b'], title: 'Doomsday', authors: ['Matt'], series: [['Carl', '2']] })
      const first = await addBook({ path: root, files: ['a.m4b', 'cover.jpg'], title: 'Carl', authors: ['Matt'], series: [['Carl', '1']] })
      const { body } = await previewAll()
      const byId = Object.fromEntries(body.books.map((book) => [book.libraryItemId, book]))
      expect(byId[first.id].errors).to.deep.equal([])
      expect(byId[second.id].errors.map((error) => error.blockedBy)).to.deep.equal([[first.id]])

      // The first book makes room for the second
      await organizeAll([first, second].map(({ id }) => ({ libraryItemId: id, newPath: byId[id].newPath })))
      expect((await status()).problems).to.deep.equal([])
      expect(fs.readdirSync(root).sort()).to.deep.equal(['1 - Carl', '2 - Doomsday'])
      expect(fs.readdirSync(`${root}/1 - Carl`).sort()).to.deep.equal(['Carl.m4b', 'cover.jpg'])
      expect((await Database.libraryItemModel.findByPk(first.id)).path).to.equal(`${root}/1 - Carl`)
    })

    it('waits for a scan, and can be canceled', async () => {
      await addBook()
      const books = toBooks(await previewAll())
      LibraryScanner.librariesScanning.push(library.id)
      await post(url, request({ books }))
      expect((await status()).isRunning).to.equal(true)
      expect((await post(url, request({ books }))).status).to.equal(409)
      await post(url, undefined, 'DELETE')
      while (OrganizeBatchManager.isRunning) await new Promise((resolve) => setTimeout(resolve, 50))
      LibraryScanner.librariesScanning = []
      const result = await status()
      expect([result.isCanceled, result.moved]).to.deep.equal([true, 0])
      expect(fs.existsSync(`${newDir}/rip/qs_final.m4b`)).to.equal(true)
    })

    it('stops when books keep failing', async () => {
      for (const n of [1, 2, 3, 4]) await addBook({ path: `${newDir}/b${n}`, title: `Book ${n}`, series: [] })
      const books = toBooks(await previewAll())
      const filesBefore = snapshot(newDir)
      sinon.stub(OrganizeFiles.prototype, 'run').rejects(new Error('disk full'))
      await organizeAll(books)
      const result = await status()
      expect([result.isStopped, result.done, result.moved]).to.deep.equal([true, 3, 0])
      expect(snapshot(newDir)).to.deep.equal(filesBefore)
    })

    it('checks the request', async () => {
      const item = await addBook()
      const books = [{ libraryItemId: item.id, newPath: '/x' }]
      expect((await previewAll({ libraryFolderId: 'x' })).status).to.equal(400)
      expect((await previewAll({ libraryId: 'x' })).status).to.equal(404)
      expect((await previewAll({ fromFolderId: 'x' })).status).to.equal(400)
      expect((await previewAll({ template: '{author}' })).status).to.equal(400)
      expect((await post(url, request({ books: [] }))).status).to.equal(400)
      expect((await post(url, request({ books: [...books, { libraryItemId: 'x', newPath: '/x' }] }))).status).to.equal(400)
      user.isAdminOrUp = false
      for (const [path, method] of [
        [`${url}/preview`, 'POST'],
        [url, 'POST'],
        [url, 'DELETE'],
        [url, 'GET']
      ])
        expect((await post(path, method === 'GET' ? undefined : request({ books }), method)).status).to.equal(403)
      expect(OrganizeBatchManager.status).to.equal(null)
    })
  })

  describe('request checks', () => {
    it('requires an admin', async () => {
      const item = await addBook()
      user.isAdminOrUp = false
      expect((await preview(item.id)).status).to.equal(403)
    })

    it('requires access to the book', async () => {
      const item = await addBook()
      user.checkCanAccessLibraryItem = () => false
      expect((await preview(item.id)).status).to.equal(403)
    })

    it('returns 404 for an unknown or missing book', async () => {
      const item = await addBook({ isMissing: true })
      expect((await preview('nope')).status).to.equal(404)
      expect((await preview(item.id)).status).to.equal(404)
    })

    it('refuses a podcast', async () => {
      const podcast = await Database.podcastModel.create({ title: 'Pod', tags: [], genres: [] })
      const item = await Database.libraryItemModel.create({ path: `${newDir}/pod`, libraryFiles: [], mediaId: podcast.id, mediaType: 'podcast', libraryId: library.id, libraryFolderId: newFolder.id })
      expect((await preview(item.id)).status).to.equal(400)
    })

    it('needs a folder of the same library, and asks when there are several', async () => {
      const item = await addBook()
      const otherLibrary = await Database.libraryModel.create({ name: 'Other', mediaType: 'book' })
      const otherFolder = await Database.libraryFolderModel.create({ path: `${root}/other`, libraryId: otherLibrary.id })
      expect((await preview(item.id, { libraryFolderId: otherFolder.id })).status).to.equal(400)
      expect((await preview(item.id, {})).status).to.equal(400)

      await booksFolder.destroy()
      expect((await preview(item.id, {})).body.libraryFolderId).to.equal(newFolder.id)
    })
  })

  describe('destination conflicts', () => {
    const conflict = [ORGANIZE_ERROR_CODE.destinationConflict]

    it('refuses an existing folder, even an empty one', async () => {
      const item = await addBook()
      fs.mkdirSync(`${booksDir}/Callie Hart/Fae & Alchemy/1 - Quicksilver`, { recursive: true })
      const result = await preview(item.id)
      expect(errorCodes(result)).to.deep.equal(conflict)
      expect(result.body.moves).to.have.length(2)
    })

    it('refuses a file where a folder is needed', async () => {
      const item = await addBook()
      writeFiles(booksDir, ['Callie Hart'])
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)
    })

    it('refuses the location of another book, inside it, or around it, even when that book is not on disk', async () => {
      const item = await addBook()
      const other = await addBook({ path: `${newDir}/other`, title: 'Other' })
      for (const path of ['callie hart/Fae & Alchemy/1 - quicksilver', 'Callie Hart', 'Callie Hart/Fae & Alchemy/1 - Quicksilver/deeper']) {
        await other.update({ path: `${booksDir}/${path}` })
        expect(errorCodes(await preview(item.id)), path).to.deep.equal(conflict)
      }
      await other.update({ path: `${booksDir}/Callie Hart/Fae & Alchemy/1 - Quicksilver 2` })
      expect(errorCodes(await preview(item.id))).to.deep.equal([])
    })

    it('refuses a linked author folder that leads out of the library', async () => {
      const item = await addBook()
      fs.mkdirSync(`${root}/outside`)
      fs.symlinkSync(`${root}/outside`, `${booksDir}/Callie Hart`)
      expect(errorCodes(await preview(item.id))).to.deep.equal([ORGANIZE_ERROR_CODE.invalidPath])
    })

    it('refuses when the library folder is not mounted', async () => {
      const item = await addBook()
      fs.rmdirSync(booksDir)
      expect(errorCodes(await preview(item.id))).to.deep.equal([ORGANIZE_ERROR_CODE.folderUnavailable])
    })
  })

  describe('book already in its folder', () => {
    const relPath = 'Callie Hart/Fae & Alchemy/1 - Quicksilver'

    it('reports an organized book', async () => {
      const item = await addBook({ path: `${booksDir}/${relPath}`, files: ['Quicksilver.m4b', 'cover.jpg'] })
      const { body } = await preview(item.id)
      expect(body.isOrganized).to.equal(true)
      expect(body.errors).to.deep.equal([])
      expect(body.moves).to.deep.equal([])
    })

    it('renames only the audio file', async () => {
      const item = await addBook({ path: `${booksDir}/${relPath}`, files: ['old.m4b', 'cover.jpg'] })
      const { body } = await preview(item.id)
      expect(body.errors).to.deep.equal([])
      expect(body.moves).to.deep.equal([{ from: `${booksDir}/${relPath}/old.m4b`, to: `${booksDir}/${relPath}/Quicksilver.m4b` }])
    })

    it('refuses when a folder already has the new file name', async () => {
      const item = await addBook({ path: `${booksDir}/${relPath}`, files: ['old.m4b'] })
      fs.mkdirSync(`${booksDir}/${relPath}/Quicksilver.m4b`)
      expect(errorCodes(await preview(item.id))).to.deep.equal([ORGANIZE_ERROR_CODE.destinationConflict])
    })
  })

  describe('source problems', () => {
    const conflict = [ORGANIZE_ERROR_CODE.sourceConflict]

    it('includes files that were not scanned, and warns unless they are hidden', async () => {
      const item = await addBook()
      writeFiles(`${newDir}/rip`, ['.DS_Store'])
      let { body } = await preview(item.id)
      expect(body.moves).to.have.length(3)
      expect(body.warnings).to.deep.equal([])

      writeFiles(`${newDir}/rip`, ['late.txt'])
      body = (await preview(item.id)).body
      expect(body.moves).to.have.length(4)
      expect(body.warnings).to.have.length(1)
      expect(body.warnings[0]).to.include('late.txt')
    })

    it('refuses when a scanned file or the whole folder is gone', async () => {
      const item = await addBook()
      fs.unlinkSync(`${newDir}/rip/cover.jpg`)
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)
      fs.rmSync(`${newDir}/rip`, { recursive: true })
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)
    })

    it('refuses links inside the book, and a book folder that is a link', async () => {
      const item = await addBook()
      fs.symlinkSync('/etc/hostname', `${newDir}/rip/link.txt`)
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)

      fs.unlinkSync(`${newDir}/rip/link.txt`)
      fs.renameSync(`${newDir}/rip`, `${root}/real`)
      fs.symlinkSync(`${root}/real`, `${newDir}/rip`)
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)
    })

    it('refuses a folder that contains another book', async () => {
      const item = await addBook()
      await addBook({ path: `${newDir}/rip/inner`, files: ['inner.m4b'], title: 'Inner' })
      expect(errorCodes(await preview(item.id))).to.deep.equal(conflict)
    })
  })
  describe('organize', () => {
    const relPath = 'Callie Hart/Fae & Alchemy/1 - Quicksilver'
    const allFiles = ['qs_final.m4b', 'cover.jpg', 'metadata.json', 'book.epub', 'extras/map.pdf']

    /** Names and content of all files, without folders, whose times change when a file is put back */
    const fileSnapshot = () => snapshot().filter((entry) => entry[3] !== null)
    const databaseSnapshot = async () => JSON.stringify([await Database.libraryItemModel.findAll({ raw: true, hooks: false }), await Database.bookModel.findAll({ raw: true, hooks: false }), await Database.mediaProgressModel.findAll({ raw: true, hooks: false })])
    const journalFiles = () => (fs.existsSync(OrganizeManager.journalDir) ? fs.readdirSync(OrganizeManager.journalDir) : [])

    async function scan() {
      const libraryScan = new LibraryScan()
      libraryScan.setData(await Database.libraryModel.findByIdWithFolders(library.id))
      await LibraryScanner.scanLibrary(libraryScan, false)
      const { resultsAdded, resultsUpdated, resultsMissing } = libraryScan
      return { resultsAdded, resultsUpdated, resultsMissing }
    }
    const noChanges = { resultsAdded: 0, resultsUpdated: 0, resultsMissing: 0 }

    /** Every path in the database exists and has the stored inode */
    async function expectDatabaseMatchesDisk(id, newPath) {
      const item = await Database.libraryItemModel.getExpandedById(id)
      expect(item.path).to.equal(newPath)
      expect(item.ino).to.equal(String(fs.statSync(newPath).ino))
      const files = [...item.libraryFiles, ...item.media.audioFiles, ...(item.media.ebookFile ? [item.media.ebookFile] : [])]
      for (const file of files) {
        expect(file.metadata.path.startsWith(`${newPath}/`)).to.equal(true)
        expect(`${newPath}/${file.metadata.relPath}`).to.equal(file.metadata.path)
        expect(file.metadata.filename).to.equal(Path.basename(file.metadata.path))
        expect(file.ino).to.equal(String(fs.statSync(file.metadata.path).ino))
      }
      return item
    }

    it('moves the files and keeps the item, its progress and its place in the library', async () => {
      const item = await addBook({ files: allFiles, coverPath: `${newDir}/rip/cover.jpg` })
      const testUser = await Database.userModel.create({ username: 'reader', type: 'user' })
      const progress = await Database.mediaProgressModel.create({ userId: testUser.id, mediaItemId: item.mediaId, mediaItemType: 'book', currentTime: 5, duration: 10 })
      const progressBefore = JSON.stringify(await Database.mediaProgressModel.findByPk(progress.id, { raw: true, hooks: false }))
      expect(await scan()).to.deep.equal(noChanges)
      const emitted = sinon.stub(SocketAuthority, 'libraryItemEmitter')

      const result = await organize(item.id)
      expect(result.body.errors).to.deep.equal([])
      expect(result.status).to.equal(200)
      expect(result.body.isMoved).to.equal(true)

      const newPath = `${booksDir}/${relPath}`
      expect(fs.readdirSync(newPath, { recursive: true }).sort()).to.deep.equal(['Quicksilver.m4b', 'book.epub', 'cover.jpg', 'extras', 'extras/map.pdf', 'metadata.json'])
      expect(fs.readFileSync(`${newPath}/Quicksilver.m4b`, 'utf8')).to.equal(`content of ${newDir}/rip/qs_final.m4b`)
      expect(fs.readdirSync(newDir)).to.deep.equal([])

      const updated = await expectDatabaseMatchesDisk(item.id, newPath)
      expect(updated.relPath).to.equal(relPath)
      expect(updated.libraryFolderId).to.equal(booksFolder.id)
      expect(updated.mediaId).to.equal(item.mediaId)
      expect(updated.media.coverPath).to.equal(`${newPath}/cover.jpg`)
      expect(updated.media.ebookFile.metadata.path).to.equal(`${newPath}/book.epub`)
      expect(JSON.stringify(await Database.mediaProgressModel.findByPk(progress.id, { raw: true, hooks: false }))).to.equal(progressBefore)

      expect(emitted.calledOnce).to.equal(true)
      expect(emitted.firstCall.args[0]).to.equal('item_updated')
      expect(emitted.firstCall.args[1].path).to.equal(newPath)
      expect(journalFiles()).to.deep.equal([])

      expect(await scan()).to.deep.equal(noChanges)
      expect((await organize(item.id)).body).to.include({ isOrganized: true, isMoved: false })
    })

    it('turns a loose file into a folder and leaves its neighbours alone', async () => {
      const item = await addBook({ path: `${newDir}/Loose.m4b`, isFile: true, title: 'Loose', authors: ['Sam'], series: [], coverPath: `${root}/metadata/items/x/cover.jpg` })
      const other = await addBook({ path: `${newDir}/Other.m4b`, isFile: true, title: 'Other', authors: ['Sam'], series: [] })
      expect(await scan()).to.deep.equal(noChanges)
      expect((await organize(item.id)).status).to.equal(200)

      const updated = await expectDatabaseMatchesDisk(item.id, `${booksDir}/Sam/Loose`)
      expect(updated.isFile).to.equal(false)
      expect(updated.media.coverPath).to.equal(`${root}/metadata/items/x/cover.jpg`)
      expect(fs.readdirSync(newDir)).to.deep.equal(['Other.m4b'])
      expect(await scan()).to.deep.equal(noChanges)
      expect((await Database.libraryItemModel.findByPk(other.id)).path).to.equal(`${newDir}/Other.m4b`)
    })

    it('renames only the audio file when the folder is already right', async () => {
      const item = await addBook({ path: `${booksDir}/${relPath}`, files: ['old.m4b', 'cover.jpg'] })
      expect((await organize(item.id)).status).to.equal(200)
      expect(fs.readdirSync(`${booksDir}/${relPath}`).sort()).to.deep.equal(['Quicksilver.m4b', 'cover.jpg'])
      await expectDatabaseMatchesDisk(item.id, `${booksDir}/${relPath}`)
      expect(await scan()).to.deep.equal(noChanges)
    })

    it('moves a book into a subfolder of its own folder', async () => {
      const item = await addBook({ path: `${booksDir}/Callie Hart`, files: ['book.m4b', 'cover.jpg'], series: [] })
      expect((await organize(item.id)).status).to.equal(200)
      await expectDatabaseMatchesDisk(item.id, `${booksDir}/Callie Hart/Quicksilver`)
      expect(fs.readdirSync(`${booksDir}/Callie Hart`)).to.deep.equal(['Quicksilver'])
      expect(await scan()).to.deep.equal(noChanges)
    })

    it('removes empty parent folders but never a library folder or a folder in use', async () => {
      const deep = await addBook({ path: `${newDir}/a/b/rip`, files: ['x.m4b'] })
      await Database.libraryFolderModel.create({ path: `${newDir}/a`, libraryId: library.id })
      expect((await organize(deep.id)).status).to.equal(200)
      expect(fs.readdirSync(newDir)).to.deep.equal(['a'])
      expect(fs.readdirSync(`${newDir}/a`)).to.deep.equal([])
    })

    it('moves files between disks by copying them, and keeps their times', async () => {
      sinon.stub(OrganizeFiles.prototype, 'rename').rejects(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))
      const item = await addBook({ files: allFiles })
      const old = new Date('2020-01-02T03:04:05Z')
      fs.utimesSync(`${newDir}/rip/qs_final.m4b`, old, old)

      expect((await organize(item.id)).status).to.equal(200)
      const newPath = `${booksDir}/${relPath}`
      expect(fs.readFileSync(`${newPath}/Quicksilver.m4b`, 'utf8')).to.equal(`content of ${newDir}/rip/qs_final.m4b`)
      expect(fs.statSync(`${newPath}/Quicksilver.m4b`).mtimeMs).to.equal(old.valueOf())
      expect(fs.readdirSync(newPath).filter((name) => name.endsWith('.tmp'))).to.deep.equal([])
      expect(fs.readdirSync(newDir)).to.deep.equal([])
      await expectDatabaseMatchesDisk(item.id, newPath)
      expect(await scan()).to.deep.equal(noChanges)
    })

    it('refuses a copy that is not identical', async () => {
      sinon.stub(OrganizeFiles.prototype, 'rename').rejects(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))
      const item = await addBook()
      const before = [fileSnapshot(), await databaseSnapshot()]
      sinon.stub(fsExtra, 'copyFile').callsFake(async (from, to) => fs.writeFileSync(to, fs.readFileSync(from, 'utf8').replace('content', 'c0ntent')))
      expect((await organize(item.id)).status).to.equal(500)
      expect([fileSnapshot(), await databaseSnapshot()]).to.deep.equal(before)
      expect(fs.readdirSync(booksDir)).to.deep.equal([])
    })

    it('refuses an existing destination and overwrites nothing', async () => {
      const item = await addBook()
      writeFiles(`${booksDir}/${relPath}`, ['Quicksilver.m4b'])
      const before = [snapshot(), await databaseSnapshot()]
      const result = await organize(item.id)
      expect(result.status).to.equal(409)
      expect(result.body.isMoved).to.equal(false)
      expect(errorCodes(result)).to.deep.equal([ORGANIZE_ERROR_CODE.destinationConflict])
      expect([snapshot(), await databaseSnapshot()]).to.deep.equal(before)
    })

    it('does not overwrite a file that appears after the plan was made', async () => {
      const item = await addBook()
      const originalMove = OrganizeFiles.prototype.moveFile
      sinon.stub(OrganizeFiles.prototype, 'moveFile').callsFake(function (index) {
        if (index === 1) fs.writeFileSync(this.header.moves[1].to, 'from someone else')
        return originalMove.call(this, index)
      })
      const before = [fileSnapshot(), await databaseSnapshot()]
      expect((await organize(item.id)).status).to.equal(500)
      expect(fs.readFileSync(`${booksDir}/${relPath}/Quicksilver.m4b`, 'utf8')).to.equal('from someone else')
      fs.unlinkSync(`${booksDir}/${relPath}/Quicksilver.m4b`)
      expect([fileSnapshot(), await databaseSnapshot()]).to.deep.equal(before)
    })

    it('cannot leave the library folder', async () => {
      const item = await addBook({ title: '../../x/..:', authors: ['a/..'], series: [['../s', '../1']] })
      expect((await organize(item.id)).status).to.equal(200)
      const updated = await Database.libraryItemModel.findByPk(item.id)
      expect(updated.path.startsWith(`${booksDir}/`)).to.equal(true)
      expect(fs.existsSync(updated.path)).to.equal(true)
      expect(fs.readdirSync(root).sort()).to.deep.equal(['audiobooks', 'metadata', 'new'])
    })

    it('requires an admin', async () => {
      const item = await addBook()
      user.isAdminOrUp = false
      const before = snapshot()
      expect((await organize(item.id)).status).to.equal(403)
      expect(snapshot()).to.deep.equal(before)
    })

    it('refuses a book that is in use, and says so in the preview', async () => {
      const item = await addBook()
      const before = snapshot()
      const expectBusy = async () => {
        const result = await organize(item.id)
        expect(result.status).to.equal(409)
        expect(errorCodes(result)).to.deep.equal([ORGANIZE_ERROR_CODE.busy])
        expect(errorCodes(await preview(item.id))).to.deep.equal([ORGANIZE_ERROR_CODE.busy])
        expect(snapshot()).to.deep.equal(before)
      }

      managers.playbackSessionManager.sessions = [{ libraryItemId: item.id }]
      await expectBusy()
      managers.playbackSessionManager.sessions = [{ libraryItemId: 'another' }]

      ShareManager.openSharePlaybackSessions = [{ libraryItemId: item.id }]
      await expectBusy()
      ShareManager.openSharePlaybackSessions = []

      managers.abMergeManager.getPendingTaskByLibraryItemId = (id) => (id === item.id ? {} : undefined)
      await expectBusy()
      managers.abMergeManager.getPendingTaskByLibraryItemId = () => undefined

      managers.audioMetadataManager.getIsLibraryItemQueuedOrProcessing = (id) => id === item.id
      await expectBusy()
      managers.audioMetadataManager.getIsLibraryItemQueuedOrProcessing = () => false

      const feed = await Database.feedModel.create({ slug: 'x', entityType: 'collection', entityId: library.id })
      await Database.feedEpisodeModel.create({ feedId: feed.id, title: 'e', filePath: `${newDir}/rip/qs_final.m4b` })
      await expectBusy()
      await feed.destroy()

      expect((await organize(item.id)).status).to.equal(200)
    })

    it('refuses while the library is scanning, and blocks a scan while files move', async () => {
      const item = await addBook()
      LibraryScanner.librariesScanning = [library.id]
      expect(errorCodes(await organize(item.id))).to.deep.equal([ORGANIZE_ERROR_CODE.busy])
      LibraryScanner.librariesScanning = []

      const originalRun = OrganizeFiles.prototype.run
      let during
      sinon.stub(OrganizeFiles.prototype, 'run').callsFake(async function () {
        during = { isScanning: LibraryScanner.isLibraryScanning(library.id), isIgnored: [`${newDir}/rip/x`, `${booksDir}/${relPath}/x`].map((path) => Watcher.checkShouldIgnorePath(path)), second: errorCodes(await organize(item.id)) }
        return originalRun.call(this)
      })
      expect((await organize(item.id)).status).to.equal(200)
      expect(during).to.deep.equal({ isScanning: true, isIgnored: [true, true], second: [ORGANIZE_ERROR_CODE.busy] })
      expect(LibraryScanner.librariesScanning).to.deep.equal([])
      expect(OrganizeManager.isOrganizing).to.equal(false)
    })

    it('moves everything back when the book is edited while its files move', async () => {
      const item = await addBook()
      const originalRun = OrganizeFiles.prototype.run
      sinon.stub(OrganizeFiles.prototype, 'run').callsFake(async function () {
        await originalRun.call(this)
        const book = await Database.bookModel.findByPk(item.mediaId)
        book.title = 'Edited'
        await book.save()
      })
      const before = fileSnapshot()
      expect((await organize(item.id)).status).to.equal(500)
      expect(fileSnapshot()).to.deep.equal(before)
      expect((await Database.libraryItemModel.findByPk(item.id)).path).to.equal(`${newDir}/rip`)
      expect((await Database.bookModel.findByPk(item.mediaId)).title).to.equal('Edited')
    })

    it('stops ignoring both paths afterwards', async () => {
      const item = await addBook()
      const realSetTimeout = global.setTimeout
      const timers = []
      sinon.stub(global, 'setTimeout').callsFake((callback, delay, ...args) => (delay === 5000 ? timers.push(callback) : realSetTimeout(callback, delay, ...args)))
      await organize(item.id)
      expect(Watcher.ignoreDirs).to.have.length(2)
      // Each call replaces the timer, so only the last one fires
      timers.pop()()
      expect(Watcher.ignoreDirs).to.deep.equal([])
      expect(Watcher.pendingDirsToRemoveFromIgnore).to.deep.equal([])
    })

    describe('failure at any step', () => {
      const steps = ['open', 'mkdir', 'rename', 'copyFile', 'utimes', 'fsync', 'unlink', 'writeFile']

      /**
       * Fail the nth call that changes the disk, or the save of the item or the book.
       * onFail runs at that moment and the function returns the number of calls that were made.
       */
      function failAt(n, onFail = () => {}) {
        const counter = { calls: 0, isActive: true }
        const wrap = (target, name) => {
          const original = target[name]
          sinon.stub(target, name).callsFake(function (...args) {
            if (counter.isActive && ++counter.calls === n) {
              onFail()
              throw Object.assign(new Error(`Failure injected in ${name}`), { code: 'EIO' })
            }
            return original.apply(this, args)
          })
        }
        steps.forEach((name) => wrap(fsExtra, name))
        wrap(Database.libraryItemModel.prototype, 'save')
        wrap(Database.bookModel.prototype, 'save')
        return counter
      }

      const expectSameAsBefore = async (before) => {
        expect(fileSnapshot()).to.deep.equal(before.files)
        expect(await databaseSnapshot()).to.equal(before.database)
        expect(fs.readdirSync(booksDir)).to.deep.equal([])
      }

      for (const mode of ['rename', 'copy']) {
        const useCopy = () => mode === 'copy' && sinon.stub(OrganizeFiles.prototype, 'rename').rejects(Object.assign(new Error('cross-device'), { code: 'EXDEV' }))
        const files = ['qs_final.m4b', 'cover.jpg']

        it(`moves everything back or finishes (${mode})`, async function () {
          this.timeout(30000)
          let rolledBack = 0
          let finished = 0
          for (let n = 1; ; n++) {
            const item = await addBook({ files, title: 'Quicksilver' })
            const before = { files: fileSnapshot(), database: await databaseSnapshot() }
            useCopy()
            const counter = failAt(n, () => (counter.isActive = false))
            const result = await organize(item.id)
            counter.isActive = false
            const { calls } = counter

            if (result.status === 500) {
              rolledBack++
              await expectSameAsBefore(before)
            } else {
              finished++
              expect(result.status, `step ${n}`).to.equal(200)
              await expectDatabaseMatchesDisk(item.id, `${booksDir}/${relPath}`)
            }
            expect(LibraryScanner.librariesScanning).to.deep.equal([])

            // Start over
            sinon.restore()
            ;['info', 'debug', 'warn', 'error'].forEach((level) => sinon.stub(Logger, level))
            await Database.libraryItemModel.destroy({ where: {} })
            await Database.bookModel.destroy({ where: {} })
            ;[newDir, booksDir, OrganizeManager.journalDir].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
            fs.mkdirSync(newDir)
            fs.mkdirSync(booksDir)
            if (calls < n) break
          }
          expect(rolledBack).to.be.greaterThan(10)
          expect(finished).to.be.greaterThan(0)
        })

        it(`recovers after a crash (${mode})`, async function () {
          this.timeout(30000)
          let undone = 0
          let completed = 0
          for (let n = 1; ; n++) {
            const item = await addBook({ files, title: 'Quicksilver' })
            const before = { files: fileSnapshot(), database: await databaseSnapshot() }
            useCopy()
            // After a crash nothing else runs, so neither may the rollback or the cleanup
            const crash = () => Promise.reject(new Error('Crashed'))
            const counter = failAt(n, () => {
              counter.isActive = false
              counter.hasFailed = true
              sinon.stub(OrganizeFiles.prototype, 'rollback').callsFake(crash)
              sinon.stub(OrganizeFiles.prototype, 'finish').callsFake(crash)
              sinon.stub(OrganizeFiles.prototype, 'close').callsFake(crash)
            })
            await organize(item.id)
            sinon.restore()
            ;['info', 'debug', 'warn', 'error'].forEach((level) => sinon.stub(Logger, level))

            await OrganizeManager.recover()
            expect(journalFiles(), `step ${n}`).to.deep.equal([])
            const row = await Database.libraryItemModel.findByPk(item.id)
            if (row.path === `${newDir}/rip`) {
              undone++
              await expectSameAsBefore(before)
            } else {
              completed++
              await expectDatabaseMatchesDisk(item.id, `${booksDir}/${relPath}`)
              expect(fs.readdirSync(newDir), `step ${n}`).to.deep.equal([])
            }

            await Database.libraryItemModel.destroy({ where: {} })
            await Database.bookModel.destroy({ where: {} })
            ;[newDir, booksDir].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
            fs.mkdirSync(newDir)
            fs.mkdirSync(booksDir)
            if (!counter.hasFailed) break
          }
          expect(undone).to.be.greaterThan(10)
          expect(completed).to.be.greaterThan(0)
        })
      }

      it('keeps both files and the journal when they differ after a crash', async () => {
        const item = await addBook()
        const to = `${booksDir}/x/book.m4b`
        writeFiles(`${booksDir}/x`, ['book.m4b'])
        const from = `${newDir}/rip/qs_final.m4b`
        fs.mkdirSync(OrganizeManager.journalDir)
        const header = { libraryItemId: item.id, itemPath: `${newDir}/rip`, isFile: false, newPath: `${booksDir}/x`, folderPath: booksDir, moves: [{ from, to }] }
        fs.writeFileSync(`${OrganizeManager.journalDir}/${item.id}.jsonl`, `${JSON.stringify(header)}\n{"dir":"${booksDir}/x"}\n{"move":0}\n{"mo`)

        await OrganizeManager.recover()
        expect(fs.existsSync(from)).to.equal(true)
        expect(fs.existsSync(to)).to.equal(true)
        expect(journalFiles()).to.have.length(1)
        expect((await organize(item.id)).status).to.equal(500)
      })
    })
  })

  describe('after a match', () => {
    const url = '/tools/organize/settings'
    const queue = (id) => post(`/tools/item/${id}/organize/queue`, {})
    const setDestination = () => post(url, { destinations: { [library.id]: booksFolder.id } }, 'PATCH')
    const addLoose = (name, props = {}) => addBook({ path: `${newDir}/${name}.m4b`, isFile: true, title: name, authors: ['Sam'], series: [], ...props })
    const setAlbum = async (item, tagAlbum) => {
      const book = await Database.bookModel.findByPk(item.mediaId)
      book.audioFiles = book.audioFiles.map((file) => ({ ...file, metaTags: { tagAlbum } }))
      await book.save()
    }
    let finished
    const waitForTasks = async (count) => {
      for (let i = 0; i < 200 && finished.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10))
      expect(finished).to.have.length(count)
      return finished
    }

    beforeEach(() => {
      finished = []
      sinon.stub(TaskManager, 'taskFinished').callsFake((task) => finished.push(task))
      sinon.stub(OrganizeQueueManager, 'retryMs').value(5)
      sinon.stub(OrganizeQueueManager, 'quietMs').value(0)
      sinon.stub(OrganizeQueueManager, 'maxQuietWaitMs').value(30)
    })

    it('is off until it is turned on, and other settings are kept', async () => {
      expect((await post(url, undefined, 'GET')).body).to.include({ organizeAfterMatch: false })
      await post(url, { template: '{author}/{title}' }, 'PATCH')
      await setDestination()
      const { body } = await post(url, { organizeAfterMatch: true }, 'PATCH')
      expect(body).to.include({ organizeAfterMatch: true, template: '{author}/{title}' })
      expect(body.destinations).to.deep.equal({ [library.id]: booksFolder.id })
    })

    it('refuses bad settings', async () => {
      for (const body of [{}, { organizeAfterMatch: 'yes' }, { destinations: [] }, { destinations: { [library.id]: 'nope' } }, { destinations: { nope: booksFolder.id } }]) {
        expect((await post(url, body, 'PATCH')).status).to.equal(400)
      }
    })

    it('needs a destination when the library has several folders', async () => {
      const item = await addBook()
      const before = snapshot()
      expect((await queue(item.id)).status).to.equal(400)
      expect(snapshot()).to.deep.equal(before)
    })

    it('makes the folder of a loose file, and moves several books one after another', async () => {
      await setDestination()
      const items = [await addLoose('One'), await addLoose('Two'), await addBook()]
      for (const item of items) expect((await queue(item.id)).status).to.equal(202)
      const tasks = await waitForTasks(3)
      expect(tasks.map((task) => task.isFailed)).to.deep.equal([false, false, false])
      expect(fs.existsSync(`${booksDir}/Sam/One/One.m4b`)).to.equal(true)
      expect(fs.existsSync(`${booksDir}/Sam/Two/Two.m4b`)).to.equal(true)
      expect(fs.existsSync(`${booksDir}/Callie Hart/Fae & Alchemy/1 - Quicksilver/Quicksilver.m4b`)).to.equal(true)
      const row = await Database.libraryItemModel.findByPk(items[0].id)
      expect([row.isFile, row.libraryFolderId, row.path]).to.deep.equal([false, booksFolder.id, `${booksDir}/Sam/One`])
    })

    it('waits for a scan to finish', async () => {
      await setDestination()
      const item = await addLoose('One')
      LibraryScanner.librariesScanning.push(library.id)
      await queue(item.id)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(finished).to.have.length(0)
      LibraryScanner.librariesScanning = []
      expect((await waitForTasks(1))[0].isFailed).to.equal(false)
    })

    /** Queue the book and expect that it is refused and nothing changes */
    async function expectRefused(item, pattern) {
      const before = snapshot()
      expect((await queue(item.id)).status).to.equal(202)
      const [task] = await waitForTasks(1)
      expect(task.isFailed).to.equal(true)
      expect(task.error).to.match(pattern)
      expect(snapshot()).to.deep.equal(before)
    }

    it('leaves a book alone while its files are being written', async () => {
      await setDestination()
      OrganizeQueueManager.quietMs = 60000
      await expectRefused(await addBook(), /still being written/)
    })

    it('leaves a book alone when a file is an unfinished download', async () => {
      await setDestination()
      const item = await addBook()
      fs.writeFileSync(`${newDir}/rip/02.mp3.part`, 'x')
      await expectRefused(item, /unfinished download/)
    })

    it('leaves a book alone when a file grew or was added since the scan', async () => {
      await setDestination()
      const item = await addBook()
      fs.appendFileSync(`${newDir}/rip/qs_final.m4b`, 'more')
      await expectRefused(item, /changed since it was scanned/)
      fs.writeFileSync(`${newDir}/rip/02.m4b`, 'x')
      finished = []
      await expectRefused(item, /has not been scanned|changed since/)
    })

    it('leaves the loose parts of one book alone', async () => {
      await setDestination()
      const [one, two] = [await addLoose('Dune (Part 1 of 2)', { title: 'Dune' }), await addLoose('Dune (Part 2 of 2)', { title: 'x' })]
      await expectRefused(one, /another part of the same book/)
      const [three, four] = [await addLoose('a'), await addLoose('b')]
      await setAlbum(three, 'Tides')
      await setAlbum(four, 'tides ')
      finished = []
      await expectRefused(three, /another part of the same book/)
      expect(two.id).to.be.a('string')
    })

    it('does not mistake loose books of one series for parts', async () => {
      await setDestination()
      const [one] = [await addLoose('Dune 1'), await addLoose('Dune 2')]
      await queue(one.id)
      expect((await waitForTasks(1))[0].isFailed).to.equal(false)
    })

    it('leaves a book alone when its folder is taken', async () => {
      await setDestination()
      writeFiles(`${booksDir}/Sam/One`, ['other.txt'])
      await expectRefused(await addLoose('One'), /already exists/)
    })

    it('requires an admin', async () => {
      const item = await addBook()
      user.isAdminOrUp = false
      expect((await queue(item.id)).status).to.equal(403)
    })
  })

  describe('library filter', () => {
    const titles = async (value, options = {}) => {
      const filterBy = `organize.${encodeURIComponent(Buffer.from(value).toString('base64'))}`
      const filterUser = { id: 'x', isAdminOrUp: true, canAccessExplicitContent: true, permissions: { accessAllTags: true, accessExplicitContent: true } }
      const { libraryItems, count } = await libraryFilters.getFilteredLibraryItems(library.id, filterUser, { filterBy, sortBy: 'media.metadata.title', sortDesc: false, limit: 50, offset: 0, include: [], mediaType: 'book', ...options })
      expect(count).to.equal(libraryItems.length)
      return libraryItems.map((item) => item.media.title)
    }

    it('follows the files, the details and the layout', async () => {
      await post('/tools/organize/settings', { destinations: { [library.id]: booksFolder.id } }, 'PATCH')
      await addBook({ path: `${newDir}/Loose.m4b`, isFile: true, title: 'Loose', authors: ['Sam'], series: [] })
      await addBook({ path: `${newDir}/Sam/Waiting`, files: ['Waiting.m4b'], title: 'Waiting', authors: ['Sam'], series: [] })
      await addBook({ path: `${booksDir}/No Author`, files: ['a.m4b'], title: 'No Author', authors: [], series: [] })
      const item = await addBook()
      expect(await titles('organized')).to.deep.equal([])
      expect(await titles('not-organized')).to.deep.equal(['Loose', 'No Author', 'Quicksilver', 'Waiting'])

      await organize(item.id)
      expect(await titles('organized')).to.deep.equal(['Quicksilver'])
      expect(await titles('not-organized')).to.deep.equal(['Loose', 'No Author', 'Waiting'])
      expect(await titles('not-organized', { collapseseries: true })).to.deep.equal(['Loose', 'No Author', 'Waiting'])

      const series = await Database.bookSeriesModel.findOne({ where: { bookId: item.mediaId } })
      await series.update({ sequence: '2' })
      expect(await titles('organized')).to.deep.equal([])
      await series.update({ sequence: '1' })
      await post('/tools/organize/settings', { template: '{author}/{title}' }, 'PATCH')
      expect(await titles('organized')).to.deep.equal([])
    })

    it('agrees with the preview when authors or series were linked at the same moment', async () => {
      await post('/tools/organize/settings', { destinations: { [library.id]: booksFolder.id } }, 'PATCH')
      const expected = []
      // The ids are random, and decide the order in some queries
      for (let i = 0; i < 12; i++) {
        const title = `Tied ${String(i).padStart(2, '0')}`
        const item = await addBook({
          path: `${newDir}/${title}`,
          files: ['a.m4b'],
          title,
          authors: [`Writer ${i}`, `Translator ${i}`],
          series: [
            [`One ${i}`, '1'],
            [`Two ${i}`, '2']
          ]
        })
        for (const table of ['bookAuthors', 'bookSeries']) {
          await Database.sequelize.query(`UPDATE ${table} SET createdAt = '2026-01-01 00:00:00.000 +00:00' WHERE bookId = ?`, { replacements: [item.mediaId] })
        }
        await organize(item.id)
        expect((await preview(item.id)).body.isOrganized).to.equal(true)
        expected.push(title)
      }
      organizeFilters.cache.clear()
      expect(await titles('organized')).to.deep.equal(expected)
      expect(await titles('not-organized')).to.deep.equal([])
    })

    it('works it out once, and again after a change that matters', async () => {
      const item = await addBook()
      const find = sinon.spy(organizeFilters, 'findOrganizedBookIds')
      await titles('organized')
      await titles('not-organized')
      expect(find.callCount).to.equal(1)

      const changes = [() => Database.bookModel.update({ title: 'Other' }, { where: { id: item.mediaId } }), () => Database.authorModel.update({ name: 'Other' }, { where: { libraryId: library.id } }), () => Database.bookSeriesModel.destroy({ where: { bookId: item.mediaId } }), () => post('/tools/organize/settings', { template: '{title}' }, 'PATCH'), () => organize(item.id)]
      for (const [index, change] of changes.entries()) {
        await change()
        await titles('organized')
        expect(find.callCount).to.equal(index + 2)
      }
      expect(await titles('organized')).to.deep.equal(['Other'])
    })

    it('is not left with the old answer when it is asked during a transaction', async () => {
      const item = await addBook({ path: `${newDir}/Sam/Waiting`, files: ['Waiting.m4b'], title: 'Waiting', authors: ['Sam'], series: [] })
      expect(await titles('organized')).to.deep.equal(['Waiting'])
      await Database.sequelize.transaction(async (transaction) => {
        await Database.bookModel.update({ title: 'Other' }, { where: { id: item.mediaId }, transaction })
        // As if another request asked now, and still saw the old rows
        organizeFilters.cache.set(library.id, Promise.resolve([item.mediaId]))
      })
      expect(await titles('organized')).to.deep.equal([])
    })

    it('uses the folder that a book is in when no destination was chosen', async () => {
      await addBook({ path: `${newDir}/Sam/Waiting`, files: ['Waiting.m4b'], title: 'Waiting', authors: ['Sam'], series: [] })
      expect(await titles('organized')).to.deep.equal(['Waiting'])
    })
  })
})
