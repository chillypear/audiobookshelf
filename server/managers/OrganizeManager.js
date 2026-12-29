const Path = require('path')
const { Op } = require('sequelize')
const Logger = require('../Logger')
const Database = require('../Database')
const fs = require('../libs/fsExtra')
const { filePathToPOSIX, isSameOrSubPath, isStrictSubPath, shouldIgnoreFile } = require('../utils/fileUtils')
const { ORGANIZE_ERROR_CODE, planOrganize, pathKey } = require('../utils/organizePath')

/**
 * @typedef {import('../utils/organizePath').OrganizePlan} OrganizePlan
 */

/**
 * lstat that returns null when nothing is at the path. ENOTDIR means a parent of the path is a file.
 *
 * @param {string} path
 */
async function lstatOrNull(path) {
  try {
    return await fs.lstat(path, { bigint: true })
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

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
  /**
   * Plan the move of a book from the current state of the disk and the database. Changes nothing.
   *
   * @param {import('../models/LibraryItem').LibraryItemExpanded} libraryItem
   * @param {import('../models/LibraryFolder')} libraryFolder destination
   * @param {string} template
   * @returns {Promise<OrganizePlan>} must not be carried out when it has errors
   */
  async buildPlan(libraryItem, libraryFolder, template) {
    const itemPath = filePathToPOSIX(libraryItem.path)
    const folderPath = filePathToPOSIX(libraryFolder.path)

    const source = await this.readSource(libraryItem, itemPath)
    if (source.errors.length) {
      return { currentPath: itemPath, newPath: null, newRelPath: null, isOrganized: false, moves: [], warnings: source.warnings, errors: source.errors }
    }

    const plan = planOrganize({ book: libraryItem.media, itemPath, isFile: libraryItem.isFile, filePaths: source.filePaths, folderPath, template })
    plan.warnings.push(...source.warnings)

    if (!plan.errors.length) {
      plan.errors.push(...(await this.checkOtherItems(libraryItem.id, itemPath, plan.newPath)))
      plan.errors.push(...(await this.checkDestination(itemPath, folderPath, plan)))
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
   * One book must never end up in the folder of another.
   *
   * @param {string} libraryItemId
   * @param {string} itemPath
   * @param {string} newPath
   */
  async checkOtherItems(libraryItemId, itemPath, newPath) {
    // Compared here instead of in SQL so that names with different case or accents encoding also match
    // The afterFind hook of LibraryItem can't handle raw rows, and isn't needed here
    const otherItems = await Database.libraryItemModel.findAll({ attributes: ['path', 'title'], where: { id: { [Op.ne]: libraryItemId } }, raw: true, hooks: false })
    const itemKey = pathKey(itemPath)
    const newKey = pathKey(newPath)

    const errors = []
    for (const other of otherItems) {
      if (!other.path) continue
      const otherKey = pathKey(filePathToPOSIX(other.path))
      if (isSameOrSubPath(newKey, otherKey) || isStrictSubPath(otherKey, newKey)) {
        errors.push({ code: ORGANIZE_ERROR_CODE.destinationConflict, message: `The new location is used by another book: "${other.path}"` })
      } else if (isStrictSubPath(itemKey, otherKey)) {
        errors.push({ code: ORGANIZE_ERROR_CODE.sourceConflict, message: `The book's folder contains another book: "${other.path}"` })
      }
    }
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
    const isSame = (a, b) => a.dev === b.dev && a.ino === b.ino
    if (!itemStat?.isDirectory() || !isSame(newStat, itemStat)) return conflict(`"${plan.newPath}" already exists`)

    for (const move of plan.moves) {
      const [fromStat, toStat] = [await lstatOrNull(move.from), await lstatOrNull(move.to)]
      if (toStat && !(fromStat && isSame(fromStat, toStat) && pathKey(move.from) === pathKey(move.to))) {
        return conflict(`"${move.to}" already exists`)
      }
    }
    return []
  }
}
module.exports = new OrganizeManager()
