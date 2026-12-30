const Path = require('path')
const Logger = require('../Logger')
const Database = require('../Database')
const { filePathToPOSIX } = require('../utils/fileUtils')
const { lstatOrNull } = require('../utils/organizeFiles')
const { checkFilepathIsAudioFile } = require('../utils/scandir')
const OrganizeManager = require('./OrganizeManager')
const TaskManager = require('./TaskManager')

const UNFINISHED_DOWNLOAD_PATTERN = /\.(part|partial|crdownload|download|aria2|!qb|!ut|bc!)$/i
const PART_PATTERN = /[\s._-]*[([]?\b(?:part|pt|cd|dis[ck])[\s._-]*\d+(?:\s*of\s*\d+)?\b[)\]]?/i

/**
 * @typedef {{ libraryItem: import('../models/LibraryItem').LibraryItemExpanded, libraryFolder: import('../models/LibraryFolder'), template: string, context: import('./OrganizeManager').OrganizeContext, task: import('../objects/Task') }} OrganizeQueueEntry
 */

/**
 * Organizes books that were just matched, one at a time and in the background. Nobody has seen a preview of them, so
 * it is stricter than OrganizeManager about files that may not be complete.
 */
class OrganizeQueueManager {
  constructor() {
    /** @type {OrganizeQueueEntry[]} the first one is being organized. Not kept over a restart */
    this.queue = []
    this.retryMs = 1000
    /** A file that was written to more recently may still be downloading */
    this.quietMs = 30 * 1000
    this.maxQuietWaitMs = 2 * 60 * 1000
  }

  /**
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @param {import('./OrganizeManager').OrganizeContext} context
   */
  add(libraryItem, libraryFolder, template, context) {
    // One that has not started yet will use the latest details of the book anyway
    if (this.queue.slice(1).some((entry) => entry.libraryItem.id === libraryItem.id)) return
    const { title } = libraryItem.media
    // Only admins may see it
    const task = TaskManager.createAndAddTask('organize-item', { text: 'Organizing files' }, { text: title }, true, { libraryId: libraryItem.libraryId, libraryItemId: libraryItem.id }, () => false)
    this.queue.push({ libraryItem, libraryFolder, template, context, task })
    if (this.queue.length === 1) this.run()
  }

  /** Never rejects */
  async run() {
    while (this.queue.length) {
      const entry = this.queue[0]
      const { task, libraryItem } = entry
      try {
        const message = await this.organize(entry)
        task.setFinished({ text: message })
      } catch (error) {
        Logger.warn(`[OrganizeQueueManager] "${libraryItem.media.title}" was not organized: ${error.message}`)
        task.setFailed({ text: `"${libraryItem.media.title}" was not organized. ${error.message}` })
      }
      TaskManager.taskFinished(task)
      this.queue.shift()
    }
  }

  /**
   * @param {OrganizeQueueEntry} entry
   * @returns {Promise<string>} what was done
   * @throws {Error} with the reason why the book was not organized
   */
  async organize({ libraryItem: { id }, libraryFolder, template, context }) {
    await this.waitUntilQuiet(id)
    while (OrganizeManager.getLockMessage(libraryFolder.libraryId)) await this.wait()
    const libraryItem = await this.load(id)
    await this.checkIsComplete(libraryItem)

    const { plan, isMoved } = await OrganizeManager.organize(id, libraryFolder, template, context)
    if (plan.errors.length) throw new Error(plan.errors.map((error) => error.message).join('. '))
    if (!isMoved) return `"${libraryItem.media.title}" is already organized`
    return [`"${libraryItem.media.title}" is now in "${plan.newPath}"`, ...(plan.moveWarnings || [])].join('. ')
  }

  wait() {
    return new Promise((resolve) => setTimeout(resolve, this.retryMs))
  }

  async load(id) {
    const libraryItem = await Database.libraryItemModel.getExpandedById(id)
    if (!libraryItem?.media) throw new Error('The book no longer exists')
    return libraryItem
  }

  /**
   * @param {string} id
   */
  async waitUntilQuiet(id) {
    const giveUpAt = Date.now() + this.maxQuietWaitMs
    while (true) {
      const { media } = await this.load(id)
      let lastWrite = 0
      for (const file of [...(media.audioFiles || []), media.ebookFile].filter(Boolean)) {
        // The change time, because the modification time can be copied from the original file
        const stat = await lstatOrNull(filePathToPOSIX(file.metadata.path))
        // A time in the future comes from a clock that differs, and says nothing
        const changedAt = Number(stat?.ctimeMs || 0)
        if (changedAt <= Date.now()) lastWrite = Math.max(lastWrite, changedAt)
      }
      if (Date.now() - lastWrite >= this.quietMs) return
      if (Date.now() >= giveUpAt) throw new Error('Its files are still being written. Organize it when they are complete')
      await this.wait()
    }
  }

  /**
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   */
  async checkIsComplete(libraryItem) {
    const itemPath = filePathToPOSIX(libraryItem.path)
    const { filePaths, errors } = await OrganizeManager.readSource(libraryItem, itemPath)
    if (errors.length) throw new Error(errors.map((error) => error.message).join('. '))

    const unfinishedPath = filePaths.find((path) => UNFINISHED_DOWNLOAD_PATTERN.test(path))
    if (unfinishedPath) throw new Error(`"${Path.posix.basename(unfinishedPath)}" is an unfinished download`)

    const scannedSizes = new Map((libraryItem.libraryFiles || []).map((file) => [filePathToPOSIX(file.metadata.path), file.metadata.size]))
    for (const path of filePaths.filter(checkFilepathIsAudioFile)) {
      const name = Path.posix.basename(path)
      if (!scannedSizes.has(path)) throw new Error(`"${name}" has not been scanned yet. Scan the library first`)
      if (Number((await lstatOrNull(path))?.size) !== scannedSizes.get(path)) throw new Error(`"${name}" changed since it was scanned. Scan the library first`)
    }

    if (libraryItem.isFile) await this.checkIsWholeBook(libraryItem, itemPath)
  }

  /**
   * ABS makes a book of each loose file. Organizing one part of a book would leave the others behind.
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {string} itemPath
   */
  async checkIsWholeBook(libraryItem, itemPath) {
    const describe = (path, audioFiles) => {
      const name = Path.posix.basename(path, Path.posix.extname(path))
      return { album: audioFiles?.[0]?.metaTags?.tagAlbum?.trim().toLowerCase(), partOf: PART_PATTERN.test(name) ? name.replace(PART_PATTERN, '').trim().toLowerCase() : null }
    }
    const book = describe(itemPath, libraryItem.media.audioFiles)
    const looseItems = await Database.libraryItemModel.findAll({
      attributes: ['id', 'path', 'mediaId'],
      where: { libraryFolderId: libraryItem.libraryFolderId, isFile: true, isMissing: false, mediaType: 'book' },
      raw: true,
      hooks: false
    })
    const others = looseItems.filter((item) => item.id !== libraryItem.id)
    const audioFiles = new Map((await Database.bookModel.findAll({ attributes: ['id', 'audioFiles'], where: { id: others.map((item) => item.mediaId) } })).map((row) => [row.id, row.audioFiles]))
    const otherPart = others.find((item) => {
      const other = describe(filePathToPOSIX(item.path), audioFiles.get(item.mediaId))
      return (book.album && book.album === other.album) || (book.partOf !== null && book.partOf === other.partOf)
    })
    if (otherPart) throw new Error(`"${Path.posix.basename(otherPart.path)}" looks like another part of the same book. Put the parts in one folder, then scan and match that`)
  }
}
module.exports = new OrganizeQueueManager()
