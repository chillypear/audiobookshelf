const Database = require('../../Database')
const OrganizeSettings = require('../../objects/settings/OrganizeSettings')
const { filePathToPOSIX } = require('../fileUtils')
const { planOrganize } = require('../organizePath')

/** They change while someone listens, and have nothing to do with where files are */
const UNRELATED_MODELS = ['session', 'mediaProgress', 'playbackSession', 'device']

/**
 * A scan can link several authors or series to a book at the same moment. Their order then depends on the query.
 *
 * @param {{ createdAt: Date }[]} links sorted by createdAt
 */
const hasTie = (links) => links.some((link, i) => i > 0 && link.createdAt.valueOf() === links[i - 1].createdAt.valueOf())

class OrganizeFilters {
  constructor() {
    /** @type {Map<string, Promise<string[]>>} by library id. Emptied by every change that can matter */
    this.cache = new Map()
    /** @type {import('sequelize').Sequelize | null} the connection whose changes are followed */
    this.sequelize = null
  }

  /**
   * Restoring a backup opens a new connection, which needs hooks of its own.
   */
  followChanges() {
    if (this.sequelize === Database.sequelize) return
    this.sequelize = Database.sequelize
    this.cache.clear()

    const hooks = ['afterCreate', 'afterUpdate', 'afterDestroy', 'afterBulkCreate', 'afterBulkUpdate', 'afterBulkDestroy', 'afterUpsert']
    hooks.forEach((hook) => this.sequelize.addHook(hook, (subject, options = subject) => this.onChange(subject, options)))
  }

  /**
   * @param {Object} subject the changed row or rows, or the options of a bulk change
   * @param {Object} options
   */
  onChange(subject, options) {
    const target = Array.isArray(subject) ? subject[0] : subject
    if (UNRELATED_MODELS.includes(target?.model?.name || target?.constructor?.name)) return
    this.cache.clear()
    // Until the commit, others still read the old rows
    options?.transaction?.afterCommit(() => this.cache.clear())
  }

  /**
   * The books whose files are where organizing would put them. Worked out from the current details and settings
   * instead of being stored in the database, where it would go out of date. Uses the paths of the last scan, not the disk.
   *
   * @param {string} libraryId
   * @returns {Promise<string[]>} ids of books, not of library items
   */
  getOrganizedBookIds(libraryId) {
    this.followChanges()
    let bookIds = this.cache.get(libraryId)
    if (!bookIds) {
      bookIds = this.findOrganizedBookIds(libraryId)
      this.cache.set(libraryId, bookIds)
      bookIds.catch(() => this.cache.delete(libraryId))
    }
    return bookIds
  }

  /**
   * @param {string} libraryId
   * @returns {Promise<string[]>} ids of books, not of library items
   */
  async findOrganizedBookIds(libraryId) {
    const settings = await OrganizeSettings.get()
    const libraryFolders = await Database.libraryFolderModel.findAll({ where: { libraryId } })
    const destination = OrganizeSettings.findDestination(settings, libraryFolders)

    const books = await Database.bookModel.findAll({
      attributes: ['id', 'title', 'subtitle', 'publishedYear', 'asin', 'narrators'],
      include: [
        { model: Database.libraryItemModel, attributes: ['id', 'path', 'isFile', 'libraryFolderId', 'libraryFiles'], required: true, where: { libraryId, isFile: false } },
        { model: Database.bookAuthorModel, attributes: ['bookId', 'createdAt'], include: { model: Database.authorModel, attributes: ['name'] }, order: [['createdAt', 'ASC']], separate: true },
        { model: Database.bookSeriesModel, attributes: ['bookId', 'sequence', 'createdAt'], include: { model: Database.seriesModel, attributes: ['name'] }, order: [['createdAt', 'ASC']], separate: true }
      ]
    })

    // Organizing uses the first author and series in the order of this query, so a tie has to end the same way here
    const tiedMedia = new Map()
    for (const book of books) {
      if (!hasTie(book.bookAuthors) && !hasTie(book.bookSeries)) continue
      const libraryItem = await Database.libraryItemModel.getExpandedById(book.libraryItem.id)
      if (libraryItem) tiedMedia.set(book.id, libraryItem.media)
    }

    return books
      .filter((book) => {
        const { libraryItem } = book
        const libraryFolder = destination || libraryFolders.find((folder) => folder.id === libraryItem.libraryFolderId)
        if (!libraryFolder) return false
        const { title, subtitle, publishedYear, asin, narrators } = book
        const tied = tiedMedia.get(book.id)
        const { isOrganized } = planOrganize({
          book: {
            title,
            subtitle,
            publishedYear,
            asin,
            narrators,
            authors: tied?.authors || book.bookAuthors.map((bookAuthor) => bookAuthor.author),
            series: tied?.series || book.bookSeries.map((bookSeries) => ({ name: bookSeries.series.name, bookSeries }))
          },
          itemPath: filePathToPOSIX(libraryItem.path),
          isFile: false,
          filePaths: (libraryItem.libraryFiles || []).map((file) => filePathToPOSIX(file.metadata.path)),
          folderPath: filePathToPOSIX(libraryFolder.path),
          template: settings.template
        })
        return isOrganized
      })
      .map((book) => book.id)
  }
}
module.exports = new OrganizeFilters()
