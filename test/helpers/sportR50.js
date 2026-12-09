// Round 50: the one sample dataset of the round 50–52 mocks (rule 20, 36), as the server's answers: the front page (C-R,
// with the round-50 `sections` and `more`) and each sport page (C-T football, C-Q NFL, C-P F1, C-S cricket, C-V tennis,
// golf and UFC). Wed 9 Dec 2026, 12:40 pm in Brisbane. Used by the round-50 tests and by the screenshot script.
const H = 3600000, D = 24 * H;
const NOW = Date.UTC(2026, 11, 9, 2, 40); // Wed 9 Dec 12:40 pm AEST
const at = (days, hour, min = 0) => Date.UTC(2026, 11, 9 + days, hour - 10, min); // local (UTC+10) day offset and time
const ch = (name, start) => [{ sourceId: 1, stableId: `s-${name}`, id: name, name, start, end: start + 2 * H }];

// ---------- the front page (C-R) ----------
function front(extra = {}) {
    const g = (o) => ({ league: 'EPL', sport: 'Football', start: NOW - H, end: null, session: null, status: 'scheduled', freshness: 'fresh', progress: {},
        availability: 'matched', broadcastStatus: 'on-tv', canWatch: true, events: [], channels: ch('Stan Sport', o.start ?? NOW - H), followed: false, ...o });
    const t = (name, logo = null) => ({ name, logo });
    const games = [
        g({ id: 'che-new', title: 'Chelsea v Newcastle', competitors: [t('Chelsea'), t('Newcastle')], status: 'live', scores: ['1', '1'], progress: { period: 2, clock: "62'" } }),
        g({ id: 'ars-bre', title: 'Arsenal v Brentford', competitors: [t('Arsenal'), t('Brentford')], start: at(3, 23, 30), followed: true, followedSides: [0],
            recording: { scheduleId: 7, status: 'scheduled' }, channels: ch('Stan Sport', at(3, 23, 30)) }),
        g({ id: 'syd-vic', league: 'ALM', title: 'Sydney FC v Victory', competitors: [t('Sydney FC'), t('Victory')], start: at(0, 19, 35), channels: ch('Paramount+', at(0, 19, 35)) }),
        g({ id: 'aus-nz', league: 'Cricket', sport: 'Cricket', title: 'Australia v New Zealand', competitors: [t('Australia'), t('New Zealand')], status: 'live', scores: ['312', '98/3'],
            format: 'test', progress: { day: 'Day 3' }, followed: true, followedSides: [0] }),
        g({ id: 'six-thu', league: 'BBL', sport: 'Cricket', title: 'Sixers v Thunder', competitors: [t('Sixers'), t('Thunder')], status: 'live', scores: ['142/4', '180'] }),
        g({ id: 'lal-bos', league: 'NBA', sport: 'Basketball', title: 'Lakers v Celtics', competitors: [t('Lakers'), t('Celtics')], status: 'live', scores: ['98', '94'], progress: { period: 3, clock: '4:12' } }),
        g({ id: 'dem-kov', league: 'Tennis', sport: 'Tennis', title: 'de Minaur v Kovac', competitors: [t('de Minaur'), t('Kovac')], status: 'live', scores: ['1', '0'], followed: true, followedSides: [0] }),
        g({ id: 'ufc-mel', league: 'UFC', sport: 'Combat', title: 'Fight Night Melbourne', competitors: [], status: 'live', session: 'Main card' }),
        g({ id: 'nfl-lar', league: 'NFL', sport: 'American football', title: 'Rams v 49ers', competitors: [t('Rams'), t('49ers')], start: NOW + 5 * D })
    ];
    const sports = [
        { league: 'EPL', sport: 'Football', live: 1, next: null, line: 'live' }, { league: 'ALM', sport: 'Football', live: 0, next: { start: at(0, 19, 35) }, line: 'next' },
        { league: 'UCL', sport: 'Football', live: 0, next: null, line: 'quiet' },
        { league: 'Cricket', sport: 'Cricket', live: 1, next: null, line: 'live' }, { league: 'BBL', sport: 'Cricket', live: 1, next: null, line: 'live' },
        { league: 'NBA', sport: 'Basketball', live: 1, next: null, line: 'live' },
        { league: 'NFL', sport: 'American football', live: 0, next: { start: NOW + 5 * D }, line: 'next' },
        { league: 'Tennis', sport: 'Tennis', live: 1, next: null, line: 'live' },
        { league: 'UFC', sport: 'Combat', live: 1, next: null, line: 'live' },
        { league: 'F1', sport: 'Motorsport', live: 0, next: null, line: 'quiet' },
        { league: 'NRL', sport: 'Rugby league', live: 0, next: null, line: 'quiet' },
        { league: 'Majors', sport: 'Golf', live: 0, next: null, line: 'quiet' }
    ];
    const rails = [{ league: 'EPL', sport: 'Football', gameIds: ['che-new', 'ars-bre'] }, { league: 'ALM', sport: 'Football', gameIds: ['syd-vic'] },
        { league: 'Cricket', sport: 'Cricket', gameIds: ['aus-nz'] }, { league: 'BBL', sport: 'Cricket', gameIds: ['six-thu'] },
        { league: 'NBA', sport: 'Basketball', gameIds: ['lal-bos'] }, { league: 'Tennis', sport: 'Tennis', gameIds: ['dem-kov'] },
        { league: 'UFC', sport: 'Combat', gameIds: ['ufc-mel'] }, { league: 'NFL', sport: 'American football', gameIds: ['nfl-lar'] }];
    return {
        now: NOW, timezone: 'Australia/Brisbane', spoilerFree: false, scores: 'fresh', sports, rails, games,
        follows: [{ league: 'EPL', sport: 'Football', name: 'Arsenal', logo: null, state: 'next', gameId: 'ars-bre', start: at(3, 23, 30) }],
        hero: { reason: 'follow-next', followIndex: 0, gameId: 'ars-bre' },
        sportOrder: ['Football', 'Cricket', 'Basketball', 'American football', 'Tennis', 'Combat', 'Motorsport', 'Rugby league', 'Golf'],
        sections: [{ sport: 'Football', reason: 'live' }, { sport: 'Cricket', reason: 'live' }, { sport: 'Basketball', reason: 'live' }, { sport: 'Tennis', reason: 'live' }],
        more: [{ sport: 'Combat', live: 1 }, { sport: 'American football', live: 0 }, { sport: 'Motorsport', live: 0 }, { sport: 'Rugby league', live: 0 }, { sport: 'Golf', live: 0 }],
        ...extra
    };
}

// ---------- football (C-T): Premier League week 15 ----------
const EPL = ['Liverpool', 'Man City', 'Arsenal', 'Chelsea', "Nott'm Forest", 'Aston Villa', 'Brighton', 'Newcastle', 'Fulham', 'Spurs',
    'Bournemouth', 'Brentford', 'Man United', 'West Ham', 'Crystal Palace', 'Everton', 'Leeds', 'Sunderland', 'Wolves', 'Burnley'];
const PTS = [35, 31, 30, 25, 25, 24, 23, 22, 22, 20, 20, 19, 19, 18, 16, 14, 13, 12, 10, 6];
const GD = ['+21', '+16', '+15', '+9', '+4', '+2', '+3', '+3', '+2', '+6', '+1', '0', '−2', '−8', '−5', '−9', '−11', '−12', '−15', '−20'];
function league(extra = {}) {
    const teams = Object.fromEntries(EPL.map(n => [n, { name: n, abbr: n.slice(0, 3).toUpperCase(), color: '333344', logo: null }]));
    const fx = (id, home, away, start, status, hs, as, detail = null, more = {}) => ({ id, start, status, detail, home: { id: home, score: hs }, away: { id: away, score: as },
        channels: status === 'done' ? [] : ch('Stan Sport', start), card: null, ...more });
    const week = (n, start, status) => ({ key: `2:${n}`, label: `Week ${n}`, current: n === 15,
        games: status === 'done' ? [fx(`w${n}a`, 'Spurs', 'Leeds', start, 'done', 2, 1)] : [fx(`w${n}a`, 'Spurs', 'Leeds', start, 'scheduled', null, null)] });
    const w15 = { key: '2:15', label: 'Week 15', current: true, games: [
        fx('mci-eve', 'Man City', 'Everton', at(-3, 1), 'done', 2, 0), fx('avl-bha', 'Aston Villa', 'Brighton', at(-3, 3), 'done', 1, 2),
        fx('ful-whu', 'Fulham', 'West Ham', at(-2, 7), 'done', 0, 0), fx('che-new', 'Chelsea', 'Newcastle', NOW - H, 'live', 1, 1, "62'"),
        fx('mun-nfo', 'Man United', "Nott'm Forest", at(0, 23, 30), 'scheduled', null, null), fx('bou-cry', 'Bournemouth', 'Crystal Palace', at(1, 6, 30), 'scheduled', null, null),
        fx('wol-lee', 'Wolves', 'Leeds', at(1, 6, 30), 'scheduled', null, null), fx('liv-tot', 'Liverpool', 'Spurs', at(1, 7), 'scheduled', null, null),
        fx('sun-bur', 'Sunderland', 'Burnley', at(1, 7, 15), 'scheduled', null, null),
        fx('ars-bre', 'Arsenal', 'Brentford', at(3, 23, 30), 'scheduled', null, null, null, { rec: 'will' })] };
    return {
        available: true, league: 'EPL', season: { label: '2026/27' }, teams, following: 'Arsenal',
        rounds: [week(13, at(-17, 2), 'done'), week(14, at(-10, 2), 'done'), w15, week(16, at(10, 2), 'sched'), week(17, at(17, 2), 'sched')],
        standings: { groups: [{ name: null, columns: [{ key: 'played', label: 'P' }, { key: 'wins', label: 'W' }, { key: 'diff', label: 'GD' }, { key: 'points', label: 'Pts' }],
            rows: EPL.map((n, i) => ({ id: n, rank: i + 1, values: { played: '14', wins: String(Math.round(PTS[i] / 3)), diff: GD[i], points: String(PTS[i]) } })) }] },
        ...extra
    };
}

// ---------- NFL (C-Q): week 14, 16 games ----------
const NFC = ['PHI', 'DET', 'SEA', 'TB', 'GB', 'LAR', 'SF', 'MIN', 'WAS', 'DAL', 'CHI', 'ATL', 'ARI', 'CAR', 'NO', 'NYG'];
const AFC = ['KC', 'BUF', 'BAL', 'HOU', 'PIT', 'DEN', 'LAC', 'CIN', 'MIA', 'IND', 'JAX', 'NYJ', 'CLE', 'NE', 'LV', 'TEN'];
const NAMES = { PHI: 'Eagles', DET: 'Lions', SEA: 'Seahawks', TB: 'Buccaneers', GB: 'Packers', LAR: 'Rams', SF: '49ers', MIN: 'Vikings', WAS: 'Commanders',
    DAL: 'Cowboys', CHI: 'Bears', ATL: 'Falcons', ARI: 'Cardinals', CAR: 'Panthers', NO: 'Saints', NYG: 'Giants', KC: 'Chiefs', BUF: 'Bills', BAL: 'Ravens',
    HOU: 'Texans', PIT: 'Steelers', DEN: 'Broncos', LAC: 'Chargers', CIN: 'Bengals', MIA: 'Dolphins', IND: 'Colts', JAX: 'Jaguars', NYJ: 'Jets', CLE: 'Browns',
    NE: 'Patriots', LV: 'Raiders', TEN: 'Titans' };
function nfl(extra = {}) {
    const teams = Object.fromEntries(Object.entries(NAMES).map(([a, n]) => [a, { name: n, full: n, color: '223355', logo: null }]));
    const g = (id, away, home, start, status, as, hs, detail = null, more = {}) => ({ id, start, status, detail, away: { abbr: away, score: as }, home: { abbr: home, score: hs },
        channels: status === 'done' ? [] : ch('ESPN', start), ...more });
    const live = (id, a, h, as, hs, d) => g(id, a, h, NOW - H, 'live', as, hs, d);
    const games = [g('dal-det', 'DAL', 'DET', at(-4, 10), 'done', 27, 24), live('cin-cle', 'CIN', 'CLE', 10, 7, 'Q2 4:51'), live('mia-ne', 'MIA', 'NE', 3, 14, 'Q2 2:18'),
        live('nyj-jax', 'NYJ', 'JAX', 7, 3, 'Q2 6:02'), live('sea-atl', 'SEA', 'ATL', 14, 10, 'Q2 1:37'), live('gb-chi', 'GB', 'CHI', 3, 0, 'Q2 8:44'),
        live('kc-buf', 'KC', 'BUF', 17, 13, 'Q2 0:55'), live('phi-was', 'PHI', 'WAS', 7, 7, 'Q2 3:20'), live('min-tb', 'MIN', 'TB', 10, 3, 'Q2 5:12'),
        live('hou-ind', 'HOU', 'IND', 0, 6, 'Q2 7:40'), g('den-lv', 'DEN', 'LV', at(0, 8, 5) + 0, 'scheduled'), g('ari-car', 'ARI', 'CAR', at(0, 8, 5), 'scheduled'),
        g('lar-sf', 'LAR', 'SF', at(0, 8, 25) + D, 'scheduled', null, null, null, { rec: 'will' }), g('bal-pit', 'BAL', 'PIT', at(1, 8, 25), 'scheduled'),
        g('nyg-no', 'NYG', 'NO', at(1, 12, 20), 'scheduled'), g('ten-lac', 'TEN', 'LAC', at(2, 12, 15), 'scheduled')];
    const conf = (name, list) => ({ name, teams: list.map((a, i) => ({ abbr: a, wins: 12 - Math.floor(i / 2), losses: 1 + Math.floor(i / 2), ties: 0, seed: i + 1 })) });
    return {
        available: true, season: { year: 2026 }, teams, following: { NFL: 'SF' },
        weeks: [{ number: 13, label: 'Week 13', current: false, byes: [], games: [g('w13', 'DAL', 'NYG', at(-7, 4), 'done', 20, 10)] },
            { number: 14, label: 'Week 14', current: true, byes: [], games }],
        standings: { divisions: [{ name: 'NFC', conference: 'NFC', teams: conf('NFC', NFC).teams }, { name: 'AFC', conference: 'AFC', teams: conf('AFC', AFC).teams }] },
        ...extra
    };
}

// ---------- F1 (C-P): Bahrain weekend, everything finished ----------
const DRIVERS = [['Lando Norris', 'McLaren', 'FF8000'], ['Charles Leclerc', 'Ferrari', 'E8002D'], ['Oscar Piastri', 'McLaren', 'FF8000'], ['Max Verstappen', 'Red Bull', '3671C6'],
    ['George Russell', 'Mercedes', '27F4D2'], ['Lewis Hamilton', 'Ferrari', 'E8002D'], ['Kimi Antonelli', 'Mercedes', '27F4D2'], ['Fernando Alonso', 'Aston Martin', '229971'],
    ['Alex Albon', 'Williams', '64C4FF'], ['Pierre Gasly', 'Alpine', '0093CC'], ['Carlos Sainz', 'Williams', '64C4FF'], ['Yuki Tsunoda', 'Red Bull', '3671C6']];
function f1(extra = {}) {
    const s = (id, name, day, hour, rec = null) => ({ id, name, start: at(day, hour), end: at(day, hour) + H, status: 'done', channels: ch('Kayo', at(day, hour)), ...(rec ? { rec } : {}) });
    return {
        available: true,
        weekend: { name: 'Bahrain Grand Prix', circuit: 'Sakhir', round: 24, rounds: 24,
            sessions: [s('fp1', 'FP1', -5, 22), s('fp2', 'FP2', -4, 2), s('fp3', 'FP3', -4, 23, 'partial'), s('q', 'Qualifying', -3, 3), s('race', 'Race', -2, 2, 'unwatched')],
            info: { length: '5.412 km', laps: 57, lapRecord: '1:31.447' } },
        results: { kind: 'grid', rows: DRIVERS.map(([d, t, c], i) => ({ pos: i + 1, driver: d, team: t, teamColor: c })) },
        standings: { afterRound: 23, drivers: DRIVERS.map(([d, t, c], i) => ({ pos: i + 1, name: d, teamColor: c, points: 412 - i * 30 })),
            constructors: ['Ferrari', 'McLaren', 'Mercedes', 'Red Bull', 'Aston Martin', 'Williams', 'Alpine', 'RB', 'Haas', 'Audi', 'Cadillac'].map((n, i) => ({ pos: i + 1, name: n, teamColor: 'AAAAAA', points: 624 - i * 60 })) },
        ...extra
    };
}

// ---------- cricket (C-S): 1st Test, day 3 live ----------
function cricket(extra = {}) {
    const team = (name) => ({ name, logo: null });
    return {
        available: true,
        lead: { id: 't1', league: 'Cricket', label: '1st Test', competition: 'Test', venue: 'Perth', status: 'live', day: 'Day 3', teams: [team('Australia'), team('New Zealand')],
            innings: [[{ runs: 312, wickets: 10, order: 1 }], [{ runs: 245, wickets: 10, order: 0 }, { runs: 98, wickets: 3, current: true, order: 2 }]],
            summary: 'NZ lead by 31 · 7 wickets left', crease: [{ name: 'Kane Williamson', runs: 42, balls: 88 }, { name: 'Daryl Mitchell', runs: 18, balls: 31 }],
            days: [{ number: 1, state: 'done', date: at(-2, 11, 20) }, { number: 2, state: 'done', date: at(-1, 11, 20), rec: 'partial' }, { number: 3, state: 'live', date: at(0, 11, 20) },
                { number: 4, state: 'next', date: at(1, 11, 20), rec: 'will' }, { number: 5, state: 'upcoming', date: at(2, 11, 20), rec: 'will' }],
            channels: ch('Fox Cricket', at(0, 11, 20)), nextStart: at(1, 11, 20) },
        others: [
            { id: 'six-thu', league: 'Cricket', competition: 'Big Bash', status: 'live', teams: [team('Sixers'), team('Thunder')], scores: ['142/4', '180'], line: 'Need 39', start: NOW - H },
            { id: 'nsw-vic', league: 'Cricket', competition: 'Shield', status: 'live', teams: [team('NSW'), team('Victoria')], scores: ['287/6', '312'], line: 'Day 2', start: NOW - 2 * H },
            { id: 'sta-str', league: 'Cricket', competition: 'Big Bash', status: 'live', teams: [team('Stars'), team('Strikers')], scores: ['88/2', null], line: '11.3 ov', start: NOW - H },
            { id: 'qld-wa', league: 'Cricket', competition: 'Shield', status: 'scheduled', teams: [team('Queensland'), team('WA')], start: at(0, 14, 30), channels: ch('Kayo', at(0, 14, 30)) },
            { id: 'hea-hur', league: 'Cricket', competition: 'Big Bash', status: 'scheduled', teams: [team('Heat'), team('Hurricanes')], start: at(0, 19, 15), rec: 'will', channels: ch('Fox Cricket', at(0, 19, 15)) },
            { id: 'sa-tas', league: 'Cricket', competition: 'Shield', status: 'scheduled', teams: [team('South Aus'), team('Tasmania')], start: at(0, 14, 30), channels: ch('Kayo', at(0, 14, 30)) }],
        series: { name: 'New Zealand tour', summary: '3 Tests · 3 ODIs', matches: [{ id: 't1', label: '1st Test', venue: 'Perth', current: true, status: 'live' },
            { id: 't2', label: '2nd Test', venue: 'Adelaide', start: at(10, 11), status: 'scheduled' }, { id: 't3', label: '3rd Test', venue: 'MCG', start: at(17, 10, 30), status: 'scheduled' },
            { id: 'o1', label: '1st ODI', venue: 'SCG', start: at(26, 14), status: 'scheduled' }, { id: 'o2', label: '2nd ODI', venue: 'Gabba', start: at(29, 14), status: 'scheduled' },
            { id: 'o3', label: '3rd ODI', venue: 'Adelaide', start: at(32, 14), status: 'scheduled' }] },
        ...extra
    };
}

// ---------- events (C-V): tennis, golf, UFC ----------
function tennis(extra = {}) {
    const p = (name, winner = null) => ({ name, winner });
    const m = (id, round, start, status, players, sets = null, court = 'Pat Rafter', more = {}) => ({ id, round, start, status, players, sets, court, ...more });
    const r1 = Array.from({ length: 4 }, (_, i) => m(`r1${i}`, 'Round 1', at(-3, 10 + i), 'finished', [p(`Player ${i}A`, true), p(`Player ${i}B`, false)], [[6, 3], [4, 6]]));
    const r2 = [['Okafor', 'Petrov'], ['Silva', 'Novak'], ['Ricci', 'Weber'], ['Leclair', 'Ferro'], ['Rossi', 'Kim'], ['Ito', 'Moreau'], ['Baptiste', 'Hale'], ['Tanaka', 'Lind']]
        .map(([a, b], i) => m(`r2${i}`, 'Round 2', at(-1, 10 + i), 'finished', [p(a, true), p(b, false)], [[6, 3], [6, 4]], i % 2 ? 'Court 1' : 'Pat Rafter'));
    const qf = [m('q1', 'Quarterfinals', NOW - H, 'live', [p('de Minaur'), p('Kovac')], [[6, 4], [3, 5]], 'Pat Rafter', { detail: '2nd set' }),
        m('q2', 'Quarterfinals', NOW - H, 'live', [p('Halvorsen'), p('Ortega')], [[7, 6], [1, 1]], 'Court 1', { detail: '2nd set' }),
        m('q3', 'Quarterfinals', at(0, 19), 'scheduled', [p('Baptiste'), p('Lindqvist')], null, 'Pat Rafter', { rec: 'will' }),
        m('q4', 'Quarterfinals', at(0, 20, 30), 'scheduled', [p('Moreau'), p('Tanaka')], null, 'Court 2')];
    const sf = [m('s1', 'Semifinals', at(2, 19), 'scheduled', [p(null), p(null)], null, 'Pat Rafter', { rec: 'will' }), m('s2', 'Semifinals', at(2, 20, 30), 'scheduled', [p(null), p(null)])];
    const fin = [m('f1', 'Final', at(4, 17), 'scheduled', [p(null), p(null)], null, 'Pat Rafter', { rec: 'will' })];
    return { available: true, kind: 'tennis', events: [{ id: 'bri', name: 'Brisbane International', status: 'live', start: at(-3, 10), venue: { name: 'Pat Rafter Arena' }, surface: 'hard',
        followed: ['de Minaur'], matches: [...r1, ...r2, ...qf, ...sf, ...fin] }], ...extra };
}
function golf(extra = {}) {
    const names = ['Harrison Cole', 'Jin-ho Park', 'Mateo Rios', 'Liam Whitford', 'Callum Reid', 'Erik Sandvik', 'Tomás Varga', 'Ravi Menon', 'Noah Bennett'];
    const lb = Array.from({ length: 78 }, (_, i) => ({ pos: i < 9 ? String(i + 1) : String(i + 1), name: names[i] || `Player ${i + 1}`, toPar: `−${Math.max(0, 15 - i)}`, rounds: [68, 67, 69, 69] }));
    return { available: true, kind: 'golf', events: [
        { id: 'apga', name: 'Australian PGA Championship', status: 'finished', round: 4, start: at(-6, 7), end: at(-3, 16), venue: { name: 'Royal Queensland' }, followed: ['Liam Whitford'], leaderboard: lb, fieldCount: 78 },
        { id: 'dunhill', name: 'Alfred Dunhill Championship', tour: 'DP World', status: 'scheduled', start: at(1, 19) },
        { id: 'hero', name: 'Hero World Challenge', tour: 'PGA Tour', status: 'scheduled', start: at(2, 1) }], ...extra };
}
function fight(extra = {}) {
    const f = (name, winner = null) => ({ name, winner });
    const b = (id, card, wc, a, z, status, result = null, more = {}) => ({ id, card, weightClass: wc, fighters: [a, z], status, result, start: NOW - 3 * H, ...more });
    return { available: true, kind: 'fight', events: [{ id: 'fnm', name: 'Fight Night · Melbourne', status: 'live', start: at(0, 9), venue: { name: 'Rod Laver Arena' }, followed: [], bouts: [
        b('e1', 'early-prelims', 'Bantamweight', f('Ray Doyle', true), f('Ken Mori', false), 'finished', { round: 3, clock: '5:00' }),
        b('e2', 'early-prelims', 'Lightweight', f('Ali Karimi', false), f('Sam Webb', true), 'finished', { round: 2, clock: '3:58' }),
        b('p1', 'prelims', 'Bantamweight', f('Theo Marsh', false), f('Ricky Sato', true), 'finished', { round: 3, clock: '5:00' }),
        b('p2', 'prelims', 'Flyweight', f('Jun Ito'), f('Pedro Alves'), 'finished', null, { rec: 'unwatched' }),
        b('m1', 'main', 'Welterweight', f('Joel Brandt', true), f('Tariq Hassan', false), 'finished', { round: 3, clock: '4:12' }),
        b('m2', 'main', 'Featherweight', f('Kai Moana', false), f('Luis Ferraz', true), 'finished', { round: 1, clock: '2:51' }),
        b('m3', 'main', 'Middleweight', f('Daniel Okeke'), f('Marco Vidal'), 'live', null, { detail: 'Round 2', rounds: 5 })] }], ...extra };
}

const FEATURES = { sportPages: true, sportPageNfl: true, sportPageCricket: true, sportPageLeagues: ['EPL', 'ALM', 'UCL'], sportPageEvents: true };

module.exports = { NOW, at, front, league, nfl, f1, cricket, tennis, golf, fight, FEATURES };
