/**
 * Theme
 *
 * Three states: 'system', 'light', 'dark'. 'system' is the default and follows
 * prefers-color-scheme, which is what an OS-level appearance switch drives —
 * and what an iOS client would inherit for free later.
 *
 * The resolved theme is written to <html data-theme>, so CSS never needs to
 * know whether it came from a preference or a choice.
 */
const Theme = {
    KEY: 'pigtv_theme',

    get choice() {
        const v = localStorage.getItem(this.KEY);
        return (v === 'light' || v === 'dark') ? v : 'system';
    },

    systemPrefers() {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
            ? 'light' : 'dark';
    },

    resolved() {
        const c = this.choice;
        return c === 'system' ? this.systemPrefers() : c;
    },

    apply() {
        document.documentElement.setAttribute('data-theme', this.resolved());
        for (const img of document.querySelectorAll('img[data-page-logo]')) {
            const src = this.pageLogo(img.getAttribute('data-page-logo'));
            if (img.getAttribute('src') !== src) img.setAttribute('src', src);
        }
    },

    /**
     * #673: the server's team logos are drawn for a dark page; on a light one their white parts are lost. A badge on the page's
     * own background (never on a card, a pop-up or the player: those are dark in both themes) carries its plain path in
     * `data-page-logo` and shows this: the version drawn for a light page, or the plain one.
     */
    pageLogo(path) {
        return document.documentElement.getAttribute('data-theme') === 'light' ? `${path}?on=light` : path;
    },

    /** The light version could not be had: the plain logo, before the page's own handler makes it letters. */
    plainLogo(event) {
        const img = event.target, plain = img?.getAttribute?.('data-page-logo');
        if (!plain || img.getAttribute('src') === plain) return;
        event.stopImmediatePropagation();
        img.setAttribute('src', plain);
    },

    set(choice) {
        if (choice === 'system') {
            localStorage.removeItem(this.KEY);
        } else {
            localStorage.setItem(this.KEY, choice);
        }
        this.apply();
    },

    watchSystem() {
        if (!window.matchMedia) return;
        const mq = window.matchMedia('(prefers-color-scheme: light)');
        const onChange = () => { if (this.choice === 'system') this.apply(); };
        if (mq.addEventListener) mq.addEventListener('change', onChange);
        else if (mq.addListener) mq.addListener(onChange);
    }
};

// Run immediately: waiting for DOMContentLoaded would flash the wrong theme.
Theme.apply();
document.addEventListener('error', (e) => Theme.plainLogo(e), true);

window.Theme = Theme;
