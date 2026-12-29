const { Response } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const OrganizeManager = require('../managers/OrganizeManager')
const { DEFAULT_TEMPLATE } = require('../utils/organizePath')

/**
 * @typedef {import('./ToolsController').RequestWithLibraryItem} RequestWithLibraryItem
 */

class OrganizeController {
  constructor() {}

  /**
   * POST: /api/tools/item/:id/organize/preview
   * Show where the files of a book would go. Changes nothing.
   * Problems that prevent organizing are in the `errors` of the response, not in the status code.
   *
   * Uses ToolsController.middleware, which requires an admin
   *
   * @this {import('../routers/ApiRouter')}
   *
   * @param {RequestWithLibraryItem} req body: { libraryFolderId?: string, template?: string }
   * @param {Response} res
   */
  async preview(req, res) {
    const { libraryItem } = req
    if (!libraryItem.isBook) {
      Logger.error(`[OrganizeController] Library item ${libraryItem.id} is not a book`)
      return res.status(400).send('Invalid library item: not a book')
    }
    if (libraryItem.isMissing || libraryItem.isInvalid) {
      Logger.error(`[OrganizeController] Library item ${libraryItem.id} is missing or invalid`)
      return res.status(404).send('Audiobook not found')
    }

    const { libraryFolderId = null, template = DEFAULT_TEMPLATE } = req.body || {}
    if (typeof template !== 'string') return res.status(400).send('Invalid template')

    const libraryFolders = await Database.libraryFolderModel.findAll({ where: { libraryId: libraryItem.libraryId } })
    if (!libraryFolderId && libraryFolders.length > 1) {
      // Guessing could organize a book into the incoming folder
      return res.status(400).send('libraryFolderId is required because this library has more than one folder')
    }
    const libraryFolder = libraryFolderId ? libraryFolders.find((folder) => folder.id === libraryFolderId) : libraryFolders[0]
    if (!libraryFolder) {
      Logger.error(`[OrganizeController] Library folder "${libraryFolderId}" is not in library ${libraryItem.libraryId}`)
      return res.status(400).send('Invalid library folder')
    }

    const plan = await OrganizeManager.buildPlan(libraryItem, libraryFolder, template)
    res.json({ libraryItemId: libraryItem.id, libraryFolderId: libraryFolder.id, template, ...plan })
  }
}
module.exports = new OrganizeController()
