/**
 * Round 50: which page a league gets, the page of a league without its own, and the page in its state.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewPageView = (() => {
    const {
        shapeOf, leagueGames, cardItem, windowOf, roundChip, sameDay, pickRows, SLOTS, xrow, allRow, label, countsLine, countOf, rowCols, emptyLine,
        NO_SCORES, f1Model, cricketModel, eventsModel, nflFixture, leagueFixture, fixtureModel, skeletonLoading, cantReach, staleNote, fullList,
        skeleton
    } = SportView;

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

    return {
        gamesModel, pageModel, sportSkeleton
    };
})();
Object.assign(SportView, SportViewPageView);
