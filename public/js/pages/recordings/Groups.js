/**
 * What the Library lists: recordings put together as one card (one game's parts, one series' episodes), the ones that
 * were missed or failed in their place, and the filter over them. No drawing.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 *
 * An entry: { key, kind: 'single' | 'parts' | 'series' | 'problem', items, title, at }, its items oldest first. A
 * problem's `schedule` is the booking that was missed or failed (null for an old failed recording).
 */
'use strict';

Object.assign(RecordingsPage, {
    SORTS: [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['title', 'A to Z']],
    NO_FILTER: { type: 'all', status: 'all', sport: 'all', league: 'all', team: 'all', sort: 'newest' }
});

Object.assign(RecordingsPage.prototype, {
    /** The cards: `recordings` and the bookings that were missed or failed (`problems`). */
    entries(recordings, problems = []) {
        const groups = new Map(), out = [];
        const failedBookings = new Set(problems.map(p => String(p.id)));
        for (const item of recordings) {
            if (item.status === 'failed') {
                // its booking is listed for a week, and stands for it meanwhile
                if (!failedBookings.has(String(item.scheduled_id))) out.push(this.problemEntry(item, null));
                continue;
            }
            const key = item.gameId ? `game:${item.gameId}` : `series:${String(item.title || '').trim().toLowerCase()}|${item.source_id}:${item.channel_item_id || item.channel_name}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item);
        }
        for (const p of problems) out.push(this.problemEntry(p, p));
        for (const [key, items] of groups) {
            items.sort((a, b) => (this.startOf(a) - this.startOf(b)) || (Number(a.id) - Number(b.id)));
            const newest = items[items.length - 1];
            const oneBooking = new Set(items.map(i => this.episodeOf(i))).size === 1; // one programme recorded in parts
            const kind = items.length === 1 ? 'single' : newest.gameId || oneBooking ? 'parts' : 'series';
            out.push({ key: kind === 'single' ? `recording:${newest.id}` : key, kind, items, title: newest.title, at: this.startOf(newest), schedule: null });
        }
        return out;
    },

    problemEntry(row, schedule) {
        return { key: `${schedule ? 'problem' : 'recording'}:${row.id}`, kind: 'problem', items: schedule ? [] : [row], row, schedule, title: row.title,
            at: Number(schedule ? row.program_start : row.started_at) || 0 };
    },

    startOf(item) { return Number(item.started_at) || 0; },
    episodeOf(item) { return String(item.scheduled_id ?? `r${item.id}`); },
    /** The row a card is drawn from: its newest recording, or the booking. */
    faceOf(entry) { return entry.row || entry.items[entry.items.length - 1]; },
    isRecording(entry) { return entry.items.some(i => i.status === 'recording'); },

    /** 'watched' (every part), 'progress' (some of it, or still recording) or 'new'. */
    watchStatus(entry) {
        const { items } = entry;
        if (items.length && items.every(i => i.watched)) return 'watched';
        return this.isRecording(entry) || items.some(i => i.watched || this.percentOf(i)) ? 'progress' : 'new';
    },

    /** How far this login watched one recording: 1 to 99, 100 once watched, 0 not started. */
    percentOf(item) {
        if (item.watched) return 100;
        const position = Number(item.position_sec) || 0, length = Number(item.duration_sec) || 0;
        return item.status !== 'completed' || position <= 0 || length <= 0 ? 0 : Math.min(99, Math.max(1, Math.round(position / length * 100)));
    },
    percentOfEntry(entry) {
        return entry.items.length ? Math.round(entry.items.reduce((sum, i) => sum + this.percentOf(i), 0) / entry.items.length) : 0;
    },
    isPartWatched(item) { const p = this.percentOf(item); return p > 0 && p < 100; },

    isFiltered() {
        const { sort, ...none } = RecordingsPage.NO_FILTER;
        return Object.keys(none).some(k => this.view.filter[k] !== 'all');
    },

    /** Whether an entry passes the filter, but for the rows named in `except`. */
    passes(entry, except = []) {
        const f = this.view.filter, face = this.faceOf(entry);
        const wants = (k) => f[k] !== 'all' && !except.includes(k);
        if (wants('type') && (f.type === 'sport') !== !!face.gameId) return false;
        if (wants('status') && (entry.kind === 'problem' || this.watchStatus(entry) !== f.status)) return false;
        if (wants('sport') && face.sport !== f.sport) return false;
        if (wants('league') && face.league !== f.league) return false;
        if (wants('team') && !(face.teams || []).some(t => t.name === f.team)) return false;
        return true;
    },

    /** The entries that pass the filter, in the chosen order; newest first puts one recording now first. */
    arrange(entries) {
        const newest = (a, b) => (b.at - a.at) || String(b.key).localeCompare(String(a.key), undefined, { numeric: true });
        const sorts = {
            newest: (a, b) => (this.isRecording(b) - this.isRecording(a)) || newest(a, b),
            oldest: (a, b) => -newest(a, b),
            title: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base', numeric: true }) || newest(a, b)
        };
        return entries.filter(x => this.passes(x)).sort(sorts[this.view.filter.sort] || sorts.newest);
    },

    /** The filter's rows: { id, label, options: [[value, words]] }; one with nothing to choose between is left out. */
    filterRows(entries) {
        const words = (values, name = (v) => v) => [...new Set(values.filter(Boolean))].map(v => [v, name(v)]).sort((a, b) => a[1].localeCompare(b[1]));
        const from = (except) => entries.filter(x => this.passes(x, except)).map(x => this.faceOf(x));
        const rows = [
            { id: 'type', label: 'Content type', all: 'All', options: [['sport', 'Sport'], ['tv', 'TV']] },
            { id: 'status', label: 'Watch status', all: 'All', options: [['new', 'Unwatched'], ['progress', 'In progress'], ['watched', 'Watched']] },
            { id: 'sport', label: 'Sport', all: 'All sports', options: words(from(['sport', 'league', 'team']).map(r => r.sport)) },
            { id: 'league', label: 'League', all: 'All leagues', options: words(from(['league', 'team']).map(r => r.league), v => this.leagueName(v)) },
            { id: 'team', label: 'Team', all: 'All teams', options: words(from(['team']).flatMap(r => (r.teams || []).map(t => t.name))) }
        ].filter(r => r.options.length > 1 || this.view.filter[r.id] !== 'all');
        return [...rows.map(({ all, ...r }) => ({ ...r, options: [['all', all], ...r.options] })), { id: 'sort', label: 'Sort', options: RecordingsPage.SORTS }];
    },

    /** What each part of a card is called in its panel. */
    partNames(entry) {
        const { items } = entry;
        if (entry.kind === 'series') {
            const episodes = [...new Set(items.map(i => this.episodeOf(i)))];
            return items.map((i) => {
                const mine = items.filter(x => this.episodeOf(x) === this.episodeOf(i));
                return `Episode ${episodes.indexOf(this.episodeOf(i)) + 1}${mine.length > 1 ? ` · Part ${mine.indexOf(i) + 1}` : ''}`;
            });
        }
        const all = (names) => new Set(names).size === items.length;
        if (all(items.map(i => UI.date(i.started_at)))) return items.map((_, i) => `Day ${i + 1}`);
        if (items.every(i => i.channel_name) && all(items.map(i => i.channel_name))) return items.map(i => i.channel_name);
        return items.map((_, i) => `Part ${i + 1}`);
    }
});
