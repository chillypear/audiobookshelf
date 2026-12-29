const Path = require('path')
const { sanitizeFilename, isStrictSubPath, shouldIgnoreFile } = require('./fileUtils')
const { checkFilepathIsAudioFile, groupFileItemsIntoLibraryItemDirs } = require('./scandir')

/**
 * Plans where a book's files go when it is organized by its metadata.
 * Nothing here reads or changes the disk or the database.
 */

const DEFAULT_TEMPLATE = '{author}/{series}/{series_number - }{title}'
const TEMPLATE_FIELDS = ['author', 'authors', 'series', 'series_number', 'title', 'subtitle', 'narrator', 'year', 'asin']

const ORGANIZE_ERROR_CODE = {
  invalidTemplate: 'ORGANIZE_INVALID_TEMPLATE',
  missingAuthor: 'ORGANIZE_MISSING_AUTHOR',
  missingTitle: 'ORGANIZE_MISSING_TITLE',
  unusableFolderName: 'ORGANIZE_UNUSABLE_FOLDER_NAME',
  invalidPath: 'ORGANIZE_INVALID_PATH',
  notScannable: 'ORGANIZE_NOT_SCANNABLE',
  destinationConflict: 'ORGANIZE_DESTINATION_CONFLICT',
  sourceConflict: 'ORGANIZE_SOURCE_CONFLICT',
  folderUnavailable: 'ORGANIZE_FOLDER_UNAVAILABLE',
  busy: 'ORGANIZE_BUSY',
  planChanged: 'ORGANIZE_PLAN_CHANGED',
  failed: 'ORGANIZE_FAILED'
}

// Linux limits a name to 255 UTF-8 bytes. Windows and macOS allow at least that much.
const MAX_NAME_BYTES = 255
// sanitizeFilename shortens names over 127 characters, but it drops the start of a long name that has an early "."
// ("Mr. ..."). Shortening each value first keeps it from getting there.
const MAX_FIELD_CHARS = 120

const ILLEGAL_LITERAL_PATTERN = /[\\<>:"|?*\x00-\x1f\x80-\x9f]/
const WINDOWS_RESERVED_PATTERN = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i

/**
 * @typedef {{ field: string | null, prefix: string, suffix: string }} TemplatePart literal text has no field and is in prefix
 *
 * @typedef {Record<string, string>} OrganizeFields
 *
 * @typedef {{ code: string, message: string, blockedBy?: string[] }} OrganizeError blockedBy has the ids of the library items at the new location
 *
 * @typedef {{ from: string, to: string }} OrganizeMove absolute POSIX paths
 *
 * @typedef OrganizePlan
 * @property {string} currentPath
 * @property {string | null} newPath null when the path could not be worked out
 * @property {string | null} newRelPath relative to the library folder
 * @property {boolean} isOrganized every file is already where it belongs
 * @property {OrganizeMove[]} moves only files whose path changes. Empty when the plan itself has errors
 * @property {string[]} warnings
 * @property {string[]} [moveWarnings] the warnings that came up while moving
 * @property {OrganizeError[]} errors the book must not be organized when this is not empty
 */

class OrganizePlanError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'OrganizePlanError'
    this.code = code
  }
}

/**
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function trimToBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let trimmed = ''
  let totalBytes = 0
  for (const char of text) {
    totalBytes += Buffer.byteLength(char)
    if (totalBytes > maxBytes) break
    trimmed += char
  }
  return trimmed
}

/**
 * Make rendered text safe as one file or folder name. Returns '' when nothing usable is left.
 * A leading "." is removed because the scanner skips hidden files and folders.
 *
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string}
 */
function cleanName(text, maxBytes = MAX_NAME_BYTES) {
  const cleaned = trimToBytes(text.replace(/\s+/g, ' ').replace(/^[. ]+/, ''), maxBytes).replace(/[. ]+$/, '')
  return WINDOWS_RESERVED_PATTERN.test(cleaned) ? '' : cleaned
}

/**
 * @param {string} field
 * @param {string} value
 * @returns {string}
 */
function cleanFieldValue(field, value) {
  value = value.normalize('NFC').trim()
  if (field === 'series_number') {
    // Removing these characters would turn 1/2 into 12 and .5 into 5
    value = value.replace(/[\\/]/g, '-').replace(/^\.(?=\d)/, '0.')
  }
  if (value.length > MAX_FIELD_CHARS) {
    // Drop half of a character pair, such as an emoji, that the cut would leave behind
    value = value.slice(0, MAX_FIELD_CHARS).replace(/[\uD800-\uDBFF]$/, '')
  }
  return sanitizeFilename(value).trim()
}

/**
 * Split a template into folders, and each folder into literal text and fields.
 *
 * @param {string} template
 * @returns {TemplatePart[][]}
 * @throws {OrganizePlanError}
 */
function parseTemplate(template) {
  const invalid = (message) => new OrganizePlanError(ORGANIZE_ERROR_CODE.invalidTemplate, message)
  if (typeof template !== 'string' || !template.trim()) throw invalid('The path template is empty')

  const segments = template
    .split('/')
    .filter((segment) => segment.trim())
    .map((segment) => {
      if (/^\s*\.+\s*$/.test(segment)) throw invalid(`The path template can't contain a "${segment.trim()}" folder`)
      const illegal = segment.match(ILLEGAL_LITERAL_PATTERN)
      if (illegal) throw invalid(`The path template can't contain the character ${JSON.stringify(illegal[0])}`)

      // Splitting on a capture group puts token text at the odd indexes
      return segment
        .split(/\{([^{}]*)\}/)
        .map((text, index) => {
          if (index % 2 === 0) {
            if (/[{}]/.test(text)) throw invalid(`The path template has an unmatched brace in "${segment}"`)
            return { field: null, prefix: text, suffix: '' }
          }
          const fieldMatches = [...text.matchAll(/\w+/g)].filter((match) => TEMPLATE_FIELDS.includes(match[0]))
          if (fieldMatches.length !== 1) throw invalid(`"{${text}}" must contain exactly one of: ${TEMPLATE_FIELDS.join(', ')}`)
          const field = fieldMatches[0][0]
          return { field, prefix: text.slice(0, fieldMatches[0].index), suffix: text.slice(fieldMatches[0].index + field.length) }
        })
        .filter((part) => part.field || part.prefix)
    })

  if (!segments.some((parts) => parts.some((part) => part.field === 'title'))) {
    // Otherwise different books would share one folder and be scanned as one item
    throw invalid('The path template must contain {title}')
  }
  return segments
}

/**
 * Raw template values of a book. Uses the first author and series, in the order ABS shows them.
 *
 * @param {import('../models/Book').BookExpanded} book
 * @returns {OrganizeFields}
 */
function getOrganizeFields(book) {
  const authorNames = (book.authors || []).map((author) => author.name).filter(Boolean)
  const series = book.series?.[0]
  const values = {
    author: authorNames[0],
    authors: authorNames.join(', '),
    series: series?.name,
    series_number: series?.bookSeries?.sequence,
    title: book.title,
    subtitle: book.subtitle,
    narrator: (book.narrators || []).join(', '),
    year: book.publishedYear,
    asin: book.asin
  }
  return Object.fromEntries(Object.entries(values).map(([field, value]) => [field, String(value ?? '')]))
}

/**
 * Destination folder relative to the library folder.
 *
 * @param {string} template
 * @param {OrganizeFields} fields
 * @returns {{ relPath: string, cleanFields: OrganizeFields, warnings: string[] }}
 * @throws {OrganizePlanError}
 */
function renderTemplate(template, fields) {
  const segments = parseTemplate(template)
  const usedFields = new Set(segments.flat().map((part) => part.field))
  const warnings = []

  /** @type {OrganizeFields} */
  const cleanFields = {}
  for (const field of TEMPLATE_FIELDS) {
    const value = fields[field] || ''
    cleanFields[field] = cleanFieldValue(field, value)
    if (!usedFields.has(field)) continue
    if (value.trim() && !cleanFields[field]) {
      warnings.push(`The ${field.replace('_', ' ')} "${value}" has no characters that can be used in a path, so it is left out`)
    } else if (value.normalize('NFC').trim().length > MAX_FIELD_CHARS) {
      warnings.push(`The ${field.replace('_', ' ')} is too long for a path, so it is shortened`)
    }
  }

  if (!cleanFields.author) throw new OrganizePlanError(ORGANIZE_ERROR_CODE.missingAuthor, 'The book needs an author that can be used in a path')
  if (!cleanFields.title) throw new OrganizePlanError(ORGANIZE_ERROR_CODE.missingTitle, 'The book needs a title that can be used in a path')

  const names = []
  for (const parts of segments) {
    const hasField = parts.some((part) => part.field)
    const hasValue = parts.some((part) => part.field && cleanFields[part.field])
    // Literal text around fields that are all empty is not worth a folder
    if (hasField && !hasValue) continue

    const text = parts.map((part) => (!part.field ? part.prefix : cleanFields[part.field] ? part.prefix + cleanFields[part.field] + part.suffix : '')).join('')
    const name = cleanName(text)
    if (!name) throw new OrganizePlanError(ORGANIZE_ERROR_CODE.unusableFolderName, `"${text}" can't be used as a folder name`)
    if (Buffer.byteLength(text) > MAX_NAME_BYTES) warnings.push(`The folder name "${name}" is shortened to fit`)
    names.push(name)
  }
  return { relPath: names.join('/'), cleanFields, warnings }
}

/**
 * Compare paths the way a case-insensitive disk does, so a plan is safe on every disk.
 *
 * @param {string} path
 * @returns {string}
 */
const pathKey = (path) => path.normalize('NFC').toLowerCase()

/**
 * Check that the scanner would find exactly this one item at its new path.
 *
 * @param {string} newRelPath
 * @param {string[]} fileRelPaths relative to the item folder
 * @returns {boolean}
 */
function isScannableAt(newRelPath, fileRelPaths) {
  const fileItems = fileRelPaths
    .map((fileRelPath) => {
      const path = Path.posix.join(newRelPath, fileRelPath)
      const reldirpath = Path.posix.dirname(path)
      return { name: Path.posix.basename(path), path, reldirpath, fullpath: path, extension: Path.posix.extname(path), deep: reldirpath.split('/').length }
    })
    .filter((item) => !shouldIgnoreFile(item.path))
    .sort((a, b) => a.deep - b.deep)
  const itemDirs = Object.keys(groupFileItemsIntoLibraryItemDirs('book', fileItems, false))
  return itemDirs.length === 1 && itemDirs[0] === newRelPath
}

/**
 * Plan the new location of every file of a book.
 * The caller must still check the disk and the database for existing destinations.
 *
 * @param {Object} options
 * @param {import('../models/Book').BookExpanded} options.book
 * @param {string} options.itemPath absolute path of the library item. The file itself when isFile
 * @param {boolean} options.isFile
 * @param {string[]} options.filePaths absolute paths of all files of the item
 * @param {string} options.folderPath absolute path of the destination library folder
 * @param {string} [options.template]
 * @returns {OrganizePlan}
 */
function planOrganize({ book, itemPath, isFile, filePaths, folderPath, template = DEFAULT_TEMPLATE }) {
  /** @type {OrganizePlan} */
  const plan = { currentPath: itemPath, newPath: null, newRelPath: null, isOrganized: false, moves: [], warnings: [], errors: [] }

  let rendered
  try {
    rendered = renderTemplate(template, getOrganizeFields(book))
  } catch (error) {
    if (!(error instanceof OrganizePlanError)) throw error
    plan.errors.push({ code: error.code, message: error.message })
    return plan
  }

  const usedFields = parseTemplate(template)
    .flat()
    .map((part) => part.field)
  if (book.series?.length > 1 && usedFields.some((field) => field === 'series' || field === 'series_number')) {
    plan.warnings.push(`This book is in ${book.series.length} series. Using "${book.series[0].name}"`)
  }
  if (book.authors?.length > 1 && usedFields.includes('author')) {
    plan.warnings.push(`This book has ${book.authors.length} authors. Using "${book.authors[0].name}"`)
  }
  plan.warnings.push(...rendered.warnings)

  const newRelPath = rendered.relPath
  const newPath = Path.posix.join(folderPath, newRelPath)
  const addError = (code, message) => plan.errors.push({ code, message })

  // Names are already cleaned. This guards against a mistake in the cleaning.
  if (!isStrictSubPath(folderPath, newPath)) {
    addError(ORGANIZE_ERROR_CODE.invalidPath, 'The new path is outside the library folder')
    return plan
  }
  plan.newPath = newPath
  plan.newRelPath = newRelPath

  const sources = filePaths.map((from) => ({ from, relPath: isFile ? Path.posix.basename(from) : Path.posix.relative(itemPath, from) }))
  const hasForeignFile = isFile ? filePaths.length !== 1 || filePaths[0] !== itemPath : filePaths.some((from) => !isStrictSubPath(itemPath, from))
  if (!sources.length || hasForeignFile) {
    addError(ORGANIZE_ERROR_CODE.invalidPath, 'The files of this book do not match its path')
    return plan
  }

  // Only a lone audio file is renamed. Renaming tracks could change their order.
  const audioFiles = sources.filter((file) => checkFilepathIsAudioFile(file.from))
  if (audioFiles.length === 1) {
    const [audioFile] = audioFiles
    const ext = Path.posix.extname(audioFile.from)
    const name = cleanName(rendered.cleanFields.title, MAX_NAME_BYTES - Buffer.byteLength(ext))
    if (name) audioFile.relPath = Path.posix.join(Path.posix.dirname(audioFile.relPath), name + ext)
  }

  const moves = sources.map((file) => ({ from: file.from, to: Path.posix.join(newPath, file.relPath) }))

  if (
    !isScannableAt(
      newRelPath,
      sources.map((file) => file.relPath)
    )
  ) {
    // For example a title of "Disc 1", which the scanner reads as a part of the folder above it
    addError(ORGANIZE_ERROR_CODE.notScannable, `Audiobookshelf would not recognize "${newRelPath}" as this book`)
  }

  const sourceKeys = new Map(moves.map((move) => [pathKey(move.from), move]))
  const targetKeys = new Set()
  for (const move of moves) {
    const key = pathKey(move.to)
    const existing = sourceKeys.get(key)
    if (targetKeys.has(key) || (existing && existing !== move)) {
      addError(ORGANIZE_ERROR_CODE.destinationConflict, `More than one file of this book would use "${move.to}"`)
    }
    targetKeys.add(key)

    // A folder can't be created where one of the files is now
    for (let dir = Path.posix.dirname(key); dir !== Path.posix.dirname(dir); dir = Path.posix.dirname(dir)) {
      if (sourceKeys.has(dir)) addError(ORGANIZE_ERROR_CODE.destinationConflict, `The folder "${newPath}" has the same name as a file of this book`)
    }
  }

  if (!plan.errors.length) {
    plan.moves = moves.filter((move) => move.from !== move.to)
    plan.isOrganized = !plan.moves.length
  }
  return plan
}

module.exports = { DEFAULT_TEMPLATE, TEMPLATE_FIELDS, ORGANIZE_ERROR_CODE, OrganizePlanError, parseTemplate, getOrganizeFields, renderTemplate, planOrganize, pathKey }
