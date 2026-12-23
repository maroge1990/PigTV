/**
 * Sport's words and small parts, shared with the player, its channel list and Recordings: what a game is, where it is up
 * to, its scores, its badges. Pure: every function takes the server's answer and returns text or HTML (no fetching, no DOM),
 * so the tests render the real thing. Its other parts: pages/sport/ChannelView.js and HomeLists.js.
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
        rec: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/></svg>',
        chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
        back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>'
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

    /** #261: a game under way, or not over and within an hour of its start: refresh every 20 s, else 60 s. */
    function fastRefresh(front, now) {
        return (front.games || []).some(g => underWay(g.status) || (!terminal(g) && Math.abs(g.start - now) <= 3600000));
    }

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

    function situation(g, front, hide) {
        if (front && front.scores === 'unavailable') return '';
        return [progressLabel(g, hide), situationLabel(g, hide)].filter(Boolean).join(' · ');
    }

    // ---------- times ----------

    const sameDay = (a, b) => UI.date(a) === UI.date(b);
    const weekday = (ms) => UI.date(ms).split(' ')[0];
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

    // ---------- follows ----------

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
    /** Which competitor is this follow's (its name decides; else the server's match when it names one side). */
    function followedSide(g, names) {
        if (!twoSided(g)) return null;
        const byName = g.competitors.findIndex(c => nameMatches(c.name, names));
        if (byName >= 0) return byName;
        const sides = (g.followedSides || []).filter(i => i === 0 || i === 1);
        return sides.length === 1 ? sides[0] : null;
    }

    const label = (league, labels) => (labels && labels[league]) || league;
    /** The sport a league belongs to: the rail's own, else its `sports[]` entry's, else the league. */
    function sportOf(league, railSport, front) {
        if (railSport) return railSport;
        const s = (front.sports || []).find(x => x.league === league);
        return (s && s.sport) || league;
    }
    const game = (front, id) => (id == null ? null : (front.games || []).find(g => g.id === id) || null);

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
    /** A team's badge: the cached logo, else a disc (also when the logo fails): the monogram in the league's colour. */
    function badge(name, path, size = 26, league = null) {
        const src = logo(path), mono = monogram(name), cls = tone(league), box = `width:${size}px;height:${size}px`;
        return src
            ? `<img class="badge" src="${e(src)}" alt="" width="${size}" height="${size}" loading="lazy" data-mono="${e(mono)}" data-tone="${e(cls)}" style="${box}">`
            : `<span class="disc ${cls}" aria-hidden="true" style="${box};font-size:${Math.round(size * 0.38)}px">${e(mono)}</span>`;
    }
    /** A league's square badge ("F1", "NAS") in the league's colour, for a session row or a league list. */
    function leagueBadge(league) {
        const text = league.length <= 3 ? league.toUpperCase() : league.replace(/\s+/g, '').slice(0, 3).toUpperCase();
        return `<span class="lbadge ${tone(league)}" aria-hidden="true">${e(text)}</span>`;
    }
    const star = (word = 'Your team') => `<span class="star" aria-hidden="true">★</span><span class="visually-hidden">${e(word)}, </span>`;
    const dot = () => '<span class="dot" aria-hidden="true"></span>';

    /** Rule 17: a clock in lower case, "7:15 pm" (UI.clock gives the locale's "7:15 PM"). */
    function lowClock(ms) { return String(UI.clock(ms)).replace(/[  ]/g, ' ').replace(/\b([AaPp])\.?\s?[Mm]\.?/g, (_, x) => `${x.toLowerCase()}m`); }

    return {
        e, ICON, hidden, family, terminal, isOnAir, showsLive, isNextRound, twoSided, logo, statusWord, capitalized, scores, splitScore,
        sameDay, weekday, headerDate, cardClock, event, action, followedSides, followedSide, label, sportOf, game, badge, leagueBadge, star,
        lowClock, fastRefresh
    };
})();

if (typeof window !== 'undefined') window.SportView = SportView;
if (typeof module !== 'undefined' && module.exports) module.exports = SportView;
