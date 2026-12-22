// Loaded into every node process of a replayed server (scripts/workflow-replay.js, NODE_OPTIONS): nothing leaves this
// machine. A connection to any other host fails and is noted (REPLAY_NET_LOG), and the sport feeds are answered from
// test/fixtures, moved to the hours before now, so both sides read the same games.
'use strict';
const fs = require('node:fs'), net = require('node:net'), path = require('node:path'), dgram = require('node:dgram');

const FIXTURES = process.env.REPLAY_FIXTURES;
const LOCAL = /^(localhost|127(\.\d+){3}|::1|::ffff:127(\.\d+){3}|\[::1\])$/i;
const note = what => { try { fs.appendFileSync(process.env.REPLAY_NET_LOG, `${what}\n`); } catch { /* no log: still refused */ } };

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0]; // net.connect() passes its arguments already normalised
    const host = o && typeof o === 'object' ? (o.path ? null : o.host || 'localhost') : typeof o === 'number' ? (typeof args[1] === 'string' ? args[1] : 'localhost') : null;
    if (host !== null && !LOCAL.test(host)) {
        note(`refused ${host}`);
        process.nextTick(() => this.destroy(Object.assign(new Error('connect ECONNREFUSED (replay: no outside connections)'), { code: 'ECONNREFUSED' })));
        return this;
    }
    return connect.apply(this, args);
};
dgram.Socket.prototype.send = function (...args) { note('refused a datagram'); const cb = args.at(-1); if (typeof cb === 'function') process.nextTick(cb, new Error('replay: no outside connections')); };

// ESPN's path (after /apis/site/v2/sports/ or /apis/v2/sports/) -> the stored answer.
const SPORT = {
    'australian-football/afl/scoreboard': 'espn/league/afl-scoreboard.json', 'australian-football/afl/standings': 'espn/league/afl-standings.json',
    'australian-football/afl/teams': 'espn/teams-afl.json', 'football/nfl/teams': 'espn/teams-nfl.json',
    'football/nfl/scoreboard': 'espn/nfl/scoreboard-week8.json', 'football/nfl/standings': 'espn/nfl/standings.json',
    'soccer/eng.1/scoreboard': 'espn/league/epl-scoreboard.json', 'soccer/eng.1/standings': 'espn/league/epl-standings.json',
    'soccer/aus.1/scoreboard': 'espn/league/aleague-scoreboard.json', 'rugby-league/3/scoreboard': 'espn/league/nrl-scoreboard.json',
    'basketball/nba/scoreboard': 'espn/league/nba-scoreboard.json', 'basketball/nba/standings': 'espn/league/nba-standings.json',
    'baseball/mlb/scoreboard': 'espn/mlb-20260927.json', 'racing/f1/scoreboard': 'espn/f1-scoreboard.json',
    'cricket/24203/scoreboard': 'sport-page-cricket/scoreboard-24203.json', 'cricket/24203/summary': 'sport-page-cricket/summary-1525661.json',
    'cricket/scorepanel': 'sport-page-cricket/scorepanel-20261031.json', 'mma/ufc/scoreboard': 'espn-individual/ufc-2026-10-31.json',
    'golf/pga/scoreboard': 'espn-events/golf-pga-scoreboard-2026-11-01.json', 'tennis/atp/scoreboard': 'espn-individual/tennis-atp-2026-11-01.json'
};
const HOUR = 3600e3;
// The run's own start, the same for both sides: an hour that turns during the run moves no game.
const START = Number(process.env.REPLAY_START) || Date.now();
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z/g;
/** The stored answer with its dates moved by whole hours, so that its first game began about three hours ago: the sport
 * page drops a finished game 12 hours after its start, so a fixed time of day would fail for half the day. */
function moved(text, now = START) {
    const first = (JSON.parse(text).events || []).map(e => Date.parse(e.date)).filter(Number.isFinite).sort((a, b) => a - b)[0];
    if (!first) return text;
    const by = (Math.floor(now / HOUR) - 3 - Math.floor(first / HOUR)) * HOUR;
    return text.replace(ISO, t => { const iso = new Date(Date.parse(t) + by).toISOString(); return /:\d\d:\d\d/.test(t) ? iso.replace('.000Z', 'Z') : iso.replace(/:\d\d\.\d+Z$/, 'Z'); });
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    if (LOCAL.test(u.hostname)) return realFetch(input, init);
    const m = /^site\.(?:web\.)?api\.espn\.com$/.test(u.hostname) && /^\/apis\/(?:site\/)?v2\/sports\/(.+)$/.exec(u.pathname);
    const file = m && Object.hasOwn(SPORT, m[1]) ? path.join(FIXTURES, SPORT[m[1]]) : null;
    note(`${file ? 'answered' : 'refused'} ${u.hostname}${u.pathname}${u.search}`);
    return file ? new Response(moved(fs.readFileSync(file, 'utf8')), { headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
};
module.exports = { moved };
