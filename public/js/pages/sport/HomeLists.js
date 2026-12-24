/**
 * What Sport's home lists and what its cards say: Live now, Coming up, and the layout of the three columns.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 *
 * A row of Coming up is { g, sessions }: a game, or an event known by its next session with all its sessions (a race
 * weekend is one card). A card never has a score, or a word that gives one away, unless `ctx.hide` is false.
 */
Object.assign(SportView, (() => {
    const { e, showsLive, isOnAir, isNextRound, terminal, twoSided, followedSides, family, scores, splitScore, sportOf, label, logo, capitalized,
        lowClock, sameDay, weekday, event, action, givesAway } = SportView;
    const DAY = 24 * 3600000;

    /** The places of the sports in the account's order. */
    function sportRank(front) {
        const order = [];
        for (const s of [...(front.sportOrder || []), ...(front.sports || []).map(x => x.sport || x.league)]) if (s && !order.includes(s)) order.push(s);
        return (g) => { const i = order.indexOf(g.sport || sportOf(g.league, null, front)); return i < 0 ? order.length : i; };
    }
    const listed = (g) => g && g.inRow !== false;
    /** Between a Test's days: ESPN keeps it "in" play overnight. */
    const atStumps = (g) => g.status === 'break' && g.breakLabel === 'Stumps';

    /** What is on now: followed first (unless `order` is 'start'), a game you can watch before one you can't, then the account's sports in order. */
    function liveNow(front, now, order = 'following') {
        const rank = sportRank(front), can = (g) => (action(g, now) === 'watch' ? 0 : 1);
        const first = order === 'start' ? () => 0 : (a, b) => (b.followed === true) - (a.followed === true) || atStumps(a) - atStumps(b) || can(a) - can(b) || rank(a) - rank(b);
        return (front.games || []).filter(g => listed(g) && showsLive(g)).sort((a, b) => first(a, b) || a.start - b.start);
    }

    /** Every session of the event `g` is one of, in order; [g] for a game of two sides. */
    function sessionsOf(g, games) {
        if (twoSided(g) || !g.session) return [g];
        const same = games.filter(x => x && !twoSided(x) && x.session && x.league === g.league && x.title === g.title);
        return (same.some(x => x.id === g.id) ? same : [...same, g]).sort((a, b) => a.start - b.start);
    }
    /** Games as rows, an event once, at its first session still to come. */
    function rowsOf(games, all = games) {
        const rows = [], seen = new Set();
        for (const g of [...games].sort((a, b) => a.start - b.start)) {
            if (seen.has(g.id)) continue;
            const sessions = sessionsOf(g, all);
            sessions.forEach(s => seen.add(s.id));
            rows.push({ g, sessions });
        }
        return rows;
    }
    /** What has not started: followed first, then the rest; a league's next round, days away, after both. Each by its start. */
    function comingUp(front) {
        const rows = rowsOf((front.games || []).filter(g => listed(g) && g.status === 'scheduled' && !isOnAir(g)), front.games || []);
        const part = ({ g, sessions }) => (isNextRound(g) ? 2 : 0) + (sessions.some(s => s.followed === true) ? 0 : 1);
        return rows.sort((a, b) => part(a) - part(b) || a.g.start - b.g.start);
    }

    /** "67'", "Q3 · 4:12", "Half-time", "Day 2": where a live game is; "Live" when nothing says. With scores hidden, nothing past regular time is named. */
    function liveWord(g, hide) {
        if (isOnAir(g)) return `Starts ${lowClock(g.start)}`;
        if (g.status === 'break') return g.breakLabel || 'Break';
        if (g.status === 'suspended') return 'Suspended';
        if (g.freshness !== 'fresh' || givesAway(g, hide)) return 'Live';
        const p = g.progress || {}, n = Number(p.period) || 0, f = family(g);
        if (f === 'cricket') return p.day ? String(p.day) : 'Live';
        if (f === 'motorsport') return 'Live';
        if (f === 'football') return n >= 5 ? 'Penalties' : p.clock ? String(p.clock) : { 1: 'First half', 2: 'Second half', 3: 'Extra time', 4: 'Extra time' }[n] || 'Live';
        const part = n <= 0 ? '' : f === 'baseball' ? `${p.half ? capitalized(p.half) : 'Inning'} ${n}`
            : f === 'basketball' || f === 'americanFootball' ? (n <= 4 ? `Q${n}` : n === 5 ? 'Overtime' : `Overtime ${n - 4}`)
                : f === 'australianFootball' ? (n <= 4 ? `Q${n}` : 'Extra time') : '';
        return [part, p.clock ? String(p.clock) : ''].filter(Boolean).join(' · ') || 'Live';
    }

    /** One side's score: { main, detail }: cricket's innings now with its overs small beside it, AFL's points with its goals and behinds. */
    function sideScore(score) {
        const text = score == null || score === 'null' ? '' : String(score).trim();
        if (!text) return { main: '–', detail: '' };
        const { main, detail } = splitScore(text.split('&').pop().trim());
        return { main, detail: detail ? detail.split(',')[0].trim() : '' };
    }

    /** "Thu 7 Jan": without the year, which the order of a list says. */
    const dayWords = (ms) => UI.date(ms).replace(/ \d{4}$/, '');

    /** When it starts, as a card says it: { lead: 'Sun', text: '2:30 am' }; today the time alone; further away, or a time not known yet, the date. */
    function startWords(g, now) {
        const far = isNextRound(g) || g.start - now > 6 * DAY || g.start < now - DAY;
        if (g.timeValid === false) return { lead: '', text: dayWords(g.start) };
        return { lead: far ? dayWords(g.start) : sameDay(g.start, now) ? '' : weekday(g.start), text: lowClock(g.start) };
    }

    /** The followed people a card of an event is for: a driver's race, a player's tournament. */
    function peopleIn(g, front) {
        if (g.followed !== true || twoSided(g)) return [];
        return (front.follows || []).filter(f => f.league === g.league).map(f => f.name);
    }
    /** What is said under an event's title: its session, and who you follow in it. */
    function eventSub(g, front) {
        const people = peopleIn(g, front);
        return { sub: [g.session, people.length > 2 ? `${people.length} you follow` : people.join(' and ')].filter(Boolean).join(' · '), subStar: people.length > 0 };
    }

    /** 'recording' while it records, 'set' when it will (booked, or waiting for the guide to list it), else null. */
    function markOf(games) {
        if (games.some(g => g.recording && g.recording.status === 'recording')) return 'recording';
        return games.some(g => (g.recording && g.recording.scheduleId != null) || (g.recordWhenListed && g.recordWhenListed.ruleId != null)) ? 'set' : null;
    }
    const MARK_WORDS = { recording: 'recording', set: 'set to record' };

    /** What a card of a game shows, for the card and its pop-up's heading. */
    function lookOf(g, front, labels) {
        const two = twoSided(g), names = (front.follows || []).map(f => f.name);
        return { teams: two ? g.competitors.map(c => ({ ...c, name: c.shortName || c.name })) : null, followed: two && g.followed === true ? followedSides(g, names) : [],
            league: g.league, sport: g.sport || sportOf(g.league, null, front), title: g.title, from: label(g.league, labels), image: two ? null : logo(g.competitionLogo) };
    }

    /** A game's card. `live`: with its scores (when they may be shown) and where it is; else when it starts. */
    function homeCard({ g, sessions = [g] }, ctx, { live = false } = {}) {
        const { front, now, labels } = ctx, hide = ctx.hide || front.scores === 'unavailable', look = lookOf(g, front, labels);
        const sc = live && look.teams ? scores(g, front, hide) : null;
        const mark = markOf(sessions), word = live ? { lead: '', text: liveWord(g, hide) } : startWords(g, now);
        const { sub, subStar } = look.teams ? { sub: '', subStar: false } : eventSub(g, front);
        const sides = sc ? sc.map(sideScore) : null;
        const named = look.teams ? look.teams.map((t, i) => (sides && sides[i].main !== '–' ? `${t.name} ${sides[i].main}` : t.name)).join(sides ? ', ' : ' v ') : look.title;
        return GameCard.html({ ...look, key: g.id, action: 'game', scores: sides, sub, subStar,
            corner: { ...word, tone: live ? 'live' : undefined, mark },
            label: [named, sub, look.from, live ? 'live' : '', [word.lead, word.text].filter(Boolean).join(' '), mark ? MARK_WORDS[mark] : ''].filter(Boolean).join(', '),
            more: terminal(g) ? null : `More for ${g.title}` });
    }

    /**
     * The columns of a wide window: [{ id, lanes }], `lanes` cards across. Empty columns give their place to the first of
     * Live now, Coming up and Catch up with more than one lane holds; with none, they stay and say so.
     * `counts`: { catchUp, live, coming }, null while not known.
     */
    function columnsFor(counts, rows = 3) {
        const cols = ['catchUp', 'live', 'coming'].map(id => ({ id, lanes: 1 }));
        const empty = cols.filter(c => counts[c.id] === 0);
        const wide = empty.length && ['live', 'coming', 'catchUp'].map(id => cols.find(c => c.id === id)).find(c => (counts[c.id] || 0) > rows);
        if (!wide) return cols;
        wide.lanes += empty.length;
        return cols.filter(c => !empty.includes(c));
    }

    return { liveNow, sessionsOf, rowsOf, comingUp, liveWord, sideScore, dayWords, startWords, eventSub, markOf, lookOf, homeCard, columnsFor };
})());
