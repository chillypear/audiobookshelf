const Database = require('../../Database')
const { DEFAULT_TEMPLATE } = require('../../utils/organizePath')

const SETTINGS_ID = 'organize-settings'

/**
 * @typedef OrganizeSettingsObject
 * @property {string} template
 * @property {boolean} organizeAfterMatch whether the web client organizes a book when a match is chosen for it
 * @property {Record<string, string>} destinations library folder id by library id
 */

/**
 * Stored in a row of its own in the settings table, which the official server ignores. The server settings don't have
 * it, because the official server drops unknown keys from them, and apps read them.
 */
module.exports = {
  /**
   * @returns {Promise<OrganizeSettingsObject>}
   */
  async get() {
    const { template, organizeAfterMatch, destinations } = (await Database.models.setting.findByPk(SETTINGS_ID))?.value || {}
    return { template: template || DEFAULT_TEMPLATE, organizeAfterMatch: !!organizeAfterMatch, destinations: destinations || {} }
  },

  /**
   * @param {Partial<OrganizeSettingsObject>} changes must be valid. Destinations are added to the stored ones
   * @returns {Promise<OrganizeSettingsObject>}
   */
  async update(changes) {
    const settings = await this.get()
    const updated = { ...settings, ...changes, destinations: { ...settings.destinations, ...changes.destinations } }
    await Database.models.setting.updateSettingObj({ id: SETTINGS_ID, ...updated })
    return updated
  },

  /**
   * @returns {Promise<string>}
   */
  async getTemplate() {
    return (await this.get()).template
  },

  /**
   * The folder that books of a library are organized into.
   *
   * @param {OrganizeSettingsObject} settings
   * @param {import('../../models/LibraryFolder')[]} libraryFolders all folders of the library
   * @returns {import('../../models/LibraryFolder') | null} null when there are several and none was chosen
   */
  findDestination(settings, libraryFolders) {
    if (libraryFolders.length === 1) return libraryFolders[0]
    return libraryFolders.find((folder) => folder.id === settings.destinations[folder.libraryId]) || null
  }
}
