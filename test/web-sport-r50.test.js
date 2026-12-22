'use strict';
// Round 50-52 (the web Sport rebuild): every sport page is one skeleton (title + league pills, a strip of five period
// chips, a main column of equal rows, a side column); lists longer than their slots show nine rows and "All N ›", which
// opens the one shared full-list screen (rule 51); the states keep the title (loading, can't reach, off-season, scores
// missing); the front page shows four sport sections by priority and More sports tiles (rule 48). Built from the sample
// dataset in helpers/sportR50.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, page, assertNoScores } = require('./helpers/sportWeb');
const { rulesFor } = require('./helpers/sportCss');
const R = require('./helpers/sportR50');

const LABELS = { EPL: 'Premier League', ALM: 'A-League', UCL: 'Champions League', NFL: 'NFL', F1: 'F1', Cricket: 'Test' };
const c = (shape = 'wide', o = {}) => ({ front: R.front(), hide: false, now: R.NOW, labels: LABELS, phone: shape === 'phone', shape,
    following: ['Arsenal'], features: R.FEATURES, ...o });
const football = (V, ctx = c(), answer = R.league()) => V.sportSkeleton('Football', 'EPL', 'league', { answer }, ctx);

test('the skeleton: title and league pills (a live dot), the strip of five chips, two columns of rows, the side table', () => {
    const { V } = browser();
    const html = football(V);
    assert.match(html, /^<div class="xpage shape-wide" data-shape="wide"><div class="xtop"><h2 class="xtitle">Football<\/h2><div class="xpills" role="group" aria-label="Football leagues"><button type="button" class="xpill on" data-act="pill" data-league="EPL" aria-pressed="true" data-key="pill:EPL"><span class="dot"/);
    assert.match(html, /<div class="xstrip" role="group" aria-label="Premier League" style="--n:5">/);
    assert.equal((html.match(/class="xchip[ "]/g) || []).length, 5, 'five equal chips');
    assert.match(html, /<button type="button" class="xchip on" data-act="period" data-period="2:15" aria-pressed="true" data-key="period:2:15"><span class="xcl">Week 15<\/span><span class="xcs live pig-amount"><span class="dot" aria-hidden="true"><\/span>1 live<\/span>/, 'selected: a live chip, "● 1 live"');
    assert.match(html, /<span class="xcl">Week 13<\/span><span class="xcs fin pig-amount">Finished<\/span>/, 'a finished chip, grey');
    assert.match(html, /<h3 class="xh"><b>Week 15<\/b><span>1 live · 3 finished · 6 to come<\/span><\/h3><div class="xcols c2">/);
    assert.match(html, /<aside class="xside" aria-label="Standings">/);
    assert.doesNotMatch(html, /LIVE|class="banner|spinner/);
    // a tall window: the side below in two columns (CSS); a phone: one column of rows
    assert.match(football(V, c('tall')), /^<div class="xpage shape-tall"/);
    assert.match(football(V, c('phone')), /<div class="xcols c1">/);
});

test('rows: live both names white, a result dims the loser, "–" only for a hidden score; a follow is a tint and a star after the name', () => {
    const { V } = browser();
    const row = (o) => V.xrow({ id: 'g', key: 'g', state: 'finished', start: R.NOW, s1: 'Finished', s2: 'Sat', title: 'A v B', followed: true,
        sides: [{ name: 'Arsenal', badge: '', followed: true, score: '2' }, { name: 'Brentford', badge: '', score: '1' }], ...o });
    const done = row();
    assert.match(done, /^<div class="xrow fol">/, 'S4: the follow tint, no outline');
    assert.match(done, /<span class="xn">Arsenal<\/span><span class="star" aria-hidden="true">★<\/span>/, 'the star after the name');
    const nfl = V.sportSkeleton('American football', 'NFL', 'nfl', { answer: R.nfl() }, c(), 'games');
    assert.match(nfl, /<span class="xs dim"><span class="disc"[^>]*>DET<\/span><span class="xn">Lions<\/span><span class="xsc pig-amount"><span>24<\/span>/, 'rule 52: a result dims the loser');
    const live = nfl.match(/<div class="xrow[^"]*">(?:(?!<div class="xrow)[\s\S])*?class="x1 live[\s\S]*?<\/button>/)[0];
    assert.doesNotMatch(live, /xs dim/, 'live: both names white');
    assert.match(row({ state: 'live', s1: "67'" }), /<span class="x1 live pig-amount"><span class="dot" aria-hidden="true"><\/span>67&#39;<\/span>/);
    const hidden = V.sportSkeleton('Football', 'EPL', 'league', { answer: R.league() }, c('wide', { hide: true }));
    assertNoScores(hidden, 'hidden skeleton');
    assert.match(hidden, /<span class="xsc pig-amount"><span>–<\/span><\/span>/);
    assert.doesNotMatch(football(V), /<span>–<\/span>/, 'shown: no dash');
});

test('the record dot is rose on a dark disc: ring set to record, filled while recording, half when partly watched', () => {
    const { V } = browser();
    assert.equal(V.recDot('will'), '<span class="rdot will" role="img" aria-label="Set to record"></span>');
    assert.match(V.recDot('unwatched'), /class="rdot unwatched"/);
    assert.match(V.recDot('partial'), /class="rdot partial"/);
    assert.equal(V.recDot(null), '');
    assert.match(rulesFor('.sp .rdot'), /width:\s*22px/);
    assert.doesNotMatch(rulesFor('.sp .rdot'), /var\(--live\)/, 'never red: red is live only');
    // the old card mark is rose too
    assert.match(rulesFor('.sp .rmark'), /width:\s*22px[^]*background:\s*#17121C/);
    assert.doesNotMatch(rulesFor('.sp .rmark'), /var\(--live\)/);
    assert.match(rulesFor('.sp .rmark::after'), /var\(--color-accent\)/);
});

test('pickRows: nine of a longer list (followed, live, next, latest finished), drawn in kick-off order, and the count for All', () => {
    const { V } = browser();
    const items = Array.from({ length: 16 }, (_, i) => ({ id: i, start: i, state: i < 5 ? 'finished' : i < 9 ? 'live' : 'upcoming', followed: i === 0 }));
    const { shown, all } = V.pickRows(items, 10);
    assert.equal(all, 16);
    assert.deepEqual(shown.map(x => x.id), [0, 5, 6, 7, 8, 9, 10, 11, 12], 'followed, the four live, then the next four; in order');
    const ten = V.pickRows(items.slice(0, 10), 10);
    assert.equal(ten.shown.length, 10, 'ten fit');
    assert.equal(ten.all, 0);
});

test('a longer list: nine rows and "All 16 games ›"; the full list (rule 51) has the counts heading, three columns and the title as back', () => {
    const { V } = browser();
    const html = V.sportSkeleton('American football', 'NFL', 'nfl', { answer: R.nfl() }, c());
    assert.equal((html.match(/data-act="game"/g) || []).length, 9, 'nine games');
    assert.match(html, /data-act="all" data-list="games"[^>]*>[\s\S]*?All 16 games/);
    const full = V.sportSkeleton('American football', 'NFL', 'nfl', { answer: R.nfl() }, c(), 'games');
    assert.match(full, /^<div class="xpage xfull shape-wide" data-shape="wide" data-list="games"><div class="xtop"><h2 class="xtitle"><button type="button" class="xback" data-act="back" data-key="xback"><span class="chev" aria-hidden="true">/);
    assert.match(full, /<h3 class="xh xsh"><b>Week 14<\/b><span>9 live · 1 finished · 6 to come · all 16 games<\/span><\/h3><div class="xcols c3">/);
    assert.equal((full.match(/data-act="game"/g) || []).length, 16);
    assert.match(V.sportSkeleton('American football', 'NFL', 'nfl', { answer: R.nfl() }, c('tall'), 'games'), /<div class="xcols c2">/);
    assert.match(rulesFor('.sp .xback .chev'), /position:\s*absolute/, 'the rose chevron sits in the margin');
});

test('the address of a full list: Sport/League/all/<list>; All goes there, the title comes back', async () => {
    const b = browser();
    const SP = b.context.window.SportsPage;
    assert.deepEqual({ ...SP.parse('American%20football/NFL/all/games') }, { sport: 'American football', league: 'NFL', list: 'games' });
    assert.equal(SP.path('American football', 'NFL', 'games'), 'American%20football/NFL/all/games');
    const located = [];
    const b2 = browser({ request: async (m, url) => (url === '/sports/front' ? R.front() : url === '/sports/pages/preferences' ? { spoilerFree: false }
        : url === '/info' ? { features: R.FEATURES } : url.startsWith('/sports/pages/league/NFL') ? R.nfl() : { sports: [] }) });
    const p = page(b2, { setLocation: (...a) => located.push(a) });
    await p.show('American%20football/NFL');
    for (let i = 0; i < 4; i++) await new Promise(setImmediate);
    p.act('all', { getAttribute: (k) => ({ 'data-list': 'games' })[k] ?? null });
    assert.deepEqual(located.pop(), ['sports', 'American%20football/NFL/all/games', 'push']);
    assert.match(p.root.innerHTML, /class="xpage xfull/);
    p.back();
    assert.equal(p.path, 'American%20football/NFL');
});

test('each sport fills the skeleton: F1 sessions, cricket days, golf rounds, tennis rounds, fight cards', () => {
    const { V } = browser();
    const f1 = V.sportSkeleton('Motorsport', 'F1', 'f1', { answer: R.f1() }, c());
    assert.match(f1, /<span class="xcl">FP1<\/span>[\s\S]*<span class="xcl">Race<\/span>/);
    assert.match(f1, /Starting grid[\s\S]*Drivers[\s\S]*Constructors/);
    const ck = V.sportSkeleton('Cricket', 'Cricket', 'cricket', { answer: R.cricket() }, c('wide', { leagues: ['Cricket'] }));
    assert.match(ck, /<span class="xcl">Day 1<\/span>[\s\S]*<span class="xcl">Day 5<\/span>/);
    assert.match(ck, /class="xcard xboard"/);
    const golf = V.sportSkeleton('Golf', 'Majors', 'events', { answer: R.golf() }, c());
    assert.match(golf, /<span class="xcl">Round 1<\/span>[\s\S]*<span class="xcl">Round 4<\/span>/);
    assert.match(golf, /All 78 players/);
    const tennis = V.sportSkeleton('Tennis', 'Tennis', 'events', { answer: R.tennis() }, c());
    assert.match(tennis, /<span class="xcl">Quarters<\/span>/);
    assert.match(tennis, /class="xcard xdraw"/);
    const fight = V.sportSkeleton('Combat', 'UFC', 'events', { answer: R.fight() }, c());
    assert.match(fight, /<span class="xcl">Main card<\/span>/);
    for (const html of [f1, ck, golf, tennis, fight]) assert.doesNotMatch(html, /LIVE/);
});

test('the states keep the title: loading blocks (no spinner), can\'t reach (one Try again), off-season, scores missing', () => {
    const { V } = browser();
    const loading = V.skeletonLoading('Football', 'EPL', c());
    assert.match(loading, /data-ph="sport" aria-busy="true"><div class="xtop"><h2 class="xtitle">Football<\/h2>/);
    assert.match(loading, /<span class="visually-hidden" role="status">Loading…<\/span>/);
    assert.doesNotMatch(loading, /spinner/);
    const err = V.cantReach('Football', 'EPL', c());
    assert.match(err, /<h2 class="xtitle">Football<\/h2>[\s\S]*<div class="xerr" role="alert"><span class="xring" aria-hidden="true"><img src="\/img\/brand\/web-small-dark.svg"/);
    assert.match(err, /Can’t reach PigTV/);
    assert.equal((err.match(/Try again/g) || []).length, 1);
    const off = football(V, c(), R.league({ offSeason: { startsAt: R.at(93, 19, 30) } }));
    assert.match(off, /<p class="xnote" role="status">Season starts [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}/);
    assert.match(off, /<aside class="xside"/, 'the last table stays');
    const none = football(V, c(), R.league({ scores: 'unavailable' }));
    assert.match(none, /No scores right now\. Games still play and record\./);
    assert.doesNotMatch(none, /<aside class="xside"/, 'tables hidden');
    assert.doesNotMatch(none, /<span class="xsc/, 'scores blank');
});

test('the front page (rule 48): the server\'s four sections, More sports from `more` live first, else derived; nothing on says so', () => {
    const { V } = browser();
    const ctx = c('wide', { links: true, heroId: null, followIndex: null });
    const html = V.front(ctx);
    const secs = [...html.matchAll(/<section class="fsec" aria-label="([^"]+)">/g)].map(m => m[1]);
    assert.deepEqual(secs, ['Football', 'Cricket', 'Basketball', 'Tennis']);
    const tiles = [...html.matchAll(/class="xtile [^"]*" data-act="open-sport" data-sport="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(tiles, ['Combat', 'American football', 'Motorsport', 'Rugby league', 'Golf']);
    assert.match(html, /data-sport="Combat" data-key="tile:Combat"><span class="s">UFC<\/span><span class="lv"><span class="dot" aria-hidden="true"><\/span>1 live<\/span>/);
    // without sections/more (an older server): the first four sports, the rest as tiles, live first
    const old = R.front(); delete old.sections; delete old.more;
    assert.equal((V.front({ ...ctx, front: old }).match(/<section class="fsec" /g) || []).length, 4);
    assert.deepEqual(V.prioritySections(old).length, 4);
    // nothing live or starting in the next 12 hours
    const quiet = V.front({ ...ctx, front: R.front({ games: [], rails: [], sections: [] }) });
    assert.match(quiet, /No games live or starting in the next 12 hours/);
    assert.doesNotMatch(quiet, /class="fsec"/);
    // Build 2 D1: a server's empty sections are not filled from the rails; More sports carries each sport's next date
    const none = R.front({ sections: [], more: [{ sport: 'Golf', live: 0, leagues: ['PGA Tour'], next: R.at(2, 19, 30) }] });
    assert.deepEqual(V.prioritySections(none), []);
    assert.match(V.moreTiles(none, Date.now(), { link: true }), /data-sport="Golf"[^>]*><span class="s">[^<]+<\/span><span class="nx">[^<]+<\/span>/);
    // Codex high on 1017: the server's sections decide "nothing on": a Test resuming in 5 h (its card's start long past,
    // status unknown) keeps Cricket's section on both layouts
    const test = R.front({ games: [], sections: [{ sport: 'Cricket', reason: 'soon', leagues: ['Cricket'] }], more: [] });
    assert.equal(V.nothingOn(test, Date.now()), false);
    assert.doesNotMatch(V.front({ ...ctx, front: test }), /No games live or starting in the next 12 hours/);
    // Codex medium on 1017: a More tile's next date a week or more away carries its calendar date
    const now = Date.parse('2026-12-11T01:00:00Z'), day = 86400000;
    const far = (d) => V.moreTiles(R.front({ sections: [], more: [{ sport: 'Golf', live: 0, leagues: ['PGA Tour'], next: now + d * day }] }), now, { link: true })
        .match(/class="nx">([^<]+)</)[1];
    assert.notEqual(far(2), far(9));
    // Codex round 2 (medium): an older server's filled sections with nothing on keep the quiet note (a rollback)
    const old16 = R.front({ games: [], rails: [], sections: [{ sport: 'Golf', reason: 'fill', leagues: ['PGA Tour'] }], more: [] });
    assert.equal(V.nothingOn(old16, Date.now()), true);
    assert.match(V.front({ ...ctx, front: old16 }), /No games live or starting in the next 12 hours/);
});

test('S1, S7: no filled live pills or LIVE badges; focus is a :focus-visible ring, live and next draw no inset', () => {
    for (const sel of ['.sp .tag.live', '.sp .lpill.live', '.sp .day.live']) assert.doesNotMatch(rulesFor(sel), /background:\s*var\(--live\)/, sel);
    for (const sel of ['.sp .tag.next', '.sp .day.next', '.sp .lpill']) assert.doesNotMatch(rulesFor(sel), /inset/, sel);
    assert.match(rulesFor('.sp .xrow .xb:focus-visible'), /outline/);
});

test('sizes from xp.py: rows 104 css px (80 tall, 72 phone), status 150, side 428, five equal chips; the phone strip scrolls', () => {
    const root = rulesFor('.sp.sp50');
    assert.match(root, /--row:\s*104px/);
    assert.match(root, /--stat:\s*150px/);
    assert.match(root, /--side:\s*428px/);
    assert.match(rulesFor('.sp .xstrip'), /grid-template-columns:\s*repeat\(var\(--n, 5\), minmax\(0, 1fr\)\)/);
    assert.match(rulesFor('.sp.sp50', { media: 'max-width: 1099.98px' }), /--row:\s*80px/);
    assert.match(rulesFor('.sp.sp50', { media: 'max-width: 767.98px' }), /--row:\s*72px/);
    assert.match(rulesFor('.sp .xstrip', { media: 'max-width: 767.98px' }), /overflow-x:\s*auto/);
});

test('a phone strip that scrolls shows its chosen chip', () => {
    const b = browser();
    const p = page(b);
    const strip = b.document.createElement('div'); strip.className = 'xstrip';
    const on = b.document.createElement('button'); on.className = 'xchip on';
    Object.assign(on, { offsetLeft: 520, offsetWidth: 124 });
    strip.appendChild(on);
    Object.assign(strip, { scrollWidth: 680, clientWidth: 360, scrollLeft: 0 });
    p.root.appendChild(strip);
    p.showChosenChips();
    assert.equal(strip.scrollLeft, 300, 'the chosen chip is the last whole chip in view');
});

test("rule 17: row, strip and full-list times are lower case: \"7:15 pm\", \"Sat 11:30 pm\"", () => {
    const { V } = browser();
    const hours = (h) => R.NOW + h * 3600000;
    assert.match(V.rowTime(hours(1), R.NOW), /^\d{1,2}:\d{2} [ap]m$/, "today");
    assert.match(V.rowTime(hours(50), R.NOW), /^[A-Z][a-z]{2} \d{1,2}:\d{2} [ap]m$/, "this week");
    for (const html of [V.sportSkeleton("American football", "NFL", "nfl", { answer: R.nfl() }, c(), "games"),
        V.sportSkeleton("Football", "EPL", "league", { answer: R.league() }, c()), V.front(c("wide", { links: true }))]) {
        assert.doesNotMatch(html.replace(/<[^>]*>/g, " "), /\d\s?(AM|PM)\b/);
    }
});

test("rule 17 on the front page too: the hero line and the follow cards read \"Sat 11:30 pm\"", () => {
    const { V } = browser();
    for (const shape of ["wide", "phone"]) {
        const html = V.front(c(shape, { heroId: "ars-bre", followIndex: 0, links: true })).replace(/<[^>]*>/g, " ");
        assert.match(html, /\d:\d{2} [ap]m/, shape);
        assert.doesNotMatch(html, /\d\s?(AM|PM)\b/, shape);
    }
});

test("Mark (round 50): a one-league sport is titled by its league everywhere (NFL, NHL, MLB); two or more keep the sport name", async () => {
    const { V } = browser();
    const nfl = V.sportSkeleton("American football", "NFL", "nfl", { answer: R.nfl() }, c());
    assert.match(nfl, /<div class="xtop"><h2 class="xtitle">NFL<\/h2>/);
    assert.doesNotMatch(nfl, /xtitle">American football/);
    const pills = [...nfl.matchAll(/class="xpill[^"]*" data-act="pill" data-league="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(pills, ["NFL"], "one pill, NFL: no college football");
    assert.match(V.sportSkeleton("American football", "NFL", "nfl", { answer: R.nfl() }, c(), "games"), /<span class="visually-hidden">Back to <\/span>NFL<\/button>/);
    assert.match(football(V), /<h2 class="xtitle">Football<\/h2>/, "two or more leagues: the sport name");
    const front = V.front(c("wide", { links: true, heroId: null, followIndex: null }));
    assert.match(front, /data-sport="American football" data-key="tile:American football"><span class="s">NFL<\/span>/);
    assert.equal(V.sportTitle("Ice hockey"), "NHL");
    assert.equal(V.sportTitle("Baseball"), "MLB");
    assert.equal(V.sportTitle("Basketball"), "Basketball");
    // the catalogue decides once read: its one league, by its label
    assert.equal(V.sportTitle("Basketball", { catalog: { Basketball: ["NBA"] }, labels: {} }), "NBA");
    assert.equal(V.sportTitle("American football", { catalog: { "American football": ["NFL", "CFL"] } }), "American football");
    // the controller: the NFL page through the real catalogue answer
    const { page } = require("./helpers/sportWeb");
    const catalog = require("../server/services/sportCatalog.mts");
    const b = browser({ request: async (m, url) => (url === "/sports/front" ? R.front() : url === "/sports/pages/preferences" ? { spoilerFree: false }
        : url === "/info" ? { features: R.FEATURES } : url.startsWith("/sports/pages/league/NFL") ? R.nfl()
            : url === "/sports/catalog" ? { sports: catalog.SPORTS.map(s => ({ sport: s.sport, leagues: s.leagues.map(league => ({ league, label: league })) })) } : {}) });
    const p = page(b, { setLocation() {} });
    await p.show("American%20football/NFL");
    for (let i = 0; i < 4; i++) await new Promise(setImmediate);
    assert.match(p.root.innerHTML, /<h2 class="xtitle">NFL<\/h2>/);
    assert.deepEqual([...p.root.innerHTML.matchAll(/data-act="pill" data-league="([^"]+)"/g)].map(m => m[1]), ["NFL"]);
});
