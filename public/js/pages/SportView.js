/**
 * #323: the web Sport section's words and markup, ported from the Apple apps' Sport views (SportFrontModels,
 * SportsGameModels, SportGameCard, SportBanner, SportFrontTVPage, SportFrontPhonePage, SportPhoneModels). Pure: every
 * function takes the server's answer and returns text or HTML (no fetching, no DOM), so the tests render the real thing.
 *
 * Hidden scores (#192, #278: the OR rule). `SportView.hidden()` is the one answer: the account's choice (GET
 * /api/sports/pages/preferences `spoilerFree`; unknown, stale or unread counts as hidden) OR the answer's own
 * `spoilerFree` OR a parent page's decision. With it on, no score, result or score-revealing word is written into the
 * markup at all (not hidden by CSS, not in an attribute): the functions below simply never receive or print one.
 *
 * Every server string goes through `e()` (UI.escape). Only same-server logo-cache paths are drawn (`logo()`).
 */
const SportView = (() => {
    const e = (v) => UI.escape(v);
    const ONGOING = ['live', 'break', 'suspended'];
    const TERMINAL = ['finished', 'cancelled', 'postponed'];
    const ICON = {
        play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z"/></svg>',
        rec: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/></svg>',
        bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M6 17V11a6 6 0 0 1 12 0v6l1.5 2h-15z"/><path d="M10 21h4"/></svg>',
        chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
        back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
        eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><circle cx="12" cy="12" r="2.5"/></svg>',
        eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 12s3.5-6 9-6c1.6 0 3 .5 4.2 1.2M21 12s-3.5 6-9 6c-1.6 0-3-.5-4.2-1.2"/><path d="M4 20L20 4"/></svg>',
        info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
        warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>',
        channels: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="7" width="14" height="11" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v9"/><path d="M8.5 10.5v4l3.5-2z" fill="currentColor"/></svg>',
        repeat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 11a4 4 0 0 1 7-2.5M16 13a4 4 0 0 1-7 2.5"/><path d="M15 6v3h-3M9 18v-3h3"/></svg>',
        sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg>',
        star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/></svg>'
    };

    // ---------- the hidden-scores decision (#192, #278) ----------

    /**
     * Scores, situations and results are hidden when any input says so: the account's choice as last read
     * (`preference`: true, or unknown: `known` false), the answer's own `spoilerFree`, or the page's decision.
     */
    function hidden({ known = false, preference = true, answer = false, page = false } = {}) {
        if (!known || preference !== false) return true;
        if (answer === true) return true;
        return page === true;
    }

    // ---------- games (SportsGame) ----------

    const FAMILY = { AFL: 'australianFootball', AFLW: 'australianFootball', NBA: 'basketball', EPL: 'football', 'FA Cup': 'football',
        UEFA: 'football', Championship: 'football', NFL: 'americanFootball', MLB: 'baseball', Cricket: 'cricket', F1: 'motorsport' };
    const family = (g) => FAMILY[g && g.league] || 'guide';
    const terminal = (g) => TERMINAL.includes(g && g.status);
    const underWay = (status) => ONGOING.includes(status);
    const isOnAir = (g) => !!g && g.onAir === true && g.status === 'scheduled';
    const showsLive = (g) => underWay(g.status) || isOnAir(g);
    const isNextRound = (g) => g.nextRound === true && g.status === 'scheduled';
    const twoSided = (g) => Array.isArray(g.competitors) && g.competitors.length === 2;

    /** Only cached same-server logos: `/api/logo/<key>`, no query, no "..". */
    function logo(path) {
        return typeof path === 'string' && /^\/api\/logo\/[A-Za-z0-9_.-]+$/.test(path) && !path.includes('..') ? path : null;
    }

    /** #326: the status as iOS words it (`statusLabel`), in capitals: "FINAL", "CANCELLED", "STATUS UNAVAILABLE"; live is "Live" (S1: no LIVE badge). */
    function statusWord(g) {
        switch (g.status) {
            case 'finished': return 'FINAL';
            case 'cancelled': return 'CANCELLED';
            case 'postponed': return 'POSTPONED';
            case 'suspended': return 'SUSPENDED';
            case 'break': return g.breakLabel || 'BREAK';
            case 'scheduled': return isOnAir(g) ? 'ON AIR' : 'UPCOMING';
            default:
                if (g.status === 'live' && g.freshness === 'fresh') return 'Live';
                return g.broadcastStatus === 'on-tv' ? 'ON TV NOW' : g.freshness === 'buffering' ? 'BUFFERING' : 'STATUS UNAVAILABLE';
        }
    }
    /** Swift's `capitalized`: "FINAL" -> "Final", "STATUS UNAVAILABLE" -> "Status Unavailable" (a row's or a line's words). */
    const capitalized = (s) => String(s).toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, a, c) => a + c.toUpperCase());

    /** "Not on your channels" and friends: what the game's channel situation is, for a finished or channel-less game. */
    function availabilityWord(g) {
        if (g.status === 'finished') return 'Event ended';
        if (g.availability === 'unmatched') return 'No channel found';
        if (g.availability === 'unavailable') return 'Channel unavailable';
        return (g.channels && g.channels[0] && g.channels[0].name) || 'No channel found';
    }

    /** A football shoot-out reveals a draw: with scores hidden its period is never named, whatever the server sent. */
    function period(g, hide) {
        const n = g.progress && g.progress.period;
        if (!(n > 0)) return 0;
        return hide && family(g) === 'football' && n >= 5 ? 0 : n;
    }

    /** Neutral progress: "Second half · 67'", "Quarter 2 · 5:00", cricket's format, day and overs. */
    function progressLabel(g, hide) {
        if (g.freshness !== 'fresh' || family(g) === 'motorsport') return '';
        const p = g.progress || {}, parts = [], n = period(g, hide), f = family(g);
        if (n > 0) {
            if (f === 'australianFootball') parts.push(n <= 4 ? `Quarter ${n}` : `Extra time ${n - 4}`);
            else if (f === 'basketball' || f === 'americanFootball') parts.push(n <= 4 ? `Quarter ${n}` : `Overtime ${n - 4}`);
            else if (f === 'football') parts.push({ 1: 'First half', 2: 'Second half', 3: 'Extra time · first half', 4: 'Extra time · second half', 5: 'Penalties' }[n] || `Period ${n}`);
            else if (f === 'baseball') parts.push(`${p.half ? p.half[0].toUpperCase() + p.half.slice(1) : 'Inning'} ${n}`);
        }
        if (p.clock) parts.push(String(p.clock));
        if (f === 'cricket') {
            if (g.format) parts.push(String(g.format).toUpperCase());
            if (p.day) parts.push(String(p.day));
            if (p.overs) parts.push(`${p.overs} overs`);
        }
        return parts.join(' · ');
    }

    /** The play situation (NFL downs, MLB count): a score-derived detail, so never with scores hidden. */
    function situationLabel(g, hide) {
        if (hide || g.freshness !== 'fresh' || !g.situation) return '';
        const s = g.situation, parts = [];
        if (family(g) === 'americanFootball') {
            if (s.down != null && s.distance != null) parts.push(`Down ${s.down} · ${s.distance} yards`);
            if (s.yardLine != null) parts.push(`Yard line ${s.yardLine}`);
        } else if (family(g) === 'baseball') {
            if (s.balls != null && s.strikes != null) parts.push(`${s.balls} balls · ${s.strikes} strikes`);
            if (s.outs != null) parts.push(`${s.outs} outs`);
            const bases = [['First', s.onFirst], ['Second', s.onSecond], ['Third', s.onThird]].filter(b => b[1] === true).map(b => b[0]);
            if (bases.length) parts.push(`On base: ${bases.join(', ')}`);
        }
        return parts.join(' · ');
    }

    /** One score per competitor, or null: hidden, stale, a session, or not two of them. */
    function scores(g, front, hide) {
        if (hide || (front && front.scores === 'unavailable')) return null;
        if (g.freshness !== 'fresh' || family(g) === 'motorsport' || !Array.isArray(g.scores) || g.scores.length !== 2) return null;
        return g.scores.map(String);
    }

    /**
     * #326 (iOS SportScoreText, #254): a long score split into what fits between two names and the rest: cricket keeps
     * runs/wickets and moves the overs ("245/6 (45.2)" -> "245/6", "45.2 ov"); AFL shows its points and moves
     * goals.behinds ("9.6 (60)" -> "60", "9.6"); anything else whole. Only ever given a score that may be shown.
     */
    function splitScore(score) {
        const text = String(score).trim();
        const open = text.lastIndexOf('(');
        if (!text.endsWith(')') || open < 0) return { main: text, detail: null };
        const head = text.slice(0, open).trim(), inner = text.slice(open + 1, -1).trim();
        if (!head || !inner) return { main: text, detail: null };
        const num = (s) => /^\d+$/.test(s), gb = head.split('.');
        if (gb.length === 2 && gb.every(num) && num(inner)) return { main: inner, detail: head };
        if (inner.endsWith('ov')) return { main: head, detail: inner };
        if (/^[\d.]+$/.test(inner)) return { main: head, detail: `${inner} ov` };
        return { main: head, detail: inner };
    }
    /** Two sides' scores: the short score "245/6–180/3" and its detail "45.2 ov – 31.4 ov" (null when nothing moved). */
    function shortScore(pair) {
        const parts = pair.map(splitScore), details = parts.map(p => p.detail).filter(Boolean);
        return { main: parts.map(p => p.main).join('–'), detail: details.length ? details.join(' – ') : null };
    }

    function situation(g, front, hide) {
        if (front && front.scores === 'unavailable') return '';
        return [progressLabel(g, hide), situationLabel(g, hide)].filter(Boolean).join(' · ');
    }

    // ---------- times ----------

    const sameDay = (a, b) => UI.date(a) === UI.date(b);
    const weekday = (ms) => UI.date(ms).split(' ')[0];
    /** "5:30 pm" today, else "Sat 5:30 pm" (the viewer's zone). */
    function when(ms, now) {
        if (!Number.isFinite(ms)) return '';
        return sameDay(ms, now) ? lowClock(ms) : `${weekday(ms)} ${lowClock(ms)}`;
    }
    /** "Saturday 14 November": the page header's date. */
    function headerDate(now) {
        try {
            const parts = Object.fromEntries(new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
                .formatToParts(new Date(now)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
            return `${parts.weekday} ${parts.day} ${parts.month}`;
        } catch { return UI.date(now); }
    }
    /** "On air · starts 3:10 pm". */
    const onAirLine = (g) => `On air · starts ${lowClock(g.start)}`;
    /** When it starts: "5:30 pm", "Sat 5:30 pm", or a next round's "Next round · Sat 22 Nov". */
    function startLine(g, now) {
        if (isNextRound(g)) return `Next round · ${UI.date(g.start)}`;
        return when(g.start, now);
    }
    /** The channel words beside a game: its best channel, "No TV listing found" before it with none, nothing after. */
    function channelLine(g) {
        if (isNextRound(g)) return '';
        const best = g.channels && g.channels[0];
        return best ? best.name : terminal(g) ? '' : g.availability === 'unavailable' ? UNAVAILABLE : 'No TV listing found';
    }
    /** D-85 (Q8 A): a known channel that is blocked or unavailable: a grey dot and the words (red is live only). */
    const UNAVAILABLE = 'Channel unavailable';
    const channelHtml = (text) => (text === UNAVAILABLE ? `<span class="unav"><span class="adot" aria-hidden="true"></span>${e(text)}</span>` : e(text));

    /** A live card's short clock: "Q4 0:17", "2nd half 67'", "Top 5"; on air: "On air · starts 3:10 pm" (or "On air"). */
    function cardClock(g, front, hide, startShown = false) {
        if (isOnAir(g)) return startShown ? 'On air' : onAirLine(g);
        if ((front && front.scores === 'unavailable') || g.freshness !== 'fresh' || family(g) === 'motorsport') return statusWord(g);
        const f = family(g), n = period(g, hide), parts = [];
        if (n > 0) {
            if (f === 'americanFootball' || f === 'basketball') parts.push(n <= 4 ? `Q${n}` : `OT${n - 4}`);
            else if (f === 'australianFootball') parts.push(n <= 4 ? `Q${n}` : `ET${n - 4}`);
            else if (f === 'football') parts.push({ 1: '1st half', 2: '2nd half', 3: 'ET 1st', 4: 'ET 2nd', 5: 'Pens' }[n] || `P${n}`);
            else if (f === 'baseball') { const h = (g.progress && g.progress.half) || 'Inn'; parts.push(`${h[0].toUpperCase()}${h.slice(1)} ${n}`); }
        }
        if (f === 'cricket') return situation(g, front, hide) || statusWord(g);
        if (g.progress && g.progress.clock) parts.push(String(g.progress.clock));
        return parts.length ? parts.join(' ') : statusWord(g);
    }

    // ---------- actions: Watch, Remind me, details (C-R; revalidated at the press) ----------

    /** The game as an event on its best channel: that channel's own airing (#20), else the game's. Null without one. */
    function event(g) {
        const best = g.channels && g.channels[0];
        if (!best) return null;
        const airing = (g.events || [])[0];
        const start = Number.isFinite(best.start) ? best.start : airing ? airing.start : g.start;
        let end = Number.isFinite(best.end) ? best.end : airing ? airing.end : Number.isFinite(g.end) ? g.end : start + 3 * 3600000;
        end = Math.max(end, start + 60000);
        return { id: airing ? airing.id : g.id, title: g.title, channel: best, start, end };
    }
    /** "watch" while its channel airs it, "remind" before, "details" after; "none" for a result, a next round, no channel. */
    function action(g, now) {
        if (terminal(g) || isNextRound(g)) return 'none';
        const ev = event(g);
        if (!ev) return 'none';
        if (ev.start <= now && now < ev.end) return 'watch';
        return ev.start > now ? 'remind' : 'details';
    }
    function actionLabel(g, now) {
        return { watch: 'Watch', remind: 'Record' }[action(g, now)]
            || (action(g, now) === 'details' ? '' : terminal(g) || isNextRound(g) ? '' : 'Not on your channels');
    }

    // ---------- follows, stars, sections (SportFrontLayout) ----------

    const lower = (s) => String(s || '').toLowerCase();
    function nameMatches(competitor, names) {
        const n = lower(competitor);
        return names.map(lower).some(f => f === n || f.endsWith(' ' + n) || n.endsWith(' ' + f));
    }
    /** Every followed side: the server's `followedSides` (#249), else by name. */
    function followedSides(g, names) {
        if (!twoSided(g)) return [];
        if (Array.isArray(g.followedSides)) return g.followedSides.filter(i => i === 0 || i === 1);
        return [0, 1].filter(i => nameMatches(g.competitors[i].name, names));
    }
    /** The sides a card stars (touch: a followed card whose side cannot be told keeps its outline instead). */
    const cardStars = (g, names) => (g.followed === true ? followedSides(g, names) : []);
    /** Which competitor is this follow's (its name decides; else the server's match when it names one side). */
    function followedSide(g, names) {
        if (!twoSided(g)) return null;
        const byName = g.competitors.findIndex(c => nameMatches(c.name, names));
        if (byName >= 0) return byName;
        const sides = (g.followedSides || []).filter(i => i === 0 || i === 1);
        return sides.length === 1 ? sides[0] : null;
    }

    const label = (league, labels) => (labels && labels[league]) || league;
    /** The catalogue's one-league sports (server/services/sportCatalog.mts), until the catalogue itself is read. */
    const ONE_LEAGUE = { 'American football': 'NFL', 'Ice hockey': 'NHL', Baseball: 'MLB', Combat: 'UFC', Netball: 'Super Netball' };
    /**
     * Mark (round 50): a sport whose catalogue has exactly one league is titled by that league's pill name everywhere in
     * Sport ("NFL", not "American football"); a sport of two or more leagues keeps its own name.
     */
    function sportTitle(sport, ctx = {}) {
        const leagues = ctx.catalog && Array.isArray(ctx.catalog[sport]) ? ctx.catalog[sport] : ONE_LEAGUE[sport] ? [ONE_LEAGUE[sport]] : null;
        return leagues && leagues.length === 1 ? label(leagues[0], ctx.labels) : sport;
    }
    /** The sport a league belongs to: the rail's own, else its `sports[]` entry's, else the league. */
    function sportOf(league, railSport, front) {
        if (railSport) return railSport;
        const s = (front.sports || []).find(x => x.league === league);
        return (s && s.sport) || league;
    }
    const game = (front, id) => (id == null ? null : (front.games || []).find(g => g.id === id) || null);
    const railGames = (front, rail) => (rail.gameIds || []).map(id => game(front, id)).filter(Boolean);

    /** One section per sport with a rail that has a game, in the order its first rail comes. */
    function sections(front) {
        const order = [], rails = new Map();
        for (const rail of front.rails || []) {
            if (!railGames(front, rail).length) continue;
            const sport = sportOf(rail.league, rail.sport, front);
            if (!rails.has(sport)) { order.push(sport); rails.set(sport, []); }
            rails.get(sport).push(rail);
        }
        return order.map(sport => ({ sport, rails: rails.get(sport) }));
    }
    /** Every followed sport once, in `sports[]` order (then any only a rail names). */
    function allSports(front) {
        const out = [];
        for (const name of [...(front.sports || []).map(s => s.sport || s.league), ...(front.rails || []).map(r => sportOf(r.league, r.sport, front))]) {
            if (!out.includes(name)) out.push(name);
        }
        return out;
    }
    /** "Also in your sports": followed sports with no rail. */
    function alsoInYourSports(front) {
        const shown = sections(front).map(s => s.sport);
        return allSports(front).filter(s => !shown.includes(s));
    }
    function nextStart(sport, front) {
        const starts = (front.sports || []).filter(s => (s.sport || s.league) === sport && s.next && Number.isFinite(s.next.start)).map(s => s.next.start);
        return starts.length ? Math.min(...starts) : null;
    }
    /** A section header's line: "Premier League, A-League Men · 2 live", "NBA · Sun 11:30 am". */
    function headerLine(section, front, now, labels) {
        const leagues = section.rails.map(r => r.league).filter(l => l !== section.sport).map(l => label(l, labels));
        const live = (front.sports || []).filter(s => (s.sport || s.league) === section.sport).reduce((n, s) => n + (s.live || 0), 0);
        const parts = leagues.length ? [leagues.join(', ')] : [];
        if (live > 0) parts.push(`${live} live`);
        else { const next = nextStart(section.sport, front); if (next != null) parts.push(when(next, now)); }
        return parts.join(' · ');
    }
    const alsoLine = (sport, front, now) => { const next = nextStart(sport, front); return next == null ? '' : when(next, now); };

    function opponent(follow, g) {
        const mine = followedSide(g, [follow.name]);
        return mine == null ? null : g.competitors[1 - mine].name;
    }
    /** A follow row's right-hand words: "Live · v Man City", "Race · Mon 7:00 am", "Mon 5:00 am", "Nothing in 3 days". */
    function followTrailing(follow, front, now) {
        const g = game(front, follow.gameId);
        if (follow.state === 'live') {
            if (g && isOnAir(g)) return g.session ? `${g.session} · ${onAirLine(g)}` : onAirLine(g);
            const other = g && twoSided(g) ? opponent(follow, g) : null;
            return other ? `Live · v ${other}` : 'Live';
        }
        if (follow.state === 'next') {
            const start = Number.isFinite(follow.start) ? follow.start : g ? g.start : null;
            if (start == null) return 'Next';
            if (g && isNextRound(g)) return startLine(g, now);
            const w = when(start, now);
            return g && g.session ? `${g.session} · ${w}` : w;
        }
        return 'Nothing in 3 days';
    }
    const yours = (sport) => ({ Motorsport: 'Your driver', Tennis: 'Your player', Golf: 'Your player', Combat: 'Your fighter' })[sport] || 'Your team';
    function kickerWord(g) {
        if (underWay(g.status)) return 'Live';
        if (g.status === 'scheduled') return isOnAir(g) ? 'On air' : 'Next';
        if (g.status === 'finished') return 'Final';
        return g.broadcastStatus === 'on-tv' ? 'On TV' : 'Next';
    }

    /** The hero's words: kicker, live dot, title, one line. No score or situation when hidden. */
    function hero(g, front, hide, now, labels) {
        const sport = sportOf(g.league, null, front), league = label(g.league, labels);
        const kicker = [kickerWord(g)];
        if (lower(sport) !== lower(g.league) && lower(sport) !== lower(league)) kicker.push(sport);
        kicker.push(league);
        if (g.followed === true) kicker.push(yours(sport));
        const line = [], sc = scores(g, front, hide), sit = situation(g, front, hide);
        if (sc) line.push(sc.join('–'));
        if (sit) line.push(sit);
        if (g.status === 'scheduled') {
            const w = isOnAir(g) ? onAirLine(g) : startLine(g, now);
            line.push(g.session ? `${g.session} · ${w}` : w);
        }
        if (!isNextRound(g)) line.push((g.channels && g.channels[0] && g.channels[0].name) || (terminal(g) ? availabilityWord(g) : 'No TV listing found'));
        return { kicker: kicker.join(' · '), live: showsLive(g), title: g.title, line: line.join(' · ') };
    }
    const NO_HERO = { kicker: 'Your sports', live: false, title: 'Nothing on right now', line: 'The next games you follow are below.' };

    // ---------- markup: small parts ----------

    /** "Green Bay Packers" -> "GP", "Bears" -> "B". */
    function monogram(name) {
        const words = String(name || '').split(/\s+/).filter(w => /^[\p{L}\p{N}]/u.test(w));
        if (!words.length) return '?';
        return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : words[0][0]).toUpperCase();
    }
    /** #326: iOS's league colours (SportFrontText.leagueColorName), as the class that fills a disc or a league badge. */
    const LEAGUE_TONE = { NFL: 'nfl', F1: 'f1', NBA: 'nba', AFL: 'afl', AFLW: 'afl', Cricket: 'cricket', EPL: 'epl', MLB: 'mlb', NRL: 'nrl' };
    const tone = (league) => `lg-${LEAGUE_TONE[league] || 'other'}`;
    /** A team's own colour from a league page ("013369" or "#013369"), else null. */
    const teamHex = (c) => (typeof c === 'string' && /^#?[0-9A-Fa-f]{6}$/.test(c) ? `#${c.replace('#', '')}` : null);
    /**
     * A team's badge: the cached logo, else a disc (also when the logo fails, `onBadgeError`): the monogram in the
     * league's colour, or with `team` ({ abbr, color }, a league page's team) its abbreviation in its own colour.
     */
    function badge(name, path, size = 26, league = null, team = null) {
        const src = logo(path), abbr = team && team.abbr ? String(team.abbr) : null, mono = abbr || monogram(name);
        const box = `width:${size}px;height:${size}px`, fill = abbr ? teamHex(team.color) : null, cls = fill ? '' : tone(abbr ? null : league);
        const font = Math.round(size * (abbr ? 0.34 : 0.38));
        return src
            ? `<img class="badge" src="${e(src)}" alt="" width="${size}" height="${size}" loading="lazy" data-mono="${e(mono)}" data-tone="${e(cls)}"${fill ? ` data-fill="${e(fill)}"` : ''} style="${box}">`
            : `<span class="${cls ? `disc ${cls}` : 'disc'}" aria-hidden="true" style="${box};font-size:${font}px${fill ? `;background:${fill}` : ''}">${e(mono)}</span>`;
    }
    /** A league's square badge ("F1", "NAS") in the league's colour, for a session row or a league list. */
    function leagueBadge(league) {
        const text = league.length <= 3 ? league.toUpperCase() : league.replace(/\s+/g, '').slice(0, 3).toUpperCase();
        return `<span class="lbadge ${tone(league)}" aria-hidden="true">${e(text)}</span>`;
    }
    const star = (word = 'Your team') => `<span class="star" aria-hidden="true">★</span><span class="visually-hidden">${e(word)}, </span>`;
    const dot = () => '<span class="dot" aria-hidden="true"></span>';

    function scoresChip(hide) {
        return `<span class="chip-state">${hide ? ICON.eyeOff : ICON.eye}${hide ? 'Scores hidden' : 'Scores shown'}</span>`;
    }
    /** The page header: the title (and date, or a back link), the scores chip. */
    function header({ title, now, hide, back = null, extra = '' }) {
        const backLink = back ? `<button type="button" class="back-link" data-act="back">${ICON.back}<span>${e(back)}</span></button>` : '';
        const date = back ? '' : `<span class="date">${e(headerDate(now))}</span>`;
        return `<div class="sp-head"><div class="titles">${backLink}<h2>${e(title)}</h2>${date}</div>${extra}${scoresChip(hide)}</div>`;
    }
    const scoresNote = () => `<p class="sp-note" role="status">${ICON.info}<span>The scores feed isn’t available right now. The guide’s channels and times are shown.</span></p>`;
    function staleNote(since) {
        const text = since ? `Couldn’t update. Showing what you had at ${lowClock(since)}.` : 'Couldn’t update. Showing what you had before.';
        return `<div class="sp-note sp-stale" role="status">${ICON.warn}<span>${e(text)}</span><button type="button" class="btn btn-secondary btn-sm" data-act="retry">Try again</button></div>`;
    }

    // ---------- a sport's page (SportPageRules, SportPageView; SportPhonePage, SportPhonePageLayout) ----------

    const sportName = (entry) => entry.sport || entry.league;
    /** The sport's followed leagues in the order sent (playing now first); else the leagues its rails name. */
    function sportLeagues(sport, front) {
        const entries = (front.sports || []).filter(s => sportName(s) === sport);
        if (entries.length) return entries;
        const seen = [];
        for (const r of front.rails || []) if (sportOf(r.league, r.sport, front) === sport && !seen.includes(r.league)) seen.push(r.league);
        return seen.map(league => ({ league, live: 0, next: null, line: 'quiet', sport }));
    }
    const unique = (games) => games.filter((g, i) => games.findIndex(x => x.id === g.id) === i);

    /** Rule 17: "7:15 pm" today, "Sat 11:30 pm" in the coming week, "Sat 20 Dec" beyond it or before today. */
    /** Rule 17: a clock in lower case, "7:15 pm" (UI.clock gives the locale's "7:15 PM"). */
    function lowClock(ms) { return String(UI.clock(ms)).replace(/[  ]/g, ' ').replace(/\b([AaPp])\.?\s?[Mm]\.?/g, (_, x) => `${x.toLowerCase()}m`); }

    return {
        e, ICON, hidden, family, terminal, underWay, isOnAir, showsLive, isNextRound, twoSided, logo, statusWord, capitalized, availabilityWord,
        progressLabel, situationLabel, scores, splitScore, shortScore, situation, sameDay, weekday, when, headerDate, onAirLine, startLine,
        channelLine, channelHtml, cardClock, event, action, actionLabel, lower, followedSides, cardStars, followedSide, label, sportTitle, sportOf,
        game, railGames, sections, allSports, alsoInYourSports, nextStart, headerLine, alsoLine, followTrailing, yours, kickerWord, hero, NO_HERO,
        monogram, badge, leagueBadge, star, dot, scoresChip, header, scoresNote, staleNote, sportLeagues, unique, lowClock
    };
})();

if (typeof window !== 'undefined') window.SportView = SportView;
if (typeof module !== 'undefined' && module.exports) module.exports = SportView;
