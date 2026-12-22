/**
 * Round 50: the one skeleton every sport page is drawn in: title row, period strip, rows, tables, full lists and page states.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewSkeletonView = (() => {
    const {
        ICON, e, sameDay, lowClock, weekday, star, dot, channelHtml, moreButton, sportLeagues, label, sportTitle, staleNote, bar, showsLive, terminal,
        twoSided, scores, followedSides, splitScore, badge, leagueBadge, cardClock, capitalized, statusWord, channelLine
    } = SportView;

    /** iOS's SportHiddenNote: the eye, its title, its words. */
    const evHiddenNote = (text, title = null) => `<p class="hidden-note">${ICON.eyeOff}${title ? `<b>${e(title)}</b>` : ''}<span>${e(text)}</span></p>`;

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

    return {
        evHiddenNote, shapeOf, SLOTS, REC_RANK, strongestRec, recOf, recDot, rowTime, countsLine, countOf, pickRows, loserOf, xrow, allRow, rowCols,
        hiddenCard, emptyLine, tableHtml, sideTable, stripHtml, windowOf, titleRow, skeleton, fullList, skeletonLoading, cantReach, NO_SCORES,
        offSeasonLine, cardItem
    };
})();
Object.assign(SportView, SportViewSkeletonView);
