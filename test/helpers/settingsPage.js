const { webFiles, webSource } = require('./webSource');

// #64: the Settings page is pages/Settings.js (tabs, address, the save model, which panel loads what) plus a class per
// panel in pages/settings/, which the page makes (helpers/webSource.js lists the files, in load order).
const FILES = webFiles('js/pages/Settings.js').map(f => f.replace(/^js\//, ''));

/** Every Settings file's source, in load order, as one script (for vm.runInContext, or to match against). */
const settingsSource = () => webSource('js/pages/Settings.js');

/** A Settings page with its panels, in a context that has run settingsSource(); its init() has not run. */
function newSettingsPage(context) {
    const page = Object.create((context.SettingsPage || context.window.SettingsPage).prototype);
    page.makePanels();
    return page;
}

module.exports = { SETTINGS_FILES: FILES, settingsSource, newSettingsPage };
