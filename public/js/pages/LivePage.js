/**
 * The player's page: it fills the window (css: body.is-player), over whichever page it was opened from. There is no Live TV
 * page: channels are chosen in the TV Guide, in Search, or from Channels in the player.
 */

class LivePage {
    constructor(app) {
        this.app = app;
        this.handleKeydown = this.handleKeydown.bind(this);
    }

    handleKeydown(e) {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.defaultPrevented) return;
        const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
        if (!step) return;
        const { player } = this.app;
        if (player && (player._list || player._prompt)) return; // the open list's, or a question is waiting
        if (player && !player.settings.arrowKeysChangeChannel) return; // they are the volume (Settings › Player)
        e.preventDefault();
        this.app.channelList.step(step);
    }

    async show() {
        document.addEventListener('keydown', this.handleKeydown);
        const { player, channelList, epgGuide } = this.app;
        player.setAway(false);
        player.updateTabTitle();
        channelList.setEpgRefreshActive(true);

        // Only load if the channels aren't here already
        if (channelList.channels.length === 0) {
            await channelList.loadSources();
            await channelList.loadChannels();
        }
        // What is on (F7: loaded here, not at start-up), then the version check. The picture does not wait for it.
        this.loadGuide(epgGuide);
    }

    async loadGuide(guide) {
        try {
            const first = !guide.loaded;
            await guide.ensureLoaded();
            if (!first) await guide.refreshTick({ arriving: true });
            this.app.channelList.updateVisibleEpgInfo();
            if (this.app.player.currentChannel) await this.app.player.fetchEpgData(this.app.player.currentChannel);
        } catch (err) {
            console.warn('EPG load failed:', err);
        }
    }

    /** Leaving stops the channel, unless it floats in picture in picture (or was asked to keep playing where a browser has none). */
    hide() {
        document.removeEventListener('keydown', this.handleKeydown);
        const { player, channelList } = this.app;
        channelList.setEpgRefreshActive(false);
        player.closeList();
        if (document.fullscreenElement || document.webkitFullscreenElement) player.toggleFullscreen();
        if (player.floating() || player._keepPlaying) {
            player.abandonPrompt();
            player.setAway(true);
            return;
        }
        player.userStop();
    }
}

window.LivePage = LivePage;
