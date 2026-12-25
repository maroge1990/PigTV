/**
 * What records by itself: every game of a team or competition, and the series.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    /** Only rules that record: not one switched off, nor one game's (that is a booking, under Scheduled). */
    recurring() { return this.visible(this.data.rules, 'rule').filter(r => r.enabled && r.kind !== 'game' && r.dormant !== true); },

    drawRules() {
        const el = this.lists.recurring;
        if (!el) return;
        if (this.unavailable('rules')) {
            this.count('recurring', null);
            UI.setState(el, 'error', { title: 'The recurring recordings could not be loaded.', detail: 'They still record.' }, { run: () => this.loadRules() });
            return;
        }
        if (this.data.rules === null) { this.count('recurring', null); el.innerHTML = this.skeleton('rows'); return; }
        const rules = this.recurring();
        this.count('recurring', rules.length);
        if (!rules.length) { UI.setState(el, 'empty', 'No recurring recordings', null, { className: 'rec-empty' }); return; }
        const byName = (a, b) => String(a.match).localeCompare(String(b.match));
        const group = (name, list) => list.length ? `<h3 class="rec-day">${name}</h3><ul class="rec-rows">${list.sort(byName).map(r => this.ruleHtml(r)).join('')}</ul>` : '';
        el.innerHTML = '<div class="rec-columns is-rules" aria-hidden="true"><span></span><span>Recording rule</span><span>Coverage</span><span>Next recording</span></div>'
            + group('Sports teams', rules.filter(r => r.kind !== 'series')) + group('TV series', rules.filter(r => r.kind === 'series'));
    },

    coverage(rule) {
        if (rule.kind === 'series') return rule.newOnly ? 'New episodes' : 'Every episode';
        if (rule.kind !== 'team' || !rule.sport) return 'Every game';
        const sport = /^(Australian|American) /.test(rule.sport) ? rule.sport : rule.sport.toLowerCase();
        return `Your ${sport} competitions`;
    },

    /** The rule's next booking, still to come or recording now. */
    nextOf(rule) {
        return this.visible(this.data.upcoming, 'schedule').filter(b => String(b.rule_id) === String(rule.id) && b.status !== 'cancelling')
            .sort((a, b) => a.program_start - b.program_start)[0] || null;
    },

    ruleHtml(rule) {
        const e = UI.escape, next = this.nextOf(rule), series = rule.kind === 'series';
        const team = !series && (this.data.upcoming || []).flatMap(b => b.teams || []).find(t => t.name === rule.match);
        const art = !series ? SportView.pageBadge(rule.match, team && team.logo, 40)
            : next && (next.image || next.channel_logo) ? `<img src="${e(next.image || next.channel_logo)}" alt="" loading="lazy" data-hide-broken>` : '';
        const words = !next ? [series ? 'No new episodes' : 'No upcoming games']
            : [series ? '' : next.title, next.status === 'recording' ? 'Recording now' : UI.dayTime(next.program_start)].filter(Boolean);
        return `<li><button type="button" class="rec-row is-rule" data-action="rule" data-id="${e(rule.id)}" aria-haspopup="dialog">
            <span class="rec-art">${art}</span>
            <span class="rec-what"><span class="rec-title">${e(rule.match)}</span><span class="rec-sub">${e((series ? rule.channelName : rule.sport) || '')}</span></span>
            <span class="rec-where">${e(this.coverage(rule))}</span>
            <span class="rec-by"><span>${e(words[0])}</span>${words[1] ? `<span class="rec-sub pig-amount">${e(words[1])}</span>` : ''}</span>
        </button></li>`;
    },

    openRule(id) {
        const rule = (this.data.rules || []).find(r => String(r.id) === String(id));
        if (!rule) return;
        const series = rule.kind === 'series';
        this.popUp({ title: rule.match, meta: [series ? rule.channelName : rule.sport, series ? '' : this.coverage(rule)].filter(Boolean).join(' · '),
            background: GameCard.background({ sport: rule.sport }), rows: [
                series && { label: 'New episodes only', on: rule.newOnly === true, run: () => this.setNewOnly(id, rule.newOnly !== true) },
                { label: series ? 'Stop recording this series' : `Stop recording ${rule.match} games`,
                    run: () => this.deleteRule(id, `Stopped recording ${series ? rule.match : `${rule.match} games`}`) }
            ] });
    },

    // #62: a series records only new episodes (as the Apple Record page's "Every new episode") or repeats too.
    async setNewOnly(id, newOnly) {
        try {
            await API.recordings.updateRule(id, { newOnly });
            await this.refresh();
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not change it.'), { kind: 'error' });
        }
    }
});
