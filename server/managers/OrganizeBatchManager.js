const Logger = require('../Logger')
const Database = require('../Database')
const OrganizeManager = require('./OrganizeManager')
const TaskManager = require('./TaskManager')

const LOCK_RETRY_MS = 1000
/** A full disk or a missing permission would make every other book fail as well */
const MAX_FAILURES_IN_A_ROW = 3

/**
 * @typedef {{ libraryItemId: string, newPath: string }} OrganizeBatchBook newPath is what the preview showed
 *
 * @typedef OrganizeBatchStatus
 * @property {string} libraryId
 * @property {boolean} isRunning
 * @property {boolean} isCanceled
 * @property {boolean} isStopped stopped by itself after several failures
 * @property {number} total
 * @property {number} done books that were handled, in any way
 * @property {number} moved
 * @property {{ libraryItemId: string, title: string, message: string }[]} problems books that were not moved
 */

class OrganizeBatchManager {
  constructor() {
    /** @type {OrganizeBatchStatus | null} the running or the last batch. Not kept over a restart */
    this.status = null
  }

  get isRunning() {
    return !!this.status?.isRunning
  }

  /**
   * Plan a part of the books of a library. Changes nothing.
   *
   * @param {{ libraryId: string, libraryFolderId?: string }} where
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @param {import('./OrganizeManager').OrganizeContext} context
   * @param {{ offset: number, limit: number }} page
   */
  async preview(where, libraryFolder, template, context, { offset, limit }) {
    // The afterFind hook of LibraryItem can't handle raw rows
    const { rows, count } = await Database.libraryItemModel.findAndCountAll({ attributes: ['id'], where: { ...where, mediaType: 'book' }, order: ['path', 'id'], offset, limit, raw: true, hooks: false })
    const pathIndex = await OrganizeManager.getPathIndex()

    const books = []
    for (const { id } of rows) {
      const libraryItem = await Database.libraryItemModel.getExpandedById(id)
      if (!libraryItem?.media) continue
      const book = { libraryItemId: id, title: libraryItem.media.title }
      if (libraryItem.isMissing || libraryItem.isInvalid) {
        books.push({ ...book, currentPath: libraryItem.path, newPath: null, isOrganized: false, warnings: [], errors: [{ code: 'ORGANIZE_SOURCE_CONFLICT', message: 'The files of this book are missing' }] })
        continue
      }
      const { currentPath, newPath, isOrganized, warnings, errors } = await OrganizeManager.buildPlan(libraryItem, libraryFolder, template, pathIndex)
      if (!isOrganized) errors.push(...(await OrganizeManager.getBusyErrors(libraryItem, context)))
      books.push({ ...book, currentPath, newPath, isOrganized, warnings, errors })
    }
    return { total: count, books }
  }

  /**
   * Move books one at a time. Returns at once, the books are moved in the background.
   *
   * @param {OrganizeBatchBook[]} books
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @param {import('./OrganizeManager').OrganizeContext} context
   * @returns {Promise<void>} resolves when all books are done, never rejects
   */
  start(books, libraryFolder, template, context) {
    if (this.isRunning) throw new Error('Books are already being organized')
    const { libraryId } = libraryFolder
    const status = { libraryId, isRunning: true, isCanceled: false, isStopped: false, total: books.length, done: 0, moved: 0, problems: [] }
    this.status = status
    // Only admins may see it
    const task = TaskManager.createAndAddTask('organize-library', { text: 'Organizing library' }, { text: `${books.length} book(s)` }, true, { libraryId }, () => false)
    Logger.info(`[OrganizeBatchManager] Organizing ${books.length} books`)

    return this.run(status, books, libraryFolder, template, context)
      .catch((error) => {
        Logger.error('[OrganizeBatchManager] Stopped because of an error', error)
        status.isStopped = true
      })
      .then(() => {
        status.isRunning = false
        const summary = `${status.moved} of ${status.total} book(s) moved`
        Logger.info(`[OrganizeBatchManager] ${status.isCanceled ? 'Canceled' : status.isStopped ? 'Stopped' : 'Finished'}. ${summary}`)
        if (status.isStopped) task.setFailed({ text: `Stopped after repeated failures. ${summary}` })
        else task.setFinished({ text: summary })
        TaskManager.taskFinished(task)
      })
  }

  cancel() {
    if (this.isRunning) this.status.isCanceled = true
  }

  async run(status, books, libraryFolder, template, context) {
    let failuresInARow = 0
    for (const { libraryItemId, newPath } of books) {
      // A scan can start between two books
      while (!status.isCanceled && OrganizeManager.getLockMessage(status.libraryId)) await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
      if (status.isCanceled) return

      const addProblem = async (message) => {
        const row = await Database.libraryItemModel.findOne({ attributes: ['title'], where: { id: libraryItemId }, raw: true, hooks: false })
        status.problems.push({ libraryItemId, title: row?.title || libraryItemId, message })
      }
      try {
        const { plan, isMoved } = await OrganizeManager.organize(libraryItemId, libraryFolder, template, context, newPath)
        failuresInARow = 0
        if (isMoved) status.moved++
        const messages = [...plan.errors.map((error) => error.message), ...(isMoved ? plan.moveWarnings || [] : [])]
        if (messages.length) await addProblem(messages.join('. '))
      } catch (error) {
        Logger.error(`[OrganizeBatchManager] Failed to organize library item ${libraryItemId}`, error)
        await addProblem(error.message)
        if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) status.isStopped = true
      }
      status.done++
      if (status.isStopped) return
    }
  }
}
module.exports = new OrganizeBatchManager()
