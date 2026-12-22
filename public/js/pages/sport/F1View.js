/**
 * Formula 1's page (C-P).
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewF1View = (() => {
    const {
        lowClock, cardOf, when, e, lower, evHiddenNote, star, banner, heroButtons, shapeOf, serverChips, windowOf, recOf, game, leagueBadge, rowTime,
        weekday, rowCols, xrow, hiddenCard, tableHtml, NO_SCORES
    } = SportView;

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

    return {
        mapPath, surname, dayClock, countdown, focusSession, sessionPill, sessionGame, f1Hero, f1Page, f1Model
    };
})();
Object.assign(SportView, SportViewF1View);
