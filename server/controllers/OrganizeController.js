const { Response } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const OrganizeManager = require('../managers/OrganizeManager')
const OrganizeBatchManager = require('../managers/OrganizeBatchManager')
const OrganizeQueueManager = require('../managers/OrganizeQueueManager')
const OrganizeSettings = require('../objects/settings/OrganizeSettings')
const { DEFAULT_TEMPLATE, TEMPLATE_FIELDS, ORGANIZE_ERROR_CODE, OrganizePlanError, renderTemplate } = require('../utils/organizePath')

/**
 * @typedef {import('./ToolsController').RequestWithLibraryItem} RequestWithLibraryItem
 * @typedef {import('./ToolsController').RequestWithUser} RequestWithUser
 */

/** Shown in the settings, so that the effect of a template is clear before it is used */
const EXAMPLE_BOOKS = [
  { author: 'Callie Hart', authors: 'Callie Hart', series: 'Fae & Alchemy', series_number: '1', title: 'Quicksilver', subtitle: 'A Novel', narrator: 'Sam Sample', year: '2024', asin: 'B000000001' },
  { author: 'Jane Doe', authors: 'Jane Doe, John Roe', title: 'Alone', narrator: 'Mary Major', year: '2019', asin: 'B000000002' }
]

const MAX_PREVIEW_BOOKS = 200

/**
 * @param {string} template
 * @returns {{ examples: string[], error: string | null }}
 */
function describeTemplate(template) {
  try {
    return { examples: EXAMPLE_BOOKS.map((fields) => renderTemplate(template, fields).relPath), error: null }
  } catch (error) {
    if (!(error instanceof OrganizePlanError)) throw error
    return { examples: [], error: error.message }
  }
}

class OrganizeController {
  constructor() {}

  /**
   * Check the request and find the destination folder. Sends the response itself when something is wrong.
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   * @returns {Promise<{ libraryFolder: import('../models/LibraryFolder'), template: string } | null>}
   */
  async readRequest(req, res) {
    const { libraryItem } = req
    const refuse = (status, message) => {
      Logger.error(`[OrganizeController] Library item ${libraryItem.id}: ${message}`)
      res.status(status).send(message)
      return null
    }
    if (!libraryItem.isBook) return refuse(400, 'Invalid library item: not a book')
    if (libraryItem.isMissing || libraryItem.isInvalid) return refuse(404, 'Audiobook not found')

    const { libraryFolderId = null, template = await OrganizeSettings.getTemplate() } = req.body || {}
    if (typeof template !== 'string') return refuse(400, 'Invalid template')

    const libraryFolders = await Database.libraryFolderModel.findAll({ where: { libraryId: libraryItem.libraryId } })
    // Guessing could organize a book into the incoming folder
    if (!libraryFolderId && libraryFolders.length > 1) return refuse(400, 'libraryFolderId is required because this library has more than one folder')
    const libraryFolder = libraryFolderId ? libraryFolders.find((folder) => folder.id === libraryFolderId) : libraryFolders[0]
    if (!libraryFolder) return refuse(400, 'Invalid library folder')
    return { libraryFolder, template }
  }

  /**
   * GET: /api/tools/organize/settings?template=
   * The template that is used when a request doesn't name one, with examples.
   * With the query parameter, the examples are for that template instead. Nothing is saved.
   *
   * All routes of this controller use ToolsController.middleware, which requires an admin
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getSettings(req, res) {
    const settings = await OrganizeSettings.get()
    const candidate = typeof req.query.template === 'string' ? req.query.template : settings.template
    res.json({ ...settings, defaultTemplate: DEFAULT_TEMPLATE, fields: TEMPLATE_FIELDS, ...describeTemplate(candidate) })
  }

  /**
   * PATCH: /api/tools/organize/settings
   *
   * @param {RequestWithUser} req body: { template?: string, organizeAfterMatch?: boolean, destinations?: Record<string, string> } folder ids by library id
   * @param {Response} res
   */
  async updateSettings(req, res) {
    const { template, organizeAfterMatch, destinations } = req.body || {}
    const changes = {}
    if (template !== undefined) {
      if (typeof template !== 'string') return res.status(400).send('Invalid template')
      const { error } = describeTemplate(template)
      if (error) return res.status(400).send(error)
      changes.template = template
    }
    if (organizeAfterMatch !== undefined) {
      if (typeof organizeAfterMatch !== 'boolean') return res.status(400).send('Invalid value for organizeAfterMatch')
      changes.organizeAfterMatch = organizeAfterMatch
    }
    if (destinations !== undefined) {
      if (!destinations || typeof destinations !== 'object' || Array.isArray(destinations)) return res.status(400).send('Invalid destinations')
      const libraryFolders = await Database.libraryFolderModel.findAll({ attributes: ['id', 'libraryId'] })
      const isValid = Object.entries(destinations).every(([libraryId, folderId]) => libraryFolders.some((folder) => folder.id === folderId && folder.libraryId === libraryId))
      if (!isValid) return res.status(400).send('Invalid library folder')
      changes.destinations = destinations
    }
    if (!Object.keys(changes).length) return res.status(400).send('Nothing to update')

    const settings = await OrganizeSettings.update(changes)
    Logger.info(`[OrganizeController] User "${req.user.username}" updated the organize settings`, changes)
    res.json({ ...settings, defaultTemplate: DEFAULT_TEMPLATE, fields: TEMPLATE_FIELDS, ...describeTemplate(settings.template) })
  }

  /**
   * Check the request for a whole library. Sends the response itself when something is wrong.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @returns {Promise<{ library: import('../models/Library'), libraryFolder: import('../models/LibraryFolder'), template: string } | null>}
   */
  async readBatchRequest(req, res) {
    const refuse = (status, message) => {
      Logger.error(`[OrganizeController] Organize library: ${message}`)
      res.status(status).send(message)
      return null
    }
    const { libraryId, libraryFolderId, template = await OrganizeSettings.getTemplate() } = req.body || {}
    if (typeof template !== 'string') return refuse(400, 'Invalid template')
    const { error } = describeTemplate(template)
    if (error) return refuse(400, error)
    const library = typeof libraryId === 'string' ? await Database.libraryModel.findByIdWithFolders(libraryId) : null
    if (!library || !req.user.checkCanAccessLibrary(library.id)) return refuse(404, 'Library not found')
    if (!library.isBook) return refuse(400, 'Not a book library')
    const libraryFolder = library.libraryFolders.find((folder) => folder.id === libraryFolderId)
    if (!libraryFolder) return refuse(400, 'Invalid library folder')
    return { library, libraryFolder, template }
  }

  /**
   * POST: /api/tools/organize/batch/preview
   * Show where the books of a library would go, one page at a time. Changes nothing.
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithUser} req body: { libraryId: string, libraryFolderId: string, fromFolderId?: string, template?: string, offset?: number, limit?: number }
   * @param {Response} res
   */
  async batchPreview(req, res) {
    const options = await organizeController.readBatchRequest(req, res)
    if (!options) return
    const { library, libraryFolder, template } = options
    const { fromFolderId = null, offset = 0, limit = MAX_PREVIEW_BOOKS } = req.body
    if (fromFolderId && !library.libraryFolders.some((folder) => folder.id === fromFolderId)) return res.status(400).send('Invalid source folder')
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) return res.status(400).send('Invalid page')

    const where = { libraryId: library.id, ...(fromFolderId ? { libraryFolderId: fromFolderId } : {}) }
    res.json({ template, ...(await OrganizeBatchManager.preview(where, libraryFolder, template, this, { offset, limit: Math.min(limit, MAX_PREVIEW_BOOKS) })) })
  }

  /**
   * POST: /api/tools/organize/batch
   * Start moving books in the background, one at a time. A book is skipped when it would no longer go to `newPath`.
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithUser} req body: { libraryId: string, libraryFolderId: string, template: string, books: { libraryItemId: string, newPath: string }[] }
   * @param {Response} res
   */
  async batchOrganize(req, res) {
    const options = await organizeController.readBatchRequest(req, res)
    if (!options) return
    const { library, libraryFolder, template } = options
    const { books } = req.body
    if (!Array.isArray(books) || !books.length || !books.every((book) => typeof book?.libraryItemId === 'string' && book.newPath && typeof book.newPath === 'string')) return res.status(400).send('Invalid books')
    const libraryItems = await Database.libraryItemModel.findAll({ attributes: ['id'], where: { libraryId: library.id, mediaType: 'book' }, raw: true, hooks: false })
    const libraryItemIds = new Set(libraryItems.map((item) => item.id))
    if (!books.every((book) => libraryItemIds.has(book.libraryItemId))) return res.status(400).send('Some books are not in this library')
    if (OrganizeBatchManager.isRunning) return res.status(409).send('Books are already being organized')

    OrganizeBatchManager.start(books, libraryFolder, template, this)
    res.status(202).json(OrganizeBatchManager.status)
  }

  /**
   * GET: /api/tools/organize/batch
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  getBatch(req, res) {
    res.json({ status: OrganizeBatchManager.status })
  }

  /**
   * DELETE: /api/tools/organize/batch
   * Stop after the book that is being moved now
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  cancelBatch(req, res) {
    OrganizeBatchManager.cancel()
    res.json({ status: OrganizeBatchManager.status })
  }

  /**
   * POST: /api/tools/item/:id/organize/preview
   * Show where the files of a book would go. Changes nothing.
   * Problems that prevent organizing are in the `errors` of the response, not in the status code.
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithLibraryItem} req body: { libraryFolderId?: string, template?: string }
   * @param {Response} res
   */
  async preview(req, res) {
    const options = await organizeController.readRequest(req, res)
    if (!options) return
    const { libraryFolder, template } = options

    const plan = await OrganizeManager.buildPlan(req.libraryItem, libraryFolder, template)
    plan.errors.push(...(await OrganizeManager.getBusyErrors(req.libraryItem, this)))
    res.json({ libraryItemId: req.libraryItem.id, libraryFolderId: libraryFolder.id, template, ...plan })
  }

  /**
   * POST: /api/tools/item/:id/organize
   * Move the files of a book. Plans the move again, so the preview is never trusted.
   * Responds when the move is done, which can take minutes when the destination is on another disk.
   *
   * 200: the book is at `newPath`. 409: refused, see `errors`. 500: failed and moved back, see `errors`
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithLibraryItem} req body: { libraryFolderId?: string, template?: string }
   * @param {Response} res
   */
  async organize(req, res) {
    const options = await organizeController.readRequest(req, res)
    if (!options) return
    const { libraryFolder, template } = options

    const response = { libraryItemId: req.libraryItem.id, libraryFolderId: libraryFolder.id, template }
    try {
      const { plan, isMoved } = await OrganizeManager.organize(req.libraryItem.id, libraryFolder, template, this)
      res.status(plan.errors.length ? 409 : 200).json({ ...response, ...plan, isMoved })
    } catch (error) {
      Logger.error(`[OrganizeController] Failed to organize library item ${req.libraryItem.id}`, error)
      res.status(500).json({ ...response, isMoved: false, errors: [{ code: ORGANIZE_ERROR_CODE.failed, message: error.message }] })
    }
  }

  /**
   * POST: /api/tools/item/:id/organize/queue
   * Organize a book in the background, into the destination of its library in the settings. The task of the book says
   * how it went.
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async queue(req, res) {
    const { libraryItem } = req
    if (!libraryItem.isBook) return res.status(400).send('Invalid library item: not a book')
    if (libraryItem.isMissing || libraryItem.isInvalid) return res.status(404).send('Audiobook not found')

    const settings = await OrganizeSettings.get()
    const libraryFolders = await Database.libraryFolderModel.findAll({ where: { libraryId: libraryItem.libraryId } })
    const libraryFolder = OrganizeSettings.findDestination(settings, libraryFolders)
    if (!libraryFolder) return res.status(400).send('Choose a destination folder for this library in Settings > Organize Files first')

    OrganizeQueueManager.add(libraryItem, libraryFolder, settings.template, this)
    res.sendStatus(202)
  }
}
const organizeController = new OrganizeController()
module.exports = organizeController
