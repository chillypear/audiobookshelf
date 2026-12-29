const { expect } = require('chai')
const { DEFAULT_TEMPLATE, ORGANIZE_ERROR_CODE, OrganizePlanError, parseTemplate, getOrganizeFields, renderTemplate, planOrganize } = require('../../../server/utils/organizePath')

const FOLDER = '/audiobooks'
const NEW = '/new'

/** A book shaped like an expanded Book model */
function makeBook({ title = 'Quicksilver', authors = ['Callie Hart'], series = [['Fae & Alchemy', '1']], ...rest } = {}) {
  return {
    title,
    subtitle: null,
    narrators: [],
    publishedYear: null,
    asin: null,
    authors: authors.map((name) => ({ name })),
    series: series.map(([name, sequence]) => ({ name, bookSeries: { sequence } })),
    ...rest
  }
}

function plan(book, options = {}) {
  const itemPath = options.itemPath || `${NEW}/rip`
  const files = options.files || ['book.m4b']
  return planOrganize({
    book: makeBook(book),
    itemPath,
    isFile: false,
    filePaths: files.map((file) => `${itemPath}/${file}`),
    folderPath: FOLDER,
    ...(options.template ? { template: options.template } : {}),
    ...options.args
  })
}

const relPath = (book, template) => plan(book, { template }).newRelPath
const errorCodes = (result) => result.errors.map((error) => error.code)

describe('organizePath', () => {
  let originalIsWin
  before(() => {
    originalIsWin = global.isWin
    global.isWin = false
  })
  after(() => {
    global.isWin = originalIsWin
  })

  describe('parseTemplate', () => {
    it('reads the text around a field', () => {
      expect(parseTemplate('{title}{ (year)}')).to.deep.equal([
        [
          { field: 'title', prefix: '', suffix: '' },
          { field: 'year', prefix: ' (', suffix: ')' }
        ]
      ])
    })

    it('accepts the default template', () => {
      expect(parseTemplate(DEFAULT_TEMPLATE)).to.have.length(3)
    })

    const invalidTemplates = ['', '   ', null, '{author}', '{author}/{titel}', '{title', 'title}', '{{title}}', '{series title}', '{}/{title}', '../{title}', '{author}/./{title}', 'C:/{title}', '{author}\\{title}', '{series/}{title}', '{title: }']
    invalidTemplates.forEach((template) => {
      it(`refuses ${JSON.stringify(template)}`, () => {
        expect(() => parseTemplate(template))
          .to.throw(OrganizePlanError)
          .with.property('code', ORGANIZE_ERROR_CODE.invalidTemplate)
      })
    })
  })

  describe('getOrganizeFields', () => {
    it('uses the first author and series', () => {
      const fields = getOrganizeFields(
        makeBook({
          authors: ['A One', 'B Two'],
          series: [
            ['First', '2'],
            ['Second', '9']
          ],
          narrators: ['N One', 'N Two'],
          publishedYear: '2024',
          asin: 'B000000000',
          subtitle: 'Sub'
        })
      )
      expect(fields).to.deep.equal({ author: 'A One', authors: 'A One, B Two', series: 'First', series_number: '2', title: 'Quicksilver', subtitle: 'Sub', narrator: 'N One, N Two', year: '2024', asin: 'B000000000' })
    })

    it('uses empty text for missing values', () => {
      const fields = getOrganizeFields({ title: null })
      expect(new Set(Object.values(fields))).to.deep.equal(new Set(['']))
    })
  })

  describe('new folder', () => {
    it('uses author, series, number and title', () => {
      expect(relPath({})).to.equal('Callie Hart/Fae & Alchemy/1 - Quicksilver')
    })

    it('drops the series folder and number when there is no series', () => {
      expect(relPath({ title: 'Alone', authors: ['Jane Doe'], series: [] })).to.equal('Jane Doe/Alone')
    })

    it('drops the number when the series has none', () => {
      expect(relPath({ series: [['Fae & Alchemy', null]] })).to.equal('Callie Hart/Fae & Alchemy/Quicksilver')
    })

    const sequences = { 0: '0', 2.5: '2.5', '.5': '0.5', '1-3': '1-3', '1/2': '1-2' }
    Object.entries(sequences).forEach(([sequence, expected]) => {
      it(`keeps series number ${sequence} readable`, () => {
        expect(relPath({ series: [['S', sequence]] })).to.equal(`Callie Hart/S/${expected} - Quicksilver`)
      })
    })

    it('fills fields and the text around them', () => {
      const book = { authors: ['A', 'B'], narrators: ['N'], publishedYear: '2024', asin: 'B000000000', subtitle: 'Sub' }
      expect(relPath(book, '{authors}/{Book series_number}/{title}{ - subtitle}{ (year)}{ [asin]}{ read by narrator}')).to.equal('A, B/Book 1/Quicksilver - Sub (2024) [B000000000] read by N')
    })

    it('keeps literal folders and drops ones whose fields are all empty', () => {
      expect(relPath({ series: [] }, 'Books/Series {series}/{title}')).to.equal('Books/Quicksilver')
    })
  })

  describe('unsafe metadata', () => {
    const titles = {
      'A/B: The ..Test': 'AB - The ..Test',
      '../../etc/passwd': 'etcpasswd',
      '/etc/passwd': 'etcpasswd',
      '..\\..\\Windows': 'Windows',
      '.hack': 'hack',
      'Who? "Me" <Now> *|': 'Who Me Now',
      'Line\nbreak\u0000': 'Linebreak',
      '  Spaces   inside  ': 'Spaces inside',
      'The End...': 'The End',
      "O'Neil’s Ünïcode 本": "O'Neil’s Ünïcode 本",
      'Cafe\u0301': 'Café'
    }
    Object.entries(titles).forEach(([title, expected]) => {
      it(`turns title ${JSON.stringify(title)} into one safe folder`, () => {
        const result = plan({ title, authors: ['Jane'], series: [] })
        expect(result.errors).to.deep.equal([])
        expect(result.newPath).to.equal(`${FOLDER}/Jane/${expected}`)
      })
    })

    it('cannot leave the library folder through any field', () => {
      const evil = '../../..'
      const template = '{author}/{authors}/{series}/{series_number}/{subtitle}/{narrator}/{year}/{asin}/{title}'
      const values = { authors: ['x/../../y'], series: [['../../s', evil]], subtitle: evil, narrators: [evil], publishedYear: '/..', asin: '..', title: '../t' }
      const result = plan(values, { template })
      expect(result.newPath.startsWith(`${FOLDER}/`)).to.equal(true)
      expect(result.newRelPath.split('/').some((name) => /^\.*$/.test(name))).to.equal(false)
    })

    it('warns when a value has no usable characters', () => {
      const result = plan({ series: [['???', '1']] })
      expect(result.newRelPath).to.equal('Callie Hart/1 - Quicksilver')
      expect(result.warnings).to.have.length(1)
      expect(result.warnings[0]).to.include('"???"')
    })

    it('refuses a missing or unusable author or title', () => {
      expect(errorCodes(plan({ authors: [] }))).to.deep.equal([ORGANIZE_ERROR_CODE.missingAuthor])
      expect(errorCodes(plan({ authors: ['..'] }))).to.deep.equal([ORGANIZE_ERROR_CODE.missingAuthor])
      expect(errorCodes(plan({ title: null }))).to.deep.equal([ORGANIZE_ERROR_CODE.missingTitle])
      expect(errorCodes(plan({ title: '  ' }))).to.deep.equal([ORGANIZE_ERROR_CODE.missingTitle])
      expect(errorCodes(plan({ title: 'CON', series: [] }))).to.deep.equal([ORGANIZE_ERROR_CODE.missingTitle])
    })

    it('refuses instead of dropping a folder whose name becomes unusable', () => {
      const result = plan({ title: '.con', series: [] })
      expect(errorCodes(result)).to.deep.equal([ORGANIZE_ERROR_CODE.unusableFolderName])
      expect(result.newPath).to.equal(null)
    })
  })

  describe('long names', () => {
    it('shortens a long title, keeps its start and warns', () => {
      const result = plan({ title: `Mr. ${'x'.repeat(400)}` })
      const name = result.newRelPath.split('/').pop()
      expect(name.startsWith('1 - Mr. xxx')).to.equal(true)
      expect(result.warnings).to.have.length(1)
    })

    it('keeps folder and file names within 255 bytes without splitting a character', () => {
      for (const char of ['本', '😀']) {
        const result = plan({ title: char.repeat(300) })
        const names = [result.newRelPath.split('/').pop(), result.moves[0].to.split('/').pop()]
        names.forEach((name) => {
          expect(Buffer.byteLength(name)).to.be.at.most(255)
          expect(name.isWellFormed()).to.equal(true)
        })
        expect(names[1].endsWith('.m4b')).to.equal(true)
      }
    })
  })

  describe('files', () => {
    it('renames a single audio file and moves everything else unchanged', () => {
      const result = plan({}, { files: ['qs_final.M4B', 'cover.jpg', 'metadata.json', 'book.epub', 'extras/map.pdf'] })
      const newPath = `${FOLDER}/Callie Hart/Fae & Alchemy/1 - Quicksilver`
      expect(result.errors).to.deep.equal([])
      expect(result.moves).to.deep.equal([
        { from: '/new/rip/qs_final.M4B', to: `${newPath}/Quicksilver.M4B` },
        { from: '/new/rip/cover.jpg', to: `${newPath}/cover.jpg` },
        { from: '/new/rip/metadata.json', to: `${newPath}/metadata.json` },
        { from: '/new/rip/book.epub', to: `${newPath}/book.epub` },
        { from: '/new/rip/extras/map.pdf', to: `${newPath}/extras/map.pdf` }
      ])
    })

    it('keeps the names and subfolders of several audio files', () => {
      const result = plan({}, { files: ['CD1/01.mp3', 'CD1/02.mp3', 'CD2/01.mp3'] })
      expect(result.errors).to.deep.equal([])
      expect(result.moves.map((move) => move.to.replace(`${result.newPath}/`, ''))).to.deep.equal(['CD1/01.mp3', 'CD1/02.mp3', 'CD2/01.mp3'])
    })

    it('puts a loose file in a folder', () => {
      const path = `${NEW}/Loose Book.m4b`
      const result = planOrganize({ book: makeBook({ title: 'Loose Book', authors: ['Sam'], series: [] }), itemPath: path, isFile: true, filePaths: [path], folderPath: NEW })
      expect(result.errors).to.deep.equal([])
      expect(result.moves).to.deep.equal([{ from: path, to: `${NEW}/Sam/Loose Book/Loose Book.m4b` }])
    })

    it('can move a book into a subfolder of its current folder', () => {
      const result = plan({ series: [] }, { itemPath: `${FOLDER}/Callie Hart` })
      expect(result.errors).to.deep.equal([])
      expect(result.moves[0].to).to.equal(`${FOLDER}/Callie Hart/Quicksilver/Quicksilver.m4b`)
    })

    it('has no moves when the book is already organized', () => {
      const result = plan({}, { itemPath: `${FOLDER}/Callie Hart/Fae & Alchemy/1 - Quicksilver`, files: ['Quicksilver.m4b', 'cover.jpg'] })
      expect(result.isOrganized).to.equal(true)
      expect(result.moves).to.deep.equal([])
    })

    it('lists only the files that change', () => {
      const result = plan({}, { itemPath: `${FOLDER}/Callie Hart/Fae & Alchemy/1 - Quicksilver`, files: ['quicksilver.m4b', 'cover.jpg'] })
      expect(result.isOrganized).to.equal(false)
      expect(result.moves).to.have.length(1)
    })

    it('refuses files that are outside the item, and an item with no files', () => {
      expect(errorCodes(plan({}, { args: { filePaths: ['/new/other/book.m4b'] } }))).to.deep.equal([ORGANIZE_ERROR_CODE.invalidPath])
      expect(errorCodes(plan({}, { files: [] }))).to.deep.equal([ORGANIZE_ERROR_CODE.invalidPath])
    })
  })

  describe('conflicts and warnings', () => {
    it('refuses names that differ only by case', () => {
      const result = plan({}, { files: ['01.mp3', '02.mp3', 'Cover.jpg', 'cover.jpg'] })
      expect(errorCodes(result)).to.deep.equal([ORGANIZE_ERROR_CODE.destinationConflict])
      expect(result.moves).to.deep.equal([])
    })

    it('refuses a new folder with the same name as the loose file', () => {
      const path = `${NEW}/X.m4b`
      const result = planOrganize({ book: makeBook({ title: 'X.m4b', series: [] }), itemPath: path, isFile: true, filePaths: [path], folderPath: NEW, template: '{title}' })
      expect(errorCodes(result)).to.deep.equal([ORGANIZE_ERROR_CODE.destinationConflict])
    })

    it('refuses a title the scanner would read as a disc folder', () => {
      expect(errorCodes(plan({ title: 'Disc 1', series: [] }))).to.deep.equal([ORGANIZE_ERROR_CODE.notScannable])
      expect(errorCodes(plan({ title: 'Disc 1' }))).to.deep.equal([])
    })

    it('says which series and author are used', () => {
      const result = plan({
        authors: ['A', 'B'],
        series: [
          ['One', '1'],
          ['Two', '2']
        ]
      })
      expect(result.newRelPath).to.equal('A/One/1 - Quicksilver')
      expect(result.warnings).to.deep.equal(['This book is in 2 series. Using "One"', 'This book has 2 authors. Using "A"'])
    })

    it('does not warn about fields the template does not use', () => {
      const result = plan(
        {
          authors: ['A', 'B'],
          series: [
            ['One', '1'],
            ['???', '2']
          ]
        },
        { template: '{authors}/{title}' }
      )
      expect(result.warnings).to.deep.equal([])
    })

    it('reports a bad template as an error', () => {
      expect(errorCodes(plan({}, { template: '{nope}' }))).to.deep.equal([ORGANIZE_ERROR_CODE.invalidTemplate])
    })
  })

  it('renderTemplate gives the same result each time', () => {
    const fields = getOrganizeFields(makeBook())
    expect(renderTemplate(DEFAULT_TEMPLATE, fields)).to.deep.equal(renderTemplate(DEFAULT_TEMPLATE, fields))
  })
})
