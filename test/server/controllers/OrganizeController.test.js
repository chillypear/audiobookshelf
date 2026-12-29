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

  const toLibraryFile = (path) => ({ ino: '1', metadata: { path, filename: Path.basename(path), ext: Path.extname(path), relPath: Path.basename(path) } })

  /** Create a book on disk and in the database */
  async function addBook({ path = `${newDir}/rip`, files = ['qs_final.m4b', 'cover.jpg'], isFile = false, title = 'Quicksilver', authors = ['Callie Hart'], series = [['Fae & Alchemy', '1']], libraryFiles, ...rest } = {}) {
    if (isFile) writeFiles(Path.dirname(path), [Path.basename(path)])
    else writeFiles(path, files)
    const filePaths = isFile ? [path] : files.map((file) => `${path}/${file}`)

    const book = await Database.bookModel.create({ title, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    for (const name of authors) {
      const [author] = await Database.authorModel.findOrCreate({ where: { name, libraryId: library.id } })
      await Database.bookAuthorModel.create({ bookId: book.id, authorId: author.id })
    }
    for (const [name, sequence] of series) {
      const [seriesRow] = await Database.seriesModel.findOrCreate({ where: { name, libraryId: library.id } })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: seriesRow.id, sequence })
    }
    return Database.libraryItemModel.create({ path, relPath: Path.basename(path), isFile, libraryFiles: libraryFiles || filePaths.map(toLibraryFile), mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: newFolder.id, title, ...rest })
  }

  async function preview(id, body = { libraryFolderId: booksFolder.id }) {
    const response = await globalThis.fetch(`http://127.0.0.1:${server.address().port}/tools/item/${id}/organize/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, text, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null }
  }

  const errorCodes = (result) => result.body.errors.map((error) => error.code)

  beforeEach(async () => {
    originalIsWin = global.isWin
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

    library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
    newFolder = await Database.libraryFolderModel.create({ path: newDir, libraryId: library.id })
    booksFolder = await Database.libraryFolderModel.create({ path: booksDir, libraryId: library.id })

    user = { username: 'admin', isAdminOrUp: true, checkCanAccessLibraryItem: () => true }
    const apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager() })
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
    sinon.restore()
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
})
