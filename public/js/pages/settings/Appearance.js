/**
 * Settings › Appearance: the theme, kept per device.
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `appearance`; `page` is that page (#64).
 */
class AppearanceSettings {
    constructor(page) {
        this.page = page;
    }

    // ---- UI tab --------------------------------------------------------

    initUiSettings() {
        // Theme applies immediately and is stored per device rather than on the
        // server: which appearance suits a phone at night is not the same
        // answer as a desktop in daylight.
        const themeSelect = document.getElementById('setting-theme');
        if (themeSelect) {
            themeSelect.addEventListener('change', () => { window.Theme?.set(themeSelect.value); this.page.menu?.appearance(); });
        }
    }

    loadUiSettings() {
        const themeSelect = document.getElementById('setting-theme');
        if (themeSelect && window.Theme) themeSelect.value = window.Theme.choice;
    }
}
