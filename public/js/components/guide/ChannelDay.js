/**
 * One channel: its programmes from now (a click on its logo), and its menu (⋯ or a right-click on the logo).
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(EpgGuide.prototype, {
    isFavourite(channel) { return this.favorites.has(this.favKey(channel)); },

    favouriteText(channel) { return this.isFavourite(channel) ? 'Remove from favourites' : 'Add to favourites'; },

    async switchFavourite(channel) {
        if (!await this.toggleFavorite(channel.sourceId, channel.id)) UI.toast('Could not change the favourite. Try again.', { kind: 'error' });
    },

    showChannelMenu(channel, tile) {
        if (!channel || !tile) return;
        UI.menu.open(tile, [
            { label: 'Watch', run: () => this.playChannel(channel.name, channel.id, channel.sourceId, channel.stableId) },
            { label: 'Programmes', run: () => this.showChannelDay(channel) },
            { label: this.favouriteText(channel), run: () => this.switchFavourite(channel) }
        ], { label: channel.name });
    },

    /** The channel's programmes in the hours loaded, from what is on now. On now = watch; a later one = its pop-up. */
    showChannelDay(channel) {
        if (!channel) return;
        const origin = this.focusIdentity();
        let next = false; // something else opens in this pop-up's place
        const now = Date.now(), list = (channel.programmes || []).filter(p => p.stopMs > now);
        const watch = () => { next = true; return this.playChannel(channel.name, channel.id, channel.sourceId, channel.stableId); };
        const spec = () => {
            let day = UI.date(now);
            const rows = [{ label: 'Favourite', on: this.isFavourite(channel), stay: true, run: async () => { await this.switchFavourite(channel); if (popUp.el.open) popUp.update(spec()); } }];
            for (const p of list) {
                const on = p.startMs <= now, date = UI.date(p.startMs), schedule = this.scheduleOf(p, channel);
                if (!on && date !== day) rows.push({ heading: date });
                if (!on) day = date;
                rows.push({ label: p.title || 'Unknown', value: on ? 'Now' : UI.clock(p.startMs), fresh: on, mark: schedule && (schedule.status === 'recording' ? 'recording' : 'set'), run: () => {
                    const t = Date.now();
                    if (p.startMs <= t && p.stopMs > t) { watch(); return; }
                    next = true;
                    this.restoreFocus(origin); // the programme's pop-up gives the focus back to where this one was opened
                    this.showProgramDetails(this.programmeData(channel, p));
                } });
            }
            return { title: channel.name, meta: list.length ? '' : 'No guide', rows, main: { label: 'Watch', run: watch } };
        };
        const popUp = PopUp.open({ ...spec(), onClose: () => { if (!next) this.restoreFocus(origin); } });
    }
});
