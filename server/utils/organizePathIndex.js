const Path = require('path')
const { filePathToPOSIX } = require('./fileUtils')
const { pathKey } = require('./organizePath')

/**
 * Finds the library items at, above or below a path. A library can have thousands of items, and planning all of
 * them would be slow if every plan was compared with every item.
 */
class OrganizePathIndex {
  /**
   * @param {{ id: string, path: string }[]} items
   */
  constructor(items) {
    /** @type {{ id: string, path: string, key: string }[]} sorted by key */
    this.entries = items
      .filter((item) => item.path)
      // Compared as keys so that names with different case or accents encoding also match
      .map((item) => ({ id: item.id, path: item.path, key: pathKey(filePathToPOSIX(item.path)) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  /** @returns {number} index of the first entry that is not before the key */
  indexOf(key) {
    let low = 0
    let high = this.entries.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.entries[middle].key < key) low = middle + 1
      else high = middle
    }
    return low
  }

  /**
   * @param {string} key
   * @param {string} exceptId
   */
  findAt(key, exceptId) {
    for (let i = this.indexOf(key); this.entries[i]?.key === key; i++) {
      if (this.entries[i].id !== exceptId) return this.entries[i]
    }
    return null
  }

  /**
   * @param {string} path
   * @param {string} exceptId
   * @returns {{ id: string, path: string } | null} an item inside this path
   */
  findBelow(path, exceptId) {
    const prefix = `${pathKey(path)}/`
    for (let i = this.indexOf(prefix); this.entries[i]?.key.startsWith(prefix); i++) {
      if (this.entries[i].id !== exceptId) return this.entries[i]
    }
    return null
  }

  /**
   * @param {string} path
   * @param {string} exceptId
   * @returns {{ id: string, path: string } | null} an item that is this path, or a parent of it, or inside it
   */
  findOverlap(path, exceptId) {
    for (let key = pathKey(path); key !== Path.posix.dirname(key); key = Path.posix.dirname(key)) {
      const entry = this.findAt(key, exceptId)
      if (entry) return entry
    }
    return this.findBelow(path, exceptId)
  }
}
module.exports = OrganizePathIndex
