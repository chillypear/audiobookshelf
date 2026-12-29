const { Response } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const OrganizeManager = require('../managers/OrganizeManager')
const { DEFAULT_TEMPLATE, ORGANIZE_ERROR_CODE } = require('../utils/organizePath')

/**
 * @typedef {import('./ToolsController').RequestWithLibraryItem} RequestWithLibraryItem
 */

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

    const { libraryFolderId = null, template = DEFAULT_TEMPLATE } = req.body || {}
    if (typeof template !== 'string') return refuse(400, 'Invalid template')

    const libraryFolders = await Database.libraryFolderModel.findAll({ where: { libraryId: libraryItem.libraryId } })
    // Guessing could organize a book into the incoming folder
    if (!libraryFolderId && libraryFolders.length > 1) return refuse(400, 'libraryFolderId is required because this library has more than one folder')
    const libraryFolder = libraryFolderId ? libraryFolders.find((folder) => folder.id === libraryFolderId) : libraryFolders[0]
    if (!libraryFolder) return refuse(400, 'Invalid library folder')
    return { libraryFolder, template }
  }

  /**
   * POST: /api/tools/item/:id/organize/preview
   * Show where the files of a book would go. Changes nothing.
   * Problems that prevent organizing are in the `errors` of the response, not in the status code.
   *
   * Both routes use ToolsController.middleware, which requires an admin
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
