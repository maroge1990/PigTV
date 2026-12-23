/**
 * Guide Page Controller
 */

class GuidePage {
    constructor(app) {
        this.app = app;
    }

    async init() {
        // EPG guide will lazy load when shown
    }

    async show() {
        this.app.epgGuide.setNowIndicatorActive(true);
        // The guide reads its own channels from /api/library/guide (0121); the
        // channel list is only needed when a channel is played from it.
        // Only load EPG data if not already loaded
        if (!this.app.epgGuide.loaded) {
            await this.app.epgGuide.loadEpg();
        } else {
            // The cached guide at once (updates time position), then the version check (F7): what
            // changed meanwhile (a provider disabled, a channel hidden) shows now, not in 5 minutes.
            if (this.app.epgGuide.dropDay?.()) await this.app.epgGuide.goTo(null);
            else this.app.epgGuide.render({ keepRows: true });
            this.app.epgGuide.refreshTick({ arriving: true });
            // #62: what is scheduled may have changed on the Recordings page since the guide was drawn.
            this.app.epgGuide.loadSchedules?.().then((ok) => { if (ok) this.app.epgGuide.syncRecordingMarks(); });
        }
    }

    hide() {
        this.app.epgGuide.setNowIndicatorActive(false);
    }
}

window.GuidePage = GuidePage;
