/**
 * The bookings by day, a booking's pop-up, and the clash choice.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    /** Games asked for that no channel lists yet: a rule each, shown among the bookings at the game's time. */
    waitingGames() {
        return this.failed.rules ? [] : this.visible(this.data.rules, 'rule').filter(r => r.kind === 'game' && r.waiting === true);
    },

    drawComingUp() {
        const el = this.lists.scheduled;
        if (!el) return;
        if (this.failed.scheduled) {
            this.count('scheduled', null);
            UI.setState(el, 'error', { title: 'What is coming up could not be loaded.', detail: 'Scheduled recordings still record.' },
                { run: () => this.loadScheduled() });
            return;
        }
        if (this.data.upcoming === null) { this.count('scheduled', null); el.innerHTML = this.skeleton('rows'); return; }
        const bookings = this.visible(this.data.upcoming, 'schedule');
        const rows = [...bookings.map(b => ({ at: Number(b.program_start) || 0, html: this.bookingHtml(b) })),
            ...this.waitingGames().map(r => ({ at: Number(r.gameStart) || 0, html: this.waitingHtml(r) }))].sort((a, b) => a.at - b.at);
        this.count('scheduled', rows.length);
        if (!rows.length) { UI.setState(el, 'empty', 'Nothing scheduled', null, { className: 'rec-empty' }); return; }
        const days = new Map(); // one that started before today is on now: under Today
        for (const row of rows) {
            const day = UI.dayHeading(Math.max(row.at, Date.now()));
            if (!days.has(day)) days.set(day, []);
            days.get(day).push(row.html);
        }
        el.innerHTML = '<div class="rec-columns is-bookings" aria-hidden="true"><span>Start</span><span></span><span>Programme</span><span>Channel</span><span>Scheduled by</span></div>'
            + [...days].map(([day, html]) => `<h3 class="rec-day">${UI.escape(day)}</h3><ul class="rec-rows">${html.join('')}</ul>`).join('');
    },

    isBeaten(item) { return Array.isArray(item.beatenBy) && item.beatenBy.length > 0; },
    ruleOf(item) { return item.rule_id ? (this.data.rules || []).find(r => String(r.id) === String(item.rule_id)) || null : null; },

    /** What booked it: [the kind, which one]. */
    bookedBy(item) {
        if (!item.rule_id) return ['One-off'];
        const rule = this.ruleOf(item);
        if (!rule) return ['From a rule'];
        if (rule.kind === 'series') return ['Series', rule.newOnly ? 'New episodes' : 'Every episode'];
        return rule.kind === 'game' ? ['One-off'] : [rule.kind === 'team' ? 'Team' : 'Sport', rule.match];
    },

    /** Two badges, or the picture. */
    rowArt(look) {
        if (look.teams) return look.teams.map(t => SportView.badge(t.name, t.logo, 32, look.league)).join('');
        return look.image ? `<img src="${UI.escape(look.image)}" alt="" loading="lazy" data-hide-broken>` : '';
    },

    bookingTitles(ids) {
        return ids.map(id => { const x = (this.data.upcoming || []).find(b => b.id === id); return x ? `${x.title} (${x.channel_name || 'unknown channel'})` : 'another recording'; }).join(', ');
    },

    /**
     * #12: a clash is shown on each booking involved, never silent (D-28). D-42: the one scheduled first records
     * (`beatenBy` names who wins); the other waits until someone chooses it instead or cancels the winner.
     */
    clashText(item) {
        const clashes = Array.isArray(item.conflictsWith) && item.conflictsWith.length;
        const titles = (ids) => this.bookingTitles(ids);
        if (item.status === 'waiting' && item.error) return `Waiting: ${item.error}`;
        if (item.status === 'waiting') return 'Waiting for a provider someone is watching';
        if (!clashes) return '';
        return this.isBeaten(item) ? `Will not record: clashes with ${titles(item.beatenBy)}` : `Clashes with ${titles(item.conflictsWith)}: this one records`;
    },

    bookingHtml(item) {
        const e = UI.escape, look = this.look(item), [by, which] = this.bookedBy(item), recording = item.status === 'recording';
        const clash = this.clashText(item);
        const start = recording ? '<span class="rec-now"><span class="rec-dot" aria-hidden="true"></span>Recording</span>'
            : item.status === 'cancelling' ? this.statusLabel('cancelling') : e(UI.clock(item.program_start)); // #347: its cancel is under way
        return `<li><button type="button" class="rec-row is-booking" data-action="booking" data-id="${e(item.id)}" aria-haspopup="dialog">
            <span class="rec-start pig-amount">${start}</span><span class="rec-art">${this.rowArt(look)}</span>
            <span class="rec-what"><span class="rec-title">${this.starredTitle(item, look)}</span>${item.league ? `<span class="rec-sub">${e(this.leagueName(item.league))}</span>` : ''}</span>
            <span class="rec-where">${e(item.channel_name || '')}</span>
            <span class="rec-by"><span>${e(by)}</span>${which ? `<span class="rec-sub">${e(which)}</span>` : ''}</span>
            ${clash ? `<span class="rec-clash${this.isBeaten(item) || item.status === 'waiting' ? ' is-warn' : ''}" data-clash>${e(clash)}</span>` : ''}
        </button></li>`;
    },

    /** The title, with a ★ after a followed side's name when the title is the two names. */
    starredTitle(item, look) {
        const e = UI.escape, star = '<span class="star" aria-hidden="true"> ★</span>';
        if (!look.teams || !look.followed.length) return e(item.title);
        return look.teams.map((t, i) => `${e(t.name)}${look.followed.includes(i) ? star : ''}`).join(' v ');
    },

    waitingHtml(rule) {
        const e = UI.escape;
        return `<li><button type="button" class="rec-row is-booking" data-action="waiting-game" data-id="${e(rule.id)}" aria-haspopup="dialog">
            <span class="rec-start pig-amount">${e(UI.clock(rule.gameStart))}</span><span class="rec-art"></span>
            <span class="rec-what"><span class="rec-title">${e(rule.match)}</span>${rule.sport ? `<span class="rec-sub">${e(rule.sport)}</span>` : ''}</span>
            <span class="rec-where">Waiting for a channel</span><span class="rec-by"><span>One-off</span></span>
        </button></li>`;
    },

    // ---- a booking's press -----------------------------------------------------

    openBooking(id) {
        const item = (this.data.upcoming || []).find(x => String(x.id) === String(id));
        if (!item || item.status === 'cancelling') return;
        const winners = this.winnerIds(item), when = item.status === 'recording' ? 'Recording now' : UI.dateTime(item.program_start);
        const rule = this.ruleOf(item), byRule = item.rule_id && !(rule && rule.kind === 'game');
        const word = item.status === 'recording' ? 'Stop recording' : !byRule ? 'Cancel recording'
            : !rule ? 'Skip this recording' : rule.kind === 'series' ? 'Skip this episode' : 'Skip this game';
        const instead = this.isBeaten(item) && item.status !== 'recording';
        // one recording now is never stopped, and one that has finished (it still holds this one back) is not lost
        const atRisk = winners.filter(w => ['scheduled', 'waiting'].includes((this.data.upcoming || []).find(x => x.id === w)?.status));
        this.popUp({ ...this.popUpHead(item, [[item.channel_name, when].filter(Boolean).join(' · '), this.clashText(item),
            instead && `${atRisk.length ? `If you record this one instead, you may lose ${this.bookingTitles(atRisk)}. ` : ''}Other recordings at the same time may start late or be missed.`]), rows: [
            { label: word, danger: item.status === 'recording', run: () => this.cancelScheduled(id, { skip: !!byRule, shown: item }) },
            instead && { label: 'Record this one instead', run: () => this.chooseScheduled(id, winners) }
        ] });
    },

    openWaitingGame(id) {
        const rule = (this.data.rules || []).find(r => String(r.id) === String(id));
        if (!rule) return;
        this.popUp({ title: rule.match, meta: `Waiting for a channel · ${UI.dateTime(rule.gameStart)}`, background: GameCard.background({ sport: rule.sport }),
            rows: [{ label: 'Cancel recording', run: () => this.deleteRule(id, 'Recording cancelled') }] });
    },

    // #12 (D-42): this schedule wins its clashes; the one it beats waits instead. #417 (C-M "Checked choice"): only over
    // the winners the pop-up shows; if they have changed (409 `clashChanged`) nothing is chosen and the page shows the
    // clash as it is now, to be chosen again. Codex R2: `shownWinners` is the copy the pop-up was opened with, never the
    // live list, which a refresh may have replaced since.
    winnerIds(item) {
        return item && Array.isArray(item.beatenBy) ? item.beatenBy.filter(Number.isInteger) : [];
    },

    async chooseScheduled(id, shownWinners) {
        const item = (this.data.upcoming || []).find(x => String(x.id) === String(id));
        try {
            await API.recordings.chooseScheduled(Number(id), shownWinners);
            await this.refresh();
        } catch (err) {
            if (err && (err.code === 'clashChanged' || err.status === 410)) {
                await this.refresh();
                UI.toast(err.code === 'clashChanged' ? 'That clash has changed. Look at it again, then choose.'
                    : `${item && item.title ? `${item.title} is` : 'It is'} no longer waiting to record.`);
                return;
            }
            UI.toast(UI.errorText(err, 'Could not record this one instead.'), { kind: 'error' });
        }
    }
});
