/**
 * A league's page (C-T, C-Q): rounds, fixtures and standings; football, NFL and every fixture league.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewFixtureView = (() => {
    const {
        lower, logo, twoSided, badge, e, star, dot, when, moreButton, ICON, leagueGames, nothingSoon, label, card, leagueContent, placeholder,
        staleNote, terminal, recOf, loserOf, rowTime, weekday, strongestRec, REC_RANK, hiddenCard, sideTable, shapeOf, windowOf, countOf,
        offSeasonLine, NO_SCORES, pickRows, SLOTS, xrow, allRow, rowCols, emptyLine, countsLine
    } = SportView;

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
            return (lp.stale ? staleNote(lp.updatedAt) : '') + SportView.f1Page(a, ctx);
        }
        if (kind === 'cricket') return (lp.stale ? staleNote(lp.updatedAt) : '') + SportView.cricketPage(a, league, ctx);
        if (kind === 'events') return (lp.stale ? staleNote(lp.updatedAt) : '') + SportView.eventsPage(a, sport, league, ctx);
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

    return {
        followsTeam, fixtureDetail, nflFixture, leagueFixture, roundOf, viewOf, tableGroups, cardOf, fixtureCard, fixtureGame, fixtureCardHtml,
        standingsHtml, fixturePage, leagueWords, gamesGrid, leagueGamesHtml, embeddedLeague, leaguePage, fixtureItem, roundChip, chipLabel,
        serverChips, fixtureModel
    };
})();
Object.assign(SportView, SportViewFixtureView);
