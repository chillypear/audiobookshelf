const Database = require('../../Database')
const { DEFAULT_TEMPLATE } = require('../../utils/organizePath')

const SETTINGS_ID = 'organize-settings'

/**
 * Stored in a row of its own in the settings table, which the official server ignores. The server settings don't have
 * it, because the official server drops unknown keys from them, and apps read them.
 */
module.exports = {
  /**
   * @returns {Promise<string>}
   */
  async getTemplate() {
    const row = await Database.models.setting.findByPk(SETTINGS_ID)
    return row?.value?.template || DEFAULT_TEMPLATE
  },

  /**
   * @param {string} template must be valid
   */
  async setTemplate(template) {
    await Database.models.setting.updateSettingObj({ id: SETTINGS_ID, template })
  }
}
