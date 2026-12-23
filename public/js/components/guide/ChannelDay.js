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
            { label: 'Watch', run: () => this.playChannel(channel.name, channel.id, channel.sourceId) },
            { label: 'Programmes', run: () => this.showChannelDay(channel) },
            { label: this.favouriteText(channel), run: () => this.switchFavourite(channel) }
        ], { label: channel.name });
    },

    /** The channel's programmes in the hours loaded, from what is on now. On now = watch; a later one = its window. */
    showChannelDay(channel) {
        if (!channel) return;
        const origin = this.focusIdentity(), opener = document.activeElement;
        let next = null; // what opens in this window's place
        const dialog = UI.dialog.create({ title: channel.name, className: 'channel-day', onClose: () => { if (!next) this.restoreFocus(origin); } });
        const now = Date.now(), list = (channel.programmes || []).filter(p => p.stopMs > now);
        let day = '';
        dialog.body.innerHTML = list.length ? `<ul class="channel-day-list">${list.map((p, i) => {
            const on = p.startMs <= now, date = UI.date(p.startMs), schedule = this.scheduleOf(p, channel);
            const head = date !== day && !on && day ? `<li class="channel-day-date">${UI.escape(date)}</li>` : '';
            day = date;
            return `${head}<li><button type="button" class="channel-day-row${on ? ' is-on' : ''}" data-index="${i}">
              <span class="channel-day-time pig-amount">${on ? 'Now' : UI.clock(p.startMs)}</span>
              <span class="channel-day-title">${EpgGuide.recordingMarkHtml(schedule)}${UI.escape(p.title || 'Unknown')}</span></button></li>`;
        }).join('')}</ul>` : UI.stateBlock('empty', 'No guide for this channel.');
        dialog.footer.innerHTML = '<button type="button" class="btn btn-primary" id="channel-day-watch">Watch</button><button type="button" class="btn btn-secondary" id="channel-day-favourite"></button>';
        const watch = () => { next = true; dialog.close(); return this.playChannel(channel.name, channel.id, channel.sourceId); };
        const favourite = dialog.footer.querySelector('#channel-day-favourite');
        favourite.textContent = this.favouriteText(channel);
        favourite.addEventListener('click', async () => { await this.switchFavourite(channel); favourite.textContent = this.favouriteText(channel); });
        dialog.footer.querySelector('#channel-day-watch').addEventListener('click', watch);
        dialog.body.addEventListener('click', (e) => {
            const row = e.target.closest?.('[data-index]');
            const p = row && list[Number(row.dataset.index)];
            if (!p) return;
            const t = Date.now();
            if (p.startMs <= t && p.stopMs > t) { watch(); return; }
            next = true;
            dialog.close();
            this.restoreFocus(origin); // the programme's window gives the focus back to where this one was opened
            this.showProgramDetails(this.programmeData(channel, p));
        });
        dialog.open(opener);
    }
});
