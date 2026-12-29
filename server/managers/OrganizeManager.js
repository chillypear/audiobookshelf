const Path = require('path')
const Logger = require('../Logger')
const Database = require('../Database')
const fs = require('../libs/fsExtra')
const { filePathToPOSIX, getFileTimestampsWithIno, isSameOrSubPath, isStrictSubPath, shouldIgnoreFile } = require('../utils/fileUtils')
const { ORGANIZE_ERROR_CODE, planOrganize, pathKey } = require('../utils/organizePath')
const OrganizePathIndex = require('../utils/organizePathIndex')
const { OrganizeFiles, lstatOrNull, isSameInode } = require('../utils/organizeFiles')
const LibraryScanner = require('../scanner/LibraryScanner')
const ShareManager = require('./ShareManager')
const SocketAuthority = require('../SocketAuthority')
const Watcher = require('../Watcher')

/**
 * @typedef {import('../utils/organizePath').OrganizePlan} OrganizePlan
 * @typedef {import('../utils/organizePath').OrganizeError} OrganizeError
 *
 * @typedef OrganizeContext the managers that know whether a book is in use
 * @property {import('./PlaybackSessionManager')} playbackSessionManager
 * @property {import('./AbMergeManager')} abMergeManager
 * @property {import('./AudioMetadataManager')} audioMetadataManager
 */

/**
 * Every file below a folder, including hidden ones that the scanner skips.
 *
 * @param {string} dirPath
 * @returns {Promise<{ filePaths: string[], specialPaths: string[] }>} specialPaths are links and anything else that is not a regular file
 */
async function listFiles(dirPath) {
  const filePaths = []
  const specialPaths = []
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  entries.sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const entry of entries) {
    const path = Path.posix.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      const nested = await listFiles(path)
      filePaths.push(...nested.filePaths)
      specialPaths.push(...nested.specialPaths)
    } else if (entry.isFile()) {
      filePaths.push(path)
    } else {
      specialPaths.push(path)
    }
  }
  return { filePaths, specialPaths }
}

class OrganizeManager {
  constructor() {
    /** Only one book is moved at a time, so that two moves can't affect each other's plan */
    this.isOrganizing = false
  }

  get journalDir() {
    return Path.posix.join(filePathToPOSIX(global.MetadataPath), 'organize')
  }

  /**
   * Plan the move of a book from the current state of the disk and the database. Changes nothing.
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @param {OrganizePathIndex} [pathIndex] saves time when planning many books
   * @returns {Promise<OrganizePlan>} must not be carried out when it has errors
   */
  async buildPlan(libraryItem, libraryFolder, template, pathIndex = null) {
    const itemPath = filePathToPOSIX(libraryItem.path)
    const folderPath = filePathToPOSIX(libraryFolder.path)

    const source = await this.readSource(libraryItem, itemPath)
    if (source.errors.length) {
      return { currentPath: itemPath, newPath: null, newRelPath: null, isOrganized: false, moves: [], warnings: source.warnings, errors: source.errors }
    }

    const plan = planOrganize({ book: libraryItem.media, itemPath, isFile: libraryItem.isFile, filePaths: source.filePaths, folderPath, template })
    plan.warnings.push(...source.warnings)

    if (!plan.errors.length) {
      plan.errors.push(...this.checkOtherItems(libraryItem.id, itemPath, plan.newPath, pathIndex || (await this.getPathIndex())))
      // The other book is the reason when its folder is already there. This is checked again when that book has moved.
      if (!plan.errors.some((error) => error.blockedBy)) plan.errors.push(...(await this.checkDestination(itemPath, folderPath, plan)))
    }
    if (plan.errors.length) {
      Logger.debug(`[OrganizeManager] "${libraryItem.media.title}" can't be organized: ${plan.errors.map((error) => error.message).join('. ')}`)
    }
    return plan
  }

  /**
   * List the files of the book on disk, and check that they match what was scanned.
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {string} itemPath
   */
  async readSource(libraryItem, itemPath) {
    const result = { filePaths: [], warnings: [], errors: [] }
    const addError = (message) => result.errors.push({ code: ORGANIZE_ERROR_CODE.sourceConflict, message })

    const itemStat = await lstatOrNull(itemPath)
    if (!itemStat || (libraryItem.isFile ? !itemStat.isFile() : !itemStat.isDirectory())) {
      addError(itemStat?.isSymbolicLink() ? `"${itemPath}" is a link. Organize the folder it points to instead` : `"${itemPath}" is not on disk as it was scanned. Scan the library first`)
      return result
    }

    if (libraryItem.isFile) {
      result.filePaths = [itemPath]
      return result
    }

    const { filePaths, specialPaths } = await listFiles(itemPath)
    result.filePaths = filePaths
    if (specialPaths.length) {
      addError(`The book's folder contains a link or special file, which can break when moved: "${specialPaths[0]}"`)
    }

    const diskPaths = new Set(filePaths)
    const scannedPaths = new Set((libraryItem.libraryFiles || []).map((file) => filePathToPOSIX(file.metadata.path)))
    const missingPath = [...scannedPaths].find((path) => !diskPaths.has(path))
    if (missingPath) addError(`"${missingPath}" is no longer on disk. Scan the library first`)

    const unscannedPaths = filePaths.filter((path) => !scannedPaths.has(path) && !shouldIgnoreFile(Path.posix.relative(itemPath, path)))
    if (unscannedPaths.length) {
      result.warnings.push(`${unscannedPaths.length} file(s) in this folder have not been scanned, such as "${Path.posix.basename(unscannedPaths[0])}". They move with the book`)
    }
    return result
  }

  /**
   * @returns {Promise<OrganizePathIndex>} the paths of all library items
   */
  async getPathIndex() {
    // The afterFind hook of LibraryItem can't handle raw rows, and isn't needed here
    return new OrganizePathIndex(await Database.libraryItemModel.findAll({ attributes: ['id', 'path', 'title'], raw: true, hooks: false }))
  }

  /**
   * One book must never end up in the folder of another.
   *
   * @param {string} libraryItemId
   * @param {string} itemPath
   * @param {string} newPath
   * @param {OrganizePathIndex} pathIndex
   */
  checkOtherItems(libraryItemId, itemPath, newPath, pathIndex) {
    const errors = []
    const inTheWay = pathIndex.findOverlaps(newPath, libraryItemId)
    if (inTheWay.length) {
      const [{ path, title }] = inTheWay
      errors.push({
        code: ORGANIZE_ERROR_CODE.destinationConflict,
        message: `"${path}" is the folder of another book, "${title}". Two books can't share a folder, or be inside each other's folder`,
        blockedBy: inTheWay.map((item) => item.id)
      })
    }
    const inside = pathIndex.findBelow(itemPath, libraryItemId).find((item) => !inTheWay.includes(item))
    if (inside) errors.push({ code: ORGANIZE_ERROR_CODE.sourceConflict, message: `The book's folder contains another book: "${inside.path}"` })
    return errors
  }

  /**
   * @param {string} itemPath
   * @param {string} folderPath
   * @param {OrganizePlan} plan
   */
  async checkDestination(itemPath, folderPath, plan) {
    const conflict = (message) => [{ code: ORGANIZE_ERROR_CODE.destinationConflict, message }]

    let realFolderPath
    try {
      realFolderPath = await fs.realpath(folderPath)
    } catch (error) {
      Logger.warn(`[OrganizeManager] Library folder "${folderPath}" is not available`, error.message)
      return [{ code: ORGANIZE_ERROR_CODE.folderUnavailable, message: `The library folder "${folderPath}" is not available` }]
    }

    // Walk down from the library folder. A link on the way could lead out of it, and a file can't hold a folder.
    let parentPath = folderPath
    for (const name of plan.newRelPath.split('/').slice(0, -1)) {
      parentPath = Path.posix.join(parentPath, name)
      if (!(await lstatOrNull(parentPath))) break
      const realPath = await fs.realpath(parentPath).catch(() => null)
      if (!realPath || !isStrictSubPath(realFolderPath, realPath)) {
        return [{ code: ORGANIZE_ERROR_CODE.invalidPath, message: `"${parentPath}" is a link that leads out of the library folder` }]
      }
      if (!(await fs.stat(realPath)).isDirectory()) return conflict(`"${parentPath}" is a file, not a folder`)
    }

    const newStat = await lstatOrNull(plan.newPath)
    if (!newStat) return []

    // The same folder is fine: only its name's case or the name of the audio file changes
    const itemStat = await lstatOrNull(itemPath)
    if (!itemStat?.isDirectory() || !isSameInode(newStat, itemStat)) return conflict(`"${plan.newPath}" already exists`)

    for (const move of plan.moves) {
      const [fromStat, toStat] = [await lstatOrNull(move.from), await lstatOrNull(move.to)]
      if (toStat && !(fromStat && isSameInode(fromStat, toStat) && pathKey(move.from) === pathKey(move.to))) {
        return conflict(`"${move.to}" already exists`)
      }
    }
    return []
  }

  /**
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {OrganizeContext} context
   * @returns {Promise<OrganizeError[]>} reasons why the book can't be moved at this moment
   */
  async getBusyErrors(libraryItem, { playbackSessionManager, abMergeManager, audioMetadataManager }) {
    const messages = []
    if (playbackSessionManager.sessions.some((session) => session.libraryItemId === libraryItem.id) || ShareManager.openSharePlaybackSessions.some((session) => session.libraryItemId === libraryItem.id)) {
      messages.push('This book is open in a player. Close the player first')
    }
    if (abMergeManager.getPendingTaskByLibraryItemId(libraryItem.id)) messages.push('This book is being encoded')
    if (audioMetadataManager.getIsLibraryItemQueuedOrProcessing(libraryItem.id)) messages.push('Metadata is being embedded in this book')

    // A collection or series feed also stores the paths of its books
    const itemPath = filePathToPOSIX(libraryItem.path)
    // The afterFind hook of Feed can't handle raw rows
    const feeds = await Database.feedModel.findAll({ attributes: ['entityId', 'coverPath'], raw: true, hooks: false })
    const feedEpisodes = await Database.feedEpisodeModel.findAll({ attributes: ['filePath'], raw: true, hooks: false })
    const feedPaths = [...feeds.map((feed) => feed.coverPath), ...feedEpisodes.map((episode) => episode.filePath)].filter(Boolean)
    if (feeds.some((feed) => feed.entityId === libraryItem.id) || feedPaths.some((path) => isSameOrSubPath(itemPath, filePathToPOSIX(path)))) {
      messages.push('This book is in an open RSS feed. Close the feed first')
    }
    return messages.map((message) => ({ code: ORGANIZE_ERROR_CODE.busy, message }))
  }

  /**
   * @param {string} libraryId
   * @returns {string | null} reason why no book of this library can be moved at this moment
   */
  getLockMessage(libraryId) {
    if (this.isOrganizing) return 'Another book is being organized. Try again when it is done'
    if (LibraryScanner.isLibraryScanning(libraryId) || LibraryScanner.scanningFilesChanged) return 'The library is being scanned. Try again when the scan is done'
    return null
  }

  /**
   * Move the files of a book and update the database. The library item keeps its id.
   * Leaves files and database as they were when anything goes wrong.
   *
   * @param {string} libraryItemId
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @param {OrganizeContext} context
   * @param {string} [expectedPath] refuse when the book would now go somewhere else, for example because it was edited
   * @returns {Promise<{ plan: OrganizePlan, isMoved: boolean }>} nothing was moved when the plan has errors
   */
  async organize(libraryItemId, libraryFolder, template, context, expectedPath = null) {
    const { libraryId } = libraryFolder
    const message = this.getLockMessage(libraryId)
    if (message) {
      return { plan: { currentPath: null, newPath: null, newRelPath: null, isOrganized: false, moves: [], warnings: [], errors: [{ code: ORGANIZE_ERROR_CODE.busy, message }] }, isMoved: false }
    }

    this.isOrganizing = true
    // Keeps a library scan or a match of the whole library from starting while files are moving
    LibraryScanner.librariesScanning.push(libraryId)
    const ignoredDirs = []
    try {
      // Loaded after the lock, so the plan can't be based on data that a scan has just replaced
      const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (!libraryItem?.media) throw new Error('The library item no longer exists')

      const plan = await this.buildPlan(libraryItem, libraryFolder, template)
      plan.errors.push(...(await this.getBusyErrors(libraryItem, context)))
      if (expectedPath && plan.newPath && plan.newPath !== expectedPath) {
        plan.errors.push({ code: ORGANIZE_ERROR_CODE.planChanged, message: `The book changed since the preview, and would now move to "${plan.newPath}"` })
      }
      if (plan.errors.length || plan.isOrganized) return { plan, isMoved: false }

      for (const path of [plan.currentPath, plan.newPath]) {
        Watcher.addIgnoreDir(path)
        ignoredDirs.push(path)
      }
      await this.move(libraryItem, libraryFolder, plan, context)
      return { plan, isMoved: true }
    } finally {
      ignoredDirs.forEach((path) => Watcher.removeIgnoreDir(path))
      LibraryScanner.librariesScanning = LibraryScanner.librariesScanning.filter((id) => id !== libraryId)
      delete LibraryScanner.cancelLibraryScan[libraryId]
      this.isOrganizing = false
    }
  }

  /**
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {import('../models/LibraryFolder')} libraryFolder
   * @param {OrganizePlan} plan problems after the move are added to its warnings
   * @param {OrganizeContext} context
   */
  async move(libraryItem, libraryFolder, plan, context) {
    const header = { libraryItemId: libraryItem.id, itemPath: plan.currentPath, isFile: libraryItem.isFile, newPath: plan.newPath, folderPath: filePathToPOSIX(libraryFolder.path), moves: plan.moves }
    const journalPath = Path.posix.join(this.journalDir, `${libraryItem.id}.jsonl`)
    if (await fs.pathExists(journalPath)) {
      throw new Error(`An earlier attempt to organize this book needs attention. Restart the server to try to repair it, or see "${journalPath}"`)
    }

    Logger.info(`[OrganizeManager] Organizing "${libraryItem.media.title}": "${plan.currentPath}" => "${plan.newPath}"`)
    const files = new OrganizeFiles(journalPath, header)
    try {
      await files.run()

      // Copying to another disk can take minutes
      const [busyError] = await this.getBusyErrors(libraryItem, context)
      if (busyError) throw new Error(busyError.message)
      await this.updateDatabase(libraryItem, libraryFolder, plan)
    } catch (error) {
      if (!(await this.isInDatabase(header))) {
        Logger.error(`[OrganizeManager] Failed to organize "${libraryItem.media.title}". Moving its files back`, error)
        const problems = await files.rollback()
        if (problems.length) throw new Error(`${error.message}. Not everything could be moved back: ${problems.join('. ')}`, { cause: error })
        throw error
      }
      Logger.warn(`[OrganizeManager] The database was updated in spite of an error`, error)
    }

    const plannedWarnings = plan.warnings.length
    try {
      plan.warnings.push(...(await files.finish(await this.getAllLibraryFolderPaths())))
    } catch (error) {
      Logger.error(`[OrganizeManager] Failed to clean up after organizing "${libraryItem.media.title}"`, error)
      plan.warnings.push(`The book was moved, but cleaning up failed: ${error.message}`)
    }
    plan.moveWarnings = plan.warnings.slice(plannedWarnings)

    const updatedLibraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
    if (updatedLibraryItem) SocketAuthority.libraryItemEmitter('item_updated', updatedLibraryItem)
    Logger.info(`[OrganizeManager] Organized "${libraryItem.media.title}"`)
  }

  /**
   * Store the new paths. Writes the same values that a scan would find, so that the next scan sees no change.
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} plannedItem the item as it was when the move was planned
   * @param {import('../models/LibraryFolder')} libraryFolder
   * @param {OrganizePlan} plan
   */
  async updateDatabase(plannedItem, libraryFolder, plan) {
    const libraryItem = await Database.libraryItemModel.getExpandedById(plannedItem.id)
    const book = libraryItem?.media
    if (!book || libraryItem.updatedAt.valueOf() !== plannedItem.updatedAt.valueOf() || book.updatedAt.valueOf() !== plannedItem.media.updatedAt.valueOf()) {
      throw new Error('The book was changed while its files were moving')
    }

    const newPaths = new Map(plan.moves.map((move) => [move.from, move.to]))
    /** Works for library files, audio files and the ebook file */
    const updateFile = async (file) => {
      const path = newPaths.get(filePathToPOSIX(file.metadata.path)) || filePathToPOSIX(file.metadata.path)
      const stats = await getFileTimestampsWithIno(path)
      if (!stats?.ino) throw new Error(`"${path}" is in the database but not on disk`)
      const { ino, size, mtimeMs, ctimeMs, birthtimeMs } = stats
      return { ...file, ino, metadata: { ...file.metadata, path, relPath: Path.posix.relative(plan.newPath, path), filename: Path.posix.basename(path), size, mtimeMs, ctimeMs, birthtimeMs } }
    }
    const updateFiles = async (files) => {
      const updated = []
      for (const file of files || []) updated.push(await updateFile(file))
      return updated
    }

    const dirStats = await getFileTimestampsWithIno(plan.newPath)
    if (!dirStats?.ino) throw new Error(`"${plan.newPath}" is not on disk`)
    libraryItem.set({
      path: plan.newPath,
      relPath: plan.newRelPath,
      libraryFolderId: libraryFolder.id,
      isFile: false,
      ino: dirStats.ino,
      mtime: dirStats.mtimeMs,
      ctime: dirStats.ctimeMs,
      birthtime: dirStats.birthtimeMs,
      libraryFiles: await updateFiles(libraryItem.libraryFiles)
    })
    libraryItem.changed('libraryFiles', true)

    book.audioFiles = await updateFiles(book.audioFiles)
    book.changed('audioFiles', true)
    if (book.ebookFile) {
      book.ebookFile = await updateFile(book.ebookFile)
      book.changed('ebookFile', true)
    }
    // A cover that ABS keeps in its own metadata folder is not in the map and stays as it is
    const newCoverPath = book.coverPath && newPaths.get(filePathToPOSIX(book.coverPath))
    if (newCoverPath) book.coverPath = newCoverPath

    await Database.sequelize.transaction(async (transaction) => {
      await libraryItem.save({ transaction })
      await book.save({ transaction })
    })
  }

  /**
   * Whether the database has the new paths. It changes in one transaction, so it has all of them or none.
   *
   * @param {import('../utils/organizeFiles').OrganizeJournalHeader} header
   * @returns {Promise<boolean>}
   */
  async isInDatabase(header) {
    const row = await Database.libraryItemModel.findOne({ attributes: ['path', 'libraryFiles'], where: { id: header.libraryItemId } })
    if (!row) return false
    if (header.newPath !== header.itemPath) return filePathToPOSIX(row.path) === header.newPath
    const storedPaths = new Set((row.libraryFiles || []).map((file) => filePathToPOSIX(file.metadata.path)))
    return header.moves.some((move) => storedPaths.has(move.to))
  }

  /**
   * @returns {Promise<string[]>}
   */
  async getAllLibraryFolderPaths() {
    const libraryFolders = await Database.libraryFolderModel.findAll({ attributes: ['path'] })
    return libraryFolders.map((folder) => filePathToPOSIX(folder.path))
  }

  /**
   * Finish or undo moves that were interrupted by a crash or shutdown. Must run before anything scans the libraries.
   * Never throws, because the server has to start.
   */
  async recover() {
    let names = []
    try {
      if (await fs.pathExists(this.journalDir)) names = (await fs.readdir(this.journalDir)).filter((name) => name.endsWith('.jsonl'))
    } catch (error) {
      Logger.error(`[OrganizeManager] Failed to read "${this.journalDir}"`, error)
    }

    for (const name of names) {
      const journalPath = Path.posix.join(this.journalDir, name)
      try {
        const files = await OrganizeFiles.fromJournal(journalPath)
        if (!files) {
          await fs.remove(journalPath)
        } else if (await this.isInDatabase(files.header)) {
          Logger.warn(`[OrganizeManager] Finishing an interrupted move to "${files.header.newPath}"`)
          await files.finish(await this.getAllLibraryFolderPaths())
        } else {
          Logger.warn(`[OrganizeManager] Undoing an interrupted move of "${files.header.itemPath}"`)
          await files.rollback()
        }
      } catch (error) {
        Logger.error(`[OrganizeManager] Failed to recover from "${journalPath}"`, error)
      }
    }
  }
}
module.exports = new OrganizeManager()
