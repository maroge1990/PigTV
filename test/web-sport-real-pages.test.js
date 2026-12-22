'use strict';
// #377 (round 50, C-AA): the web's Sport skeleton fed the REAL server page builders' output (the ESPN captures the server
// tests use), not hand-made answers: the selected chip's items render, and every item of every chip on the strip is
// reachable (its chip chosen, the page's rows or its "All N ›" list show it). Covers a round league whose season is over
// (AFL), a day league (EPL, `YYYY-MM-DD` keys, and `?period=`), NFL (`weeks[].key`), tennis (qualifying first),
// golf (r1…r4) and UFC (bouts' `part`, `periodEvent`).
process.env.TZ = 'Australia/Melbourne';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { browser } = require('./helpers/sportWeb');
const lp = require('../server/services/sportPageLeague.mts');
const nfl = require('../server/services/sportPageNFL.mts');
const pe = require('../server/services/sportPageEvents.mts');

const read = (...p) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8'));
const ROUTES = [
    [/afl\/scoreboard$/, () => read('espn/league', 'afl-scoreboard.json')], [/afl\/scoreboard\?seasontype=3&week=4&dates=2026$/, () => read('espn/league', 'afl-week4.json')],
    [/afl\/standings$/, () => read('espn/league', 'afl-standings.json')],
    [/eng\.1\/scoreboard$/, () => read('espn/league', 'epl-scoreboard.json')],
    [/eng\.1\/scoreboard\?dates=(20261029|20261030|20261101)&limit=100$/, (m) => read('espn/league', `epl-${m[1]}.json`)],
    [/eng\.1\/standings$/, () => read('espn/league', 'epl-standings.json')],
    [/nfl\/standings/, () => read('espn/nfl', 'standings.json')], [/nfl\/scoreboard\?seasontype=2&week=7&dates=2026$/, () => read('espn/nfl', 'scoreboard-week7.json')],
    [/nfl\/scoreboard$/, () => read('espn/nfl', 'scoreboard-week8.json')],
    [/tennis\/wta\/scoreboard$/, () => read('espn-events', 'tennis-wta-2026-11-01.json')], [/tennis\/atp\/scoreboard$/, () => read('espn-events', 'tennis-atp-2026-11-01.json')],
    [/golf\/pga\/scoreboard$/, () => read('espn-events', 'golf-pga-scoreboard-2026-11-01.json')],
    [/golf\/leaderboard\?league=pga$/, () => read('espn-events', 'golf-pga-leaderboard-2026-11-01.json')],
    [/mma\/ufc\/scoreboard\?dates=20261029-20261108$/, () => read('espn-events', 'ufc-2026-10-29-2026-11-08.json')]
];
const get = async (url) => { for (const [re, a] of ROUTES) { const m = re.exec(url); if (m) return { ok: true, json: a(m) }; } return { ok: false, error: 'HTTP 400' }; };
const NOW = Date.parse('2026-10-31T07:40:00Z'), NFL_NOW = Date.parse('2026-10-30T21:42:00Z'), EV_NOW = Date.parse('2026-11-01T09:30:00Z');
beforeEach(() => { lp.reset(); nfl.reset(); pe.reset(); lp.fetcher.get = get; nfl.fetcher.get = get; pe.fetcher.get = get; });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const ctx = (now, o = {}) => ({ front: null, hide: false, now, labels: {}, phone: false, shape: 'wide', following: [], features: {}, ...o });
const chipsOf = (html) => [...html.matchAll(/data-act="period" data-period="([^"]*)" aria-pressed="(true|false)"/g)].map(m => ({ key: m[1], on: m[2] === 'true' }));
const gameIds = (html) => [...html.matchAll(/data-act="game" data-id="([^"]*)"/g)].map(m => m[1]);

/** A league or NFL answer: the server's selected chip is the web's, its games show; every round's games, its chip chosen, are listed. */
function checkFixtures(V, sport, league, kind, a, now) {
    const draw = (o = {}, list = null) => V.sportSkeleton(sport, league, kind, { answer: a }, ctx(now, o), list);
    const html = draw();
    const chips = chipsOf(html);
    assert.deepEqual(chips.map(c => c.key), a.periods.map(p => String(p.key)), `${league}: the server's strip`);
    const sel = a.periods.find(p => p.selected);
    assert.equal(chips.find(c => c.on).key, String(sel.key), `${league}: the server's selected chip`);
    const entries = a.rounds || a.weeks;
    const selected = entries.find(r => String(r.key) === String(sel.key));
    assert.ok(selected, `${league}: the answer holds the selected period`);
    const shown = gameIds(html);
    for (const g of selected.games.slice(0, 9)) assert.ok(shown.includes(`fx:${league}:${g.id}`) || selected.games.length > 10, `${league}: ${g.id} on the page`);
    assert.ok(shown.length >= Math.min(9, selected.games.length), `${league}: the selected chip's games render`);
    let reached = 0;
    for (const r of entries) {
        const full = draw({ round: String(r.key) }, 'games');
        assert.equal(chipsOf(draw({ round: String(r.key) })).find(c => c.on)?.key, String(r.key), `${league} ${r.key}: its chip chosen`);
        const ids = gameIds(full);
        for (const g of r.games) { assert.ok(ids.includes(`fx:${league}:${g.id}`), `${league} ${r.key}: ${g.id} reachable`); reached++; }
    }
    return reached;
}

test('league pages as the server builds them (AFL season over, EPL by local day, EPL ?period=): every game reachable', async () => {
    const { V } = browser();
    const afl = await lp.page('AFL', NOW, {});
    assert.ok(checkFixtures(V, 'Australian football', 'AFL', 'league', afl, NOW) > 0);
    const html = V.sportSkeleton('Australian football', 'AFL', 'league', { answer: afl }, ctx(NOW));
    assert.match(html, /<p class="xnote" role="status">Season over\. Next season’s dates aren’t out yet\.<\/p>/, 'offSeason with no date: the season is over');
    assert.doesNotMatch(html, /Season not started/);
    for (const opts of [{}, { period: '2026-11-01' }]) {
        const epl = await lp.page('EPL', NOW, opts);
        assert.match(String(epl.periods.find(p => p.selected).key), /^\d{4}-\d{2}-\d{2}$/);
        assert.ok(checkFixtures(V, 'Football', 'EPL', 'league', epl, NOW) > 0, JSON.stringify(opts));
    }
});

test('NFL as the server builds it (weeks keyed "2:8", and ?period= 2:7): the week chosen, every game reachable', async () => {
    const { V } = browser();
    for (const opts of [{}, { period: '2:7' }]) {
        const a = await nfl.page(NFL_NOW, opts);
        assert.ok(checkFixtures(V, 'American football', 'NFL', 'nfl', a, NFL_NOW) > 0, JSON.stringify(opts));
    }
    const b = browser();
    const SP = b.context.window.SportsPage;
    const a = await nfl.page(NFL_NOW, {});
    const side = V.sportSkeleton('American football', 'NFL', 'nfl', { answer: a }, ctx(NFL_NOW));
    assert.match(side, /role="cell">\.857<\/span>/, 'the server\'s pct 0.857 reads .857');
    assert.doesNotMatch(side, /role="cell">0\.\d+<\/span>/);
    assert.equal(SP.periodToAsk('nfl', { answer: a }, { round: '2:8' }), null, 'a week the answer holds is not asked for again');
    assert.equal(SP.periodToAsk('nfl', { answer: a }, { round: '2:6' }), '2:6');
});

test('events as the server builds them: the strip is `periodEvent`\'s, its selected chip\'s items render, every item reachable', async () => {
    const { V } = browser();
    const draw = (league, sport, a, o = {}, list = null) => V.sportSkeleton(sport, league, 'events', { answer: a }, ctx(EV_NOW, o), list);
    // tennis: rounds (qualifying first); a round's matches by their players, in its "All" list
    for (const league of ['WTA Tour', 'ATP Tour']) {
        const a = await pe.page(league, EV_NOW, { names: [] });
        const ev = a.events.find(e => e.id === a.periodEvent);
        assert.ok(ev, `${league}: the strip's event`);
        const html = draw(league, 'Tennis', a);
        assert.match(html, new RegExp(`<h3 class="xh xsh"><b>${esc(ev.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</b>`), `${league}: the strip's event heads the page`);
        assert.deepEqual(chipsOf(html).map(c => c.key), a.periods.map(p => p.key));
        assert.equal(chipsOf(html).find(c => c.on).key, a.periods.find(p => p.selected).key);
        const rounds = [...new Set(ev.matches.map(m => m.round || 'Other'))];
        for (const r of rounds) {
            const list = draw(league, 'Tennis', a, { round: r }, `round:${r}`);
            for (const m of ev.matches.filter(x => (x.round || 'Other') === r)) {
                for (const p of m.players || []) if (p.name) assert.ok(list.includes(esc(p.name)), `${league} ${r}: ${p.name} reachable`);
            }
        }
    }
    // golf: R1…R4, the leaderboard's every player in "All N players"
    const golf = await pe.page('PGA Tour', EV_NOW, { names: [] });
    const g = golf.events.find(e => e.id === golf.periodEvent);
    const gh = draw('PGA Tour', 'Golf', golf);
    assert.deepEqual(chipsOf(gh).map(c => c.key), ['r1', 'r2', 'r3', 'r4']);
    assert.equal(chipsOf(gh).find(c => c.on).key, golf.periods.find(p => p.selected).key);
    assert.equal(chipsOf(draw('PGA Tour', 'Golf', golf, { round: 'r2' })).find(c => c.on).key, 'r2', 'a chip chosen by its key');
    const all = draw('PGA Tour', 'Golf', golf, {}, 'players');
    for (const r of g.leaderboard) assert.ok(all.includes(esc(r.name)), `golf: ${r.name} reachable`);
    for (const r of g.leaderboard.slice(0, 9)) assert.ok(gh.includes(esc(r.name)), `golf: ${r.name} on the page`);
    // UFC: the card's parts from each bout's `part`; every bout on the page
    const ufc = await pe.page('UFC', EV_NOW, { names: [] });
    const night = ufc.events.find(e => e.id === ufc.periodEvent);
    assert.ok(night.bouts.every(b => ['early', 'prelims', 'main'].includes(b.part)));
    const uh = draw('UFC', 'Combat', ufc);
    assert.deepEqual(chipsOf(uh).map(c => c.key), ufc.periods.map(p => p.key));
    assert.equal(chipsOf(uh).find(c => c.on).key, ufc.periods.find(p => p.selected).key);
    for (const b of night.bouts) for (const f of b.fighters || []) assert.ok(uh.includes(esc(f.name)), `UFC: ${f.name} on the page`);
});

test('a hidden event (`events[].hidden`, spoiler reason "unknown"): no draw or leaderboard, the page still drawn', async () => {
    const { V } = browser();
    const a = await pe.page('WTA Tour', EV_NOW, { names: [] });
    for (const e of a.events) { e.hidden = true; for (const m of e.matches || []) { m.sets = null; for (const p of m.players || []) p.winner = null; } }
    a.spoiler = { hidden: true, reason: 'unknown' };
    const html = V.sportSkeleton('Tennis', 'WTA Tour', 'events', { answer: a }, ctx(EV_NOW));
    assert.match(html, /Hidden until you’ve watched/);
    assert.doesNotMatch(html, /class="xcard xdraw"/);
    const golf = await pe.page('PGA Tour', EV_NOW, { names: [] });
    for (const e of golf.events) e.hidden = true;
    assert.doesNotMatch(V.sportSkeleton('Golf', 'PGA Tour', 'events', { answer: golf }, ctx(EV_NOW)), /data-list="players"/);
});

test("rules 32, 42: strip labels are short and never truncate (AFL finals, EPL days); the full round name heads the main column", async () => {
    const { rulesFor } = require("./helpers/sportCss");
    assert.doesNotMatch(rulesFor(".sp .xcl"), /text-overflow|nowrap/, "no ellipsis on a chip label");
    const { V } = browser();
    const labels = (html) => [...html.matchAll(/<span class="xcl">([^<]*)<\/span>/g)].map(m => m[1]);
    const afl = V.sportSkeleton("Australian football", "AFL", "league", { answer: await lp.page("AFL", NOW, {}) }, ctx(NOW));
    assert.deepEqual(labels(afl), ["Wildcard", "Qualifying", "Semi Finals", "Prelims", "Grand Final"]);
    assert.match(afl, /<h3 class="xh"><b>Grand Final<\/b>/);
    const prelim = V.sportSkeleton("Australian football", "AFL", "league", { answer: await lp.page("AFL", NOW, {}) }, ctx(NOW, { round: "3:4" }));
    assert.match(prelim, /<h3 class="xh"><b>Preliminary Finals<\/b>/, "the full name in the heading");
    const epl = V.sportSkeleton("Football", "EPL", "league", { answer: await lp.page("EPL", NOW, {}) }, ctx(NOW));
    assert.deepEqual(labels(epl), ["Sun 25 Oct", "Mon 26 Oct", "Today", "Tomorrow", "Mon 2 Nov"]);
    for (const l of [...labels(afl), ...labels(epl)]) assert.ok(l.length <= 11, l);
    assert.equal(V.chipLabel("Sunday 25 October 2026", "2026-10-25"), "Sun 25 Oct", "a long day label from its key");
    assert.equal(V.chipLabel("Qualifying & Elimination Finals", "3:2"), "Qualifying");
});
