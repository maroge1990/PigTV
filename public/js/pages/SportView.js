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
    /** The catalogue's one-league sports (server/services/sportCatalog.js), until the catalogue itself is read. */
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

    // ---------- the hero (SportFrontHero) ----------

    const followKey = (f) => `${f.league}|${f.name}`;
    function followsGoneLive(previous, front) {
        if (!previous) return [];
        const before = new Map((previous.follows || []).map(f => [followKey(f), f.state]));
        return (front.follows || []).map((f, i) => (f.state === 'live' && before.get(followKey(f)) !== 'live' ? i : -1)).filter(i => i >= 0);
    }
    // Server 1085 (Codex R1): a Test or first-class match at stumps is not playing now, so it holds neither the hero nor a
    // follow chosen in the list (SportsPage.apply); its LIVE badge is unchanged
    const atStumps = g => g.status === 'break' && g.breakLabel === 'Stumps' && ['test', 'first-class'].includes(g.format);
    const holdsHero = g => underWay(g.status) && !atStumps(g);
    function resolveHero({ current, front, wentLive = [], selectedFollow = null, pinned = null }) {
        const follows = front.follows || [];
        if (pinned && game(front, pinned)) return pinned;
        if (selectedFollow != null && follows[selectedFollow] && game(front, follows[selectedFollow].gameId)) return follows[selectedFollow].gameId;
        if (wentLive.length) {
            const i = front.hero && front.hero.followIndex;
            if (wentLive.includes(i) && follows[i] && game(front, follows[i].gameId)) return follows[i].gameId;
            for (const j of wentLive) if (game(front, follows[j].gameId)) return follows[j].gameId;
        }
        const cur = game(front, current);
        if (cur && holdsHero(cur)) return current;
        const h = game(front, front.hero && front.hero.gameId);
        return h ? h.id : null;
    }
    /** The follow the hero belongs to, for the list's highlight. */
    function heroFollowIndex(front, heroId, selected) {
        if (!heroId) return null;
        const follows = front.follows || [];
        if (selected != null && follows[selected] && follows[selected].gameId === heroId) return selected;
        const i = front.hero && front.hero.followIndex;
        if (Number.isInteger(i) && follows[i] && follows[i].gameId === heroId) return i;
        const j = follows.findIndex(f => f.gameId === heroId);
        return j >= 0 ? j : null;
    }
    /** #261: a game under way, or not over and within an hour of its start: refresh every 20 s, else 60 s. */
    function fastRefresh(front, now) {
        return (front.games || []).some(g => underWay(g.status) || (!terminal(g) && Math.abs(g.start - now) <= 3600000));
    }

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

    // ---------- loading: placeholders shaped like what comes (SportPlaceholders, PageStateViews) ----------

    const bar = (w, cls = '') => `<i class="ph-bar${cls ? ` ${cls}` : ''}" style="width:${w}"></i>`;
    const phCard = (cls = 'ph-card') => `<div class="ph-block ${cls}">${bar('42%', 'sm')}${bar('90%', 'lg')}${bar('62%')}</div>`;
    const phRail = (n) => `<div class="ph-sec">${bar('260px', 'lg')}<div class="ph-rail">${Array.from({ length: n }, () => phCard()).join('')}</div></div>`;
    const phBanner = (list) => `<div class="ph-block ph-banner"><div class="ph-hero">${bar('34%', 'sm')}${bar('46%', 'xl')}${bar('16%')}<div class="ph-btns"><i class="ph-pill"></i><i class="ph-pill wide"></i></div></div>`
        + (list ? `<div class="ph-list">${bar('100%', 'sm')}${[0, 1, 2].map(() => `<div class="ph-lrow"><i class="ph-disc"></i>${bar('48%')}${bar('24%')}</div>`).join('')}</div>` : '') + '</div>';
    const phRows = (n) => `<div class="ph-sec">${bar('180px', 'lg')}<div class="ph-block ph-rows">${Array.from({ length: n }, () => `<div class="ph-row"><i class="ph-disc"></i><span>${bar('70%')}${bar('40%', 'sm')}</span></div>`).join('')}</div></div>`;
    const phCarousel = () => `<div class="ph-block ph-fcard"><div>${bar('40%', 'sm')}</div><div class="ph-sides"><i class="ph-disc big"></i>${bar('20px', 'lg')}<i class="ph-disc big"></i></div>${bar('50%')}<div class="ph-btns"><i class="ph-pill"></i><i class="ph-pill"></i></div></div>`;
    const phFixture = () => `<div class="league ph-league"><div>${`<div class="ph-chips">${[0, 1, 2].map(() => '<i class="ph-pill sm"></i>').join('')}</div>`}<div class="fxgrid">${Array.from({ length: 6 }, () => phCard('ph-fx')).join('')}</div></div>`
        + `<div class="ph-block ph-table">${bar('40%', 'lg')}${Array.from({ length: 8 }, () => `<div class="ph-lrow"><i class="ph-disc"></i>${bar('52%')}${bar('18%')}</div>`).join('')}</div></div>`;
    /**
     * #326: what loads is drawn as neutral blocks the shape and size of the real cards (iOS SportPlaceholders), pulsing,
     * with "Loading…" for screen readers; never a spinner. `kind`: front, sport, league (fixture), f1, cricket, events.
     */
    function placeholder(kind, phone = false) {
        let body;
        if (kind === 'front') body = phone ? phCarousel() + phRows(3) + phRows(3) : phBanner(true) + phRail(3) + phRail(4);
        else if (kind === 'sport') body = phone ? phCarousel() + phRows(3) : phBanner(false) + phFixture();
        else if (kind === 'f1') body = `<div class="tiles">${Array.from({ length: 5 }, () => phCard('ph-tile')).join('')}</div>`
            + `<div class="lists3">${[0, 1, 2].map(() => `<div class="ph-block ph-table">${bar('50%', 'lg')}${Array.from({ length: 6 }, () => `<div class="ph-lrow">${bar('10%')}${bar('60%')}</div>`).join('')}</div>`).join('')}</div>`;
        else if (kind === 'cricket' || kind === 'events') body = `<div class="ph-block ph-board">${bar('30%', 'sm')}${bar('50%', 'xl')}${bar('80%')}${bar('80%')}</div>${phRail(3)}`;
        else body = phFixture();
        return `<div class="sp-ph" role="status" aria-busy="true" data-ph="${e(kind)}"><span class="visually-hidden">Loading…</span><div class="ph-in" aria-hidden="true">${body}</div></div>`;
    }

    // ---------- markup: the game card (SportGameCard, the iPad's 260 x 112) ----------

    /** #310: the record mark in the card's top corner; its words for screen readers. */
    function recordMark(g) {
        const r = g.recording;
        if (r && r.scheduleId != null && r.status) {
            const clash = Array.isArray(r.clashesWith) && r.clashesWith.length ? `, Clashes with ${r.clashesWith.join(', ')}` : '';
            const words = (r.status === 'recording' ? 'Recording' : 'Set to record') + clash;
            return `<span class="rmark${r.status === 'recording' ? ' rec' : ''}${clash ? ' clash' : ''}" role="img" aria-label="${e(words)}"></span>`;
        }
        if (g.recordWhenListed) return '<span class="rmark wait" role="img" aria-label="Records when it’s listed"></span>';
        return '';
    }

    /** The card's "⋯": its menu (a sibling of the card's button, after it in keyboard order; right-click opens it too). */
    const moreButton = (id, title) => `<button type="button" class="more-btn" data-act="more" data-id="${e(id)}" data-key="more:${e(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${e(`More options for ${title}`)}"><span aria-hidden="true">⋯</span></button>`;

    /** A card in a rail: a button (Watch, or the game's menu) with the team rows or a session's lines, then the state. */
    function card(g, ctx) {
        const { front, hide, now } = ctx;
        const names = (front.follows || []).map(f => f.name);
        const followed = g.followed === true, live = showsLive(g), mark = recordMark(g);
        const cls = `gcard${followed ? ' fol' : live ? ' live' : ''}`;
        let body;
        if (twoSided(g)) {
            const sc = scores(g, front, hide), stars = cardStars(g, names);
            body = g.competitors.map((c, i) => `<span class="trow${mark ? ' reserve' : ''}">${badge(c.name, c.logo, 26, g.league)}<span class="n">${e(c.name)}${stars.includes(i) ? star() : ''}</span>${sc ? `<span class="sc pig-amount">${e(sc[i])}</span>` : ''}</span>`).join('');
        } else {
            const line = [g.status === 'scheduled' ? startLine(g, now) : '', isNextRound(g) ? '' : (g.channels && g.channels[0] ? g.channels[0].name : '')].filter(Boolean).join(' · ');
            body = `<span class="sk${mark ? ' reserve' : ''}">${e(g.session || kickerWord(g))}</span>`
                + `<span class="stitle">${followed ? star() : ''}<span class="t">${e(g.title)}</span></span>`
                + `<span class="sline">${e(line)}</span>`;
        }
        let bot = '';
        if (live) bot += `${dot()}<span class="clk pig-amount">${e(cardClock(g, front, hide, !twoSided(g)))}</span>`;
        else if (terminal(g)) bot += `<span class="res">${e(statusWord(g))}</span>`;
        else if (twoSided(g)) bot += `<span class="when pig-amount">${e(startLine(g, now))}</span>`;
        if (twoSided(g)) bot += `<span class="ch">${channelHtml(channelLine(g))}</span>`;
        else bot += `<span class="act">${e(actionLabel(g, now))}</span>`;
        const more = terminal(g) ? '' : moreButton(g.id, g.title);
        return `<div class="gitem${more ? ' has-more' : ''}" data-game="${e(g.id)}"><button type="button" class="${cls}" data-act="game" data-id="${e(g.id)}" data-key="card:${e(g.id)}">${body}<span class="cbot">${bot}</span>${mark}</button>${more}</div>`;
    }

    // ---------- markup: the banner (SportBanner) ----------

    /**
     * The banner: the hero on the left (kicker, title, line, its buttons, over a faded badge or a circuit map) and a list
     * on the right (follows on the front page, leagues on a sport page); with one item or none it runs full width.
     */
    function banner({ hero: h, items = [], listTitle = '', listNote = '', selected = null, art = null, back = null, actions = '', listAct = 'follow' }) {
        const full = items.length <= 1;
        let artHtml = '';
        if (art && art.map) artHtml = `<img class="art map" src="${e(art.map)}" alt="" aria-hidden="true">`;
        else if (art && logo(art.badge)) artHtml = `<img class="art" src="${e(logo(art.badge))}" alt="" aria-hidden="true">`;
        const backBtn = back ? `<button type="button" class="backbtn" data-act="back" aria-label="${e(back)}">${ICON.back}</button>` : '';
        let list = '';
        if (!full) {
            const VISIBLE = 4, below = Math.max(0, items.length - VISIBLE);
            const rest = items.slice(VISIBLE).map(i => i.title);
            const more = below ? `${below} more${rest.length ? ` · ${rest.slice(0, 3).join(', ')}` : ''}${rest.length > 3 ? ' …' : ''}` : '';
            list = `<div class="blist"><div class="blist-title">${listTitle}${listNote ? ` <span class="blist-note">${e(listNote)}</span>` : ''}</div>`
                + `<div class="brows">${items.map((it, i) => `<button type="button" class="brow${i === selected ? ' sel' : ''}" data-act="${e(listAct)}" data-index="${i}" data-key="${e(listAct)}:${e(it.key || i)}"${i === selected ? ' aria-current="true"' : ''}>${it.badge || ''}<span class="t">${e(it.title)}</span><span class="tr${it.live ? ' live' : ''}">${e(it.trailing)}</span></button>`).join('')}</div>`
                + `<div class="bmore">${e(more)}</div></div>`;
        }
        return `<section class="banner${full ? ' full' : ''}" aria-label="${e(h.title)}">${artHtml}${backBtn}`
            + `<div class="hero"><div class="kicker${h.live ? ' live' : ''}">${h.live ? dot() : ''}<span>${e(h.kicker)}</span></div>`
            + `<h3 class="htitle">${e(h.title)}</h3>${h.line ? `<div class="line pig-amount">${e(h.line)}</div>` : ''}`
            + `<div class="actions">${actions}</div></div>${list}</section>`;
    }

    /** The hero's buttons: Watch (on now, the one rose button); Record; "Open Football". Remind me is in the game's menu (#345). */
    function heroButtons(g, now, open = null, heroCtx = {}) {
        let out = '';
        const act = g ? action(g, now) : 'none';
        const ev = g && !terminal(g) ? event(g) : null;
        if (g && ev) {
            if (act === 'watch') out += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="hero:watch">${ICON.play}Watch</button>`;
            out += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="hero:record">${ICON.rec}Record</button>`;
        }
        if (open) out += `<button type="button" class="pill" data-act="open-sport" data-sport="${e(open)}" data-key="hero:open">Open ${e(sportTitle(open, heroCtx))}${ICON.chev}</button>`;
        return out;
    }

    // ---------- markup: the front page (SportFrontTVPage) ----------

    function followItems(front, now) {
        return (front.follows || []).map(f => ({ key: followKey(f), title: f.name, trailing: followTrailing(f, front, now),
            live: f.state === 'live', badge: badge(f.name, f.logo, 22, f.league) }));
    }

    /** The banner's backdrop: the F1 circuit map for a race, else the hero follow's badge, else a competitor's. */
    function backdrop(g, front, followIndex, map) {
        if (!g) return null;
        if (g.league === 'F1') return map ? { map } : null;
        const f = followIndex != null ? (front.follows || [])[followIndex] : null;
        if (f && logo(f.logo)) return { badge: f.logo };
        const c = (g.competitors || []).find(x => logo(x.logo));
        return c ? { badge: c.logo } : null;
    }

    /**
     * #327: a single row of cards; on a wide window ‹ › buttons at its ends scroll it a page of cards at a time. They are
     * drawn hidden: the page shows each only while the row runs on past that end (SportsPage.updateRails). A phone keeps
     * its swipe rows, with no buttons.
     */
    function railHtml(key, name, cards, ctx = {}) {
        const rail = `<div class="rail" data-rail="${e(key)}">${cards}</div>`;
        if (ctx.phone) return rail;
        const arrow = (dir) => `<button type="button" class="rail-arrow ${dir}" data-act="rail-${dir}" data-key="rail-${dir}:${e(key)}" aria-label="${e(`${dir === 'prev' ? 'Earlier' : 'More'} games, ${name}`)}" hidden>${dir === 'prev' ? ICON.back : ICON.chev}</button>`;
        return `<div class="rail-wrap">${arrow('prev')}${rail}${arrow('next')}</div>`;
    }

    function section(sec, ctx, { link = false } = {}) {
        const { front, now, labels } = ctx;
        const note = headerLine(sec, front, now, labels);
        const head = link
            ? `<button type="button" class="sec-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="sec:${e(sec.sport)}"><span class="s">${e(sec.sport)}</span><span class="chev" aria-hidden="true">›</span><span class="note">${e(note)}</span></button>`
            : `<div class="sec-h"><span class="s">${e(sec.sport)}</span><span class="note">${e(note)}</span></div>`;
        const rails = sec.rails.map(r => `${sec.rails.length > 1 ? `<div class="rail-k">${e(label(r.league, labels))}</div>` : ''}${railHtml(r.league, label(r.league, labels), railGames(front, r).map(g => card(g, ctx)).join(''), ctx)}`).join('');
        return `<section class="sec" aria-label="${e(sec.sport)}"><h3 class="sec-title">${head}</h3>${rails}</section>`;
    }

    function also(front, now, { link = false } = {}) {
        const sports = alsoInYourSports(front);
        if (!sports.length) return '';
        const chip = (s) => {
            const line = alsoLine(s, front, now), inner = `${e(s)}${line ? ` <span>${e(line)}</span>` : ''}`;
            return link ? `<button type="button" class="b" data-act="open-sport" data-sport="${e(s)}" data-key="also:${e(s)}">${inner}</button>` : `<span class="b">${inner}</span>`;
        };
        return `<div class="also"><span class="also-t">Also in your sports</span>${sports.map(chip).join('')}</div>`;
    }

    /** The desktop front page's content (the header is drawn by `page`). */
    function frontDesktop(ctx) {
        const { front, hide, now, heroId, followIndex, labels, map, links = false } = ctx;
        const g = game(front, heroId);
        const words = g ? hero(g, front, hide, now, labels) : NO_HERO;
        const sport = g ? sportOf(g.league, null, front) : null;
        const html = banner({ hero: words, items: followItems(front, now),
            listTitle: '<span class="up">Following</span> · your order, playing now on top', selected: followIndex,
            art: backdrop(g, front, followIndex, map), actions: heroButtons(g, now, links ? sport : null, ctx) });
        // round 50 (rule 48): four sport sections side by side, three rows each; the rest are More sports tiles
        const secs = nothingOn(front, now) ? `<p class="xnote fquiet" role="status">${e(NOTHING_ON)}</p>`
            : `<div class="fsecs">${prioritySections(front).map(s => frontSection(s, ctx, { link: links })).join('')}</div>`;
        return html + secs + moreTiles(front, now, { link: links }, ctx);
    }

    // ---------- round 50: the front page's sections by priority (rule 48) and More sports (rule 40) ----------

    /**
     * Rule 48: four sport sections. The server's `sections` (C-X r50: the account's priority order, a sport qualifying with a
     * game live or starting in 12 hours, the rest filled by priority); without them, the first four sports in the order
     * their rails come.
     */
    function prioritySections(front) {
        const all = sections(front), by = new Map(all.map(s => [s.sport, s]));
        // Build 2 D1: a server that sends `sections` decides them, an empty list included (nothing live or soon)
        if (Array.isArray(front.sections)) {
            return front.sections.filter(s => s && typeof s.sport === 'string').slice(0, 4).map(s => by.get(s.sport) || { sport: s.sport, rails: [] });
        }
        return all.slice(0, 4);
    }
    const sportLive = (front, sport) => (front.sports || []).filter(s => (s.sport || s.league) === sport).reduce((n, s) => n + (s.live || 0), 0);
    /** Rule 40: every other sport as a tile, live first: the server's `more`, else the followed sports not in a section. */
    function moreSports(front) {
        const shown = prioritySections(front).map(s => s.sport);
        if (Array.isArray(front.more)) return front.more.filter(m => m && typeof m.sport === 'string' && !shown.includes(m.sport)).map(m => ({ sport: m.sport, live: m.live || 0, next: Number.isFinite(m.next) ? m.next : null }));
        const rest = allSports(front).filter(s => !shown.includes(s)).map(sport => ({ sport, live: sportLive(front, sport) }));
        return [...rest.filter(x => x.live > 0), ...rest.filter(x => !(x.live > 0))];
    }
    const NOTHING_ON = 'No games live or starting in the next 12 hours';
    /** Build 2 D1: `sections` from a 1017+ server (never a "fill" one) decide what shows; an older server's (filled) do not. */
    const serverDecides = (front) => Array.isArray(front.sections) && !front.sections.some(s => s && s.reason === 'fill');
    /** Nothing on: no game live, and none starting in the next 12 hours. Build 2 D1 (Codex high): a server that sends
     *  `sections` has decided it (a Test resuming within 12 h qualifies though its card's start is past). */
    const nothingOn = (front, now) => serverDecides(front) ? front.sections.length === 0 : !(front.games || []).some(g => showsLive(g) || (g.status === 'scheduled' && g.start >= now - 60000 && g.start - now <= 12 * 3600000));
    /** A section's games: live first, then the next to start, then the latest finished. */
    function sectionGames(sec, front) {
        const games = unique(sec.rails.flatMap(r => railGames(front, r)));
        const rank = (g) => (showsLive(g) ? 0 : !terminal(g) ? 1 : 2);
        return games.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.start - a.start : a.start - b.start));
    }
    const SPORT_TONE = { Football: 'epl', Cricket: 'cricket', Basketball: 'nba', 'American football': 'nfl', Motorsport: 'f1', 'Rugby league': 'nrl', 'Australian football': 'afl', Baseball: 'mlb' };
    function frontSection(sec, ctx, { link = false } = {}) {
        const { front, now } = ctx;
        const live = sportLive(front, sec.sport);
        const note = live > 0 ? `<span class="lv">${dot()}${e(`${live} live`)}</span>` : '';
        const head = link ? `<button type="button" class="fsec-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="sec:${e(sec.sport)}"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="chev" aria-hidden="true">›</span>${note}</button>`
            : `<span class="fsec-h"><span class="s">${e(sportTitle(sec.sport, ctx))}</span>${note}</span>`;
        const rows = sectionGames(sec, front).slice(0, ROWS_PER_SPORT).map(g => xrow(cardItem(g, ctx, { code: true })));
        const next = nextStart(sec.sport, front);
        return `<section class="fsec" aria-label="${e(sportTitle(sec.sport, ctx))}"><h3 class="sec-title">${head}</h3>`
            + (rows.length ? `<div class="xcard">${rows.join('')}</div>` : emptyLine(next != null ? `Next: ${rowTime(next, now)}` : 'Nothing in the next three days')) + '</section>';
    }
    /** More sports: a tile per sport in its brand colour (S3), "● N live" on a live one. */
    function moreTiles(front, now, { link = false } = {}, tileCtx = {}) {
        const list = moreSports(front);
        if (!list.length) return '';
        const tile = (m) => {
            const inner = `<span class="s">${e(sportTitle(m.sport, tileCtx))}</span>${m.live > 0 ? `<span class="lv">${dot()}${e(`${m.live} live`)}</span>` : m.next ? `<span class="nx">${e(rowTime(m.next, now))}</span>` : ''}`;
            const cls = `xtile lg-${SPORT_TONE[m.sport] || 'other'}`;
            return link ? `<button type="button" class="${cls}" data-act="open-sport" data-sport="${e(m.sport)}" data-key="tile:${e(m.sport)}">${inner}</button>` : `<span class="${cls}">${inner}</span>`;
        };
        return `<section class="xmore" aria-label="More sports"><h3 class="sec-title">More sports</h3><div class="xtiles">${list.map(tile).join('')}</div></section>`;
    }

    // ---------- markup: the phone front page (SportFrontPhonePage, SportPhoneModels) ----------

    /** A fixture row's parts: "★ Arsenal v Chelsea", the short score, the live clock, the line under it. */
    function row(g, ctx) {
        const { front, hide, now } = ctx;
        const names = (front.follows || []).map(f => f.name), two = twoSided(g);
        const stars = two && g.followed === true ? followedSides(g, names) : [];
        const sc = two ? scores(g, front, hide) : null;
        const ongoing = showsLive(g);
        const clock = ongoing ? cardClock(g, front, hide) : null;
        // S1: the red dot and the clock ("2nd half 67'"), or "Live": no LIVE badge; a result "Final"
        const live = isOnAir(g) ? clock : ongoing ? clock || 'Live' : null;
        const channel = channelLine(g);
        const sub = ongoing ? channel : terminal(g) ? capitalized(statusWord(g)) : [startLine(g, now), channel].filter(Boolean).join(' · ');
        const short = sc ? shortScore(sc) : null;
        return { two, stars, score: sc ? sc.join('–') : null, short: short ? short.main : null, detail: short ? short.detail : null, live, sub };
    }
    function rowHtml(g, ctx) {
        const r = row(g, ctx);
        let l1;
        if (r.two) {
            const title = g.competitors.map((c, i) => `${e(c.name)}${r.stars.includes(i) ? star() : ''}`).join(' v ');
            l1 = `${badge(g.competitors[0].name, g.competitors[0].logo, 22, g.league)}<span class="t">${title}</span>${badge(g.competitors[1].name, g.competitors[1].logo, 22, g.league)}`;
        } else {
            // iOS: a session's row is titled by the session ("Race"); its event is read after it
            l1 = `${leagueBadge(g.league)}<span class="t">${g.followed === true ? star() : ''}${e(g.session || g.title)}${g.session ? `<span class="visually-hidden">, ${e(g.title)}</span>` : ''}</span>`;
        }
        // iPhone: the short score; a screen reader hears the whole one
        if (r.score) l1 += r.short === r.score ? `<span class="sc pig-amount">${e(r.score)}</span>`
            : `<span class="sc pig-amount"><span aria-hidden="true">${e(r.short)}</span><span class="visually-hidden">${e(r.score)}</span></span>`;
        const l2 = [r.live ? `<span class="lv">${dot()}${e(r.live)}</span>` : '', r.sub ? `<span>${e(r.sub)}</span>` : ''].filter(Boolean).join('<span aria-hidden="true"> · </span>');
        // iOS draws no record mark on a row (the menu says it)
        return `<button type="button" class="row" data-act="game" data-id="${e(g.id)}" data-key="row:${e(g.id)}"><span class="l1">${l1}</span><span class="l2 pig-amount">${l2}</span></button>`;
    }

    /** A follow's carousel card (SportPhoneLayout.card): its game's card, or the follow with nothing in three days. */
    function phoneCard(index, ctx) {
        const { front, labels, links = false } = ctx;
        const f = front.follows[index], g = game(front, f.gameId), leagueWord = label(f.league, labels);
        if (!g) {
            const body = `${badge(f.name, f.logo, 48, f.league)}<span class="ft">${e(f.name)}</span>`;
            return `<div class="fcard" data-index="${index}"><div class="kicker k"><span>${e(leagueWord)}</span></div>`
                + (links ? `<button type="button" class="fbody fsolo" data-act="open-sport" data-sport="${e(f.sport || sportOf(f.league, null, front))}" data-key="fc:${index}">${body}</button>`
                    : `<div class="fbody fsolo">${body}</div>`)
                + `<div class="fline">Nothing in the next three days</div></div>`;
        }
        return gameCard(g, ctx, { key: `fc:${index}`, leagueWord, solo: f });
    }
    /** A game's carousel card: kicker, the two sides and the short score (or "v"), the line, Watch and Record (Remind me is in the menu, #345). */
    function gameCard(g, ctx, { key, leagueWord, solo = null }) {
        const { front, now } = ctx;
        const r = row(g, ctx), live = r.live != null;
        let kicker = live ? `${isOnAir(g) ? 'On air' : 'Live'} · ${leagueWord}` : terminal(g) ? `${statusWord(g)} · ${leagueWord}` : `${leagueWord} · ${startLine(g, now)}`;
        const line = [];
        if (isOnAir(g)) line.push(onAirLine(g));
        else if (live) { if (r.live !== 'Live') line.push(r.live); }
        else if (!terminal(g)) line.push(startLine(g, now));
        else line.push(capitalized(statusWord(g)));
        const ch = channelLine(g);
        if (ch && !terminal(g)) line.push(ch);
        let mid;
        if (r.two) {
            const side = (c, i) => `<span class="fside"><span class="bw">${badge(c.name, c.logo, 48, g.league)}${r.stars.includes(i) ? '<span class="st" aria-hidden="true">★</span>' : ''}</span><span class="fn">${r.stars.includes(i) ? '<span class="visually-hidden">Your team, </span>' : ''}${e(c.name)}</span></span>`;
            // the short score in the middle, as large as fits, the overs or goals.behinds small under it (iOS #254)
            const size = !r.short ? '' : r.short.length <= 5 ? '' : r.short.length <= 9 ? ' mid' : ' small';
            const score = !r.score ? '<span class="fscore v pig-amount">v</span>'
                : `<span class="fscore${size} pig-amount">${r.short === r.score ? e(r.score) : `<span aria-hidden="true">${e(r.short)}</span><span class="visually-hidden">${e(r.score)}</span>`}</span>`
                + (r.detail ? `<span class="fdetail pig-amount" aria-hidden="true">${e(r.detail)}</span>` : '');
            mid = `<span class="fsides">${side(g.competitors[0], 0)}<span class="fmid">${score}</span>${side(g.competitors[1], 1)}</span>`;
        } else {
            // iOS: the follow's badge, else the league's monogram disc in its colour
            const who = solo ? badge(solo.name, solo.logo, 48, g.league) : badge(g.league, null, 48, g.league);
            mid = `<span class="fsolo">${who}<span class="ft">${e(g.title)}${g.session ? `<small>${e(g.session)}</small>` : ''}</span></span>`;
        }
        const act = action(g, now), ev = !terminal(g) ? event(g) : null;
        let buttons = '';
        if (ev) {
            if (act === 'watch') buttons += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="${e(key)}:watch">${ICON.play}Watch</button>`;
            buttons += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="${e(key)}:record">${ICON.rec}Record</button>`;
        }
        return `<div class="fcard"><div class="kicker k${live ? ' live' : ''}">${live ? dot() : ''}<span>${e(kicker)}</span></div>`
            + `<button type="button" class="fbody" data-act="game" data-id="${e(g.id)}" data-key="${e(key)}">${mid}<span class="fline pig-amount">${e(line.join(' · '))}</span></button>`
            + (buttons ? `<div class="factions">${buttons}</div>` : '') + '</div>';
    }
    const position = (i, count) => `${Math.min(i + 1, count)} of ${count} ${count === 1 ? 'follow' : 'follows'}`;
    function dots(count, at = 0, word = position) {
        const n = Math.min(count, 12);
        return `<div class="dots" aria-hidden="true">${Array.from({ length: n }, (_, i) => `<i${i === at ? ' class="on"' : ''}></i>`).join('')}<span>${e(word(at, count))}</span></div>`;
    }

    /** iOS SportPhoneLayout.rowsPerSport: the rows a sport's card shows on the front page; its header opens the rest. */
    const ROWS_PER_SPORT = 3;
    function frontPhone(ctx) {
        const { front, now, labels, links = false } = ctx;
        let html = '';
        const follows = front.follows || [];
        if (follows.length) {
            html += `<div class="carousel" data-carousel="follows" aria-label="Your follows">${follows.map((_, i) => phoneCard(i, ctx)).join('')}</div>${dots(follows.length)}`;
        }
        if (nothingOn(front, now)) html += `<p class="xnote fquiet" role="status">${e(NOTHING_ON)}</p>`;
        else for (const sec of prioritySections(front)) {
            const games = sectionGames(sec, front).slice(0, ROWS_PER_SPORT);
            const note = headerLine(sec, front, now, labels);
            const head = links
                ? `<button type="button" class="grp-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="grp:${e(sec.sport)}"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="chev" aria-hidden="true">›</span><span class="note">${e(note)}</span></button>`
                : `<div class="grp-h"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="note">${e(note)}</span></div>`;
            html += `<section class="grp" aria-label="${e(sportTitle(sec.sport, ctx))}"><h3 class="sec-title">${head}</h3><div class="rows">${games.map(g => rowHtml(g, ctx)).join('')}</div></section>`;
        }
        return html + moreTiles(front, now, { link: links }, ctx);
    }

    /** The front page's whole content below the header, for either layout; or the state block's place when empty. */
    function front(ctx) {
        const { front: f, stale, staleSince } = ctx;
        let html = '';
        if (stale) html += staleNote(staleSince);
        if (f.scores === 'unavailable') html += scoresNote();
        return html + (ctx.phone ? frontPhone(ctx) : frontDesktop(ctx));
    }
    const isEmpty = (f) => !(f.sports || []).length;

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
    function sportGames(sport, front) {
        return unique((front.rails || []).filter(r => sportOf(r.league, r.sport, front) === sport).flatMap(r => railGames(front, r)));
    }
    function leagueGames(league, front) {
        return unique((front.rails || []).filter(r => r.league === league).flatMap(r => railGames(front, r)));
    }
    /** The hero: a follow of this sport live, else a live game in its leagues, else a follow's next, else the next game. */
    function sportHero(sport, front) {
        const follows = front.follows || [];
        const mine = follows.map((f, i) => i).filter(i => (follows[i].sport || sportOf(follows[i].league, null, front)) === sport && game(front, follows[i].gameId));
        const live = mine.filter(i => follows[i].state === 'live');
        const fi = front.hero && front.hero.followIndex;
        if (live.includes(fi)) return { gameId: follows[fi].gameId, followIndex: fi };
        if (live.length) return { gameId: follows[live[0]].gameId, followIndex: live[0] };
        const games = sportGames(sport, front);
        const on = games.find(showsLive);
        if (on) return { gameId: on.id, followIndex: null };
        const start = (i) => (Number.isFinite(follows[i].start) ? follows[i].start : (game(front, follows[i].gameId) || {}).start ?? Infinity);
        const next = mine.filter(i => follows[i].state === 'next').sort((a, b) => start(a) - start(b));
        if (next.length) return { gameId: follows[next[0]].gameId, followIndex: next[0] };
        const soon = games.filter(g => g.status === 'scheduled').sort((a, b) => a.start - b.start)[0];
        return { gameId: soon ? soon.id : null, followIndex: null };
    }
    /** The league the page opens on: the chosen one while it is the sport's, else the hero's, else the first. */
    function openingLeague(sport, front, chosen = null) {
        const leagues = sportLeagues(sport, front).map(s => s.league);
        if (chosen && leagues.includes(chosen)) return chosen;
        const h = game(front, sportHero(sport, front).gameId);
        if (h && leagues.includes(h.league)) return h.league;
        return leagues[0] || null;
    }
    /** The banner's list on a sport page: its leagues, each "2 live", its next start, or "Nothing scheduled". */
    function leagueItems(sport, front, now, labels) {
        return sportLeagues(sport, front).map(entry => {
            const live = entry.live > 0 || entry.line === 'live';
            const trailing = live ? `${Math.max(entry.live || 0, 1)} live` : entry.next && Number.isFinite(entry.next.start) ? when(entry.next.start, now) : 'Nothing scheduled';
            return { key: entry.league, title: label(entry.league, labels), trailing, live, badge: leagueBadge(entry.league) };
        });
    }
    /** A league's games in groups: Live, Later today, Coming up (later days, the next round), Earlier (newest first). */
    function leagueGroups(league, front, now) {
        const games = leagueGames(league, front);
        const live = games.filter(showsLive);
        const ended = games.filter(terminal).sort((a, b) => b.start - a.start);
        const upcoming = games.filter(g => !terminal(g) && !showsLive(g)).sort((a, b) => a.start - b.start);
        const today = upcoming.filter(g => !isNextRound(g) && sameDay(g.start, now));
        const later = upcoming.filter(g => !today.includes(g));
        return [['Live', live], ['Later today', today], ['Coming up', later], ['Earlier', ended]].filter(x => x[1].length).map(([title, list]) => ({ title, games: list }));
    }
    /** The phone carousel on a sport page: the league's followed games, then its others on now; else the next to start. */
    function leagueCards(league, front) {
        const out = [], seen = [];
        (front.follows || []).forEach((f, i) => {
            const g = f.league === league ? game(front, f.gameId) : null;
            if (g && !terminal(g) && !seen.includes(g.id)) { seen.push(g.id); out.push({ g, follow: f, key: `lc:${i}` }); }
        });
        const games = leagueGames(league, front);
        for (const g of games) if (showsLive(g) && !seen.includes(g.id)) { seen.push(g.id); out.push({ g, follow: null, key: `lc:${g.id}` }); }
        if (!out.length) {
            const next = games.filter(g => g.status === 'scheduled').sort((a, b) => a.start - b.start)[0];
            if (next) out.push({ g: next, follow: null, key: `lc:${next.id}` });
        }
        return out.slice(0, 8);
    }
    const EVENT_LEAGUES = ['Grand Slams', 'ATP Tour', 'WTA Tour', 'Majors', 'PGA Tour', 'DP World Tour', 'LIV', 'LPGA', 'UFC', 'IndyCar', 'NASCAR'];
    /** What a league's own page is (by the server's flags in /api/info), else "games": its C-R games only. */
    function leagueContent(league, sport, features = {}) {
        if (league === 'F1' && features.sportPages) return 'f1';
        if (league === 'NFL' && features.sportPageNfl) return 'nfl';
        if ((league === 'Cricket' || sport === 'Cricket') && features.sportPageCricket) return 'cricket';
        if (Array.isArray(features.sportPageLeagues) && features.sportPageLeagues.includes(league)) return 'league';
        if (features.sportPageEvents && EVENT_LEAGUES.includes(league)) return 'events';
        return 'games';
    }
    /** The link to a league's own page: "Rounds and standings", "Weekend and standings", "Scoreboard and tour"… */
    function moreTitle(content, sport) {
        if (content === 'nfl' || content === 'league') return 'Rounds and standings';
        if (content === 'f1') return 'Weekend and standings';
        if (content === 'cricket') return 'Scoreboard and tour';
        if (content === 'events') return ({ Golf: 'Leaderboard', Tennis: 'Order of play', Combat: 'Fight card' })[sport] || 'Events';
        return null;
    }
    /** A league with nothing to show: its one action is Open the TV Guide (secondary: the banner's button is the rose one). */
    const nothingSoon = (name) => `<div class="sp-league-empty">${UI.stateBlock('empty', { title: 'Nothing in the next three days', detail: `${name} has no games in the next three days.` }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;

    function groupsHtml(groups, ctx) {
        return groups.map(gr => `<section class="grp" aria-label="${e(gr.title)}"><h3 class="sec-title"><span class="grp-h plain"><span class="s">${e(gr.title)}</span></span></h3><div class="rows">${gr.games.map(g => rowHtml(g, ctx)).join('')}</div></section>`).join('');
    }
    /** "Rounds and standings ›  Premier League": the league's own page, where it has one (the pages that are built). */
    function moreRow(sport, league, ctx) {
        const content = leagueContent(league, sport, ctx.features);
        const title = (ctx.pages || []).includes(content) ? moreTitle(content, sport) : null;
        if (!title) return '';
        return `<button type="button" class="more-row" data-act="open-league" data-sport="${e(sport)}" data-league="${e(league)}" data-key="more:${e(league)}"><span class="s">${e(title)}</span><span class="chev" aria-hidden="true">›</span><span class="note">${e(label(league, ctx.labels))}</span></button>`;
    }

    /** A sport's page below its header: the banner and the league's groups (computer), or chips, carousel, groups (phone). */
    function sportPage(sport, ctx) {
        const { front: f, hide, now, labels, map, stale, staleSince, chosen } = ctx;
        const leagues = sportLeagues(sport, f), league = openingLeague(sport, f, chosen);
        const h = sportHero(sport, f), g = game(f, h.gameId);
        let html = (stale ? staleNote(staleSince) : '') + (f.scores === 'unavailable' ? scoresNote() : '');
        const groups = league ? leagueGroups(league, f, now) : [];
        const leagueLabel = league ? label(league, labels) : sport;
        if (!ctx.phone) {
            const words = g ? hero(g, f, hide, now, labels) : { kicker: sport, live: false, title: sport, line: 'Nothing in the next three days' };
            html += banner({ hero: words, items: leagueItems(sport, f, now, labels), listTitle: `<span class="up">${e(sport)} · Your leagues</span>`,
                selected: leagues.findIndex(x => x.league === league), art: backdrop(g, f, h.followIndex, map), back: 'Back to Sport',
                actions: heroButtons(g, now), listAct: 'league' });
            // #326: iPad's SportLeagueContent: the shown league's own page under the banner (rounds and standings, the F1
            // weekend, cricket, events), else its games as cards
            if (!league) return html + nothingSoon(leagueLabel);
            return html + `<div class="sp-embed" data-league="${e(league)}">${embeddedLeague(sport, league, ctx)}</div>`;
        }
        if (leagues.length > 1) {
            html += `<div class="chips" role="group" aria-label="${e(sport)} leagues">${leagues.map(x => `<button type="button" class="lchip${x.league === league ? ' on' : ''}" data-act="league" data-league="${e(x.league)}" aria-pressed="${x.league === league}" data-key="chip:${e(x.league)}">${e(label(x.league, labels))}</button>`).join('')}</div>`;
        }
        if (!league) return html + nothingSoon(sport);
        const cards = leagueCards(league, f);
        if (cards.length) {
            const word = label(league, labels);
            html += `<div class="carousel" data-carousel="league:${e(league)}" aria-label="${e(word)}">${cards.map(c => gameCard(c.g, ctx, { key: c.key, leagueWord: word, solo: c.follow })).join('')}</div>`
                + dots(cards.length, 0, (i, n) => `${Math.min(i + 1, n)} of ${n}`);
        }
        if (!groups.length && !cards.length) return html + nothingSoon(leagueLabel);
        return html + groupsHtml(groups, ctx) + moreRow(sport, league, ctx);
    }


    // ---------- a league's page: rounds, fixtures, standings (C-T, C-Q; SportFixtureModels, SportFixtureView) ----------

    /** A followed name matches a team by its name, full name or abbreviation, any case. */
    const followsTeam = (names, ...keys) => { const want = names.map(lower); return keys.filter(Boolean).map(lower).some(k => want.includes(k)); };
    /** The detail as it may be drawn: none before the start; with scores hidden only neutral words ("Live", "Played"). */
    function fixtureDetail(detail, status, hide) {
        if (status === 'scheduled') return null;
        if (status === 'postponed') return 'Postponed';
        if (status === 'cancelled') return 'Cancelled';
        if (status === 'live' || status === 'break') return hide ? 'Live' : (detail || 'Live');
        if (detail === 'Suspended') return 'Suspended';
        return hide ? 'Played' : (detail || 'Final');
    }
    const pct = (value, key) => {
        if (key !== 'percentage' || value == null || !Number.isFinite(Number(String(value).trim()))) return value;
        return Number(value).toFixed(1);
    };
    /** "Bills" for "BUF": an NFL team's short name, else its abbreviation. */
    const nflName = (abbr, page) => (page.teams && page.teams[abbr] && page.teams[abbr].name) || abbr;
    const winShare = (r) => { const w = r.wins || 0, l = r.losses || 0, t = r.ties || 0; return w + l + t > 0 ? (w + t / 2) / (w + l + t) : 0; };

    /** The NFL page (C-Q) as a fixture league; with scores hidden no score, record, situation or result word. */
    function nflFixture(page, following, hide) {
        const followed = (abbr) => { const t = page.teams && page.teams[abbr]; return followsTeam(following, t && t.name, t && t.full, abbr); };
        const side = (s, g) => ({ id: s.abbr, abbr: s.abbr, name: nflName(s.abbr, page), logo: logo(page.teams && page.teams[s.abbr] && page.teams[s.abbr].logo),
            color: (page.teams && page.teams[s.abbr] && page.teams[s.abbr].color) || null,
            record: hide ? null : s.record || null, score: g.status !== 'scheduled' && !hide && s.score != null ? String(s.score) : null, followed: followed(s.abbr) });
        const rounds = (page.weeks || []).map(w => ({ key: String(w.number), pkey: w.key != null ? String(w.key) : null, label: w.label || `Week ${w.number}`, current: !!w.current,
            note: (w.byes || []).length ? `Bye: ${w.byes.map(a => nflName(a, page)).join(', ')}` : null,
            games: (w.games || []).map(g => ({ id: g.id, start: g.start, status: g.status, detail: fixtureDetail(g.detail, g.status, hide),
                situation: hide || g.status !== 'live' || !g.situation ? null : g.situation.downDistance || null,
                home: side(g.home, g), away: side(g.away, g), channels: g.channels || [], card: g.card || null, rec: g.rec || null })) }));
        const divisions = (page.standings && page.standings.divisions) || [];
        const mine = divisions.flatMap(d => d.teams || []).find(r => followed(r.abbr));
        const row = (rank, r) => ({ id: r.abbr, rank, abbr: r.abbr, name: nflName(r.abbr, page), logo: logo(page.teams && page.teams[r.abbr] && page.teams[r.abbr].logo),
            color: (page.teams && page.teams[r.abbr] && page.teams[r.abbr].color) || null,
            values: [r.record || null, r.streak || null], followed: !!mine && r.abbr === mine.abbr });
        const hasMine = (d) => !!mine && (d.teams || []).some(r => r.abbr === mine.abbr);
        const views = !divisions.length ? [] : [
            { name: 'Division', tables: [...divisions.filter(hasMine), ...divisions.filter(d => !hasMine(d))]
                .map(d => ({ title: d.name, columns: ['W-L', 'Streak'], rows: (d.teams || []).map((r, i) => row(i + 1, r)) })) },
            { name: 'Conference', tables: (() => {
                let confs = [...new Set(divisions.map(d => d.conference).filter(Boolean))].sort();
                const my = divisions.find(hasMine);
                if (my && my.conference) confs = [my.conference, ...confs.filter(c => c !== my.conference)];
                return confs.map(c => ({ title: c, columns: ['W-L', 'Streak'], rows: divisions.filter(d => d.conference === c).flatMap(d => d.teams || [])
                    .sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99) || String(a.abbr).localeCompare(String(b.abbr))).map((r, i) => row(r.seed ?? i + 1, r)) }));
            })() },
            { name: 'Overall', tables: [{ title: 'League', columns: ['W-L', 'Streak'], rows: divisions.flatMap(d => d.teams || []).sort((a, b) => {
                const d = winShare(b) - winShare(a); if (d) return d;
                const pd = ((b.pointsFor || 0) - (b.pointsAgainst || 0)) - ((a.pointsFor || 0) - (a.pointsAgainst || 0));
                return pd || String(a.abbr).localeCompare(String(b.abbr));
            }).map((r, i) => row(i + 1, r)) }] }];
        return { league: 'NFL', rounds, views, awayFirst: true };
    }

    /** A C-T league page as a fixture league; with scores hidden no score and no result word (the standings are not drawn). */
    function leagueFixture(page, league, following, hide) {
        const teams = page.teams || {};
        const followed = (id, abbr) => (id != null && id === page.following) || followsTeam(following, teams[id] && teams[id].name, teams[id] && teams[id].full, abbr);
        const side = (s, g) => {
            const t = teams[s.id] || {};
            const played = !['scheduled', 'postponed', 'cancelled'].includes(g.status);
            return { id: s.id || s.abbr, abbr: s.abbr || t.abbr, color: t.color || null, name: t.name || t.full || s.abbr, logo: logo(t.logo), record: null,
                score: hide || !played || s.score == null ? null : String(s.score), followed: followed(s.id, s.abbr) };
        };
        const rounds = (page.rounds || []).map(r => ({ key: r.key, label: r.label, current: !!r.current, note: null,
            games: (r.games || []).map(g => ({ id: g.id, start: g.start, status: g.status, detail: fixtureDetail(g.detail, g.status, hide), situation: null,
                home: side(g.home, g), away: side(g.away, g), channels: g.channels || [], card: g.card || null, rec: g.rec || null })) }));
        const tables = ((page.standings && page.standings.groups) || []).map(gr => ({ title: gr.name || null, columns: (gr.columns || []).map(c => c.label),
            rows: (gr.rows || []).map(r => { const t = teams[r.id] || {};
                return { id: r.id || r.abbr, rank: r.rank, abbr: r.abbr || t.abbr, color: t.color || null, name: t.name || t.full || r.abbr, logo: logo(t.logo),
                    values: (gr.columns || []).map(c => pct(r.values ? r.values[c.key] : null, c.key)), followed: followed(r.id, r.abbr) }; }) }));
        return { league, rounds, views: tables.length ? [{ name: '', tables }] : [] };
    }

    const roundOf = (fx, chosen) => fx.rounds.find(r => r.key === chosen) || fx.rounds.find(r => r.current) || fx.rounds[fx.rounds.length - 1] || null;
    const viewOf = (fx, chosen) => fx.views.find(v => v.name === chosen) || fx.views[0] || null;
    /** The followed team's table first. */
    const orderTables = (view) => [...view.tables.filter(t => t.rows.some(r => r.followed)), ...view.tables.filter(t => !t.rows.some(r => r.followed))];
    /** The view's tables in groups of at most four (by their title's first word, else runs of four). */
    function tableGroups(view, size = 4) {
        const all = orderTables(view);
        if (all.length <= size) return [{ name: '', tables: all }];
        const named = [];
        for (const t of all) {
            const word = (t.title || '').split(' ')[0] || '';
            const g = named.find(x => x.name === word);
            if (g) g.tables.push(t); else named.push({ name: word, tables: [t] });
        }
        if (named.length > 1 && named.every(g => g.name && g.tables.length <= size)) return named;
        const out = [];
        for (let i = 0; i < all.length; i += size) out.push({ name: `Tables ${i + 1}–${Math.min(i + size, all.length)}`, tables: all.slice(i, i + size) });
        return out;
    }

    /** #347: a page item's C-R card id (C-P, C-Q, C-S, C-T `card`), what its recording carries as `gameId`; null when none. */
    const cardOf = (x) => (x && typeof x.card === 'string' && x.card ? x.card : null);
    /**
     * A fixture's C-R card: the one whose id is the fixture's `card` (#347; none when the front has no such card, never
     * another game's), else, with no `card` (an older server), the same league, both teams named, starting within 90
     * minutes: its channels and actions.
     */
    function fixtureCard(g, league, front) {
        const games = (front && front.games) || [];
        if (cardOf(g)) return games.find(c => c.id === cardOf(g)) || null;
        return games.find(c => {
            if (c.league !== league || Math.abs(c.start - g.start) > 90 * 60000 || !twoSided(c)) return false;
            const names = c.competitors.map(x => lower(x.name));
            const named = (s) => { const mine = [s.name, s.abbr].map(lower); return names.some(n => mine.some(m => m === n || m.endsWith(' ' + n) || n.endsWith(' ' + m))); };
            return named(g.home) && named(g.away);
        }) || null;
    }
    /** A fixture without a C-R card as a game on its own channels (Watch, Remind me, Record). */
    function fixtureGame(g, fx) {
        const starts = g.channels.map(c => c.start).filter(Number.isFinite), ends = g.channels.map(c => c.end).filter(Number.isFinite);
        const start = starts.length ? Math.min(...starts) : g.start, end = ends.length ? Math.max(...ends) : g.start + 3 * 3600000;
        const sides = fx.awayFirst ? [g.away, g.home] : [g.home, g.away];
        return { id: `fx:${fx.league}:${g.id}`, synthetic: true, card: cardOf(g), league: fx.league, title: sides.map(s => s.name).join(fx.awayFirst ? ' at ' : ' v '),
            start, end: Math.max(end, start + 60000), status: g.status === 'done' ? 'finished' : g.status === 'live' || g.status === 'break' ? 'live' : g.status,
            competitors: sides.map(s => ({ name: s.name, logo: s.logo })), channels: g.channels, events: [], freshness: 'unavailable', progress: {} };
    }

    /** One fixture card: the two sides (badge, star, name, record, score), the situation, then its state and channel. */
    function fixtureCardHtml(g, fx, ctx) {
        const { now } = ctx;
        const card = fixtureCard(g, fx.league, ctx.front);
        const id = card ? card.id : `fx:${fx.league}:${g.id}`;
        const sides = fx.awayFirst ? [g.away, g.home] : [g.home, g.away];
        const followed = g.home.followed || g.away.followed, ongoing = g.status === 'live' || g.status === 'break';
        const rows = sides.map(s => `<span class="trow">${badge(s.name, s.logo, 22, fx.league, s)}<span class="n">${e(s.name)}${s.followed ? star() : ''}</span>${s.record ? `<span class="rec">${e(s.record)}</span>` : ''}${s.score != null ? `<span class="sc pig-amount">${e(s.score)}</span>` : ''}</span>`).join('');
        let bot;
        if (ongoing) bot = `${dot()}<span class="clk pig-amount">${e(g.detail || 'Live')}</span>`;
        else if (g.detail) bot = `<span class="res">${e(g.detail)} · ${e(UI.date(g.start))}</span>`;
        else bot = `<span class="when pig-amount">${e(when(g.start, now))}</span>`;
        const channel = (card && card.channels && card.channels[0] && card.channels[0].name) || (g.channels[0] && g.channels[0].name);
        if (g.status !== 'done') bot += `<span class="ch">${e(channel || 'Not in guide yet')}</span>`;
        const more = g.status === 'done' ? '' : moreButton(id, sides.map(x => x.name).join(fx.awayFirst ? ' at ' : ' v '));
        return `<div class="gitem fxitem${more ? ' has-more' : ''}"><button type="button" class="fx${followed ? ' fol' : ongoing ? ' live' : ''}" data-act="game" data-id="${e(id)}" data-key="fx:${e(g.id)}">${rows}${g.situation ? `<span class="sline">${e(g.situation)}</span>` : ''}<span class="cbot">${bot}</span></button>${more}</div>`;
    }

    function standingsHtml(fx, ctx, label_) {
        const { hide } = ctx;
        const view = viewOf(fx, ctx.standingsView);
        if (!view && !hide) return '';
        const viewChips = fx.views.length > 1 ? fx.views.map(v => `<button type="button" class="fchip${v === view ? ' on' : ''}" data-act="standings-view" data-view="${e(v.name)}" aria-pressed="${v === view}" data-key="view:${e(v.name)}">${e(v.name)}</button>`).join('') : '';
        let body;
        if (hide) {
            body = `<div class="lcard"><div class="lh"><b>Standings hidden</b></div><p class="hidden-note">${ICON.eyeOff}<span>Scores hidden</span></p></div>`;
        } else {
            const groups = tableGroups(view), group = groups.find(g => g.name === ctx.tableGroup) || groups[0];
            const groupChips = groups.length > 1 ? `<div class="rounds">${groups.map(g => `<button type="button" class="fchip${g === group ? ' on' : ''}" data-act="table-group" data-group="${e(g.name)}" aria-pressed="${g === group}" data-key="tg:${e(g.name)}">${e(g.name)}</button>`).join('')}</div>` : '';
            body = groupChips + group.tables.map(t => `<div class="lcard"><div class="lh"><b>${e(t.title || label_)}</b>${t.columns.length ? `<span>${e(t.columns.join(' · '))}</span>` : ''}</div>`
                + `<table class="st"><thead class="visually-hidden"><tr><th scope="col"><span class="visually-hidden">Position</span></th><th scope="col" class="tl">Team</th>${t.columns.map(c => `<th scope="col">${e(c)}</th>`).join('')}</tr></thead><tbody>`
                + t.rows.map((r, i) => `<tr${r.followed ? ' class="me"' : ''}><td class="pos pig-amount">${e(r.rank ?? i + 1)}</td><td class="nm"><div>${badge(r.name, r.logo, ctx.phone ? 20 : 24, null, r)}${r.followed ? star() : ''}<span>${e(r.name)}</span></div></td>${r.values.map((v, j) => `<td class="pig-amount${j === r.values.length - 1 ? ' pts' : ''}">${e(v ?? '–')}</td>`).join('')}</tr>`).join('')
                + '</tbody></table></div>').join('');
        }
        return `<section class="standings" aria-label="Standings"><div class="subhead"><h3>Standings</h3>${viewChips ? `<div class="views">${viewChips}</div>` : ''}</div>${body}</section>`;
    }

    /** A fixture league's page below its header: the round switcher, the round's games, the standings beside or under. */
    function fixturePage(fx, ctx, label_) {
        const round = roundOf(fx, ctx.round);
        const chips = fx.rounds.map(r => `<button type="button" class="fchip${r === round ? ' on' : ''}" data-act="round" data-round="${e(r.key)}" aria-pressed="${r === round}" data-key="round:${e(r.key)}">${e(r.label)}</button>`).join('');
        const note = round ? round.note || `${round.games.length} ${round.games.length === 1 ? 'game' : 'games'}` : '';
        const games = round && round.games.length ? `<div class="fxgrid">${round.games.map(g => fixtureCardHtml(g, fx, ctx)).join('')}</div>` : '<p class="sp-muted">No games in this round.</p>';
        const standings = fx.views.length || ctx.hide ? standingsHtml(fx, ctx, label_) : '';
        return `<div class="league${standings ? '' : ' solo'}"><div><div class="rounds" role="group" aria-label="Rounds">${chips}<span class="rnote">${e(note)}</span></div>${games}</div>${standings ? `<div>${standings}</div>` : ''}</div>`;
    }

    /** The words of a league page's states (#280). */
    const leagueWords = (label_) => ({
        failed: { title: `${label_} didn’t load`, detail: `PigTV couldn’t get ${label_} from your server. Your other sports, the TV Guide and your recordings still work.` },
        unavailable: { title: `${label_} isn’t available right now`, detail: `Your server hasn’t had ${label_} from the scores feed yet, or can’t reach it at the moment. Your other sports, the TV Guide and your recordings still work.` },
        empty: { title: `No ${label_} games listed`, detail: `The scores feed has no rounds for ${label_} at the moment.` }
    });
    /** A league without a page of its own: its C-R games as cards. */
    function gamesGrid(league, ctx) {
        const games = leagueGames(league, ctx.front);
        if (!games.length) return nothingSoon(label(league, ctx.labels));
        return `<div class="cardgrid">${games.map(g => card(g, ctx)).join('')}</div>`;
    }

    /** iPad's SportLeagueContent.games: the league's name and its C-R games as cards, or "Nothing in the next three days". */
    function leagueGamesHtml(league, ctx) {
        const word = label(league, ctx.labels), games = leagueGames(league, ctx.front);
        return `<section class="lgames" aria-label="${e(word)}"><h3 class="sec-title"><span class="sec-h"><span class="s">${e(word)}</span></span></h3>`
            + (games.length ? `<div class="cardgrid">${games.map(g => card(g, ctx)).join('')}</div>` : nothingSoon(word)) + '</section>';
    }
    /**
     * #326: what a sport page shows under its banner on a wide window (iPad's SportLeagueContent): the league's own page
     * where the server has one (its state `ctx.leaguePage`, without a banner of its own), else its games as cards.
     */
    function embeddedLeague(sport, league, ctx) {
        const kind = leagueContent(league, sport, ctx.features || {});
        if (ctx.featuresLoaded === false) return placeholder('league');
        if (kind !== 'games' && (ctx.pages || []).includes(kind)) return leaguePage(sport, league, kind, ctx.leaguePage || null, { ...ctx, embedded: true });
        return leagueGamesHtml(league, ctx);
    }

    /**
     * A league's own page below its header. `lp`: the league page's state from the controller ({ answer, failed,
     * loaded, stale, updatedAt }); `kind`: leagueContent(). Fixture leagues (C-T, C-Q) draw their rounds and standings;
     * the others their C-R games until their own page is built.
     */
    function leaguePage(sport, league, kind, lp, ctx) {
        const word = label(league, ctx.labels), words = leagueWords(word);
        if (!['league', 'nfl', 'f1', 'cricket', 'events'].includes(kind)) return gamesGrid(league, ctx);
        const a = lp && lp.answer;
        // #326 review: embedded under a sport's banner, a league page that failed, is not available or lists no rounds
        // never hides the league's games the front page already has: they show as cards (as the page did before)
        const theirs = ctx.embedded && ctx.front ? leagueGames(league, ctx.front) : [];
        const fallback = () => (theirs.length ? leagueGamesHtml(league, ctx) : null);
        if (!a && lp && lp.failed && fallback()) return fallback();
        if (a && a.available === false && fallback()) return fallback();
        if (!a) {
            if (lp && lp.failed) return `<div class="sp-state" id="sp-state" data-state="league-error" data-title="${e(words.failed.title)}" data-detail="${e(words.failed.detail)}"></div>`;
            return placeholder(kind === 'nfl' ? 'league' : kind, ctx.phone);
        }
        if (a.available === false) return `<div class="sp-state" id="sp-state" data-state="league-error" data-title="${e(words.unavailable.title)}" data-detail="${e(words.unavailable.detail)}"></div>`;
        const following = ctx.following || [];
        if (kind === 'f1') {
            if (!a.weekend) return (lp.stale ? staleNote(lp.updatedAt) : '') + `<div class="sp-league-empty">${UI.stateBlock('empty', { title: 'No race scheduled', detail: 'The next race weekend shows here once the scores feed lists it.' }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;
            return (lp.stale ? staleNote(lp.updatedAt) : '') + f1Page(a, ctx);
        }
        if (kind === 'cricket') return (lp.stale ? staleNote(lp.updatedAt) : '') + cricketPage(a, league, ctx);
        if (kind === 'events') return (lp.stale ? staleNote(lp.updatedAt) : '') + eventsPage(a, sport, league, ctx);
        const fx = kind === 'nfl' ? nflFixture(a, following, ctx.hide) : leagueFixture(a, league, following, ctx.hide);
        const note = lp.stale ? staleNote(lp.updatedAt) : '';
        if (!fx.rounds.length) return note + (fallback() || `<div class="sp-league-empty">${UI.stateBlock('empty', words.empty, { label: 'Open the TV Guide', href: '#guide' })}</div>`);
        const season = a.season && (a.season.label || a.season.year) ? String(a.season.label || a.season.year) : '';
        // the front page's games of the league that none of its rounds holds (a thin league page): after it, as cards
        const held = new Set();
        for (const r of fx.rounds) for (const g of r.games) { const c = fixtureCard(g, league, ctx.front); if (c) held.add(c.id); }
        const more = theirs.filter(g => !terminal(g) && !held.has(g.id));
        const extra = more.length ? `<section class="lgames more" aria-label="${e(`More ${word}`)}"><h3 class="sec-title"><span class="sec-h"><span class="s">${e(`More ${word}`)}</span></span></h3><div class="cardgrid">${more.map(g => card(g, ctx)).join('')}</div></section>` : '';
        return note + fixturePage(fx, { ...ctx, season }, word) + extra;
    }

    // ---------- Formula 1 (C-P; SportMotorViews, F1PageText) ----------

    /** A circuit map from the logo cache, at the size the server draws it (`?size=3840`), else null. */
    const mapPath = (p) => (typeof p === 'string' && /^\/api\/logo\/[A-Za-z0-9_.-]+(\?size=\d+)?$/.test(p) && !p.includes('..') ? p : null);
    const hex = (c) => (typeof c === 'string' && /^[0-9A-Fa-f]{6}$/.test(c) ? `#${c}` : null);
    const shortGp = (name) => String(name || '').replace('Grand Prix', 'GP').trim();
    const surname = (name) => String(name || '').split(' ').pop();
    /** "Fri 20 Nov · 1:30 pm". */
    const dayClock = (ms) => `${UI.date(ms)} · ${lowClock(ms)}`;
    /** "in 35 min", "in 14 h", "in 2 days". */
    function countdown(to, now) {
        const minutes = Math.max(1, Math.ceil((to - now) / 60000));
        if (minutes < 60) return `in ${minutes} min`;
        const hours = Math.floor(minutes / 60);
        return hours < 48 ? `in ${hours} h` : `in ${Math.floor(hours / 24)} days`;
    }
    const f1Live = (s, now) => s.status === 'live' || (s.status !== 'done' && s.start <= now && now < s.end);
    const f1OnAir = (s, now) => s.onAir === true && s.status === 'scheduled' && now < s.start;
    /** The session the hero speaks about: the live one, else the next to start. */
    const focusSession = (w, now) => (w.sessions || []).find(s => f1Live(s, now)) || (w.sessions || []).find(s => s.status !== 'done' && s.start > now) || null;
    /** A session's state: live, on air, next, done (the top driver, or "Finished" with scores hidden), or later. */
    function sessionPill(s, w, now, hide) {
        if (f1Live(s, now)) return { state: 'live', line: 'On now' };
        if (f1OnAir(s, now)) return { state: 'onair', line: `On air · starts ${lowClock(s.start)}` };
        if (s.status === 'done' || s.end <= now) {
            if (hide || !s.top || !s.top.driver) return { state: 'done', line: 'Finished' };
            return { state: 'done', line: `${({ pole: 'Pole', winner: 'Winner', fastest: 'Fastest' })[s.top.kind] || 'Top'} · ${surname(s.top.driver)}` };
        }
        const f = focusSession(w, now);
        if (f && f.id === s.id) { const c = countdown(s.start, now); return { state: 'next', line: c[0].toUpperCase() + c.slice(1) }; }
        return { state: 'later', line: '' };
    }
    /** A session as a game on its channels' own airing (Watch, Remind me, Record). */
    function sessionGame(s, w, now) {
        return { id: `f1s:${s.id}`, synthetic: true, card: cardOf(s), league: 'F1', title: `${shortGp(w.name)} · ${s.name}`, session: s.name,
            start: s.start, end: s.end, status: s.status === 'done' ? 'finished' : f1Live(s, now) ? 'live' : 'scheduled',
            competitors: [], channels: s.channels || [], events: [], freshness: 'unavailable', progress: {}, onAir: s.onAir === true };
    }
    function f1Hero(page, now, following) {
        const w = page.weekend, s = focusSession(w, now);
        const kicker = [!s ? 'Weekend finished' : f1Live(s, now) ? 'Live' : f1OnAir(s, now) ? 'On air' : 'Next', 'Motorsport', 'Formula 1'];
        if (following.length) kicker.push('Your driver');
        const line = s ? [s.name, f1OnAir(s, now) ? `On air · starts ${lowClock(s.start)}` : when(s.start, now), (s.channels || [])[0] ? s.channels[0].name : 'Not in guide yet'] : [`Round ${w.round || ''}`.trim(), w.circuit].filter(Boolean);
        return { hero: { kicker: kicker.join(' · '), live: !!s && (f1Live(s, now) || f1OnAir(s, now)), title: w.name, line: line.filter(Boolean).join(' · ') }, session: s };
    }
    function f1Tiles(page, now, hide) {
        const w = page.weekend;
        const tiles = (w.sessions || []).map(s => {
            const p = sessionPill(s, w, now, hide);
            const tag = p.state === 'live' ? '<span class="tag live">Live</span>' : p.state === 'onair' ? '<span class="tag live">On air</span>' : p.state === 'next' ? '<span class="tag next">Next</span>' : '';
            return `<button type="button" class="tile${p.state === 'done' ? ' done' : p.state === 'live' ? ' live' : ''}" data-act="game" data-id="${e(`f1s:${s.id}`)}" data-key="tile:${e(s.id)}"><span class="tt">${e(s.name)}${tag}</span><span class="wh pig-amount">${e(dayClock(s.start))}</span><span class="ln">${e(p.line)}</span><span class="chn">${e((s.channels || [])[0] ? s.channels[0].name : 'Not in guide yet')}</span></button>`;
        }).join('');
        return tiles;
    }
    function circuitTile(info, dark) {
        const stats = [['Length', info && info.length], ['Laps', info && info.laps], ['Turns', info && info.turns], ['Lap record', info && info.lapRecord]];
        const map = mapPath(dark && info && info.mapDark ? info.mapDark : info && info.map);
        return `<div class="circuit"><dl class="stats">${stats.map(([k, v]) => `<div><dt>${e(k)}</dt><dd class="pig-amount">${e(v ?? '—')}</dd></div>`).join('')}</dl>${map ? `<img src="${e(map)}" alt="" aria-hidden="true" loading="lazy">` : ''}</div>`;
    }
    const f1Points = (v) => (v == null || !Number.isFinite(Number(v)) ? '' : Number.isInteger(Number(v)) ? String(v) : Number(v).toFixed(1));
    function f1Lists(page, following, hide) {
        const want = following.map(lower);
        const results = page.results, st = page.standings;
        const card = (title, note, rows) => `<div class="lcard"><div class="lh"><b>${e(title)}</b>${note ? `<span>${e(note)}</span>` : ''}</div>${rows}</div>`;
        const hiddenRows = evHiddenNote('Scores hidden');
        const mrow = (pos, name, color, detail, points, followed) => `<div class="mrow${followed ? ' me' : ''}"><span class="ps pig-amount">${e(pos)}</span><span class="bar" style="background:${hex(color) || 'var(--disc)'}"></span>${followed ? star('Your driver') : ''}<span class="nm">${e(name)}</span>${points != null ? `<span class="pt pig-amount">${e(points)}</span>` : detail ? `<span class="dt">${e(detail)}</span>` : ''}</div>`;
        const lists = [];
        if (results) lists.push(card(results.kind === 'grid' ? 'Starting grid' : results.title || 'Last race', '',
            hide ? hiddenRows : (results.rows || []).slice(0, 10).map(r => mrow(r.pos, r.driver, r.teamColor, r.team, null, want.includes(lower(r.driver)))).join('')));
        if (st) {
            const note = st.afterRound != null ? `After round ${st.afterRound}` : '';
            lists.push(card('Drivers', note, hide ? hiddenRows : (st.drivers || []).slice(0, 10).map(r => mrow(r.pos, r.name, r.teamColor, null, f1Points(r.points), want.includes(lower(r.name)))).join('')));
            lists.push(card('Constructors', note, hide ? hiddenRows : (st.constructors || []).slice(0, 10).map(r => mrow(r.pos, r.name, r.teamColor, null, f1Points(r.points), false)).join('')));
        }
        return lists.length ? `<div class="lists3">${lists.join('')}</div>` : '';
    }
    /** The Formula 1 page below its header: the banner (computer), the session tiles and the circuit, then the lists. */
    function f1Page(page, ctx) {
        const { now, hide, phone } = ctx, w = page.weekend, following = ctx.following || [];
        const { hero: h, session } = f1Hero(page, now, following);
        const g = session ? sessionGame(session, w, now) : null;
        let html = '';
        if (!phone) {
            if (!ctx.embedded) html += banner({ hero: h, items: [], back: 'Back to Motorsport', art: mapPath(w.info && w.info.map) ? { map: mapPath(ctx.dark && w.info.mapDark ? w.info.mapDark : w.info.map) } : null,
                actions: heroButtons(g, now) });
            html += `<div class="tiles">${f1Tiles(page, now, hide)}${circuitTile(w.info, ctx.dark)}</div>`;
        } else {
            html += `<div class="tiles">${f1Tiles(page, now, hide)}</div><div class="circuit-p">${circuitTile(w.info, ctx.dark)}</div>`;
        }
        return html + f1Lists(page, following, hide);
    }

    // ---------- cricket (C-S; CricketPageView, CricketPageModels) ----------

    const INTERNATIONAL = ['Cricket', "Women's Cricket"];
    /** The followed league a match belongs to (C-S `league`, else its competition's name, else the one International group). */
    function cricketLeagueOf(id, named, competition, scope) {
        if (named && String(named).trim()) return String(named).trim();
        const c = lower(String(competition || '').trim());
        if (c) {
            const hit = scope.leagues.find(l => lower(l) === c || lower(label(l, scope.labels)) === c);
            if (hit) return hit;
        }
        const groups = scope.leagues.filter(l => INTERNATIONAL.includes(l));
        return groups.length === 1 ? groups[0] : null;
    }
    const cricketTitle = (teams) => (teams || []).map(t => t.name).join(' v ');
    /** One team's innings: "329 & 200/5", "406/5d"; nothing when it has not batted. */
    function innings(list) {
        const parts = (list || []).filter(i => i.runs != null).map(i => `${i.runs}${i.wickets != null && i.wickets < 10 ? `/${i.wickets}` : ''}${i.declared ? 'd' : ''}`);
        return parts.length ? parts.join(' & ') : null;
    }
    function scoreboard(lead) {
        const cols = Math.max(1, ...(lead.innings || []).map(l => l.length));
        const names = ['1st inns', '2nd inns', '3rd inns', '4th inns'];
        const headers = [...Array.from({ length: cols }, (_, i) => names[i] || `Inns ${i + 1}`), 'Overs'];
        const rows = (lead.teams || []).map((t, ti) => {
            const list = (lead.innings || [])[ti] || [];
            const open = [...list].reverse().find(i => i.current);
            return [...Array.from({ length: cols }, (_, i) => (i < list.length ? innings([list[i]]) : null)), open ? open.overs : null];
        });
        return { headers, rows };
    }
    const dayNumber = (lead) => { const n = parseInt(String(lead.day || '').replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : ((lead.days || []).find(d => d.state === 'live') || {}).number ?? null; };
    const nextDay = (lead) => ((lead.days || []).find(d => d.state === 'next') || {}).number ?? null;
    /** The pill: "Live"; "Day 5 in 21 h" before the next day; "Starts in 3 h"; "Finished". */
    function cricketPill(lead, now) {
        if (lead.status === 'live') return 'Live';
        if (lead.status === 'done') return 'Finished';
        const next = lead.nextStart ?? (lead.status === 'scheduled' ? lead.start : null);
        if (next == null) return lead.breakLabel || 'Break';
        const word = lead.status === 'break' ? (nextDay(lead) ? `Day ${nextDay(lead)}` : 'Play') : (lead.days || []).length > 1 && nextDay(lead) > 1 ? `Day ${nextDay(lead)}` : 'Starts';
        return next > now ? `${word} ${countdown(next, now)}` : (lead.breakLabel || 'Soon');
    }
    function daySub(day, lead, now) {
        if (day.state === 'live') return 'Live now';
        if (day.state === 'next' && lead.nextStart != null) return when(lead.nextStart, now);
        if (day.state === 'done' && lead.status === 'break' && day.number === dayNumber(lead) && lead.breakLabel) return lead.breakLabel;
        return day.date != null ? UI.date(day.date) : '';
    }
    /** A series match's right-hand words: the lead's state on its own match, the result ("Finished" hidden), else its start. */
    function seriesResult(m, lead, hide, now) {
        if (lead && (m.current || m.id === lead.id)) {
            const day = lead.day ? lead.day.toLowerCase() : null;
            if (lead.status === 'live') return ['Live', day].filter(Boolean).join(' · ');
            if (lead.status === 'break') return [lead.breakLabel || 'Break', day].filter(Boolean).join(' · ');
        }
        if (m.status === 'done') return hide ? 'Finished' : (m.result || 'Finished');
        if (m.status === 'live') return 'Live';
        if (m.status === 'break') return 'Break';
        return m.start != null ? when(m.start, now) : '';
    }
    /** A cricket match as a game on its channels (Watch, Remind me, Record). */
    function cricketGame(m) {
        const starts = (m.channels || []).map(c => c.start).filter(Number.isFinite), ends = (m.channels || []).map(c => c.end).filter(Number.isFinite);
        const start = starts.length ? Math.min(...starts) : m.nextStart ?? m.start ?? 0, end = ends.length ? Math.max(...ends) : start + 8 * 3600000;
        return { id: `ck:${m.id}`, synthetic: true, card: cardOf(m), league: 'Cricket', title: cricketTitle(m.teams), start, end: Math.max(end, start + 60000),
            status: m.status === 'done' ? 'finished' : m.status === 'scheduled' ? 'scheduled' : 'live', competitors: (m.teams || []).map(t => ({ name: t.name, logo: t.logo })),
            channels: m.channels || [], events: [], freshness: 'unavailable', progress: {} };
    }
    function otherStatus(o, now) {
        if (o.status === 'live') return 'Live';
        if (o.status === 'break') return o.nextStart != null ? `Resumes ${when(o.nextStart, now)}` : 'Break';
        if (o.status === 'scheduled') { const t = o.nextStart ?? o.start; return t != null ? when(t, now) : 'Upcoming'; }
        return 'Finished';
    }
    /** #326: iOS's other-match card: the competition, the teams without badges, the line, the state (red when live, no
     *  dot; accent before; grey after) and the channel; a live card's red outline at 35 %. */
    function otherCard(o, ctx) {
        const live = o.status === 'live';
        const sc = ctx.hide ? [] : (o.scores || []);
        const rows = (o.teams || []).map((t, i) => `<span class="trow"><span class="n">${e(t.name)}</span>${sc[i] ? `<span class="sc pig-amount">${e(sc[i])}</span>` : ''}</span>`).join('');
        const ch = (o.channels || [])[0];
        const state = live ? 'clk' : o.status === 'done' ? 'res' : o.status === 'scheduled' ? 'soon' : 'when';
        return `<div class="gitem ock"><button type="button" class="gcard ocard${live ? ' live' : ''}" data-act="game" data-id="${e(`ck:${o.id}`)}" data-key="ck:${e(o.id)}"><span class="sk">${e(o.competition || 'Cricket')}</span>${rows}${!ctx.hide && o.line ? `<span class="sline">${e(o.line)}</span>` : ''}<span class="cbot"><span class="${state} pig-amount">${e(otherStatus(o, ctx.now))}</span>${o.status !== 'done' ? `<span class="ch">${e(ch ? ch.name : 'Not in guide yet')}</span>` : ''}</span></button></div>`;
    }
    function leadBlock(lead, ctx, leagueLabel) {
        const { hide, now } = ctx;
        const g = cricketGame(lead), act = action(g, now), ev = lead.status !== 'done' ? event(g) : null;
        const pill = cricketPill(lead, now);
        const kicker = [lead.label || lead.competition || leagueLabel, lead.venue, hide ? null : lead.seriesLine].filter(Boolean).join(' · ');
        let board;
        const mine = (t) => followsTeam(ctx.following || [], t && t.name);
        const who = (t, i) => {
            // iOS: heavy while batting, only with scores shown (a batting side says who is ahead in the match)
            const bat = !hide && lead.status === 'live' && ((lead.innings || [])[i] || []).some(x => x.current);
            return `<span class="nm${bat ? ' bat' : ''}">${badge(t.name, t.logo, ctx.phone ? 28 : 34, 'Cricket')}${mine(t) ? star() : ''}${e(t.name)}</span>`;
        };
        if (hide) {
            board = `<div class="board"><div class="tms">${(lead.teams || []).map((t, i) => `<div class="tm${mine(t) ? ' me' : ''}">${who(t, i)}</div>`).join('')}</div>`
                + `<div class="bhidden">${ICON.eyeOff}<span>Scores hidden</span></div></div>`;
        } else {
            const b = scoreboard(lead), cols = `grid-template-columns: minmax(0, 1fr) repeat(${b.headers.length}, minmax(64px, auto))`;
            board = `<div class="board"><div class="hdr" style="${cols}"><span></span>${b.headers.map(h => `<span>${e(h)}</span>`).join('')}</div>`
                + (lead.teams || []).map((t, i) => `<div class="tm${mine(t) ? ' me' : ''}" style="${cols}">${who(t, i)}${b.rows[i].map((v, j) => `<span class="${j === b.rows[i].length - 1 ? 'o' : 'r'} pig-amount">${e(v ?? '')}</span>`).join('')}</div>`).join('')
                + (lead.summary || (lead.crease && lead.crease.length) ? `<div class="sum">${lead.summary ? `<b>${e(lead.summary)}</b>` : ''}${lead.crease && lead.crease.length ? `<span>${e(lead.crease.map(c => (c.runs != null ? `${surname(c.name)} ${c.runs}*` : surname(c.name))).join(' · '))}</span>` : ''}</div>` : '')
                + '</div>';
        }
        const days = (lead.days || []).length > 1 ? `<div class="days">${lead.days.map(d => `<div class="day ${e(d.state)}"><b>Day ${e(d.number)}</b><small>${e(daySub(d, lead, now))}</small></div>`).join('')}</div>` : '';
        let actions = '';
        // #347 (Codex): a finished lead plays its recording (found by its `card`), as a finished card's press does
        if (lead.status === 'done' && cardOf(lead)) actions += `<button type="button" class="pill primary" data-act="game" data-id="${e(g.id)}" data-key="lead:recording">${ICON.play}Play recording</button>`;
        if (ev) {
            if (act === 'watch') actions += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="lead:watch">${ICON.play}Watch live</button>`;
            if (act !== 'none' && act !== 'details') actions += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="lead:record">${ICON.rec}Record</button>`;
        }
        const chn = ev ? (act === 'remind' ? `${when(ev.start, now)} on ${ev.channel.name}` : `on ${ev.channel.name}`) : lead.status === 'done' ? '' : 'Not in guide yet';
        return `<div class="lead"><div class="lead-k"><span>${e(kicker)}</span><span class="lpill${lead.status === 'live' ? ' live' : lead.status === 'done' ? ' done' : ''}">${e(pill)}</span></div>`
            + `<h3 class="ltitle">${e(cricketTitle(lead.teams))}</h3>${board}${days}<div class="cact">${actions}${chn ? `<span class="chn">${e(chn)}</span>` : ''}</div></div>`;
    }
    function seriesPanel(series, lead, ctx) {
        const pill = (m) => (lead && (m.current || m.id === lead.id) ? (lead.status === 'live' ? ' lpill live' : ' lpill') : '');
        return `<section class="series" aria-label="${e(series.name || 'Series')}"><div class="sh"><b>${e(series.name || '')}</b>${series.season ? `<span>${e(String(series.season).replace('/', '–'))}</span>` : ''}</div>`
            + (series.matches || []).map(m => {
                const inner = `<div class="a"><b>${e(m.label || '')}</b>${m.start != null ? `<span>${e(UI.date(m.start))}</span>` : ''}</div><span class="res${pill(m)}">${e(seriesResult(m, lead, ctx.hide, ctx.now))}</span>`;
                const cls = `sm${m.current || (lead && m.id === lead.id) ? ' cur' : ''}`;
                // #347 (Codex): a finished match of the tour plays its recording (found by its `card`) when pressed
                return m.status === 'done' && cardOf(m) ? `<button type="button" class="${cls} smbtn" data-act="game" data-id="${e(`ck:${m.id}`)}" data-key="sm:${e(m.id)}" aria-label="${e(`${m.label || 'Match'}: play its recording`)}">${inner}</button>`
                    : `<div class="${cls}">${inner}</div>`;
            }).join('')
            + '</section>';
    }
    /** The cricket page for one followed league: its lead match (scoreboard, days, actions) beside its tour, then its other matches. */
    function cricketPage(page, league, ctx) {
        const scope = { leagues: ctx.leagues || [league], labels: ctx.labels || {} };
        const mine = (m) => cricketLeagueOf(m.id, m.league, m.competition, scope) === league;
        const word = label(league, ctx.labels);
        const lead = page.lead && mine(page.lead) ? page.lead : null;
        const others = (page.others || []).filter(mine);
        if (!lead && !others.length) return ctx.front && leagueGames(league, ctx.front).length ? gamesGrid(league, ctx)
            : `<div class="sp-league-empty">${UI.stateBlock('empty', { title: 'No cricket today or tomorrow', detail: 'Matches show here once the scores feed lists them.' }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;
        let html = '';
        if (lead) {
            const series = page.series && (page.series.matches || []).length ? seriesPanel(page.series, lead, ctx) : '';
            html += `<div class="cric${series ? '' : ' solo'}">${leadBlock(lead, ctx, word)}${series}</div>`;
        }
        if (others.length) html += `<section class="others" aria-label="${e(lead ? `More ${word}` : word)}"><div class="oh"><h3>${e(lead ? `More ${word}` : word)}</h3></div><div class="ogrid">${others.map(o => otherCard(o, ctx)).join('')}</div></section>`;
        return html;
    }

    // ---------- events: golf, tennis, UFC, IndyCar and NASCAR (C-V; SportEventsViews, SportEventsModels) ----------

    const EV_ONGOING = ['live', 'break', 'suspended'];
    const EV_DONE = ['finished', 'done', 'final'];
    /** A name is followed when the event's `followed` has it (a doubles pair when either of its names is). */
    function evFollowed(name, ev) {
        if (!name || !(ev.followed || []).length) return false;
        return ev.followed.includes(name) || String(name).split(' / ').some(n => ev.followed.includes(n));
    }
    /** The event the page leads with: one under way, else the next to start, else the latest. */
    function evFocus(events) {
        return events.find(x => EV_ONGOING.includes(x.status)) || events.filter(x => x.status === 'scheduled').sort((a, b) => a.start - b.start)[0]
            || [...events].sort((a, b) => b.start - a.start)[0] || null;
    }
    /** iOS's SportHiddenNote: the eye, its title, its words. */
    const evHiddenNote = (text, title = null) => `<p class="hidden-note">${ICON.eyeOff}${title ? `<b>${e(title)}</b>` : ''}<span>${e(text)}</span></p>`;

    /** Golf: the leaderboard (top 11; hidden: none), your players beside it, the week's other events. */
    function golfHtml(evs, focus, ctx) {
        const { hide, phone, now } = ctx;
        const parOf = (t) => { if (t == null) return null; const s = String(t).trim().replace('−', '-').replace('+', ''); return s.toUpperCase() === 'E' ? 0 : Number.isFinite(Number(s)) && s !== '' ? Number(s) : null; };
        const lb = focus.leaderboard || [], leader = lb.find(r => r.pos != null);
        const board = hide ? `<div class="lcard"><div class="lh"><b>Leaderboard</b></div>${evHiddenNote('Scores hidden')}</div>`
            : `<div class="lcard"><div class="lh"><b>Leaderboard</b><span>Top ${Math.min(11, lb.length)}</span></div><table class="lb"><thead><tr><th scope="col" class="tl">Pos</th><th scope="col" class="tl">Player</th><th scope="col">To par</th>${phone ? '' : '<th scope="col">R1</th><th scope="col">R2</th><th scope="col">R3</th>'}</tr></thead><tbody>`
                + lb.slice(0, 11).map(r => `<tr${evFollowed(r.name, focus) ? ' class="me"' : ''}><td class="pos">${e(r.pos ?? (r.status ? r.status.toUpperCase() : '–'))}</td><td class="nm">${evFollowed(r.name, focus) ? star('Your player') : ''}${e(r.name)}</td><td class="tp pig-amount">${e(r.toPar ?? '–')}</td>${phone ? '' : [0, 1, 2].map(i => `<td class="r pig-amount">${e((r.rounds || [])[i] ?? '–')}</td>`).join('')}</tr>`).join('')
                + '</tbody></table></div>';
        let mine = lb.filter(r => evFollowed(r.name, focus));
        // #323 review: hidden, the leaderboard's order would rank your players: they go in the follow order, else by name
        if (hide) {
            const order = (n) => { const i = (focus.followed || []).findIndex(f => f === n || String(n).split(' / ').includes(f)); return i < 0 ? Infinity : i; };
            mine = [...mine].sort((a, b) => order(a.name) - order(b.name) || String(a.name).localeCompare(String(b.name)));
        }
        const players = mine.length ? `<div><h4>Your players</h4>${mine.map(r => {
            if (hide) return `<div class="pcard"><div class="t">${star('Your player')}${e(r.name)}</div><div class="rd">${e(['In the field', focus.round ? `round ${focus.round} in play` : null].filter(Boolean).join(' · '))}</div></div>`;
            const mineP = parOf(r.toPar), lead = parOf(leader && leader.toPar);
            const gap = mineP != null && lead != null ? (mineP - lead <= 0 ? 'Leader' : `${mineP - lead} behind`) : null;
            return `<div class="pcard"><div class="t">${star('Your player')}${e(r.name)}<span class="ps">${e(r.pos ?? (r.status || '').toUpperCase())}</span><span class="tp pig-amount">${e(r.toPar ?? '')}</span></div>`
                + `<div class="rd pig-amount">${[0, 1, 2].map(i => `<span>R${i + 1} ${e((r.rounds || [])[i] ?? '–')}</span>`).join('')}${gap ? `<span class="gk">To the lead</span><span class="gap">${e(gap)}</span>` : ''}</div></div>`;
        }).join('')}</div>` : '';
        const also = evs.filter(x => x !== focus);
        const alsoLine = (x) => {
            if (x.status === 'scheduled') return when(x.start, now);
            const lead2 = (x.leaderboard || []).find(r => r.pos != null);
            if (!hide && lead2) return [surname(lead2.name), lead2.toPar].filter(Boolean).join(' ');
            if (x.breakLabel) return x.breakLabel;
            if (EV_ONGOING.includes(x.status)) return x.round ? `Round ${x.round} in play` : 'In play';
            return hide ? 'Finished' : 'Final';
        };
        const alsoHtml = also.length ? `<div><h4>Also this week</h4>${also.map(x => `<div class="slim"><b>${e(x.name)}</b><span class="w">${e(alsoLine(x))}</span></div>`).join('')}</div>` : '';
        return `<div class="golf${players || alsoHtml ? '' : ' solo'}">${board}${players || alsoHtml ? `<div class="sidecol">${players}${alsoHtml}</div>` : ''}</div>`;
    }

    /** Tennis: Your players, Live now, Tonight, Results today; with scores hidden no sets and no winner. */
    function tennisHtml(evs, ctx) {
        const { hide, now } = ctx;
        const all = evs.flatMap(ev => (ev.matches || []).map(m => ({ ev, m })));
        const rank = (m) => (EV_ONGOING.includes(m.status) ? 0 : m.status === 'scheduled' ? 1 : 2);
        const yours = all.filter(x => (x.m.players || []).some(p => evFollowed(p.name, x.ev)))
            .sort((a, b) => rank(a.m) - rank(b.m) || (rank(a.m) === 2 ? b.m.start - a.m.start : a.m.start - b.m.start));
        const live = all.filter(x => EV_ONGOING.includes(x.m.status));
        const tonight = all.filter(x => x.m.status === 'scheduled' && sameDay(x.m.start, now) && x.m.start >= now - 3600000).sort((a, b) => a.m.start - b.m.start);
        const results = all.filter(x => EV_DONE.includes(x.m.status) && sameDay(x.m.start, now)).sort((a, b) => b.m.start - a.m.start);
        const matchCard = ({ ev, m }) => {
            const ongoing = EV_ONGOING.includes(m.status);
            const state = ongoing ? 'Live' : m.status === 'scheduled' ? when(m.start, now) : hide ? 'Finished' : 'Final';
            const followed = (m.players || []).some(p => evFollowed(p.name, ev));
            const card = ctx.front ? game(ctx.front, ev.id) : null;
            const rows = (m.players || []).map((p, i) => {
                const name = p.name ? (p.seed ? `${p.name} [${p.seed}]` : p.name) : 'TBD';
                const sets = hide || !m.sets ? [] : m.sets.map(s => s[i]).filter(v => v != null);
                const won = !hide && p.winner === true;
                return `<span class="trow${won ? ' won' : ''}">${evFollowed(p.name, ev) ? star('Your player') : ''}<span class="n">${e(name)}</span>${sets.length ? `<span class="sets pig-amount">${sets.map(v => `<span>${e(v)}</span>`).join('')}</span>` : ''}</span>`;
            }).join('');
            // iOS: the state beside the kicker (red "LIVE", no dot, no live outline); a followed match the pink outline
            const inner = `<span class="tk"><span class="sk">${e([m.draw, m.round].filter(Boolean).join(' · '))}</span><span class="tst${ongoing ? ' live' : ''} pig-amount">${e(state)}</span></span>${rows}${m.court ? `<span class="court">${e(m.court)}</span>` : ''}`;
            const cls = `gcard tcard${followed ? ' fol' : ''}`;
            return `<div class="gitem titem">${card ? `<button type="button" class="${cls}" data-act="game" data-id="${e(card.id)}" data-key="tm:${e(m.id)}">${inner}</button>` : `<div class="${cls}">${inner}</div>`}</div>`;
        };
        const rail = (title, list, empty = null, note = null) => (list.length || empty
            ? `<section class="sec" aria-label="${e(title)}"><h3 class="sec-title"><span class="sec-h"><span class="s">${e(title)}</span>${note ? `<span class="note">${e(note)}</span>` : ''}</span></h3>`
                + (list.length ? railHtml(`tennis:${title}`, title, list.slice(0, 20).map(matchCard).join(''), ctx) : `<p class="sp-muted rail-empty">${e(empty)}</p>`) + '</section>'
            : '');
        return rail('Your players', yours) + rail('Live now', live, 'No match in play right now.') + rail('Tonight', tonight, 'Nothing more today.')
            + rail('Results today', results, 'No results yet today.');
    }

    /** UFC: the main card and the prelims, the main event last; with scores hidden "Finished", no winner. */
    function fightHtml(focus, ctx) {
        const { hide } = ctx;
        const bouts = focus.bouts || [], main = bouts.filter(b => b.card !== 'prelims'), prelims = bouts.filter(b => b.card === 'prelims');
        const mainEvent = main[main.length - 1];
        const line = (b) => {
            if (EV_DONE.includes(b.status)) {
                if (hide) return 'Finished';
                const w = (b.fighters || []).find(f => f.winner === true);
                const r = b.result ? [b.result.round ? `R${b.result.round}` : null, b.result.clock].filter(Boolean).join(' ') : '';
                return [w ? surname(w.name) : null, r].filter(Boolean).join(' · ') || 'Finished';
            }
            if (EV_ONGOING.includes(b.status)) return 'Live';
            return b === mainEvent ? 'Main event' : 'Up next';
        };
        const row = (b) => `<div class="bout${b === mainEvent ? ' main' : ''}${(b.fighters || []).some(f => evFollowed(f.name, focus)) ? ' me' : ''}${EV_ONGOING.includes(b.status) ? ' live' : ''}"><span class="wc">${e(b.weightClass || '')}</span><span class="f">${(b.fighters || []).map(f => `<span class="${!hide && f.winner === true ? 'won' : ''}">${evFollowed(f.name, focus) ? star('Your fighter') : ''}${e(f.name)}</span>`).join('<span class="vs" aria-hidden="true"> v </span>')}</span><span class="bl">${e(line(b))}</span></div>`;
        const list = (title, items) => (items.length ? `<div class="lcard"><div class="lh"><b>${e(title)}</b></div>${items.map(row).join('')}</div>` : '');
        return `<div class="fights">${list('Main card', main)}${list('Prelims', prelims)}</div>`;
    }

    /** IndyCar and NASCAR: the entry list (alphabetical), the last winner (hidden: none) and the next race. */
    function raceHtml(page, focus, ctx) {
        const entries = ((focus && focus.entryList) || []).map(x => x.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
        const last = !page.lastWinner || !page.lastWinner.name ? ''
            : ctx.hide ? `<div class="slim"><b>Last winner</b><span class="w">${ICON.eyeOff}Winner hidden</span></div>`
            : `<div class="slim"><b>Last winner</b><span class="w">${e(page.lastWinner.name)}${page.lastWinner.race ? ` · ${e(page.lastWinner.race)}` : ''}</span></div>`;
        const next = page.next && page.next.start != null ? `<div class="slim"><b>Next race</b><span class="w">${e(page.next.name || '')} · ${e(dayClock(page.next.start))}</span></div>` : '';
        return `<div class="golf"><div class="lcard"><div class="lh"><b>Entry list</b>${entries.length ? `<span>${e(entries.length)} drivers · alphabetical, not a running order</span>` : ''}</div><ul class="entries">${entries.map(n => `<li${focus && evFollowed(n, focus) ? ' class="me"' : ''}>${focus && evFollowed(n, focus) ? star('Your driver') : ''}${e(n)}</li>`).join('')}</ul></div><div class="sidecol">${last}${next}</div></div>`;
    }

    /**
     * An events league's page (C-V) below its header: on a computer the sport's banner (its leagues the list), then the
     * event's card and name, then the leaderboard, the matches, the fight card or the entry list.
     */
    function eventsPage(page, sport, league, ctx) {
        const { front: f, hide, now, labels, phone } = ctx;
        const evs = page.events || [];
        const word = label(league, labels);
        if (!evs.length) return `<div class="sp-league-empty">${UI.stateBlock('empty', { title: `Nothing in ${word} this week`, detail: 'Its next events show here once the scores feed lists them.' }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;
        const focus = evFocus(evs);
        const g = f ? game(f, focus.id) : null;
        let html = '';
        if (!phone && !ctx.embedded) {
            const leagues = f ? sportLeagues(sport, f) : [];
            const words = g ? hero(g, f, hide, now, labels) : { kicker: `${sport} · ${word}`, live: EV_ONGOING.includes(focus.status), title: focus.name, line: focus.venue && focus.venue.name ? focus.venue.name : '' };
            html += banner({ hero: words, items: f ? leagueItems(sport, f, now, labels) : [], listTitle: `<span class="up">${e(sport)} · Your leagues</span>`,
                selected: leagues.findIndex(x => x.league === league), back: `Back to ${sport}`, actions: heroButtons(g, now), listAct: 'league-page' });
        }
        const sub = [page.kind === 'golf' && focus.round ? `Round ${focus.round}` : null, focus.breakLabel || null, focus.venue && focus.venue.name ? [focus.venue.name, focus.venue.city].filter(Boolean).join(', ') : null].filter(Boolean).join(' · ');
        html += `<div class="evhead">${g ? card(g, ctx) : ''}<div><h3>${e(focus.name)}</h3>${sub ? `<div class="sub">${e(sub)}</div>` : ''}</div></div>`;
        if (page.kind === 'golf') html += golfHtml(evs, focus, ctx);
        else if (page.kind === 'tennis') html += tennisHtml(evs, ctx);
        else if (page.kind === 'fight') html += fightHtml(focus, ctx);
        else if (page.kind === 'race') html += raceHtml(page, focus, ctx);
        return html;
    }

    // ---------- round 50: one skeleton on every sport page (rules 1–12, 29, 47, 51, 52; S1, S4, S7) ----------

    /*
     * Every sport page is the sport's title and league pills, the period strip (up to 5 equal chips), the main area (two
     * columns of equal rows) and the side column: beside the main area on a wide window (≥ 1100 px), below it in two
     * columns on a tall one (768–1099), everything in one column on a phone (< 768). One function per kind turns the
     * server's answer into a page model ({ strip, main, side, lists, note }); `skeleton` and `fullList` draw every model
     * with the same parts. The round-50 fields (C-X: periods, counts, rec, spoiler, conferences, fieldCount, offSeason)
     * are optional: without them the strip, counts and marks are worked out from the answer's own rounds and items.
     */
    const SHAPES = ['wide', 'tall', 'phone'];
    const shapeOf = (ctx) => (SHAPES.includes(ctx.shape) ? ctx.shape : ctx.phone ? 'phone' : 'wide');
    /** The rows the main area holds on one screen (2 columns × 5); a longer list shows 9 and an "All N ›" row (rule 47). */
    const SLOTS = 10;
    const REC_WORDS = { will: 'Set to record', unwatched: 'Recorded, not watched', partial: 'Partly watched' };
    const REC_RANK = { unwatched: 3, partial: 2, will: 1 };
    /** The strongest recording state among a list's (unwatched > partial > will), or null. */
    const strongestRec = (list) => list.filter(r => REC_RANK[r]).sort((a, b) => REC_RANK[b] - REC_RANK[a])[0] || null;
    /** A front card's recording as a round-50 state: set to record, or records when listed, is "will". */
    function recOfCard(card) {
        if (!card) return null;
        const r = card.recording;
        if (r && r.scheduleId != null && r.status) return 'will';
        return card.recordWhenListed ? 'will' : null;
    }
    /** An item's recording state: the server's `rec`, else its front card's. */
    const recOf = (item, card = null) => (item && REC_RANK[item.rec] ? item.rec : recOfCard(card));
    /** Rules 14, 41: the rose dot on a dark disc, inside the top-right corner (ring: will record; filled: recorded, not watched; half: partly watched). */
    const recDot = (rec) => (REC_RANK[rec] ? `<span class="rdot ${rec}" role="img" aria-label="${e(REC_WORDS[rec])}"></span>` : '');

    /** Rule 17: "7:15 pm" today, "Sat 11:30 pm" in the coming week, "Sat 20 Dec" beyond it or before today. */
    /** Rule 17: a clock in lower case, "7:15 pm" (UI.clock gives the locale's "7:15 PM"). */
    function lowClock(ms) { return String(UI.clock(ms)).replace(/[  ]/g, ' ').replace(/\b([AaPp])\.?\s?[Mm]\.?/g, (_, x) => `${x.toLowerCase()}m`); }
    function rowTime(ms, now) {
        if (!Number.isFinite(ms)) return '';
        if (sameDay(ms, now)) return lowClock(ms);
        if (ms > now && ms - now < 6 * 86400000) return `${weekday(ms)} ${lowClock(ms)}`;
        return UI.date(ms);
    }
    /** "1 live · 3 finished · 6 to come". */
    function countsLine(c) {
        if (!c) return '';
        return [c.live > 0 ? `${c.live} live` : null, c.finished > 0 ? `${c.finished} finished` : null, c.toCome > 0 ? `${c.toCome} to come` : null].filter(Boolean).join(' · ');
    }
    const countOf = (items) => ({ live: items.filter(x => x.state === 'live').length, finished: items.filter(x => x.state === 'finished').length,
        toCome: items.filter(x => x.state === 'upcoming').length });

    /**
     * Rule 47: a list longer than its slots keeps `slots - 1` items (followed first, then live, then the next to start, then
     * the most recently finished), shown in kick-off order, and an "All N ›" row. Answers { shown, all } (all: 0 = no row).
     */
    function pickRows(items, slots) {
        if (items.length <= slots) return { shown: items, all: 0 };
        const rank = (x) => (x.followed ? 0 : x.state === 'live' ? 1 : x.state === 'upcoming' ? 2 : 3);
        const order = [...items].sort((a, b) => rank(a) - rank(b) || (rank(a) === 3 ? (b.start || 0) - (a.start || 0) : (a.start || 0) - (b.start || 0)));
        const keep = new Set(order.slice(0, slots - 1));
        return { shown: items.filter(x => keep.has(x)), all: items.length };
    }
    const asNumber = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    /** A finished two-sided result's loser (dimmed, rule 5), or null: a draw, or no scores. */
    function loserOf(pair) {
        if (!pair || pair.length !== 2) return null;
        const [a, b] = pair.map(asNumber);
        if (a == null || b == null || a === b) return null;
        return a < b ? 0 : 1;
    }

    // ---------- round 50: parts ----------

    /**
     * One row (rules 3, 5, 7, 52): two sides (badge, name, the star right after a followed name, the score), then the status
     * column's two lines. Live: a red dot and red status, both names white. Finished: "Finished" grey, the loser dimmed. A
     * followed row is tinted (S4), never outlined; the recording dot sits inside its top-right corner.
     * it: { id, key, state, followed, rec, kicker, sides: [{ name, badge, followed, score, dim, won }], s1, s2, more, title, word }
     */
    function xrow(it) {
        const live = it.state === 'live';
        const sides = (it.sides || []).map(s => {
            const sc = Array.isArray(s.score) ? s.score : s.score != null ? [s.score] : [];
            return `<span class="xs${s.dim ? ' dim' : ''}${s.won ? ' won' : ''}">${s.won ? '<span class="tick" aria-hidden="true">✓</span>' : ''}${s.badge || ''}`
                + `<span class="xn">${e(s.name)}</span>${s.followed ? star(it.word || 'Your team') : ''}`
                + `${sc.length ? `<span class="xsc pig-amount">${sc.map(v => `<span>${e(v)}</span>`).join('')}</span>` : ''}</span>`;
        }).join('');
        const st = `<span class="xst"><span class="x1${live ? ' live' : it.state === 'finished' ? ' fin' : ''} pig-amount">${live ? dot() : ''}${e(it.s1 || '')}</span>`
            + `<span class="x2">${channelHtml(it.s2 || '')}</span></span>`;
        const inner = `<span class="xl">${it.kicker ? `<span class="xk">${e(it.kicker)}</span>` : ''}${sides}</span>${st}`;
        const body = it.id ? `<button type="button" class="xb" data-act="game" data-id="${e(it.id)}" data-key="x:${e(it.key || it.id)}">${inner}</button>` : `<div class="xb">${inner}</div>`;
        const more = it.id && it.more ? moreButton(it.id, it.title || (it.sides || []).map(s => s.name).join(' v ')) : '';
        return `<div class="xrow${it.followed ? ' fol' : ''}${live ? ' live' : ''}">${body}${recDot(it.rec)}${more}</div>`;
    }
    /** The "All N games ›" row: one row slot (rule 8); it opens the full-list screen (rule 51). */
    const allRow = (list, text) => `<div class="xrow xall"><button type="button" class="xb" data-act="all" data-list="${e(list)}" data-key="all:${e(list)}"><span class="xn">${e(text)}</span><span class="chev" aria-hidden="true">›</span></button></div>`;
    /** Rows in `cols` cards of equal rows, filled down then across (the main area's two columns; one on a phone). */
    function rowCols(rows, cols) {
        if (!rows.length) return '';
        const per = Math.max(1, Math.ceil(rows.length / cols)), out = [];
        for (let i = 0; i < rows.length; i += per) out.push(rows.slice(i, i + per));
        return `<div class="xcols c${cols}">${out.map(c => `<div class="xcard">${c.join('')}</div>`).join('')}</div>`;
    }
    /** A heading line: the bold title, then its grey detail ("Week 15  1 live · 3 finished · 6 to come"). */
    const xh = (title, sub, cls = '') => `<h3 class="xh${cls ? ` ${cls}` : ''}"><b>${e(title || '')}</b>${sub ? `<span>${e(sub)}</span>` : ''}</h3>`;
    const sectionHtml = (s) => `<section class="xsec${s.cls ? ` ${s.cls}` : ''}"${s.title ? ` aria-label="${e(s.title)}"` : ''}>${s.title ? xh(s.title, s.sub) : ''}${s.body}</section>`;
    const hiddenCard = (text = 'Hidden until you’ve watched') => `<div class="xcard xhidden">${ICON.eyeOff}<span>${e(text)}</span></div>`;
    const emptyLine = (text) => `<p class="xempty">${e(text)}</p>`;

    /**
     * A table card (rule 10): position right-aligned, the name (a badge or a team-colour bar before it, the star after a
     * followed one), the values in tabular figures; a followed row tinted. A table over 44 px rows is display only (rule 27).
     * t: { head, cols: [label], rows: [{ pos, name, lead, aside, values, followed, word }], more: { act, list, conf, text } }
     */
    function tableHtml(t) {
        const head = `<div class="xtr xth" role="row"><span class="xp" role="columnheader">#</span><span class="xtn" role="columnheader">${e(t.head || 'Team')}</span>${t.cols.map(c => `<span class="xv" role="columnheader">${e(c)}</span>`).join('')}</div>`;
        const rows = t.rows.map(r => `<div class="xtr${r.followed ? ' fol' : ''}" role="row"><span class="xp pig-amount" role="cell">${e(r.pos ?? '')}</span>`
            + `<span class="xtn" role="cell">${r.lead || ''}<span class="xn">${e(r.name)}</span>${r.followed ? star(r.word || 'Your team') : ''}${r.aside ? `<span class="xa">${e(r.aside)}</span>` : ''}</span>`
            + r.values.map((v, j) => `<span class="xv pig-amount${j === (t.bold ?? r.values.length - 1) ? ' last' : ''}" role="cell">${e(v ?? '')}</span>`).join('') + '</div>').join('');
        const m = t.more;
        const more = m ? `<button type="button" class="xtr xtmore" data-act="${e(m.act || 'all')}"${m.list ? ` data-list="${e(m.list)}"` : ''}${m.conf ? ` data-conf="${e(m.conf)}"` : ''} data-key="${e(`${m.act || 'all'}:${m.list || m.conf || ''}`)}"><span>${e(m.text)}</span><span class="chev" aria-hidden="true">›</span></button>` : '';
        return `<div class="xcard xtable${t.cols.length ? "" : " nov"}" role="table" style="--vc:${Math.max(1, t.cols.length)}">${head}${rows}${more}</div>`;
    }
    /** A table split into `cols` cards side by side (the side column below the main area on a tall window). */
    function tableCols(t, cols) {
        if (cols <= 1 || t.rows.length < 8) return tableHtml(t);
        const per = Math.ceil(t.rows.length / cols), parts = [];
        for (let i = 0; i < t.rows.length; i += per) parts.push({ ...t, rows: t.rows.slice(i, i + per), more: i + per >= t.rows.length ? t.more : null });
        return `<div class="xcols c${cols}">${parts.map(tableHtml).join('')}</div>`;
    }
    /** The side column's table: whole beside the main area, in two halves below it on a tall window. */
    const sideTable = (t, ctx) => tableCols(t, shapeOf(ctx) === 'tall' ? 2 : 1);

    /** A strip chip's status line: "● N live" red, "Finished" grey, else its own subtitle or its day and time (white). */
    function chipStatus(c, now) {
        if (c.state === 'live') return { cls: 'live', text: c.live > 0 ? `${c.live} live` : 'Live' };
        if (c.state === 'finished') return { cls: 'fin', text: 'Finished' };
        return { cls: '', text: c.sub || rowTime(c.start, now) };
    }
    /** Rule 1–2: the strip's heading (event or league, then its detail) and its chips; the selected chip rose-tinted. */
    function stripHtml(strip, ctx) {
        if (!strip || !(strip.chips || []).length) return strip && strip.title ? xh(strip.title, strip.sub, 'xsh') : '';
        const chips = strip.chips.map(c => {
            const st = chipStatus(c, ctx.now);
            return `<button type="button" class="xchip${c.selected ? ' on' : ''}" data-act="period" data-period="${e(c.key)}" aria-pressed="${c.selected ? 'true' : 'false'}" data-key="period:${e(c.key)}">`
                + `<span class="xcl">${e(c.label)}</span><span class="xcs${st.cls ? ` ${st.cls}` : ''} pig-amount">${st.cls === 'live' ? dot() : ''}${e(st.text)}</span>${recDot(c.rec)}</button>`;
        }).join('');
        return xh(strip.title, strip.sub, 'xsh') + `<div class="xstrip" role="group" aria-label="${e(strip.title || 'Periods')}" style="--n:${strip.chips.length}">${chips}</div>`;
    }
    /** The five chips around the selected one (two before, two after; shifted at the season's ends). */
    function windowOf(list, selected, n = 5) {
        const i = Math.max(0, list.indexOf(selected));
        const from = Math.max(0, Math.min(i - 2, list.length - n));
        return list.slice(from, from + n);
    }

    /** Rule 18: the sport's title and its league pills; a pill with something live carries a red dot. */
    function titleRow(sport, league, ctx, { back = false } = {}) {
        const leagues = ctx.front ? sportLeagues(sport, ctx.front) : [];
        const pills = leagues.map(x => {
            const live = x.live > 0 || x.line === 'live';
            return `<button type="button" class="xpill${x.league === league ? ' on' : ''}" data-act="pill" data-league="${e(x.league)}" aria-pressed="${x.league === league ? 'true' : 'false'}" data-key="pill:${e(x.league)}">`
                + `${live ? `${dot()}<span class="visually-hidden">Live: </span>` : ''}${e(label(x.league, ctx.labels))}</button>`;
        }).join('');
        // rule 51: on the full-list screen the title is the back control, a rose chevron in the margin before it
        const title = back ? `<button type="button" class="xback" data-act="back" data-key="xback"><span class="chev" aria-hidden="true">${ICON.back}</span><span class="visually-hidden">Back to </span>${e(sportTitle(sport, ctx))}</button>` : e(sportTitle(sport, ctx));
        return `<div class="xtop"><h2 class="xtitle">${title}</h2>${pills ? `<div class="xpills" role="group" aria-label="${e(`${sport} leagues`)}">${pills}</div>` : ''}</div>`;
    }

    /** The page: title and pills, then the strip and main area, the side column beside or below them. */
    function skeleton(sport, league, model, ctx) {
        const shape = shapeOf(ctx);
        const main = (model.main || []).map(m => (Array.isArray(m) ? `<div class="xpair">${m.map(sectionHtml).join('')}</div>` : sectionHtml(m))).join('');
        const side = (model.side || []).map(sectionHtml).join('');
        const note = model.note ? `<p class="xnote" role="status">${e(model.note)}</p>` : '';
        return `<div class="xpage shape-${shape}" data-shape="${shape}">${titleRow(sport, league, ctx)}${ctx.stale ? staleNote(ctx.staleSince) : ''}${model.pre || ''}`
            + `<div class="xgrid${side ? '' : ' noside'}"><div class="xmain">${stripHtml(model.strip, ctx)}${note}${main}</div>`
            + `${side ? `<aside class="xside" aria-label="${e(model.sideLabel || 'Tables')}">${side}</aside>` : ''}</div></div>`;
    }
    /**
     * Rule 51: the one full-list screen every "All N ›" row opens: the same title and pills (the title goes back), the heading
     * "Week 14 · 9 live · 1 finished · 6 to come · all 16 games", and the whole list in kick-off or rank order filling the
     * page's columns (three on a wide window, two on a tall one, one on a phone). Without the list, the page itself.
     */
    function fullList(sport, league, model, listKey, ctx) {
        const list = model.lists && model.lists[listKey];
        if (!list) return skeleton(sport, league, model, ctx);
        const shape = shapeOf(ctx), cols = shape === 'wide' ? 3 : shape === 'tall' ? 2 : 1;
        const body = list.table ? tableCols(list.table, cols) : rowCols(list.rows, cols);
        return `<div class="xpage xfull shape-${shape}" data-shape="${shape}" data-list="${e(listKey)}">${titleRow(sport, league, ctx, { back: true })}${xh(list.title, list.sub, 'xsh')}${body}</div>`;
    }

    // ---------- round 50: page states (in the skeleton) ----------

    /** Loading: the title and pills real, the strip, rows and side as pulsing blocks of their final sizes; no spinner. */
    function skeletonLoading(sport, league, ctx) {
        const shape = shapeOf(ctx), cols = shape === 'phone' ? 1 : 2;
        const row = '<div class="xrow ph-x"><i class="ph-disc"></i><span>' + bar('58%') + bar('46%') + '</span></div>';
        const rows = `<div class="xcols c${cols}">${Array.from({ length: cols }, () => `<div class="xcard">${row.repeat(5)}</div>`).join('')}</div>`;
        const strip = `<div class="xstrip" style="--n:5">${'<i class="ph-block xchip ph-chip"></i>'.repeat(5)}</div>`;
        const side = `<div class="xcard ph-side">${`<div class="xtr">${bar('70%')}</div>`.repeat(10)}</div>`;
        return `<div class="xpage sp-ph shape-${shape}" data-shape="${shape}" data-ph="sport" aria-busy="true">${titleRow(sport, league, ctx)}${ctx.stale ? staleNote(ctx.staleSince) : ''}<span class="visually-hidden" role="status">Loading…</span>`
            + `<div class="xgrid" aria-hidden="true"><div class="xmain"><div class="xh xsh">${bar('260px', 'lg')}</div>${strip}<div class="xh">${bar('200px', 'lg')}</div>${rows}</div>`
            + `<aside class="xside"><div class="xh">${bar('120px', 'lg')}</div>${side}</aside></div></div>`;
    }
    /** Can't reach the server: the title kept; in the main area the pig in its retry ring, one line, one Try again. */
    function cantReach(sport, league, ctx, act = 'retry-all') {
        return `<div class="xpage shape-${shapeOf(ctx)}">${sport ? titleRow(sport, league, ctx) : ''}<div class="xerr" role="alert">`
            + '<span class="xring" aria-hidden="true"><img src="/img/brand/web-small-dark.svg" alt="" width="56" height="56"></span>'
            + '<p class="xerr-t">Can’t reach PigTV</p><p class="xerr-d">Live games, recordings and the guide all come from your PigTV server. Check it’s on and connected, then try again.</p>'
            + `<button type="button" class="pill primary" data-act="${e(act)}" data-key="${e(act)}">Try again</button></div></div>`;
    }
    const NO_SCORES = 'No scores right now. Games still play and record.';
    /**
     * C-AA `offSeason`: "Season starts Thu 12 Mar" (its first round's start); with no date, the season is over and the next
     * one's dates are not out (`label` is the first round's name, not a sentence).
     */
    function offSeasonLine(off) {
        if (!off) return '';
        if (Number.isFinite(off.startsAt)) return `Season starts ${UI.date(off.startsAt)}`;
        return off.label ? `Season starts with ${off.label}` : 'Season over. Next season’s dates aren’t out yet.';
    }

    // ---------- round 50: football, NFL and every fixture league (C-T, C-Q) ----------

    /** A fixture as a row. */
    function fixtureItem(g, fx, a, ctx) {
        const card = fixtureCard(g, fx.league, ctx.front);
        const id = card ? card.id : `fx:${fx.league}:${g.id}`;
        const sides = fx.awayFirst ? [g.away, g.home] : [g.home, g.away];
        const live = g.status === 'live' || g.status === 'break', done = g.status === 'done' || g.status === 'finished';
        const state = live ? 'live' : done ? 'finished' : g.status === 'scheduled' ? 'upcoming' : 'off';
        const rec = recOf(g, card);
        // "–" only where a score is hidden (rule 6): the account hides scores, or this result waits for its recording
        const dash = (ctx.hide && (live || done)) || (done && !!(a && a.spoiler && a.spoiler.hidden) && (rec === 'unwatched' || rec === 'partial') && sides.every(s => s.score == null));
        const scoresShown = sides.map(s => (dash ? '–' : ctx.scoresOff ? null : s.score));
        const loser = done && !dash ? loserOf(scoresShown) : null;
        const ch = (card && card.channels && card.channels[0] && card.channels[0].name) || (g.channels && g.channels[0] && g.channels[0].name) || '';
        return { id, key: g.id, start: g.start, state, rec, followed: sides.some(s => s.followed),
            sides: sides.map((s, i) => ({ name: s.name, badge: badge(s.name, s.logo, 24, fx.league, s), followed: s.followed, score: scoresShown[i], dim: loser === i })),
            s1: live ? (g.detail || 'Live') : done ? 'Finished' : g.status === 'postponed' ? 'Postponed' : g.status === 'cancelled' ? 'Cancelled' : rowTime(g.start, ctx.now),
            s2: done ? weekday(g.start) : ch, more: !done, title: sides.map(s => s.name).join(fx.awayFirst ? ' at ' : ' v ') };
    }
    /** A round's chip worked out from its games (no server `periods`). */
    function roundChip(r, items, selected) {
        const live = items.filter(x => x.state === 'live').length;
        const left = items.filter(x => x.state === 'upcoming').map(x => x.start).filter(Number.isFinite);
        const state = live ? 'live' : items.length && items.every(x => x.state === 'finished' || x.state === 'off') ? 'finished' : 'upcoming';
        return { key: r.key, label: chipLabel(r.label, r.key), state, live, start: left.length ? Math.min(...left) : null, rec: strongestRec(items.map(x => x.rec)), selected };
    }
    /** The server's periods as chips (C-X r50), the selected one marked. */
    /**
     * Rules 32, 42: a chip's label is short and never truncated: a local day "Sun 25 Oct" (worked out from its YYYY-MM-DD key when
     * the server's label is longer), a long round name its short form ("Qualifying & Elimination Finals" → "Qualifying",
     * "Preliminary Finals" → "Prelims"); the full name heads the main column.
     */
    function chipLabel(label, key) {
        const text = String(label || key || '').trim();
        const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
        if (day) {
            if (/^(Today|Tomorrow|Yesterday)$/.test(text) || text.length <= 10) return text;
            const d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12);
            return String(UI.date(d.getTime())).replace(/\s\d{4}$/, '');
        }
        if (text.length <= 11) return text;
        const s = lower(text), n = (/(\d+)/.exec(s) || [])[1];
        if (/^wild ?card/.test(s)) return 'Wildcard';
        if (/qualif/.test(s)) return n ? `Qualifying ${n}` : 'Qualifying';
        if (/elimination/.test(s)) return 'Elimination';
        if (/preliminary/.test(s)) return 'Prelims';
        if (/quarter/.test(s)) return 'Quarters';
        if (/semi/.test(s)) return 'Semis';
        if (/grand final/.test(s)) return 'Grand Final';
        if (/^(round|week|matchday|game ?week)\s*\d+/.test(s)) return text.replace(/^(\w+)\s*(\d+).*$/, '$1 $2');
        return text.replace(/\s+finals?$/i, '').split(/\s+/).slice(0, 2).join(' ');
    }
    const serverChips = (periods, selectedKey) => periods.slice(0, 5).map(p => ({ key: String(p.key), label: chipLabel(p.label, p.key), state: p.state,
        live: p.live || 0, start: p.start, sub: p.sub || null, rec: REC_RANK[p.rec] ? p.rec : null, selected: selectedKey != null ? String(p.key) === selectedKey : !!p.selected }));
    /** Three table columns from a league's own (P · GD · Pts, W · L · PCT, …): every column when there are three or fewer. */
    function pickColumns(cols) {
        if (cols.length <= 3) return cols.map((_, i) => i);
        const at = (names) => cols.findIndex(c => names.includes(c));
        const wlp = [at(['W']), at(['L']), at(['PCT', 'Pct', '%'])];
        if (wlp.every(i => i >= 0) && at(['P', 'GP']) < 0) return wlp;
        const want = [at(['P', 'GP']), at(['GD', 'Diff', '%']), at(['Pts', 'PTS'])];
        if (want.every(i => i >= 0)) return want;
        return [cols.length - 3, cols.length - 2, cols.length - 1];
    }
    /** "after week 14": the last round whose games have all finished. */
    function afterLine(fx) {
        const done = fx.rounds.filter(r => r.games.length && r.games.every(g => g.status === 'done' || g.status === 'finished'));
        return done.length ? `after ${done[done.length - 1].label.toLowerCase()}` : '';
    }
    /** NFL conferences by seed (C-X r50 `standings.conferences`, else worked out from the divisions). */
    function nflConferences(a, following) {
        const teamOf = (abbr) => (a.teams && a.teams[abbr]) || {};
        const followed = (abbr) => followsTeam(following, teamOf(abbr).name, teamOf(abbr).full, abbr);
        const sent = a.standings && Array.isArray(a.standings.conferences) ? a.standings.conferences : null;
        const confs = sent ? sent.map(c => ({ name: c.name, teams: (c.teams || []).map(t => ({ ...t, followed: t.followed === true || followed(t.abbr) })) }))
            : [...new Set(((a.standings && a.standings.divisions) || []).map(d => d.conference).filter(Boolean))].sort().map(name => ({ name,
                teams: a.standings.divisions.filter(d => d.conference === name).flatMap(d => d.teams || [])
                    .sort((x, y) => (x.seed ?? 99) - (y.seed ?? 99) || String(x.abbr).localeCompare(String(y.abbr))).map(t => ({ ...t, followed: followed(t.abbr) })) }));
        const mine = confs.find(c => c.teams.some(t => t.followed));
        return { confs, focus: (a.standings && a.standings.focus) || (mine && mine.name) || (confs.find(c => c.name === 'NFC') ? 'NFC' : confs[0] && confs[0].name) };
    }
    function nflSide(a, fx, ctx) {
        const { confs, focus } = nflConferences(a, ctx.following || []);
        if (!confs.length) return [];
        const shown = confs.find(c => c.name === ctx.conference) || confs.find(c => c.name === focus) || confs[0];
        const other = confs.find(c => c !== shown);
        // C-AA sends `pct` as a number (0.857): shown as ".857", "1.000"
        const winPct = (t) => (t.pct != null ? (Number.isFinite(Number(t.pct)) ? Number(t.pct).toFixed(3).replace(/^0/, '') : String(t.pct)) : (() => { const w = t.wins || 0, l = t.losses || 0, d = t.ties || 0; return w + l + d ? (Math.round(((w + d / 2) / (w + l + d)) * 1000) / 1000).toFixed(3).replace(/^0/, '') : ''; })());
        const rows = shown.teams.map((t, i) => {
            const team = (a.teams && a.teams[t.abbr]) || {};
            const name = team.name || t.name || t.abbr;
            return { pos: t.seed ?? i + 1, name, lead: badge(name, logo(team.logo), 20, 'NFL', { abbr: t.abbr, color: team.color }), values: [t.wins ?? '', t.losses ?? '', winPct(t)], followed: t.followed };
        });
        const hidden = ctx.hide || (a.spoiler && a.spoiler.hidden) || (a.standings && a.standings.hidden);
        const body = hidden ? hiddenCard() : sideTable({ cols: ['W', 'L', 'Pct'], rows, more: other ? { act: 'conference', conf: other.name, text: other.name } : null }, ctx);
        return [{ title: shown.name, sub: afterLine(fx), body, cls: 'wide2' }];
    }
    function leagueSide(a, fx, ctx) {
        const view = fx.views[0];
        if (!view || !view.tables.length) return [];
        const hidden = ctx.hide || (a.spoiler && a.spoiler.hidden) || (a.standings && a.standings.hidden);
        const sub = afterLine(fx);
        return orderTables(view).map((t, i) => {
            const pick = pickColumns(t.columns);
            const rows = t.rows.map(r => ({ pos: r.rank, name: r.name, lead: badge(r.name, r.logo, 20, null, r), values: pick.map(j => r.values[j]), followed: r.followed }));
            return { title: view.tables.length > 1 ? t.title || 'Table' : 'Table', sub: i === 0 ? sub : '', cls: 'wide2',
                body: hidden ? hiddenCard() : sideTable({ cols: pick.map(j => t.columns[j]), rows }, ctx) };
        });
    }
    /** A fixture league's page model: its rounds as the strip, the round's games in two columns, the table beside. */
    function fixtureModel(a, fx, ctx) {
        const shape = shapeOf(ctx), word = label(fx.league, ctx.labels);
        // C-AA: the server's period keys ("2:8" for an NFL week, "3:5" a round, "2026-11-01" a local day) are its rounds' keys
        const keyOf = (r) => String(r.pkey ?? r.key);
        const sent = Array.isArray(a.periods) && a.periods.length ? a.periods : null;
        // the server's strip, when every round the answer holds is on it (so every game is reachable); else the rounds' own
        const periods = sent && fx.rounds.every(r => sent.some(p => String(p.key) === keyOf(r))) ? sent : null;
        const serverSel = periods ? periods.find(p => p.selected) : null;
        const chosen = ctx.round != null ? String(ctx.round) : null;
        const pending = !!(chosen && periods && periods.some(p => String(p.key) === chosen) && !fx.rounds.some(r => keyOf(r) === chosen));
        const round = (chosen && fx.rounds.find(r => keyOf(r) === chosen || r.key === chosen)) || (pending ? null
            : (serverSel && fx.rounds.find(r => keyOf(r) === String(serverSel.key))) || roundOf(fx, null));
        const itemsOf = (r) => r.games.slice().sort((x, y) => (x.start || 0) - (y.start || 0)).map(g => fixtureItem(g, fx, a, ctx));
        const items = round ? itemsOf(round) : [];
        const selKey = pending ? chosen : round ? keyOf(round) : serverSel ? String(serverSel.key) : null;
        const chips = periods ? serverChips(periods, selKey) : windowOf(fx.rounds, round).map(r => ({ ...roundChip(r, itemsOf(r), r === round), key: keyOf(r) }));
        const season = a.season && (a.season.label || a.season.year) ? String(a.season.label || a.season.year).replace('/', '–') : '';
        const strip = { title: fx.league === 'NFL' ? (a.season && a.season.typeLabel) || 'Regular season' : word, sub: [season, round ? round.label.toLowerCase() : null].filter(Boolean).join(' · '), chips };
        const counts = a.counts && serverSel && round && String(serverSel.key) === keyOf(round) ? { live: a.counts.live || 0, finished: a.counts.finished || 0, toCome: a.counts.toCome || 0 } : countOf(items);
        const note = a.offSeason ? offSeasonLine(a.offSeason) : ctx.scoresOff ? NO_SCORES : '';
        const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, SLOTS);
        const rows = pick.shown.map(xrow).concat(pick.all ? [allRow('games', `All ${pick.all} games`)] : []);
        const chipLabel = (chips.find(c => c.selected) || {}).label;
        // off-season keeps the last round's results under its line (the table beside); a round asked for shows when it comes
        const body = rows.length ? rowCols(rows, shape === 'phone' ? 1 : 2) : emptyLine(pending ? 'Loading…' : round ? 'No games in this round.' : 'No games listed.');
        const main = a.offSeason && !rows.length ? [] : [{ title: round ? round.label : chipLabel || word, sub: countsLine(counts), body }];
        const side = ctx.scoresOff ? [] : fx.league === 'NFL' ? nflSide(a, fx, ctx) : leagueSide(a, fx, ctx);
        const lists = { games: { title: round ? round.label : word, sub: [countsLine(counts), `all ${items.length} ${items.length === 1 ? 'game' : 'games'}`].filter(Boolean).join(' · '), rows: items.map(xrow) } };
        return { strip, main, side, lists, note, sideLabel: 'Standings' };
    }

    // ---------- round 50: Formula 1 (C-P) ----------

    function f1Model(page, ctx) {
        const { now, hide } = ctx, w = page.weekend, shape = shapeOf(ctx), following = (ctx.following || []).map(lower);
        const sessions = w.sessions || [];
        const live = sessions.find(s => f1Live(s, now)), next = sessions.find(s => s.status !== 'done' && s.start > now);
        const sel = sessions.find(s => String(s.id) === ctx.round) || live || [...sessions].reverse().find(s => s.status === 'done' || s.end <= now) || next || sessions[0];
        const front = ctx.front;
        const chips = Array.isArray(page.periods) && page.periods.length ? serverChips(page.periods, sel ? String(sel.id) : null)
            : windowOf(sessions, sel).map(s => ({ key: String(s.id), label: s.name, state: f1Live(s, now) ? 'live' : s.status === 'done' || s.end <= now ? 'finished' : 'upcoming',
                start: s.start, rec: recOf(s, front && cardOf(s) ? game(front, cardOf(s)) : null), selected: s === sel }));
        const strip = { title: w.name || 'Formula 1', sub: [w.circuit, w.round ? `round ${w.round}${w.rounds ? ` of ${w.rounds}` : ''}` : null].filter(Boolean).join(' · '), chips };
        const bar_ = (c) => `<span class="bar" style="background:${hex(c) || 'var(--disc)'}"></span>`;
        const hiddenAll = hide || (page.spoiler && page.spoiler.hidden);
        const results = page.results, st = page.standings;
        const grid = results ? (results.rows || []).map(r => ({ pos: r.pos, name: surname(r.driver), lead: bar_(r.teamColor), aside: r.team, values: [], followed: following.includes(lower(r.driver)), word: 'Your driver' })) : [];
        const drivers = st ? (st.drivers || []).map(r => ({ pos: r.pos, name: surname(r.name), lead: bar_(r.teamColor), values: [f1Points(r.points)], followed: following.includes(lower(r.name)), word: 'Your driver' })) : [];
        const teams = st ? (st.constructors || []).map(r => ({ pos: r.pos, name: r.name, lead: bar_(r.teamColor), values: [f1Points(r.points)], followed: false })) : [];
        const after = st && st.afterRound != null ? `after round ${st.afterRound}` : st && st.after ? `after ${st.after}` : '';
        const gridTitle = results ? (results.kind === 'grid' ? 'Starting grid' : results.title || 'Results') : 'Results';
        const top = (rows, list, text) => ({ head: 'Driver', cols: rows[0] && rows[0].values.length ? ['Pts'] : [], rows: rows.slice(0, 10), more: rows.length > 10 ? { list, text } : null });
        const main = [];
        // the weekend's sessions as rows (each its `f1s:` game: live plays, upcoming records, finished plays its recording);
        // the selected session first, the rest in running order
        const sessionItem = (s) => {
            const g = sessionGame(s, w, now), live = g.status === 'live', done = g.status === 'finished';
            const ch = (s.channels || [])[0];
            return { id: g.id, key: s.id, start: s.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec: recOf(s, front && cardOf(s) ? game(front, cardOf(s)) : null),
                sides: [{ name: s.name, badge: leagueBadge('F1') }], s1: live ? 'Live' : done ? 'Finished' : rowTime(s.start, now),
                s2: ch ? ch.name : done ? weekday(s.start) : 'Not in guide yet', more: !done, title: g.title };
        };
        if (sessions.length) {
            const ordered = sel ? [sel, ...sessions.filter(s => s !== sel)] : sessions;
            main.push({ title: 'Sessions', sub: sel ? `${sel.name} first` : '', body: rowCols(ordered.map(sessionItem).map(xrow), shape === 'phone' ? 1 : 2) });
        }
        const mainPair = [];
        if (results) mainPair.push({ title: gridTitle, sub: results.kind === 'grid' ? 'from qualifying' : '', body: hiddenAll ? hiddenCard() : tableHtml(top(grid, 'grid', 'Full grid')) });
        if (st) mainPair.push({ title: 'Drivers', sub: after, body: hiddenAll ? hiddenCard() : tableHtml(top(drivers, 'drivers', `All ${drivers.length} drivers`)) });
        if (mainPair.length) main.push(shape === 'phone' ? mainPair[0] : mainPair);
        if (shape === 'phone' && mainPair[1]) main.push(mainPair[1]);
        const info = w.info || {};
        const map = mapPath(ctx.dark && info.mapDark ? info.mapDark : info.map);
        const facts = [['Lap', info.length], ['Laps', info.laps], ['Record', info.lapRecord]].filter(x => x[1] != null);
        const side = [];
        if (facts.length || map) side.push({ title: 'Circuit', body: `<div class="xcard xfacts">${map ? `<img src="${e(map)}" alt="" aria-hidden="true" loading="lazy">` : ''}${facts.map(([k, v]) => `<span class="xf"><small>${e(k)}</small><b class="pig-amount">${e(v)}</b></span>`).join('')}</div>` });
        if (st) side.push({ title: 'Constructors', sub: after, body: hiddenAll ? hiddenCard() : tableHtml({ head: 'Team', cols: ['Pts'], rows: teams }) });
        const lists = {
            grid: { title: gridTitle, sub: `${grid.length} drivers`, table: { head: 'Driver', cols: [], rows: hiddenAll ? [] : grid } },
            drivers: { title: 'Drivers', sub: [after, `all ${drivers.length} drivers`].filter(Boolean).join(' · '), table: { head: 'Driver', cols: ['Pts'], rows: hiddenAll ? [] : drivers } }
        };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Circuit and constructors' };
    }

    // ---------- round 50: cricket (C-S) ----------

    function cricketModel(page, league, ctx) {
        const { hide, now } = ctx, shape = shapeOf(ctx);
        const scope = { leagues: ctx.leagues || [league], labels: ctx.labels || {} };
        const mine = (m) => cricketLeagueOf(m.id, m.league, m.competition, scope) === league;
        const lead = page.lead && mine(page.lead) ? page.lead : null;
        const others = (page.others || []).filter(mine);
        const fol = (t) => followsTeam(ctx.following || [], t && t.name);
        const front = ctx.front;
        let strip = { title: label(league, ctx.labels), sub: '', chips: [] };
        const main = [];
        if (lead) {
            const days = (lead.days || []).slice(0, 5);
            const selDay = days.find(d => String(d.number) === ctx.round) || days.find(d => d.state === 'live') || days.find(d => d.state === 'next') || days[days.length - 1];
            strip = { title: [lead.label, cricketTitle(lead.teams)].filter(Boolean).join(' · '), sub: lead.venue || '',
                chips: Array.isArray(page.periods) && page.periods.length ? serverChips(page.periods, selDay ? String(selDay.number) : null)
                    : days.map(d => ({ key: String(d.number), label: `Day ${d.number}`, state: d.state === 'live' ? 'live' : d.state === 'done' ? 'finished' : 'upcoming',
                        start: d.state === 'next' && lead.nextStart != null ? lead.nextStart : d.date, rec: REC_RANK[d.rec] ? d.rec : null, selected: d === selDay })) };
            const teams = lead.teams || [];
            const box = (t, ti, inn, ii) => {
                const runs = innings([inn]);
                const current = !!inn.current && lead.status === 'live';
                return `<div class="xinn"><span class="xin">${badge(t.name, t.logo, 20, 'Cricket')}<b>${e(t.name)}</b>${fol(t) ? star() : ''}</span><span class="xir"><b class="pig-amount">${e(hide || ctx.scoresOff ? '' : runs || '')}</b><small class="${current ? 'live' : ''}">${current ? dot() : ''}${e(['1st', '2nd', '3rd', '4th'][ii] || '')} inns</small></span></div>`;
            };
            let boxes = [];
            const order = [];
            teams.forEach((t, ti) => ((lead.innings || [])[ti] || []).forEach((inn, ii) => order.push({ t, ti, inn, ii, at: inn.order ?? ii * 2 + ti })));
            order.sort((x, y) => x.at - y.at);
            boxes = order.map(o => box(o.t, o.ti, o.inn, o.ii));
            if (!boxes.length) boxes = teams.map(t => `<div class="xinn"><span class="xin">${badge(t.name, t.logo, 20, 'Cricket')}<b>${e(t.name)}</b>${fol(t) ? star() : ''}</span><span class="xir"><small>${e(lead.status === 'scheduled' ? rowTime(lead.start, now) : '')}</small></span></div>`);
            const crease = !hide && lead.crease && lead.crease.length ? `<div class="xcrease">${lead.crease.map(c => `<span><b>${e(surname(c.name))}</b> ${e(c.runs != null ? `${c.runs}*${c.balls != null ? ` (${c.balls})` : ''}` : '')}</span>`).join('')}</div>` : '';
            const g = cricketGame(lead);
            const dayWord = selDay ? `Day ${selDay.number}` : (lead.label || 'Match');
            main.push({ title: dayWord, sub: hide ? '' : lead.summary || '', body: `<div class="xcard xboard"><button type="button" class="xbb" data-act="game" data-id="${e(g.id)}" data-key="lead:${e(lead.id)}"><span class="xinns">${boxes.join('')}</span>${crease}</button>${recDot(recOf(lead, front && cardOf(lead) ? game(front, cardOf(lead)) : null))}</div>` });
        }
        const items = others.map(o => {
            const live = o.status === 'live' || o.status === 'break', done = o.status === 'done';
            const sc = hide && (live || done) ? ['–', '–'] : ctx.scoresOff ? [] : (o.scores || []);
            return { id: `ck:${o.id}`, key: o.id, start: o.nextStart ?? o.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec: recOf(o, front && cardOf(o) ? game(front, cardOf(o)) : null),
                followed: (o.teams || []).some(fol), sides: (o.teams || []).map((t, i) => ({ name: t.name, badge: badge(t.name, t.logo, 24, 'Cricket'), followed: fol(t), score: sc[i] ?? null })),
                s1: live ? (!hide && o.line ? o.line : o.status === 'break' ? 'Break' : 'Live') : done ? 'Finished' : rowTime(o.nextStart ?? o.start, now), s2: o.competition || '', more: !done, title: cricketTitle(o.teams) };
        }).sort((x, y) => (x.start || 0) - (y.start || 0));
        if (items.length) {
            const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, 6);
            const rows = pick.shown.map(xrow).concat(pick.all ? [allRow('matches', `All ${pick.all} matches`)] : []);
            const comps = [...new Set(others.map(o => o.competition).filter(Boolean))].join(' · ');
            main.push({ title: lead ? 'Also today' : label(league, ctx.labels), sub: comps, body: rowCols(rows, shape === 'phone' ? 1 : 2) });
        }
        if (!lead && !items.length) main.push({ title: '', body: emptyLine('No cricket today or tomorrow.') });
        const side = [];
        const series = page.series;
        if (series && (series.matches || []).length) {
            const rows = series.matches.map(m => {
                const cur = lead && (m.current || m.id === lead.id);
                const live = cur && lead.status === 'live';
                const right = live ? 'Live' : m.status === 'done' ? (hide ? 'Finished' : m.result || 'Finished') : m.start != null ? UI.date(m.start) : '';
                const inner = `<b>${e(m.label || '')}</b><span class="xv1">${e(m.venue || '')}</span><span class="xv2${live ? ' live' : ''}">${live ? dot() : ''}${e(right)}</span>`;
                // a match of the tour that has played (or is playing) opens it: its recording once finished
                return m.id != null && (cur || m.status === 'done')
                    ? `<button type="button" class="xsl${cur ? ' cur' : ''}" data-act="game" data-id="${e(cur ? cricketGame(lead).id : `ck:${m.id}`)}" data-key="sm:${e(m.id)}">${inner}</button>`
                    : `<div class="xsl${cur ? ' cur' : ''}">${inner}</div>`;
            }).join('');
            side.push({ title: series.name || 'Series', sub: series.summary || (series.season ? String(series.season).replace('/', '–') : ''), body: `<div class="xcard xslist">${rows}</div>` });
        }
        const lists = { matches: { title: 'Also today', sub: `all ${items.length} matches`, rows: items.map(xrow) } };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Series' };
    }

    // ---------- round 50: golf, tennis, UFC, IndyCar and NASCAR (C-V) ----------

    const ROUND_SHORT = { quarterfinals: 'Quarters', 'quarter-finals': 'Quarters', quarterfinal: 'Quarters', semifinals: 'Semis', 'semi-finals': 'Semis', semifinal: 'Semis' };
    const shortRound = (r) => ROUND_SHORT[lower(r)] || r;
    /** An event's state as a chip's. */
    const evState = (s) => (EV_ONGOING.includes(s) ? 'live' : EV_DONE.includes(s) ? 'finished' : 'upcoming');

    function golfModel(evs, focus, ctx, sp) {
        const { hide, now } = ctx, shape = shapeOf(ctx);
        const lb = focus.leaderboard || [];
        const doneEv = EV_DONE.includes(focus.status);
        // C-AA keys "r1"…"r4"; the server's selected round unless one was chosen
        const spSel = sp && sp.find(p => p.selected);
        const sel = String((ctx.round != null ? String(ctx.round) : spSel ? String(spSel.key) : '') .replace(/^r/i, '') || focus.round || (doneEv ? 4 : 1));
        const chips = sp ? serverChips(sp, `r${sel}`) : [1, 2, 3, 4].map(n => {
            const cur = Number(focus.round) || 0;
            const state = doneEv || n < cur ? 'finished' : n === cur && EV_ONGOING.includes(focus.status) ? 'live' : 'upcoming';
            return { key: `r${n}`, label: `Round ${n}`, state, sub: state === 'upcoming' ? (n === cur + 1 && focus.nextStart ? rowTime(focus.nextStart, now) : '') : null, selected: String(n) === sel };
        });
        const venue = focus.venue && focus.venue.name ? focus.venue.name : '';
        const strip = { title: focus.name, sub: [venue, doneEv ? `finished ${UI.date(focus.end || focus.start)}` : null].filter(Boolean).join(' · '), chips };
        const phone = shape === 'phone';
        const rows = lb.map(r => ({ pos: r.pos ?? (r.status ? String(r.status).toUpperCase() : ''), name: r.name, followed: evFollowed(r.name, focus), word: 'Your player',
            values: [r.toPar ?? '', ...(phone ? [] : [0, 1, 2, 3].map(i => (r.rounds || [])[i] ?? ''))] }));
        const count = Number.isFinite(focus.fieldCount) ? focus.fieldCount : rows.length;
        const hidden = hide || (focus.hidden === true) || ctx.scoresOff;
        const cols = ['To par', ...(phone ? [] : ['R1', 'R2', 'R3', 'R4'])];
        const board = hidden ? (ctx.scoresOff ? '' : hiddenCard()) : tableHtml({ head: "Player", cols, bold: 0, rows: rows.slice(0, 9), more: rows.length > 9 ? { list: 'players', text: `All ${count} players` } : null });
        const main = board ? [{ title: 'Leaderboard', sub: doneEv ? 'final' : focus.round ? `round ${focus.round}` : '', body: `<div class="xgolf">${board}</div>`, cls: 'xwide' }] : [];
        const others = evs.filter(x => x !== focus);
        const evLine = (x) => {
            if (EV_ONGOING.includes(x.status)) return x.round ? `Round ${x.round} in play` : 'In play';
            if (x.status === 'scheduled') return rowTime(x.start, now);
            return 'Finished';
        };
        const side = others.length ? [{ title: 'This week', body: `<div class="xcard xslist">${others.map(x => `<div class="xev"><b>${e(x.name)}</b><span class="${EV_ONGOING.includes(x.status) ? 'live' : ''}">${EV_ONGOING.includes(x.status) ? dot() : ''}${e([x.tour || null, evLine(x)].filter(Boolean).join(' · '))}</span></div>`).join('')}</div>` }] : [];
        const lists = { players: { title: "Leaderboard", sub: `${doneEv ? "final · " : ""}all ${count} players`, table: { head: "Player", cols, bold: 0, rows: hidden ? [] : rows } } };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Events' };
    }

    /** A tennis round's place in a draw: qualifying first, then Round 1, 2…, the last 16, quarters, semis, the final; "Other" last. */
    function roundRank(r) {
        const s = lower(r), n = Number((/(\d+)/.exec(s) || [])[1]) || 0;
        if (/qualif/.test(s)) return n;
        if (/^round\b|^r\d/.test(s) && !/16|32|64|128/.test(s)) return 100 + n;
        if (/(16|fourth)/.test(s)) return 200;
        if (/quarter/.test(s)) return 300;
        if (/semi/.test(s)) return 400;
        if (/final/.test(s)) return 500;
        return 900;
    }
    function tennisModel(evs, focus, ctx, sp) {
        const { now } = ctx, shape = shapeOf(ctx);
        const hide = ctx.hide || focus.hidden === true;
        const matches = (focus.matches || []).slice().sort((a, b) => (a.start || 0) - (b.start || 0));
        // C-AA: a match with no round is on the "Other" chip
        const roundKey = (m) => m.round || 'Other';
        const rounds = [];
        for (const m of matches) if (!rounds.includes(roundKey(m))) rounds.push(roundKey(m));
        rounds.sort((x, y) => roundRank(x) - roundRank(y));
        const of = (r) => matches.filter(m => roundKey(m) === r);
        const front = ctx.front;
        const item = (m) => {
            const live = EV_ONGOING.includes(m.status), done = EV_DONE.includes(m.status);
            const card = front ? game(front, m.card || focus.id) : null;
            return { id: card ? card.id : null, key: m.id, start: m.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec: recOf(m, null),
                followed: (m.players || []).some(p => evFollowed(p.name, focus)), word: 'Your player',
                sides: (m.players || []).map((p, i) => {
                    const sets = hide && (live || done) ? ['–'] : ctx.scoresOff || !m.sets ? [] : m.sets.map(s => s[i]).filter(v => v != null);
                    return { name: p.name ? (p.seed ? `${p.name} [${p.seed}]` : p.name) : 'TBD', followed: evFollowed(p.name, focus), score: sets, dim: done && !hide && p.winner === false };
                }),
                s1: live ? (!hide && m.detail ? m.detail : 'Live') : done ? 'Finished' : rowTime(m.start, now), s2: done ? weekday(m.start) : m.court || '', more: false };
        };
        const spSel = sp && sp.find(p => p.selected);
        const selRound = rounds.find(r => r === ctx.round) || (spSel && rounds.find(r => r === String(spSel.key))) || rounds.find(r => of(r).some(m => EV_ONGOING.includes(m.status))) || rounds.find(r => of(r).some(m => m.status === 'scheduled')) || rounds[rounds.length - 1];
        const chipOf = (r) => {
            const list = of(r).map(item);
            const live = list.filter(x => x.state === 'live').length;
            const left = list.filter(x => x.state === 'upcoming').map(x => x.start).filter(Number.isFinite);
            return { key: r, label: shortRound(r), state: live ? 'live' : list.every(x => x.state === 'finished') ? 'finished' : 'upcoming', live, start: left.length ? Math.min(...left) : null,
                rec: strongestRec(list.map(x => x.rec)), selected: r === selRound };
        };
        // the server's strip when every round it shows is one the event holds; else the rounds' own (every match reachable)
        const chips = sp && sp.every(p => rounds.includes(String(p.key))) ? serverChips(sp, selRound || null) : windowOf(rounds, selRound).map(chipOf);
        const strip = { title: focus.name, sub: [focus.venue && focus.venue.name, focus.surface].filter(Boolean).join(' · '), chips };
        const block = (r, list) => {
            const items = list.map(item);
            const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, 5);
            const rows = pick.shown.map(xrow).concat(pick.all ? [allRow(`round:${r}`, `All ${pick.all} ${shortRound(r)} matches`)] : []);
            return { title: shortRound(r), sub: countsLine(countOf(items)), body: rowCols(rows, 1) };
        };
        const i = rounds.indexOf(selRound);
        const main = [];
        if (selRound) {
            const pair = [block(selRound, of(selRound))];
            if (i > 0) pair.push(block(rounds[i - 1], of(rounds[i - 1])));
            main.push(shape === 'phone' ? pair[0] : pair);
            if (shape === 'phone' && pair[1]) main.push(pair[1]);
        } else main.push({ title: '', body: emptyLine('No matches listed yet.') });
        // the draw from the selected round on: one column per round, a box per match (names only: the draw never spoils)
        const drawRounds = rounds.slice(Math.max(0, i));
        const side = focus.hidden === true || ctx.hide ? [{ title: 'Draw', body: hiddenCard() }] : drawRounds.length && drawRounds[0] !== 'Other' && of(drawRounds[0]).length <= 8 ? [{ title: 'Draw', sub: `from the ${lower(drawRounds[0])}`, body: `<div class="xcard xdraw" style="--r:${drawRounds.length}">${drawRounds.map(r => `<div class="xdc">${of(r).map(m => `<div class="xdm${(m.players || []).some(p => evFollowed(p.name, focus)) ? ' fol' : ''}">${(m.players || []).map(p => `<span>${e(p.name || "")}${evFollowed(p.name, focus) ? star('Your player') : ''}</span>`).join('')}</div>`).join('')}</div>`).join('')}</div>` }] : [];
        const lists = {};
        for (const r of rounds) lists[`round:${r}`] = { title: shortRound(r), sub: [countsLine(countOf(of(r).map(item))), `all ${of(r).length} matches`].filter(Boolean).join(' · '), rows: of(r).map(item).map(xrow) };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Draw' };
    }

    const CARD_PART = (c) => (/early/i.test(String(c || '')) ? 'early' : c === 'prelims' ? 'prelims' : 'main');
    const PART_WORD = { early: 'Early prelims', prelims: 'Prelims', main: 'Main card' };
    function fightModel(focus, ctx, sp) {
        const { now } = ctx, shape = shapeOf(ctx);
        const hide = ctx.hide || focus.hidden === true;
        const bouts = focus.bouts || [];
        // C-AA: each bout's `part` (early | prelims | main), else worked out from its card's words
        const partOf = (b) => (PART_WORD[b.part] ? b.part : CARD_PART(b.card));
        const parts = ['early', 'prelims', 'main'].filter(p => bouts.some(b => partOf(b) === p));
        const of = (p) => bouts.filter(b => partOf(b) === p);
        const mainList = of('main'), mainEvent = mainList[mainList.length - 1];
        const item = (b) => {
            const live = EV_ONGOING.includes(b.status), done = EV_DONE.includes(b.status);
            const rec = recOf(b, null);
            const hiddenResult = done && (hide || ((rec === 'unwatched' || rec === 'partial') && !(b.fighters || []).some(f => f.winner === true)));
            const result = b.result ? [b.result.round ? `R${b.result.round}` : null, b.result.clock].filter(Boolean).join(' ') : '';
            return { id: null, key: b.id, start: b.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec, kicker: b === mainEvent ? 'Main event' : b.weightClass || '',
                followed: (b.fighters || []).some(f => evFollowed(f.name, focus)), word: 'Your fighter',
                sides: (b.fighters || []).map(f => ({ name: f.name, followed: evFollowed(f.name, focus), won: done && !hiddenResult && f.winner === true })),
                s1: live ? (b.detail || 'Live') : hiddenResult ? '–' : done ? 'Finished' : b.start ? rowTime(b.start, now) : '', s2: done && !hiddenResult ? result : '' };
        };
        const partState = (p) => { const l = of(p).map(item); const live = l.filter(x => x.state === 'live').length; return { live, state: live ? 'live' : l.every(x => x.state === 'finished') ? 'finished' : 'upcoming', start: Math.min(...l.map(x => x.start).filter(Number.isFinite)) }; };
        const spSel = sp && sp.find(p => p.selected);
        const sel = parts.find(p => p === ctx.round) || (spSel && parts.find(p => p === String(spSel.key))) || parts.find(p => partState(p).state === 'live') || parts.find(p => partState(p).state === 'upcoming') || parts[parts.length - 1];
        const chips = sp && sp.every(p => parts.includes(String(p.key))) ? serverChips(sp, sel || null) : parts.map(p => { const s = partState(p); return { key: p, label: PART_WORD[p], state: s.state, live: s.live, start: Number.isFinite(s.start) ? s.start : null, rec: strongestRec(of(p).map(b => recOf(b, null))), selected: p === sel }; });
        const strip = { title: focus.name, sub: [focus.venue && focus.venue.name, `${bouts.length} bouts`].filter(Boolean).join(' · '), chips };
        const block = (p) => { const items = of(p).map(item); return { title: PART_WORD[p], sub: countsLine(countOf(items)), body: rowCols(items.map(xrow), 1) }; };
        const ordered = ['main', 'prelims', 'early'].filter(p => parts.includes(p));
        const main = [];
        const pair = ordered.slice(0, 2).map(block);
        if (pair.length) { main.push(shape === 'phone' ? pair[0] : pair); if (shape === 'phone' && pair[1]) main.push(pair[1]); }
        const facts = [['Bouts', bouts.length], ['Main event', mainEvent && mainEvent.rounds ? `${mainEvent.rounds} rounds` : null], [focus.status === 'scheduled' ? 'Starts' : 'Started', Number.isFinite(focus.start) ? rowTime(focus.start, now) : null]].filter(x => x[1] != null);
        const side = [{ title: 'Event', body: `<div class="xcard xfacts">${facts.map(([k, v]) => `<span class="xf"><small>${e(k)}</small><b class="pig-amount">${e(v)}</b></span>`).join('')}</div>` }];
        if (ordered[2]) side.push(block(ordered[2]));
        return { strip, main, side, lists: {}, note: '', sideLabel: 'Event' };
    }

    function raceModel(page, focus, ctx) {
        const entries = ((focus && focus.entryList) || []).map(x => x.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
        const rows = entries.map(n => ({ pos: '', name: n, values: [], followed: focus && evFollowed(n, focus), word: 'Your driver' }));
        const side = [];
        if (page.lastWinner && page.lastWinner.name) side.push({ title: 'Last winner', body: `<div class="xcard xslist"><div class="xev"><b>${e(ctx.hide ? 'Hidden until you’ve watched' : page.lastWinner.name)}</b><span>${e(page.lastWinner.race || '')}</span></div></div>` });
        if (page.next && page.next.start != null) side.push({ title: 'Next race', body: `<div class="xcard xslist"><div class="xev"><b>${e(page.next.name || '')}</b><span>${e(rowTime(page.next.start, ctx.now))}</span></div></div>` });
        return { strip: { title: focus ? focus.name : 'Next race', sub: focus && focus.venue && focus.venue.name ? focus.venue.name : '', chips: [] },
            main: [{ title: 'Entry list', sub: entries.length ? `${entries.length} drivers · alphabetical` : '', body: entries.length ? tableHtml({ head: 'Driver', cols: [], rows }) : emptyLine('The entry list shows here once it is published.') }],
            side, lists: {}, note: '', sideLabel: 'Races' };
    }

    function eventsModel(page, ctx) {
        const evs = page.events || [];
        if (!evs.length) return { strip: null, main: [{ title: '', body: emptyLine('Nothing this week. Its next events show here once the scores feed lists them.') }], side: [], lists: {} };
        // rule 45: between events, the last finished event stays until the next one's first session starts
        // C-AA: the strip's event (`periodEvent`) when the server names one
        const focus = (page.periodEvent && evs.find(x => x.id === page.periodEvent))
            || evs.find(x => EV_ONGOING.includes(x.status)) || evs.filter(x => EV_DONE.includes(x.status)).sort((a, b) => b.start - a.start)[0] || evFocus(evs);
        const sp = page.periodEvent && focus.id === page.periodEvent && Array.isArray(page.periods) && page.periods.length ? page.periods : null;
        if (page.kind === 'golf') return golfModel(evs, focus, ctx, sp);
        if (page.kind === 'tennis') return tennisModel(evs, focus, ctx, sp);
        if (page.kind === 'fight') return fightModel(focus, ctx, sp);
        return raceModel(page, focus, ctx);
    }

    // ---------- round 50: a league without its own page (its front-page games) ----------

    /** A front card (C-R) as a row; `code`: the competition code in the second line (front-page rows, rule 30). */
    function cardItem(g, ctx, { code = false } = {}) {
        const { front, hide, now } = ctx;
        const names = ((front && front.follows) || []).map(f => f.name);
        const live = showsLive(g), done = terminal(g), two = twoSided(g);
        const sc = two ? scores(g, front || {}, hide) : null;
        const dash = two && hide && (live || g.status === 'finished');
        const stars = two && g.followed === true ? followedSides(g, names) : [];
        const loser = g.status === 'finished' && sc ? loserOf(sc.map(s => splitScore(s).main)) : null;
        const sides = two ? g.competitors.map((c, i) => ({ name: c.name, badge: badge(c.name, c.logo, 24, g.league), followed: stars.includes(i), score: dash ? '–' : sc ? splitScore(sc[i]).main : null, dim: loser === i }))
            : [{ name: g.session || g.title, badge: leagueBadge(g.league), followed: g.followed === true }];
        const s1 = live ? cardClock(g, front, hide, !two) : done ? (g.status === 'finished' ? 'Finished' : capitalized(statusWord(g))) : rowTime(g.start, now);
        const s2 = code ? g.league : done ? weekday(g.start) : channelLine(g);
        return { id: g.id, key: g.id, start: g.start, state: live ? 'live' : g.status === 'finished' ? 'finished' : done ? 'off' : 'upcoming', rec: recOfCard(g), followed: g.followed === true,
            kicker: !two && g.session ? g.title : null, sides, s1, s2, more: !done, title: g.title };
    }
    /** A league's front-page games by day: the days are the strip, the selected day's games the rows. */
    function gamesModel(league, ctx) {
        const shape = shapeOf(ctx), games = leagueGames(league, ctx.front || {}).slice().sort((a, b) => a.start - b.start);
        const days = [];
        for (const g of games) { const d = UI.date(g.start); if (!days.includes(d)) days.push(d); }
        const itemsOn = (d) => games.filter(g => UI.date(g.start) === d).map(g => cardItem(g, ctx));
        const sel = days.find(d => d === ctx.round) || days.find(d => itemsOn(d).some(x => x.state === 'live')) || days.find(d => itemsOn(d).some(x => x.state === 'upcoming')) || days[days.length - 1];
        const chips = windowOf(days, sel).map(d => roundChip({ key: d, label: sameDay(games.find(g => UI.date(g.start) === d).start, ctx.now) ? 'Today' : d }, itemsOn(d), d === sel));
        const items = sel ? itemsOn(sel) : [];
        const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, SLOTS);
        const rows = pick.shown.map(xrow).concat(pick.all ? [allRow('games', `All ${pick.all} games`)] : []);
        return { strip: { title: label(league, ctx.labels), sub: '', chips },
            main: [{ title: sel ? (chips.find(c => c.selected) || {}).label || sel : label(league, ctx.labels), sub: countsLine(countOf(items)), body: rows.length ? rowCols(rows, shape === 'phone' ? 1 : 2) : emptyLine('Nothing in the next three days.') }],
            side: [], lists: { games: { title: sel || '', sub: `all ${items.length} games`, rows: items.map(xrow) } }, note: ctx.scoresOff ? NO_SCORES : '' };
    }

    /**
     * A sport page's model for its shown league. `kind`: leagueContent(); `lp`: the league page's state ({ answer, failed });
     * null while it loads (the caller draws skeletonLoading), or { error: true } when it could not be read.
     */
    function pageModel(sport, league, kind, lp, ctx) {
        const scoresOff = (ctx.front && ctx.front.scores === 'unavailable') || !!(lp && lp.answer && lp.answer.scores === 'unavailable');
        const c = { ...ctx, scoresOff };
        if (kind === 'games' || !league) return gamesModel(league, c);
        const a = lp && lp.answer;
        if (!a) return lp && lp.failed ? (leagueGames(league, ctx.front || {}).length ? gamesModel(league, c) : { error: true }) : null;
        if (a.available === false) return leagueGames(league, ctx.front || {}).length ? gamesModel(league, c) : { strip: null, main: [{ title: '', body: emptyLine(`${label(league, ctx.labels)} isn’t available right now.`) }], side: [], lists: {} };
        if (kind === 'f1') return a.weekend ? f1Model(a, c) : { strip: null, main: [{ title: '', body: emptyLine('No race scheduled. The next race weekend shows here once the scores feed lists it.') }], side: [], lists: {} };
        if (kind === 'cricket') return cricketModel(a, league, c);
        if (kind === 'events') return eventsModel(a, c);
        const fx = kind === 'nfl' ? nflFixture(a, ctx.following || [], ctx.hide) : leagueFixture(a, league, ctx.following || [], ctx.hide);
        if (!fx.rounds.length && !a.offSeason) return leagueGames(league, ctx.front || {}).length ? gamesModel(league, c) : { strip: null, main: [{ title: '', body: emptyLine(`No ${label(league, ctx.labels)} games listed.`) }], side: [], lists: {} };
        return fixtureModel(a, fx, c);
    }
    /** The sport page (or, with `list`, its full-list screen) for the shown league, in its state. */
    function sportSkeleton(sport, league, kind, lp, ctx, list = null) {
        const model = pageModel(sport, league, kind, lp, ctx);
        if (!model) return skeletonLoading(sport, league, ctx);
        if (model.error) return cantReach(sport, league, ctx, 'retry-league');
        const stale = lp && lp.stale ? staleNote(lp.updatedAt) : ctx.stale ? staleNote(ctx.staleSince) : '';
        return list ? fullList(sport, league, model, list, ctx) : skeleton(sport, league, { ...model, pre: stale }, ctx);
    }

    // ---------- D-65: channel pickers, one row per channel name, one chip per quality ----------

    // best first: measured 4K, 1080, 720, SD; a name's HD (unmeasured, 720 or 1080) between 1080 and 720; unknown last
    const QUALITY_RANK = { '4K': 0, '1080': 1, HD: 1.5, '720': 2, SD: 3 };
    const NAME_LABEL = { UHD: '4K', FHD: '1080', HD: 'HD', SD: 'SD' };
    /**
     * A channel's quality as the picker shows it: the server's measurement (`measured` { label, fps }, #265 step 2) or,
     * never measured, the label its name gives (`quality`, C-X), marked as a guess (a dashed badge). label null: neither.
     */
    function qualityOf(c) {
        const m = c && c.measured;
        if (m && typeof m.label === 'string' && m.label) return { label: m.label, fps: Number.isFinite(m.fps) ? m.fps : null, measured: true };
        return { label: (c && NAME_LABEL[c.quality]) || null, fps: null, measured: false };
    }
    const qualityRank = (q) => (q.label in QUALITY_RANK ? QUALITY_RANK[q.label] : 9) + (q.measured ? 0 : 0.25) - (q.fps || 0) / 1000;
    // quality words in a channel's name (UHD, FHD, HD, SD, 4K, 1080p50, 720p, 50fps, HDR, superscript ᵁᴴᴰ …), so the
    // copies of one channel ("Sky Sports F1 UHD", "Sky Sports F1 HD", "Sky Sports F1") share one row
    // ("UHD/4K": a slash before a quality word goes with it)
    const QUALITY_WORDS = /[\s\-_|/]*[([]?\b(?:u?hd|fhd|sd|hdr(?:10)?|[48]k|\d{3,4}[pi](?:\s?\d{2})?|\d{2}\s?fps)\b[)\]]?/gi;
    function baseName(name) {
        const folded = String(name || '').replace(/[ᵁ][ᴴ][ᴰ]|[ᶠ][ᴴ][ᴰ]|[ᴴ][ᴰ]|[ˢ][ᴰ]/g, ' ').replace(QUALITY_WORDS, ' ').replace(/\s+/g, ' ').trim();
        return folded || String(name || '').trim();
    }
    /**
     * The picker's rows: one per channel name (quality words aside: the server's `nameKey`, else the same rule here), in the order the server ranked the channels (best
     * first), each with its chips best first; copies with the same quality, frame rate and airing fold into one chip, whose
     * `channels` keep the server's order (the first is the one a chip plays or records).
     * @returns {{ key, name, chips: { key, q, channels }[] }[]}
     */
    function channelGroups(channels) {
        const rows = new Map();
        for (const c of channels || []) {
            const name = baseName(c.name), key = typeof c.nameKey === 'string' && c.nameKey ? c.nameKey : name.toLowerCase(); // the server's key when sent
            let row = rows.get(key);
            if (!row) rows.set(key, row = { key, name, chips: [] });
            // copies fold only when their own airing (C-I start/end) is the same too: one airing more is a chip of its own
            const start = Number.isFinite(c.start) ? c.start : null, end = Number.isFinite(c.end) ? c.end : null;
            const q = qualityOf(c), chipKey = `${q.measured ? 'm' : 'n'}:${q.label || ''}:${q.fps || ''}:${start ?? ''}:${end ?? ''}`;
            let chip = row.chips.find(x => x.key === chipKey);
            if (!chip) row.chips.push(chip = { key: chipKey, q, start, end, channels: [] });
            chip.channels.push(c);
        }
        for (const row of rows.values()) row.chips.sort((a, b) => qualityRank(a.q) - qualityRank(b.q));
        return [...rows.values()];
    }
    /** D-65's badge: "4K" accent, the others subtle, then the frame rate; an unmeasured quality dashed; null with no label. */
    function qualityBadge(q, { tag = 'span', attrs = '', cls = '', note = '' } = {}) {
        const text = q.label || '?';
        const title = q.measured ? `Measured ${q.label}${q.fps ? ` at ${q.fps} fps` : ''}` : q.label ? `${q.label} from the channel’s name (not measured yet)` : 'Quality not measured yet';
        return `<${tag} class="qb${q.measured && q.label === '4K' ? ' top' : ''}${q.measured ? '' : ' guess'}${cls ? ` ${cls}` : ''}"${attrs} title="${e(title)}">${e(text)}${q.fps ? `<i class="pig-amount">${e(q.fps)}</i>` : ''}${note ? `<small class="pig-amount">${e(note)}</small>` : ''}</${tag}>`;
    }
    /** A single copy's badge, as the old `quality` tag: only when there is a label to show. */
    const copyBadge = (c) => { const q = qualityOf(c); return q.label ? qualityBadge(q) : ''; };

    return {
        ICON, splitScore, shortScore, hidden, family, terminal, underWay, isOnAir, showsLive, isNextRound, logo, statusWord, capitalized, progressLabel, situationLabel,
        scores, situation, when, headerDate, startLine, channelLine, cardClock, event, action, actionLabel, followedSides,
        followedSide, sections, alsoInYourSports, headerLine, followTrailing, hero, NO_HERO, followKey, followsGoneLive,
        resolveHero, holdsHero, heroFollowIndex, fastRefresh, monogram, badge, leagueBadge, header, scoresChip, card, banner, heroButtons,
        followItems, front, frontDesktop, placeholder, frontPhone, row, rowHtml, phoneCard, dots, position, isEmpty, game, sportOf, label,
        railGames, railHtml, staleNote, scoresNote, star, dot, recordMark, kickerWord, yours, availabilityWord, onAirLine, e, gameCard,
        sportLeagues, sportGames, leagueGames, sportHero, openingLeague, leagueItems, leagueGroups, leagueCards, leagueContent,
        moreTitle, sportPage, embeddedLeague, leagueGamesHtml, EVENT_LEAGUES, moreButton, groupsHtml, nothingSoon, fixtureDetail, nflFixture, leagueFixture, roundOf, viewOf,
        tableGroups, fixtureCard, fixtureGame, fixtureCardHtml, standingsHtml, fixturePage, leaguePage, gamesGrid, leagueWords,
        mapPath, countdown, focusSession, sessionPill, sessionGame, f1Hero, f1Page, cricketLeagueOf, innings, scoreboard, cricketPill,
        seriesResult, cricketGame, cricketPage, evFollowed, evFocus, golfHtml, tennisHtml, fightHtml, raceHtml, eventsPage,
        qualityOf, baseName, channelGroups, qualityBadge, copyBadge,
        prioritySections, moreSports, nothingOn, NOTHING_ON, frontSection, moreTiles,
        // round 50
        SLOTS, chipLabel, sportTitle, shapeOf, recDot, recOf, rowTime, countsLine, pickRows, xrow, allRow, rowCols, tableHtml, stripHtml, titleRow, skeleton, fullList,
        skeletonLoading, cantReach, offSeasonLine, fixtureItem, fixtureModel, f1Model, cricketModel, eventsModel, cardItem, gamesModel, pageModel, sportSkeleton, NO_SCORES
    };
})();

if (typeof window !== 'undefined') window.SportView = SportView;
if (typeof module !== 'undefined' && module.exports) module.exports = SportView;
