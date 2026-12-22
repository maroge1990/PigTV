const { webFiles, webSource } = require('./webSource');

// #64: the Settings page is pages/Settings.js (tabs, address, which panel loads what) plus one file per section in
// pages/settings/, each adding its methods to SettingsPage.prototype (helpers/webSource.js lists them, in load order).
const FILES = webFiles('js/pages/Settings.js').map(f => f.replace(/^js\//, ''));

/** Every Settings file's source, in load order, as one script (for vm.runInContext, or to match against). */
const settingsSource = () => webSource('js/pages/Settings.js');

module.exports = { SETTINGS_FILES: FILES, settingsSource };
