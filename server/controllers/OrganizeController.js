const { Response } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const OrganizeManager = require('../managers/OrganizeManager')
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
    const template = await OrganizeSettings.getTemplate()
    const candidate = typeof req.query.template === 'string' ? req.query.template : template
    res.json({ template, defaultTemplate: DEFAULT_TEMPLATE, fields: TEMPLATE_FIELDS, ...describeTemplate(candidate) })
  }

  /**
   * PATCH: /api/tools/organize/settings
   *
   * @param {RequestWithUser} req body: { template: string }
   * @param {Response} res
   */
  async updateSettings(req, res) {
    const template = req.body?.template
    if (typeof template !== 'string') return res.status(400).send('Invalid template')
    const { examples, error } = describeTemplate(template)
    if (error) return res.status(400).send(error)

    await OrganizeSettings.setTemplate(template)
    Logger.info(`[OrganizeController] User "${req.user.username}" set the path template to "${template}"`)
    res.json({ template, defaultTemplate: DEFAULT_TEMPLATE, fields: TEMPLATE_FIELDS, examples, error: null })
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
}
const organizeController = new OrganizeController()
module.exports = organizeController
