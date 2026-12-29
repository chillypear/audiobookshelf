const Path = require('path')
const crypto = require('crypto')
const Logger = require('../Logger')
const fs = require('../libs/fsExtra')
const { isStrictSubPath } = require('./fileUtils')
const { pathKey } = require('./organizePath')

/**
 * Moves the files of one book so that every step can be undone, also after a crash.
 *
 * Before each step a line is added to a journal file. Files are never overwritten: an empty file is created at the
 * destination first, which fails when something is already there. When a file can't be renamed because the destination
 * is on another disk it is copied and compared, and its original stays until the database is updated.
 */

/**
 * @typedef OrganizeJournalHeader
 * @property {string} libraryItemId
 * @property {string} itemPath
 * @property {boolean} isFile
 * @property {string} newPath
 * @property {string} folderPath destination library folder
 * @property {import('./organizePath').OrganizeMove[]} moves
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

const isSameInode = (a, b) => a.dev === b.dev && a.ino === b.ino

/**
 * @param {string} path
 * @returns {Promise<string>}
 */
async function hashFile(path) {
  const hash = crypto.createHash('sha256')
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * @param {string} pathA
 * @param {string} pathB
 * @returns {Promise<boolean>}
 */
async function haveSameContent(pathA, pathB) {
  const [statA, statB] = await Promise.all([fs.stat(pathA), fs.stat(pathB)])
  if (statA.size !== statB.size) return false
  const [hashA, hashB] = await Promise.all([hashFile(pathA), hashFile(pathB)])
  return hashA === hashB
}

/**
 * Create an empty file. Fails with EEXIST when anything is at the path.
 *
 * @param {string} path
 */
async function reserveFile(path) {
  await fs.close(await fs.open(path, 'wx'))
}

class OrganizeFiles {
  /**
   * @param {string} journalPath
   * @param {OrganizeJournalHeader} header
   */
  constructor(journalPath, header) {
    this.journalPath = journalPath
    this.header = header
    /** @type {string[]} folders created by this move, parents first */
    this.createdDirs = []
    /** @type {number[]} indexes of moves that may have changed something */
    this.startedMoves = []
    /** @type {number[]} indexes of moves whose original file still exists */
    this.copiedMoves = []
  }

  /**
   * Load a journal that a crash left behind.
   *
   * @param {string} journalPath
   * @returns {Promise<OrganizeFiles | null>} null when the crash was before anything was moved
   */
  static async fromJournal(journalPath) {
    const lines = (await fs.readFile(journalPath, 'utf8')).split('\n')
    // Every complete line ends with a line break, so the last entry is empty or was cut off by the crash
    lines.pop()
    if (!lines.length) return null

    const [header, ...entries] = lines.map((line) => JSON.parse(line))
    const files = new OrganizeFiles(journalPath, header)
    for (const entry of entries) {
      if (entry.dir) files.createdDirs.push(entry.dir)
      if (entry.move !== undefined) {
        files.startedMoves.push(entry.move)
        files.copiedMoves.push(entry.move)
      }
    }
    return files
  }

  tempPath(index) {
    return Path.posix.join(Path.posix.dirname(this.header.moves[index].to), `.abs-organize-${this.header.libraryItemId}-${index}.tmp`)
  }

  /**
   * @param {object} entry
   * @param {string} [flag]
   */
  async writeJournal(entry, flag = 'a') {
    const fd = await fs.open(this.journalPath, flag)
    try {
      await fs.writeFile(fd, JSON.stringify(entry) + '\n')
      await fs.fsync(fd)
    } finally {
      await fs.close(fd)
    }
  }

  /**
   * Move every file. When this throws, call rollback.
   */
  async run() {
    await fs.ensureDir(Path.dirname(this.journalPath))
    await this.writeJournal(this.header, 'wx')

    const { itemPath, isFile, newPath, folderPath, moves } = this.header
    const newStat = await lstatOrNull(newPath)
    const itemStat = isFile ? null : await lstatOrNull(itemPath)
    if (newStat && !(itemStat && isSameInode(newStat, itemStat))) {
      throw new Error(`"${newPath}" already exists`)
    }

    for (const dirPath of new Set([newPath, ...moves.map((move) => Path.posix.dirname(move.to))])) {
      await this.createDir(dirPath, folderPath)
    }
    for (let index = 0; index < moves.length; index++) {
      await this.moveFile(index)
    }
  }

  /**
   * @param {string} dirPath
   * @param {string} folderPath
   */
  async createDir(dirPath, folderPath) {
    if (!isStrictSubPath(folderPath, dirPath)) throw new Error(`"${dirPath}" is outside the library folder`)
    const names = Path.posix.relative(folderPath, dirPath).split('/')
    let parentPath = folderPath
    for (const name of names) {
      const path = Path.posix.join(parentPath, name)
      if (!(await lstatOrNull(path))) {
        await this.writeJournal({ dir: path })
        await fs.mkdir(path)
        this.createdDirs.push(path)
        await this.copyOwner(parentPath, path)
      }
      parentPath = path
    }
  }

  /**
   * Give a new folder or file the owner of an existing one, so that other users of a shared folder keep access.
   * Only works when the server runs as root, and nothing depends on it.
   *
   * @param {string} fromPath
   * @param {string} toPath
   */
  async copyOwner(fromPath, toPath) {
    try {
      const { uid, gid, mode } = await fs.stat(fromPath)
      await fs.chown(toPath, uid, gid)
      await fs.chmod(toPath, mode & 0o7777)
    } catch (error) {
      Logger.debug(`[OrganizeFiles] Could not set the owner of "${toPath}": ${error.message}`)
    }
  }

  /**
   * @param {number} index
   */
  async moveFile(index) {
    const { from, to } = this.header.moves[index]
    await this.writeJournal({ move: index })

    const [fromStat, toStat] = [await lstatOrNull(from), await lstatOrNull(to)]
    if (!fromStat?.isFile()) throw new Error(`"${from}" is no longer a file`)

    // On a case-insensitive disk a new name that differs only by case is the same file
    const isSameFile = toStat && isSameInode(fromStat, toStat) && pathKey(from) === pathKey(to)
    if (!isSameFile) await reserveFile(to)
    this.startedMoves.push(index)

    try {
      await this.rename(from, to)
    } catch (error) {
      if (error.code !== 'EXDEV') throw error
      await this.copyFile(index)
    }
  }

  /** Separate so that tests can make it fail */
  rename(from, to) {
    return fs.rename(from, to)
  }

  /**
   * Copy to a temporary name next to the destination, so that a file under its final name is always complete.
   *
   * @param {number} index
   */
  async copyFile(index) {
    const { from, to } = this.header.moves[index]
    const tempPath = this.tempPath(index)
    await fs.copyFile(from, tempPath, fs.constants.COPYFILE_EXCL)

    const { atime, mtime } = await fs.stat(from)
    await this.copyOwner(from, tempPath)
    await fs.utimes(tempPath, atime, mtime)
    const fd = await fs.open(tempPath, 'r')
    try {
      await fs.fsync(fd)
    } finally {
      await fs.close(fd)
    }
    if (!(await haveSameContent(from, tempPath))) throw new Error(`The copy of "${from}" is not identical to the original`)

    await fs.rename(tempPath, to)
    this.copiedMoves.push(index)
  }

  /**
   * Put every file back. Never deletes the only copy of a file.
   *
   * @returns {Promise<string[]>} problems that need attention. The journal is kept when there are any
   */
  async rollback() {
    const problems = []
    for (const index of [...this.startedMoves].reverse()) {
      try {
        const problem = await this.undoMove(index)
        if (problem) problems.push(problem)
      } catch (error) {
        problems.push(`"${this.header.moves[index].to}" could not be moved back to "${this.header.moves[index].from}": ${error.message}`)
      }
    }
    for (const dirPath of [...this.createdDirs].reverse()) {
      await this.removeDirIfEmpty(dirPath)
    }
    await this.close(problems)
    return problems
  }

  /**
   * Works from what is on disk, because after a crash it is not known how far the move got.
   *
   * @param {number} index
   * @returns {Promise<string | null>} problem
   */
  async undoMove(index) {
    const { from, to } = this.header.moves[index]
    await fs.remove(this.tempPath(index))

    const [fromStat, toStat] = [await lstatOrNull(from), await lstatOrNull(to)]
    if (!toStat) return fromStat ? null : `"${from}" is gone`

    if (!fromStat) {
      await fs.ensureDir(Path.dirname(from))
      await reserveFile(from)
      try {
        await fs.rename(to, from)
      } catch (error) {
        await fs.unlink(from)
        throw error
      }
      return null
    }
    if (isSameInode(fromStat, toStat)) {
      await fs.rename(to, from)
      return null
    }
    // The original was never touched, so this is the reserved empty file or a finished copy
    if (toStat.size === 0n || (await haveSameContent(from, to))) {
      await fs.unlink(to)
      return null
    }
    return `"${to}" is not the same as "${from}", so both were kept`
  }

  /**
   * Remove originals of copied files and folders that are now empty. Call only after the database has the new paths.
   *
   * @param {string[]} libraryFolderPaths folders of all libraries. These are never removed
   * @returns {Promise<string[]>} problems
   */
  async finish(libraryFolderPaths) {
    const problems = []
    for (const index of this.copiedMoves) {
      const { from, to } = this.header.moves[index]
      try {
        const [fromStat, toStat] = [await lstatOrNull(from), await lstatOrNull(to)]
        if (!fromStat || (toStat && isSameInode(fromStat, toStat))) continue
        if (!toStat || !(await haveSameContent(from, to))) {
          problems.push(`"${from}" was kept because it is not the same as its copy`)
          continue
        }
        await fs.unlink(from)
      } catch (error) {
        problems.push(`"${from}" was copied, but the original could not be removed: ${error.message}`)
      }
    }

    const { itemPath, isFile } = this.header
    const protectedKeys = new Set(libraryFolderPaths.map(pathKey))
    const canRemove = (path) => !protectedKeys.has(pathKey(path)) && libraryFolderPaths.some((folderPath) => isStrictSubPath(folderPath, path))
    if (!isFile) await this.removeEmptyDirsBelow(itemPath, canRemove)
    for (let path = isFile ? Path.posix.dirname(itemPath) : itemPath; canRemove(path); path = Path.posix.dirname(path)) {
      if (!(await this.removeDirIfEmpty(path))) break
    }
    await this.close(problems)
    return problems
  }

  /**
   * @param {string} dirPath
   * @param {(path: string) => boolean} canRemove
   */
  async removeEmptyDirsBelow(dirPath, canRemove) {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = Path.posix.join(dirPath, entry.name)
      await this.removeEmptyDirsBelow(path, canRemove)
      if (canRemove(path)) await this.removeDirIfEmpty(path)
    }
  }

  /**
   * @param {string} dirPath
   * @returns {Promise<boolean>} true when the folder no longer exists
   */
  async removeDirIfEmpty(dirPath) {
    try {
      await fs.rmdir(dirPath)
      return true
    } catch (error) {
      if (error.code === 'ENOENT') return true
      if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) Logger.warn(`[OrganizeFiles] Could not remove folder "${dirPath}": ${error.message}`)
      return false
    }
  }

  /**
   * @param {string[]} problems
   */
  async close(problems) {
    if (problems.length) {
      Logger.error(`[OrganizeFiles] Needs attention, see "${this.journalPath}": ${problems.join('. ')}`)
      return
    }
    await fs.remove(this.journalPath)
  }
}

module.exports = { OrganizeFiles, lstatOrNull, isSameInode }
