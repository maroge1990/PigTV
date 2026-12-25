const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// 0150 (contract C-I): every recognised sport programme has a kind - event, replay (of an
// identifiable game), show, placeholder - and listings of one game under different titles at
// overlapping times merge by meaning (teams, or session and grand prix). League aliases: F1 =
// Formula 1 = Formula One; AFL and AFLW stay apart. The fixture is the titles from Mark's
// preview export (25 Sept). The old code has no sportsClassify module and no kinds: it listed
// "NBA 06 :" and the NFL Replay channels as events and kept the four Practice 3 titles apart.
const load = (p) => require(path.join(__dirname, '../server', p));
const classify = load('services/sportsClassify.mts');
const sportsEvents = load('services/sportsEvents.mts');
const { loadExport } = require('./helpers/sportsExport');

const START = Date.parse('2026-09-26T14:30:00+10:00');
const kindOf = (title, extra = {}) => classify.classifyKind({ title, channelName: 'ESPN', start: START, ...extra }).kind;

function exportItems() {
    const x = loadExport();
    return sportsEvents.eventsFromProgrammes(x.channels, x.programmes, x.follow);
}
const aliasOf = (items, title) => items.filter(e => e.aliases.includes(title));

test('placeholders: empty PPV slots, a bare colon, stale dates, nothing but league and channel', () => {
    for (const title of [
        '- NO EVENT STREAMING - | 8K EXCLUSIVE | US: NBA PASS PPV 7',
        'NBA 06 :',
        'NBA 02: Knicks (NYK) x Timberwolves (MIN) start:2025-01-18 00:20:00 stop:2025-01-18 04:20:00',
        'NBA Summer League Lakers vs. Bulls jul 16 :NBA 03',
        'NFL Replay 1', 'NFL Replay 14', 'NFL Redzone Replay 24/7', 'NFL Replay Channel Guide',
        'Off Air', 'NRL: Coming Up', 'Stay Tuned', 'Event Ends', 'NBA 06'
    ]) assert.equal(kindOf(title), 'placeholder', title);
    assert.equal(kindOf('NBA PASS PPV 7', { channelName: 'US: NBA PASS PPV 7' }), 'placeholder', 'only the channel name');
    assert.equal(kindOf('NFL Live: Chiefs v Bills Sep 26'), 'event', 'a date within a day of the airing is fine');
    assert.equal(kindOf('NFL Live: Chiefs v Bills Sep 27'), 'event', 'time zones: a day either way');
    assert.equal(kindOf('NFL: Chiefs v Bills Sep 29'), 'placeholder');
});

test('loop detection: the same title in 3+ back-to-back identical blocks on a channel', () => {
    const H = 3600000;
    const row = (ch, title, i, len = 2 * H) => ({ channel_id: ch, title, start_time: START + i * 2 * H, end_time: START + i * 2 * H + len });
    const rows = [
        row('a', 'NBA 01: Lakers v Celtics', 0), row('a', 'NBA 01: Lakers v Celtics', 1), row('a', 'NBA 01: Lakers v Celtics', 2),
        row('b', 'NBA: Lakers v Celtics', 0), row('b', 'NBA: Lakers v Celtics', 1),
        row('c', 'NBA: Lakers v Celtics', 0), row('c', 'NBA: Lakers v Celtics', 1, H), row('c', 'NBA: Lakers v Celtics', 2)
    ];
    const looped = classify.loopedProgrammes(rows);
    assert.deepEqual(rows.map(r => looped.has(r)), [true, true, true, false, false, false, false, false],
        'three identical blocks loop; two do not; different lengths do not');
    assert.equal(kindOf('NBA 01: Lakers v Celtics', { loop: true }), 'placeholder');
});

test('replays of an identifiable game are replays; replay channels with no game are placeholders; highlights are shows', () => {
    for (const title of ['NFL Game Re-Airs - 2026: Packers vs. Jets - Week 2', 'AFL: Grand Final 2025',
        'NBA Playback - 2026 NBA All-Star Game', 'NFL Mini: Packers vs. Jets', 'Classic: Chiefs v Bills'
    ]) assert.equal(kindOf(title), 'replay', title);
    for (const title of ['NFL Throwback - Super Bowl XX', 'NFL Replay 3']) assert.equal(kindOf(title), 'placeholder', title);
    for (const title of ["Women's AFL - AFLW: Carlton v Richmond Hls", 'BBL Melbourne.R v Hobart.H Hlts', 'Spanish F1 GP Bitesize Highlights', 'F1 Academy Highlights',
        'SC - NBA Plays of the Year']) assert.equal(kindOf(title), 'show', title);
    assert.equal(kindOf('AFL Grand Final 2025', { start: Date.parse('2026-02-01T10:00:00Z') }), 'event',
        'January to March still belongs to last year\'s season');
});

test('shows, magazines and pre/post shows are shows', () => {
    for (const title of ['NFL Blitz', 'NFL Films Presents', 'NFL GameDay Final', 'NFL GameDay - Week 2', 'NFL Daily', 'NFL Pro',
        'The NFL Report', 'NFL Live', 'NFL Fantasy Live', 'NFL Total Access', 'NFL Network', 'Best of the NFL 25/26',
        'The Makeshift Project : Can NFL Players Tackle Anything?', 'AFL Tonight', 'AFL 360', 'AFL Bounce',
        'AFL Grand Final Pre-Game', 'NBA Today', 'NBA Action', 'NBA Documentaries', 'NBA Draft', 'The F1 Show: Azerbaijan',
        'F1 Explained...', "Ted's Qualifying Notebook", 'Formula 1 Qualifying Pre Show', 'Formula 1 Qualifying Post Show',
        'Formula 1 Pre Qualifying'
    ]) assert.equal(kindOf(title), 'show', title);
    assert.equal(kindOf('AFL Premiership Football'), 'event', 'a broadcast title (merged, or a show when alone: see below)');
    assert.equal(kindOf('NFL RedZone'), 'show', 'matched only a keyword, no game named');
    assert.equal(kindOf('Golf: The Open', { rule: 'category' }), 'event', 'an EPG sport category is enough');
});

test('events: match-ups (v, vs, vs., at, @, x) and sessions', () => {
    for (const title of ['NFL Football - Atlanta Falcons at Green Bay Packers', 'NFL - Week 2: Dolphins @ 49ers',
        'NFL Football - Prime Vision Alt Cast: Atlanta Falcons at Green Bay Packers', 'Live AFLW: Carlton v Richmond',
        'AFL - AFL Sydney Swans v Fremantle PF2', 'AFL - AFL Hawthorn v Brisbane Lions PF1', 'AFL Grand Final 2026',
        'Formula 1 : Azerbaijan Practice 3', 'Live Azerbaijan F1 GP: Qualifying', 'NBA: Knicks x Timberwolves'
    ]) assert.equal(kindOf(title), 'event', title);
    const p = classify.parseTitle('AFL - AFL Sydney Swans v Fremantle PF2');
    assert.deepEqual(p.teams.map(t => t.name), ['Sydney Swans', 'Fremantle']);
    assert.equal(p.session.label, 'Preliminary Final 2');
    const f1 = classify.parseTitle('Formula 1 Practice 2026: FORMULA 1 QATAR AIRWAYS AZERBAIJAN GRAND PRIX 2026 Practice 3');
    assert.equal(f1.session.id, 'practice 3');
    assert.ok(f1.location.includes('azerbaijan'));
});

test('team names match by meaning: short names, nicknames, abbreviations, either order', () => {
    const team = (title) => classify.parseTitle(`X: ${title} v Somebody`).teams[0];
    const same = (a, b) => classify.teamMatch(team(a), team(b));
    assert.ok(same('Carlton Blues', 'Carlton'));
    assert.ok(same('Brisbane Lions', 'Brisbane'));
    assert.ok(same('N Melbourne', 'North Melbourne Kangaroos'));
    assert.ok(same('FRE', 'Fremantle'));
    assert.ok(same('BRL', 'Brisbane Lions'));
    assert.ok(!same('Carlton', 'Richmond'));
    assert.ok(!same('FRE', 'Brisbane Lions'));
    const pair = (t) => classify.parseTitle(t).teams;
    assert.ok(classify.pairMatch(pair('Fremantle vs. Brisbane Lions'), pair('Grand Final: BRL x FRE')), 'order ignored');
});

test('league aliases: F1 = Formula 1 = Formula One = FIA F1; AFL and AFLW stay apart', () => {
    assert.deepEqual(['F1', 'Formula 1', 'formula one', 'FIA F1', 'AFLW', "Women's AFL", 'AFL', 'NFL', 'Chiefs'].map(classify.canonicalLeague),
        ['F1', 'F1', 'F1', 'F1', 'AFLW', 'AFLW', 'AFL', 'NFL', null]);
    assert.equal(classify.detectLeague('FIA Formula One World Championship - FIA F1: Azerbaijan GP Practice 3'), 'F1');
    assert.equal(classify.detectLeague('Formula 1 : Azerbaijan Practice 3'), 'F1');
    // 0185: plain "Premier League" is the English one; other countries' and sports' are not.
    assert.equal(classify.detectLeague('Premier League: Arsenal v Leeds United'), 'EPL');
    assert.equal(classify.detectLeague('Live: English Premier League - Chelsea v Spurs'), 'EPL');
    assert.equal(classify.detectLeague('Indian Premier League: Mumbai v Chennai'), 'IPL');
    assert.equal(classify.detectLeague('Sky Sports Premier League: Brentford v Aston Villa'), 'EPL');
    assert.equal(classify.detectLeague('Soccer - Premier League - Bournemouth v Chelsea'), 'EPL');
    // 0186: any other country's is not (Mark: "Canadian Premier League Soccer - Cavalry FC at Atlético Ottawa" came up as EPL)
    for (const other of ['Canadian Premier League Soccer - Cavalry FC at Atlético Ottawa', 'Jamaica Premier League: Arnett Gardens v Cavalier',
        'Liga Premier League de Fútbol', 'Scottish Premier League: Celtic v Rangers', 'Premier League Darts', "Women's Premier League: UP v Delhi", 'Lanka Premier League']) {
        assert.equal(classify.detectLeague(other), null, other);
    }
    assert.deepEqual(['Premier League', 'EPL', 'La Liga', 'Bundesliga', 'NBL', 'Super Rugby'].map(classify.canonicalLeague),
        ['EPL', 'EPL', 'La Liga', 'Bundesliga', 'NBL', 'Super Rugby']);
    assert.equal(classify.detectLeague("AFL Women's Premiership Football - Carlton Blues vs. Richmond Tigers"), 'AFLW');
    assert.equal(classify.detectLeague("Women's AFL - AFLW: Carlton v Richmond"), 'AFLW');
    assert.equal(classify.detectLeague('AFL - AFL Grand Final: FRE v BRL'), 'AFL');

    const follow = sportsEvents.compileFollow(['Formula 1']);
    assert.deepEqual(sportsEvents.classify({ title: 'F1: Monaco Grand Prix' }, follow), { rule: 'keyword', match: 'Formula 1', league: 'F1' });
    const afl = sportsEvents.compileFollow(['AFL']);
    assert.equal(sportsEvents.classify({ title: 'Live AFLW: Carlton v Richmond' }, afl), null, 'following AFL is not following AFLW');
    assert.equal(sportsEvents.classify({ title: 'AFL: Carlton v Richmond' }, afl).league, 'AFL');
});

// 0161: cricket had no league of its own besides BBL - "Australia v India - 1st Test" named no
// league at all (detectLeague === null), so nothing could later tell it apart from any other
// unrecognised match-up, and Mark's followed "Cricket" keyword had no canonical league to stand
// for. The old code has no 'IPL' or 'Cricket' entry in LEAGUES.
test('cricket: IPL and BBL are their own leagues; international Tests/ODIs/T20Is fall to a Cricket catch-all', () => {
    assert.deepEqual(['IPL', 'Indian Premier League', 'BBL', 'Big Bash', 'Cricket', 'The Ashes', 'Test Cricket', 'T20I']
        .map(classify.canonicalLeague), ['IPL', 'IPL', 'BBL', 'BBL', 'Cricket', 'Cricket', 'Cricket', 'Cricket']);
    assert.equal(classify.detectLeague('IPL: Mumbai Indians v Chennai Super Kings'), 'IPL');
    assert.equal(classify.detectLeague('BBL: Sydney Sixers v Melbourne Stars'), 'BBL');
    assert.equal(classify.detectLeague('The Ashes: Australia v England'), 'Cricket');
    assert.equal(classify.detectLeague('Big Bash League'), 'BBL', 'more specific than the generic Cricket catch-all');
    // a bare "test" is never a league word on its own - far too common outside cricket
    assert.equal(classify.detectLeague('Screen Test'), null);
    assert.equal(classify.detectLeague('Field Test'), null);

    // "Australia v India - 1st Test" needs no keyword at all: it is already a plain match-up
    // (parseMatchup), so it gets a league only from the EPG category ("Cricket") - exactly how a
    // sport channel's Rugby or Football title already worked before this build.
    assert.deepEqual(classify.parseTitle('Australia v India - 1st Test').teams.map(t => t.name), ['Australia', 'India']);
    const follow = sportsEvents.compileFollow(['Cricket']);
    const verdict = sportsEvents.classify({ title: 'Australia v India - 1st Test', categories: ['Cricket'] }, follow);
    assert.deepEqual(verdict, { rule: 'keyword', match: 'Cricket', league: 'Cricket' });
});

// TNT Sports 1, the UK's live broadcaster of England's 2026/27 ODIs in Australia, titles them "Live 3rd ODI: Australia v
// England" and "Australia v England - 3rd ODI": no league word, no cricket channel name, so the live 3rd ODI (18 Nov
// 2026) never reached Sport. An ODI is only ever cricket; a bare Test is not (rugby plays them).
test('cricket: an ODI match-up anywhere in the title is cricket (TNT Sports titles)', () => {
    for (const title of ['Live 3rd ODI: Australia v England', 'Australia v England - 3rd ODI', 'England v Australia: ODIs']) {
        assert.equal(classify.detectLeague(title), 'Cricket', title);
    }
    assert.equal(classify.detectLeague("Australia v England - Women's 2nd ODI"), "Women's Cricket");
    assert.equal(classify.detectLeague('Live 3rd ODI'), null, 'no match-up, no game');
    assert.equal(classify.detectLeague('Australia v England - 3rd Test'), null, 'a Test could be rugby');
    const follow = sportsEvents.compileFollow(['Cricket']);
    assert.deepEqual(sportsEvents.classify({ title: 'Live 3rd ODI: Australia v England', channelName: 'TNT Sports 1' }, follow),
        { rule: 'keyword', match: 'Cricket', league: 'Cricket' });
});

test("Mark's export: the noise is classified, not listed as events", () => {
    const items = exportItems();
    const kinds = (title) => [...new Set(aliasOf(items, title).map(e => e.kind))];
    for (const t of ['- NO EVENT STREAMING - | 8K EXCLUSIVE | US: NBA PASS PPV 7', 'NBA 06 :', 'NFL Replay 1', 'NFL Replay 14',
        'NFL Redzone Replay 24/7', 'NFL Replay Channel Guide']) assert.deepEqual(kinds(t), ['placeholder'], t);
    for (const t of ['NFL Blitz', 'AFL Tonight', 'NBA Today', 'The F1 Show: Azerbaijan', 'Formula 1 Qualifying Pre Show',
        "Women's AFL - AFLW: Carlton v Richmond Hls"]) assert.deepEqual(kinds(t), ['show'], t);
    for (const t of ['NFL Game Re-Airs - 2026: Packers vs. Jets - Week 2', 'AFL: Grand Final 2025', 'NBA Playback - 2026 NBA All-Star Game'])
        assert.deepEqual(kinds(t), ['replay'], t);
    const ppv = aliasOf(items, '- NO EVENT STREAMING - | 8K EXCLUSIVE | US: NBA PASS PPV 7');
    assert.ok(ppv.every(e => e.channels.length === 20), 'the 20 empty PPV channels, per block');
});

test("Mark's export: after merging, one event per game", () => {
    const items = exportItems();
    const events = items.filter(e => e.kind === 'event');
    const byTitle = Object.fromEntries(events.map(e => [e.title, e]));
    assert.deepEqual(events.map(e => e.title).sort(), [
        'Atlanta Falcons v Green Bay Packers',
        'Azerbaijan GP · Practice 2',
        'Azerbaijan GP · Practice 3',
        'Azerbaijan GP · Qualifying',
        'Carlton Blues v Richmond Tigers',
        'Dolphins v 49ers',
        'Fremantle v Brisbane Lions · Grand Final',
        'Melbourne Demons v North Melbourne Kangaroos',
        'Western Bulldogs v Port Adelaide Power'
    ]);
    const nfl = byTitle['Atlanta Falcons v Green Bay Packers'];
    assert.equal(nfl.channels.length, 4, 'three channels and the overlapping Prime Vision alt cast');
    assert.ok(nfl.aliases.includes('NFL Football - Prime Vision Alt Cast: Atlanta Falcons at Green Bay Packers'));
    assert.equal(nfl.league, 'NFL');

    const aflw = byTitle['Carlton Blues v Richmond Tigers'];
    assert.equal(aflw.league, 'AFLW');
    assert.deepEqual([...aflw.aliases].sort(), ["AFL Women's Premiership Football - Carlton Blues vs. Richmond Tigers",
        'Live AFLW: Carlton v Richmond', "Women's AFL - AFLW: Carlton v Richmond"]);

    const gf = byTitle['Fremantle v Brisbane Lions · Grand Final'];
    assert.equal(gf.league, 'AFL', 'AFLW at the same time stays apart');
    assert.equal(gf.channels.length, 4, 'not the one that says only "AFL Premiership Football" (#482)');
    assert.deepEqual([...gf.aliases].sort(), ['AFL - AFL Grand Final: FRE v BRL', 'AFL : AFL Grand Final', 'AFL Grand Final 2026',
        'AFL Premiership Football', 'AFL Premiership Football - Fremantle vs. Brisbane Lions']);
    assert.equal(gf.start, Date.parse('2026-09-26T14:25:00+10:00'), 'the broadcast title adds a channel, not its longer coverage');

    const p3 = byTitle['Azerbaijan GP · Practice 3'];
    assert.equal(p3.channels.length, 4);
    assert.equal(p3.league, 'F1', 'F1 and Formula 1 are one league');
    assert.ok(p3.aliases.includes('Formula 1 Practice 2026: FORMULA 1 QATAR AIRWAYS AZERBAIJAN GRAND PRIX 2026 Practice 3'));
    assert.equal(byTitle['Azerbaijan GP · Qualifying'].channels.length, 3);
    assert.ok(items.filter(e => /\bF1\b|Formula/.test(e.aliases.join())).every(e => e.league === 'F1'), 'every F1 and Formula 1 item');
    assert.ok(items.filter(e => e.aliases.some(a => /AFLW|Women's AFL|AFL Women's/.test(a))).every(e => e.league === 'AFLW'));

    const replays = items.filter(e => e.kind === 'replay').map(e => e.title).sort();
    assert.deepEqual(replays, ['AFL Grand Final 2025', 'Hawthorn v Brisbane Lions · Preliminary Final 1', 'NBA All-Star Game 2026',
        'Packers v Jets', 'Packers v Jets', 'Sydney Swans v Fremantle · Preliminary Final 2'],
    '0152: last week\'s preliminary finals at 6:30 and 9:30 am on Grand Final day are re-airs (outside AFL hours)');
});

test('the Prime Vision alt cast stays its own item when it does not overlap the game (0152: a replay of it)', () => {
    const x = loadExport();
    const alt = x.programmes.find(p => p.title.includes('Prime Vision'));
    alt.start_time += 6 * 3600000;
    alt.end_time += 6 * 3600000;
    const items = sportsEvents.eventsFromProgrammes(x.channels, x.programmes, x.follow);
    const games = items.filter(e => e.title === 'Atlanta Falcons v Green Bay Packers');
    assert.deepEqual(games.map(e => [e.kind, e.channels.length]), [['event', 3], ['replay', 1]]);
    assert.equal(games[1].kindRule, 'replay: aired first 6 h 5 min earlier (NFL Game Pass 1 UHD)', 'measured from the earliest airing');
});

// 0293: real Fox Cricket titles, captured before changing the recognition rule.
test('Fox Cricket format titles and channel match-ups are cricket without a cricket keyword', () => {
    // #195 (D-41): a women's international ("W T20 ...") is Women's Cricket, the women's International group.
    const follow = sportsEvents.compileFollow(['Cricket', "Women's Cricket"]);
    const evidence = require('./fixtures/sports-export.json').foxCricket501;
    for (const row of evidence.programmes) {
        const league = /^\s*W\s/.test(row.title) ? "Women's Cricket" : 'Cricket';
        const result = sportsEvents.classify({ title: row.title, channelName: evidence.channel }, follow);
        assert.equal(result?.league, league, row.title);
        assert.equal(sportsEvents.classify({ title: row.title, channelName: 'General' }, follow)?.league, league, 'the format works on a non-cricket channel');
    }
    assert.equal(sportsEvents.classify({ title: 'W T20 Mini : Australia v New Zealand G3', channelName: 'General' }, sportsEvents.compileFollow(['Cricket'])), null,
        'not when only the men\'s internationals are followed');
    assert.equal(sportsEvents.classify({ title: 'South Africa v Australia', channelName: 'Willow Cricket' }, follow)?.league, 'Cricket');
    for (const title of ['screen test v Australia', 'Test : Coverage tonight', 'Test :', 'Test: the camera']) {
        assert.equal(sportsEvents.classify({ title, channelName: 'General' }, follow), null, title);
    }
    assert.equal(sportsEvents.classify({ title: 'South Africa v Australia', channelName: 'General' }, follow), null);
    for (const [title, expected] of [
        ['Test : South Africa v Australia 3rd Test Day 1 Session 3', ['South Africa', 'Australia']],
        ['Test Mini : RSA v AUS Third Test Day 1', ['RSA', 'AUS']],
        ['ODI : South Africa v Australia G3', ['South Africa', 'Australia']]
    ]) assert.deepEqual(classify.parseTitle(title).teams?.map(t => t.name), expected);
});

test('#592: another sport on a channel named for cricket is not cricket', () => {
    const read = (title, categories = []) => sportsEvents.classify({ title, categories, channelName: 'Astro Cricket' }, sportsEvents.compileFollow(['Cricket']))?.league;
    assert.equal(read('(L) EASL: HK Eastern vs Ryukyu Golden Kings'), undefined);
    assert.notEqual(read('Broncos vs Alvark Tokyo', ['Basketball']), 'Cricket');
    assert.equal(read('South Africa v Australia'), 'Cricket');
});

test('cricket channel recognition is scoped to the channel when a guide id is shared', () => {
    const title = 'South Africa v Australia';
    const channels = [
        { key: '1:a', tvgId: 'same', name: 'General', sportChannel: false },
        { key: '1:b', tvgId: 'same', name: 'Fox Cricket 501', sportChannel: false }
    ];
    const rows = [{ channel_id: 'same', title, start_time: START, end_time: START + 3600000, flags: 8 }];
    const events = sportsEvents.eventsFromProgrammes(channels, rows, ['Cricket']);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].channels.map(c => c.name), ['Fox Cricket 501']);
});

// 0294: the same game was listed on FOX Deportes alone because its other titles omit MLB.
test('World Series evidence joins every game broadcast and leaves unrelated shows out', () => {
    const fx = require('./fixtures/sports-export.json').worldSeries2026;
    const rosters = new Map([['MLB', fx.roster]]);
    const follow = sportsEvents.compileFollow(['MLB'], rosters);
    const start = Date.parse(fx.start), end = Date.parse(fx.end);
    const channels = fx.programmes.map((p, i) => ({ key: `8:${i}`, order: i, tvgId: `ch${i}`, name: p.channel, sportChannel: false }));
    const rows = fx.programmes.map((p, i) => ({ channel_id: `ch${i}`, title: p.title,
        start_time: p.start ? Date.parse(p.start) : start, end_time: p.end ? Date.parse(p.end) : end, flags: p.flags }));
    const events = sportsEvents.eventsFromProgrammes(channels, rows, follow);
    const games = events.filter(e => e.kind === 'event');
    assert.equal(games.length, 1, 'one game with all channels, no second live recap');
    for (const p of fx.programmes) {
        assert.equal(games[0].aliases.includes(p.title), p.joins, p.title);
        const item = events.find(e => e.aliases.includes(p.title));
        assert.equal(item?.kind ?? null, p.kind, p.title);
    }
    // #482 (Mark, 22 Dec 2026: both teams must be named to count as a way to watch): "MLB" alone is the game's, not a way to watch it
    const general = ['TNT Sports 1', 'ESPN Australia', 'Sportsnet West', 'ESPN4 NL'];
    assert.deepEqual(games[0].channels.map(c => c.name).sort(), fx.programmes.filter(p => p.joins && !general.includes(p.channel)).map(p => p.channel).sort());
    assert.equal(games[0].general.length, general.length);
    assert.equal(sportsEvents.classify({ title: 'Arsenal v Tampa' }, follow), null, 'both teams must match');
    assert.equal(sportsEvents.classify({ title: 'Brewers v Brewers' }, follow), null, 'two distinct teams');
    assert.equal(sportsEvents.classify({ title: 'Brewers v Rays' }, sportsEvents.compileFollow(['NFL'], rosters)), null, 'the league must be followed');
    const empty = sportsEvents.compileFollow(['MLB']);
    assert.equal(sportsEvents.classify({ title: 'Milwaukee Brewers @ Tampa Bay Rays' }, empty), null, 'no roster preserves the old recognition');
    const without = sportsEvents.eventsFromProgrammes(channels, rows, empty).filter(e => e.kind === 'event');
    assert.equal(without.length, 1);
    assert.ok(!without[0].channels.some(c => c.name === 'FOX Tampa'));
    assert.equal(sportsEvents.classify({ title: 'World Series poker' }, follow), null, 'no broad World Series alias');
});

test('roster recognition uses stored aliases for every followed league', () => {
    const roster = [{ displayName: 'Los Angeles Lakers', abbreviation: 'LAL' }, { displayName: 'Boston Celtics', abbreviation: 'BOS' }];
    const follow = sportsEvents.compileFollow(['NBA'], new Map([['NBA', roster]]));
    assert.deepEqual(sportsEvents.classify({ title: 'LAL @ BOS' }, follow), { rule: 'keyword', match: 'NBA', league: 'NBA' });
});

test('roster inference requires team identity beyond a city and is independent of followed-league order', () => {
    const team = (displayName, name, location, abbreviation) => ({ displayName, shortDisplayName: displayName, name, location, abbreviation });
    const rosters = new Map([
        ['AFL', [team('Sydney Swans', 'Swans', 'Sydney', 'SYD'), team('Melbourne', 'Melbourne', 'Melbourne', 'MEL'),
            team('Brisbane Lions', 'Lions', 'Brisbane', 'BL'), team('Adelaide Crows', 'Crows', 'Adelaide', 'ADEL')]],
        ['MLB', [team('Los Angeles Dodgers', 'Dodgers', 'Los Angeles', 'LAD'), team('Boston Red Sox', 'Red Sox', 'Boston', 'BOS'),
            team('New York Yankees', 'Yankees', 'New York', 'NYY'), team('New York Mets', 'Mets', 'New York', 'NYM')]],
        ['NBA', [team('Los Angeles Lakers', 'Lakers', 'Los Angeles', 'LAL'), team('Boston Celtics', 'Celtics', 'Boston', 'BOS')]]
    ]);
    for (const order of [['AFL', 'MLB', 'NBA'], ['NBA', 'MLB', 'AFL']]) {
        const follow = sportsEvents.compileFollow(order, rosters);
        for (const title of ['Sydney FC v Melbourne Victory', 'Brisbane Broncos v Melbourne Storm', 'Sydney Kings v Melbourne United',
            'Adelaide 36ers v Brisbane Bullets', 'New York Rangers v Boston Bruins', 'New York v New York',
            'Sydney v Brisbane', 'Yankees v Yankees']) {
            assert.equal(sportsEvents.classify({ title }, follow), null, title);
        }
        for (const title of ['Los Angeles Lakers at Boston Celtics', 'Lakers v Celtics', 'LAL @ BOS']) {
            assert.equal(sportsEvents.classify({ title }, follow)?.league, 'NBA', title);
        }
        assert.equal(sportsEvents.classify({ title: 'Sydney Swans v Brisbane Lions' }, follow)?.league, 'AFL');
        assert.equal(sportsEvents.classify({ title: 'Yankees v Red Sox' }, follow)?.league, 'MLB');
    }
});

test('ambiguous roster names do not pick the first followed league or one of multiple teams', () => {
    const team = (name, abbreviation) => ({ displayName: name, name, abbreviation });
    const a = [team('Giants', 'G'), team('Jets', 'J')];
    const rosters = new Map([['AFL', a], ['NBA', a]]);
    assert.equal(sportsEvents.classify({ title: 'Giants v Jets' }, sportsEvents.compileFollow(['AFL', 'NBA'], rosters)), null);
    const duplicateNickname = new Map([['MLB', [team('New York Yankees', 'NYY'), team('New York Mets', 'NYM'),
        { displayName: 'Boston Red Sox', name: 'Sox' }, { displayName: 'Chicago White Sox', name: 'Sox' }]]]);
    assert.equal(sportsEvents.classify({ title: 'Yankees v Sox' }, sportsEvents.compileFollow(['MLB'], duplicateNickname)), null);
});

test('generic MLB broadcasts stay shows when two different games overlap, even with different overlap lengths', () => {
    const start = Date.parse('2026-10-27T23:00Z');
    const H = 3600000;
    const programmes = [
        ['fox-a', 'MLB: New York Yankees at Boston Red Sox', start, start + 3 * H],
        ['fox-b', 'MLB: Chicago Cubs at St. Louis Cardinals', start + H / 2, start + 3.5 * H],
        ['espn-au', 'MLB', start + H / 2, start + 3.5 * H],
        ['tnt', 'MLB Baseball', start, start + 3 * H]
    ];
    const channels = programmes.map(([name], i) => ({ key: `8:${i}`, tvgId: name, name, order: i, sportChannel: false }));
    const rows = programmes.map(([channel_id, title, start_time, end_time]) => ({ channel_id, title, start_time, end_time, flags: 8 }));
    const events = sportsEvents.eventsFromProgrammes(channels, rows, ['MLB']);
    const games = events.filter(e => e.kind === 'event');
    assert.equal(games.length, 2);
    assert.deepEqual(games.flatMap(e => e.channels.map(c => c.name)).sort(), ['fox-a', 'fox-b']);
    assert.deepEqual(events.filter(e => e.kind === 'show').flatMap(e => e.channels.map(c => c.name)).sort(), ['espn-au', 'tnt']);
    // Removing either game leaves one the generic channels are of; #482: that is no way to watch it, as they name neither team.
    for (const gone of ['fox-a', 'fox-b']) {
        const one = sportsEvents.eventsFromProgrammes(channels, rows.filter(r => r.channel_id !== gone), ['MLB']);
        assert.equal(one.filter(e => e.kind === 'event').length, 1);
        const game = one.find(e => e.kind === 'event');
        assert.deepEqual([game.channels.length, game.general.map(c => c.key).sort()], [1, ['8:2', '8:3']]);
    }
});

test('generic broadcasts with no named overlap retain category and sport-channel recognition', () => {
    const start = Date.parse('2026-10-28T00:00:00Z');
    const end = start + 3 * 3600000;
    for (const [id, title, categories, sportChannel] of [
        ['category', 'NFL Football', JSON.stringify(['Sports event', 'Football']), false],
        ['channel', 'Live: Rugby League', null, true]
    ]) {
        const channels = [{ key: `8:${id}`, tvgId: id, name: `Generic ${id}`, order: 0, sportChannel }];
        const rows = [{ channel_id: id, title, categories, flags: 8, start_time: start, end_time: end }];
        const events = sportsEvents.eventsFromProgrammes(channels, rows, []);
        assert.equal(events.length, 1, id);
        assert.equal(events[0].kind, 'event', id);
        assert.deepEqual(events[0].channels.map(c => c.name), [`Generic ${id}`]);
    }
});

test('category and sport-channel generic broadcasts join one named game but stay shows with two', () => {
    const start = Date.parse('2026-10-28T00:00:00Z');
    const end = start + 3 * 3600000;
    for (const sportChannel of [false, true]) {
        const channels = ['generic', 'a', 'b'].map((id, order) => ({
            key: `8:${id}`, tvgId: id, name: id, order, sportChannel
        }));
        const row = (id, title) => ({ channel_id: id, title, start_time: start, end_time: end, flags: 8,
            categories: sportChannel ? null : JSON.stringify(['Sports event', 'Football']) });
        const rows = [row('generic', 'Live: NFL Football'), row('a', 'Live: NFL Chiefs v Bills'),
            row('b', 'Live: NFL Jets v Dolphins')];
        const one = sportsEvents.eventsFromProgrammes(channels, rows.slice(0, 2), []);
        assert.equal(one.length, 1);
        assert.equal(one[0].kind, 'event');
        assert.deepEqual([one[0].channels.map(c => c.name), one[0].general.map(c => c.key)], [['a'], ['8:generic']], '#482: the channel names neither team');
        const two = sportsEvents.eventsFromProgrammes(channels, rows, []);
        assert.equal(two.filter(e => e.kind === 'event').length, 2);
        assert.deepEqual(two.filter(e => e.kind === 'show').flatMap(e => e.channels.map(c => c.name)), ['generic']);
    }
});

test('#482: a channel whose own listing names neither team is not offered for the match, on whichever side of a nickname or a day', () => {
    const start = Date.parse('2026-12-26T08:00:00Z'), end = start + 4 * 3600000;
    for (const named of ['BBL: Sydney Sixers v Melbourne Renegades', 'BBL: Sixers v Renegades']) {
        const channels = ['named', 'two'].map((name, order) => ({ key: `8:${order}`, id: `pos_${order}`, sourceId: 8, stableId: null, tvgId: name, name, order, sportChannel: true }));
        const rows = [named, 'Big Bash League'].map((title, i) => ({ channel_id: channels[i].tvgId, title, start_time: start, end_time: end, flags: 8 }));
        const events = sportsEvents.eventsFromProgrammes(channels, rows, ['BBL']);
        assert.deepEqual(events.map(e => [e.kind, e.channels.map(c => c.name), e.general]), [['event', ['named'], [{ key: '8:1', sourceId: 8, id: 'pos_1', stableId: null }]]], named);
        const alone = sportsEvents.eventsFromProgrammes(channels, rows.slice(1), ['BBL']);
        assert.deepEqual(alone.map(e => [e.channels.map(c => c.name), e.general]), [[['two'], undefined]], 'with no match named, it is listed as before');
    }
});

test('#483: two races\' sessions at one time stay two, though one is named by its country alone', () => {
    const start = Date.parse('2026-12-26T18:00:00Z'), end = start + 3600000;
    const merged = titles => sportsEvents.eventsFromProgrammes(titles.map((_, i) => ({ key: `8:${i}`, tvgId: `${i}`, name: `${i}`, order: i, sportChannel: true })),
        titles.map((title, i) => ({ channel_id: `${i}`, title, start_time: start, end_time: end, flags: 8 })), ['F1']).map(e => e.channels.map(c => c.name).join());
    for (const [us, other] of [['United States GP', 'United States Miami GP'], ['Spanish GP', 'Spanish Barcelona GP'], ['United States GP', 'United States Las Vegas GP']]) {
        const listings = [us, other, us].map(gp => `F1: ${gp} - Qualifying`);
        assert.deepEqual(merged(listings).sort(), ['0,2', '1'], other);
        assert.deepEqual(merged([listings[1], listings[0], listings[2]]).sort(), ['0', '1,2'], `${other} first`);
    }
    assert.deepEqual(merged(['F1: Qatar Airways Azerbaijan GP - Qualifying', 'F1: Azerbaijan GP - Qualifying', 'F1: Baku Azerbaijan GP - Qualifying']), ['0,1,2']);
});

// #195 (D-41): the curated football competitions are leagues of their own; UEFA is three; the International groups take
// national-team football, but never cricket's or rugby's World Cups, nor a bare "World Cup".
test('#195: guide titles name the new football leagues and groups', () => {
    const { detectLeague, canonicalLeague } = require('../server/services/sportsClassify.mts');
    for (const [title, league] of [
        ['UEFA Champions League: Arsenal v Bayern Munich', 'Champions League'],
        ['Europa League - Roma v AZ Alkmaar', 'Europa League'],
        ['UEFA Europa Conference League: Chelsea v Fiorentina', 'Conference League'],
        ['Carabao Cup: Fleetwood Town v Arsenal', 'League Cup'],
        ['Scottish Premiership: Celtic v Rangers', 'Scottish Premiership'],
        ['Eredivisie: PSV v Feyenoord', 'Eredivisie'],
        ["Barclays Women's Super League: Arsenal v Chelsea", 'WSL'],
        ['Liberty A-League Women: Sydney FC v Melbourne Victory', 'A-League Women'],
        ['A-League Men: Sydney FC v Melbourne Victory', 'A-League'],
        ['FIFA World Cup Qualifier: Australia v Japan', 'Internationals'],
        ['International Friendly: England v Wales', 'Internationals'],
        ["FIFA Women's World Cup: Australia v Ireland", "Women's Internationals"],
        ['Matildas v Canada', "Women's Internationals"],
        ['Premier League: Arsenal v Spurs', 'EPL']
    ]) assert.equal(detectLeague(title), league, title);
    for (const title of ["ICC Men's T20 World Cup: Australia v India", 'Rugby World Cup Final', 'World Cup Rewind']) {
        assert.notEqual(detectLeague(title), 'Internationals', title);
    }
    assert.equal(canonicalLeague('UEFA'), null, 'UEFA alone is no longer one league (followers get both, sportPagePrefs)');
});

test('#195: guide titles name the rugby union competitions; AFL\'s "Premiership" stays AFL', () => {
    const { detectLeague } = require('../server/services/sportsClassify.mts');
    for (const [title, league] of [
        ['Guinness Six Nations: England v France', 'Six Nations'],
        ['The Rugby Championship: Wallabies v All Blacks', 'Rugby Championship'],
        ['Rugby World Cup 2027: Australia v Wales', 'Rugby World Cup'],
        ['Gallagher Premiership: Bath v Saracens', 'Premiership Rugby'],
        ['Top 14: Toulouse v Racing 92', 'Top 14'],
        ['Investec Champions Cup: Leinster v Toulouse', 'Champions Cup'],
        ['AFL Premiership Football: Cats v Swans', 'AFL']
    ]) assert.equal(detectLeague(title), league, title);
});

// 0400 (0395 Codex round 1, medium): cricket's qualifiers were filed as football's internationals.
test('0400: a World Cup qualifier that names cricket or rugby is never football\'s', () => {
    const { detectLeague } = require('../server/services/sportsClassify.mts');
    for (const title of ["Cricket: ICC Women's World Cup Qualifier: Scotland v Ireland", "ICC Women's Cricket World Cup Qualifier: Scotland v Ireland",
        'ICC Cricket World Cup Qualifier: Scotland v Netherlands', 'Rugby League World Cup Qualifier: Fiji v Samoa']) {
        assert.ok(!['Internationals', "Women's Internationals"].includes(detectLeague(title)), title);
    }
    assert.equal(detectLeague("ICC Women's Cricket World Cup Qualifier: Scotland v Ireland"), "Women's Cricket");
    assert.equal(detectLeague('FIFA World Cup Qualifier: Australia v Japan'), 'Internationals');
});

test('#222: slash names, folded letters and a trailing kick-off time still read as the two teams', () => {
    const { teamAliasSides } = load('services/sportsFixtures.mts');
    const espn = (displayName, abbreviation) => teamAliasSides({ displayName, shortDisplayName: displayName, abbreviation });
    const cases = [
        ['UEFA | 06 - Bodo/Glimt vs Lille 8:00pm', ['Bodo/Glimt', 'Lille'], ['Bodø/Glimt', 'BOD'], ['Lille', 'LIL']],
        ['Champions League: Atletico Madrid v Paris Saint-Germain 20:00', ['Atletico Madrid', 'Paris Saint-Germain'],
            ['Atlético Madrid', 'ATM'], ['Paris Saint-Germain', 'PSG']],
        ['UEL 03: Malmo FF vs FC Kobenhavn 5:45 PM', ['Malmo FF', 'Kobenhavn'], ['Malmö FF', 'MAL'], ['FC København', 'FCK']],
        ['Soccer 12: Brighton & Hove Albion vs Fenerbahce 7pm', ['Brighton Hove Albion', 'Fenerbahce'],
            ['Brighton & Hove Albion', 'BHA'], ['Fenerbahçe', 'FEN']]
    ];
    for (const [title, names, a, b] of cases) {
        const teams = classify.parseMatchup(title);
        assert.ok(teams, title);
        assert.deepEqual(teams.map(t => t.name), names, title);
        const sides = [espn(...a), espn(...b)];
        assert.ok(sides.every(Boolean), `${title}: ESPN names parse`);
        assert.ok(sides[0].some(s => classify.teamMatch(teams[0], s)), `${title}: ${a[0]}`);
        assert.ok(sides[1].some(s => classify.teamMatch(teams[1], s)), `${title}: ${b[0]}`);
    }
    // Neither a time nor a slash makes two different teams the same.
    assert.ok(!classify.teamMatch(classify.parseMatchup('X: Bodo/Glimt v Lille')[0], espn('Molde', 'MOL')[0]));
});

test('#222: an event slot "UEFA | 06 - Bodo/Glimt vs Lille 8:00pm" gets its league from the roster and joins the ESPN card', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    // ESPN's football clubs: name, display name and location are all the club's name (36 of 36 in uefa.europa, 4 Nov).
    const team = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const rosters = new Map([['Europa League', [team('Bodø/Glimt', 'BOD'), team('Lille', 'LIL'), team('Celtic', 'CEL'),
        team('Midtjylland', 'FCM')]], ['Ligue 1', [team('Lille', 'LIL'), team('Lens', 'RCL')]]]);
    const follow = sportsEvents.compileFollow(['Europa League'], rosters);
    const title = 'UEFA | 06 - Bodo/Glimt vs Lille 8:00pm';
    const rule = sportsEvents.classify({ title }, follow);
    assert.equal(rule?.league, 'Europa League');
    assert.equal(sportsEvents.classify({ title: 'Lille v Lens' }, follow), null, 'Ligue 1 is not followed');
    // A national team is never inferred by its place: "Australia v England" may be any code.
    const nations = new Map([['Internationals', [team('Australia', 'AUS'), team('England', 'ENG')]]]);
    assert.equal(sportsEvents.classify({ title: 'Australia v England' }, sportsEvents.compileFollow(['Internationals'], nations)), null);
    const kickOff = Date.parse('2026-11-06T20:00Z');
    const card = { id: 'espn:soccer/uefa.europa:1', league: 'Europa League', title: 'Bodø/Glimt v Lille', start: kickOff, end: null,
        format: null, session: null, competitors: [{ id: 'a', name: 'Bodø/Glimt', aliases: ['Bodø/Glimt', 'BOD'] },
            { id: 'b', name: 'Lille', aliases: ['Lille', 'LIL'] }] };
    const airing = { id: 'slot6', league: rule.league, title, kind: 'event', start: kickOff, end: kickOff + 2 * 3600000 };
    assert.deepEqual(gameJoin.matchBroadcasts([card], [airing]).get(card.id).map(e => e.id), ['slot6']);
});

test('#222 (0447 Codex round 1): a football club named by its town never takes a pairing another code\'s towns also make', () => {
    const club = (n, a) => ({ displayName: n, shortDisplayName: n, name: n, location: n, abbreviation: a });
    const rugby = (location, nickname, a) => ({ displayName: `${location} ${nickname}`, shortDisplayName: location, name: nickname, location, abbreviation: a });
    const rosters = new Map([['Ligue 1', [club('Toulouse', 'TFC'), club('Lyon', 'OL'), club('Lille', 'LIL'), club('Lens', 'RCL')]],
        ['Top 14', [rugby('Toulouse', 'Stade', 'ST'), rugby('Lyon', 'LOU', 'LOU')]]]);
    const follow = sportsEvents.compileFollow(['Ligue 1'], rosters);
    assert.equal(sportsEvents.classify({ title: 'Toulouse v Lyon' }, follow), null, 'Top 14 towns make it ambiguous');
    assert.equal(sportsEvents.classify({ title: 'Lille v Lens' }, follow)?.league, 'Ligue 1');
    // Without the rugby roster stored, the guide's own category still says it is not football.
    const alone = sportsEvents.compileFollow(['Ligue 1'], new Map([['Ligue 1', rosters.get('Ligue 1')]]));
    assert.notEqual(sportsEvents.classify({ title: 'Toulouse v Lyon', categories: ['Rugby Union'] }, alone)?.league, 'Ligue 1');
});

test('#222 (0448 Codex round 2): a title or slot that names another code is never a club football league\'s by roster', () => {
    const club = (n, a) => ({ displayName: n, shortDisplayName: n, name: n, location: n, abbreviation: a });
    const alone = sportsEvents.compileFollow(['Ligue 1'], new Map([['Ligue 1', [club('Toulouse', 'TFC'), club('Lyon', 'OL')]]]));
    for (const p of [{ title: 'Rugby: Toulouse v Lyon' }, { title: 'Rugby Union | Toulouse v Lyon 20:00' },
        { title: 'Toulouse v Lyon 8:00pm', channelName: 'Rugby 4: Toulouse v Lyon 8:00pm' }]) {
        assert.notEqual(sportsEvents.classify(p, alone)?.league, 'Ligue 1', p.title);
    }
    assert.equal(sportsEvents.classify({ title: 'Ligue 1 | 04 - Toulouse v Lyon 8:00pm' }, alone)?.league, 'Ligue 1');
    assert.equal(sportsEvents.classify({ title: 'Soccer 04: Toulouse v Lyon 8:00pm' }, alone)?.league, 'Ligue 1');
});

// #291 item 2: the event list's reading (sportsEvents.classify) takes only the leagues accounts follow (getFollow: the
// catalogue's leagues, sportPagePrefs keeps no other), so its team and free-keyword branches had no caller and went. This
// holds only while every catalogue league compiles to a league follow: never a team ("League: Team") or a free keyword,
// which stay compileFollow's and followedKeyword's for the sport recording rules.
test('#291: every catalogue league compiles to a league follow, so the event list never meets a team or free keyword', () => {
    const sportsEvents = load('services/sportsEvents.mts');
    const leagues = load('services/sportCatalog.mts').publicCatalog().flatMap(s => s.leagues.map(l => l.league));
    assert.ok(leagues.length > 50);
    const { list } = sportsEvents.compileFollow(leagues);
    assert.deepEqual(list.filter(k => !k.league || k.team || k.re).map(k => k.keyword), []);
    assert.deepEqual(list.filter(k => k.league !== k.keyword).map(k => k.keyword), [], 'each the canonical league itself');
});

// 504 S6: two live games had no channel: TNT Sports' "UCoL" was not the Conference League, and CBS Sports Network's long club
// names ("Olympique Lyonnais", "Union SG") were not ESPN's "Lyon" and "Union St.-Gilloise".
test('504 S6: "Live UCoL: <home> v <away>" is the Conference League, and UCoL is no team\'s word', () => {
    const title = 'Live UCoL: Crystal Palace v Strasbourg';
    assert.equal(classify.detectLeague(title), 'Conference League');
    assert.equal(classify.canonicalLeague('UCoL'), 'Conference League');
    assert.deepEqual(classify.parseMatchup(title).map(t => t.name), ['Crystal Palace', 'Strasbourg']);
    assert.equal(classify.detectLeague('UEFA Europa League Soccer - Olympique Lyonnais vs. Union SG'), 'Europa League');
});

test('504 S6: a club\'s long or short name matches ESPN\'s, and a same-league neighbour never does', () => {
    const side = (n) => classify.parseSide(n);
    const yes = [['Olympique Lyonnais', 'Lyon'], ['Union SG', 'Union St.-Gilloise'], ['Union Saint-Gilloise', 'Union St.-Gilloise'],
        ['Royal Antwerp', 'Antwerp'], ['Olympique Lyonnais', 'Olympique Lyon'], ['Saint-Etienne', 'St Etienne']];
    for (const [guide, espn] of yes) {
        assert.ok(classify.clubNameMatch(side(guide), side(espn)), `${guide} ~ ${espn}`);
        assert.ok(classify.clubNameMatch(side(espn), side(guide)), `${espn} ~ ${guide}`);
    }
    const no = [['Manchester United', 'Manchester City'], ['Real Madrid', 'Real Sociedad'], ['Union Berlin', 'Union St.-Gilloise'],
        ['Union Berlin', 'Union SG'], ['Bayern', 'Bayer Leverkusen'], ['Olympique Lyonnais', 'Olympique Marseille'],
        ['Atletico Madrid', 'Real Madrid'], ['Lyon Women', 'Lyon'], ['Lyon (Replay)', 'Lyon'], ['Manchester', 'Manchester City'],
        ['Union', 'Union St.-Gilloise']];
    for (const [guide, espn] of no) {
        assert.ok(!classify.clubNameMatch(side(guide), side(espn)), `${guide} !~ ${espn}`);
        assert.ok(!classify.clubNameMatch(side(espn), side(guide)), `${espn} !~ ${guide}`);
    }
});

test('504 S6: "UEFA Europa League Soccer - Olympique Lyonnais vs. Union SG" joins ESPN\'s Lyon v Union St.-Gilloise card and is live', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const { teamAliasSides } = load('services/sportsFixtures.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const lyon = club('Lyon', 'LYON'), usg = club('Union St.-Gilloise', 'USG');
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const title = 'UEFA Europa League Soccer - Olympique Lyonnais vs. Union SG';
    const league = classify.detectLeague(title);
    const card = (id, a, b) => ({ id, league: 'Europa League', title: `${a.displayName} v ${b.displayName}`, start: kickOff, end: null,
        format: null, session: null, competitors: [{ id: `${id}a`, name: a.displayName, aliases: teamAliases(a) },
            { id: `${id}b`, name: b.displayName, aliases: teamAliases(b) }] });
    const games = [card('espn:soccer/uefa.europa:1', lyon, usg), card('espn:soccer/uefa.europa:2', club('Union Berlin', 'FCU'), club('Real Sociedad', 'RSO'))];
    const airing = { id: 'cbssn', league, title, kind: 'event', start: kickOff, end: kickOff + 2 * 3600000 };
    const found = gameJoin.matchBroadcasts(games, [airing]);
    assert.deepEqual(found.get('espn:soccer/uefa.europa:1').map(e => e.id), ['cbssn']);
    assert.deepEqual(found.get('espn:soccer/uefa.europa:2'), []);
    for (const other of [`${title} (Replay)`, 'UEFA Europa League Soccer - Olympique Lyonnais Women vs. Union SG Women']) {
        assert.deepEqual(gameJoin.matchBroadcasts(games, [{ ...airing, title: other }]).get('espn:soccer/uefa.europa:1'), [], other);
    }
    // ESPN's live check finds the same fixture (not "no such game").
    const a = { start: kickOff, end: kickOff + 2 * 3600000, league, flags: 0, parsed: classify.parseTitle(title) };
    const data = { fixtures: [{ start: kickOff, end: null, teamsAliases: [teamAliasSides(lyon), teamAliasSides(usg)] }],
        teamsAliases: [teamAliasSides(lyon), teamAliasSides(usg)], coverage: { from: kickOff - 86400000, to: kickOff + 86400000, at: kickOff } };
    assert.equal(classify.fixtureVerdict(a, data, kickOff)?.live, true);
});

// Codex 504 round 1 (high): parseSide drops "Womens" (a league word) before the club-name rule saw it, so a women's listing
// joined the senior card (and a team recording rule could record it under the senior game's id).
test('504 S6 Codex: a women\'s, youth or reserve listing never joins the first team\'s card by its long or short name', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const side = (n) => classify.parseSide(n);
    for (const [guide, espn] of [['Olympique Lyonnais Womens', 'Lyon'], ['Paris Saint-Germain Womens', 'Paris Saint-Germain'],
        ['Olympique Lyonnais U19', 'Lyon'], ['Olympique Lyonnais Ladies', 'Lyon']]) {
        assert.equal(side(guide).squad === '', false, guide);
        assert.ok(!classify.clubNameMatch(side(guide), side(espn)), `${guide} !~ ${espn}`);
        assert.ok(!classify.clubNameMatch(side(espn), side(guide)), `${espn} !~ ${guide}`);
    }
    assert.ok(classify.clubNameMatch(side('Olympique Lyonnais Womens'), side('Lyon Women')), 'the same squad still matches');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const card = { id: 'espn:soccer/fra.1:1', league: 'Ligue 1', title: 'Lyon v Paris Saint-Germain', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Lyon', aliases: teamAliases(club('Lyon', 'LYON')) }, { id: 'b', name: 'Paris Saint-Germain', aliases: teamAliases(club('Paris Saint-Germain', 'PSG')) }] };
    const title = 'Ligue 1: Olympique Lyonnais Womens v Paris Saint-Germain Womens';
    const airing = { id: 'w', league: 'Ligue 1', title, kind: 'event', start: kickOff, end: kickOff + 2 * 3600000 };
    assert.deepEqual(gameJoin.matchBroadcasts([card], [airing]).get(card.id), []);
});

// Codex 504 round 2 (high): a squad the title names outside the match-up ("[Women]", a "Womens Football:" prefix).
test('504 S6 Codex round 2: a squad named outside the match-up keeps a women\'s listing off the senior card; Serie B is no squad', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const card = { id: 'espn:soccer/fra.1:1', league: 'Ligue 1', title: 'Lyon v Paris Saint-Germain', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Lyon', aliases: teamAliases(club('Lyon', 'LYON')) }, { id: 'b', name: 'Paris Saint-Germain', aliases: teamAliases(club('Paris Saint-Germain', 'PSG')) }] };
    const airing = (title) => ({ id: 'w', league: 'Ligue 1', title, kind: 'event', start: kickOff, end: kickOff + 2 * 3600000 });
    for (const title of ['Ligue 1: Olympique Lyonnais v Paris Saint-Germain [Women]', 'Womens Football: Olympique Lyonnais v Paris Saint-Germain',
        'Ligue 1 U19: Olympique Lyonnais v Paris Saint-Germain', 'Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]',
        'Ligue 1: Olympique Lyonnais v Paris Saint-Germain (W)']) {
        assert.deepEqual(gameJoin.matchBroadcasts([card], [airing(title)]).get(card.id), [], title);
    }
    assert.deepEqual(gameJoin.matchBroadcasts([card], [airing('Ligue 1: Olympique Lyonnais v Paris Saint-Germain')]).get(card.id).map(e => e.id), ['w']);
    const [a] = classify.parseMatchup('Serie B: Sampdoria v Palermo');
    assert.equal(a.squad, '');
});

// Codex fix check of 1015 (high): through the guide pipeline the merged event's display title drops "[W]", so its
// unmarked pair joined the senior card by the club-name rule; the squad any listing names is now the event's.
test('504 S6 Codex fix check: a [W] / (W) listing stays off the senior card through eventsFromProgrammes and matchBroadcasts', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const sportsEvents = load('services/sportsEvents.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const card = { id: 'espn:soccer/fra.1:1', league: 'Ligue 1', title: 'Lyon v Paris Saint-Germain', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Lyon', aliases: teamAliases(club('Lyon', 'LYON')) }, { id: 'b', name: 'Paris Saint-Germain', aliases: teamAliases(club('Paris Saint-Germain', 'PSG')) }] };
    const run = (title) => {
        const channels = [{ key: '1:a', tvgId: 'ch', name: 'beIN Sports 1', order: 0, sportChannel: true, sourceId: 1, id: '1:a' }];
        const progs = [{ channel_id: 'ch', title, categories: '["Sport","Soccer"]', start_time: kickOff - 5 * 60000, end_time: kickOff + 2 * 3600000 }];
        // the event's league as the guide's league reading gives it with Ligue 1 followed (here: no fixtures, "Soccer")
        const events = sportsEvents.eventsFromProgrammes(channels, progs, []).filter(e => e.kind === 'event').map(e => ({ ...e, league: 'Ligue 1' }));
        return { events, joined: gameJoin.matchBroadcasts([card], events).get(card.id) };
    };
    for (const title of ['Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]', '(W) Ligue 1: Olympique Lyonnais v Paris Saint-Germain']) {
        const { events, joined } = run(title);
        assert.ok(events.length, `${title}: an event`);
        assert.deepEqual(joined, [], title);
    }
    const control = run('Ligue 1: Olympique Lyonnais v Paris Saint-Germain');
    assert.ok(control.events.length);
    assert.deepEqual(control.joined.map(e => e.title).length, 1, 'the senior listing still joins');
});

// 1.6.1 A8 (#377): a senior listing and a "[W]" listing of the same clubs at the same time merge into one event; the "[W]"
// squad was given to every pair, so the senior listing lost its join to the senior card
test('1.6.1 A8: a senior listing merged with a [W] listing at the same time keeps its join to the senior card', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const card = { id: 'espn:soccer/fra.1:1', league: 'Ligue 1', title: 'Lyon v Paris Saint-Germain', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Lyon', aliases: teamAliases(club('Lyon', 'LYON')) }, { id: 'b', name: 'Paris Saint-Germain', aliases: teamAliases(club('Paris Saint-Germain', 'PSG')) }] };
    const run = (titles) => {
        const channels = titles.map((t, i) => ({ key: `1:${i}`, tvgId: `ch${i}`, name: `beIN Sports ${i + 1}`, order: i, sportChannel: true, sourceId: 1, id: `1:${i}` }));
        const progs = titles.map((title, i) => ({ channel_id: `ch${i}`, title, categories: '["Sport","Soccer"]', start_time: kickOff - 5 * 60000, end_time: kickOff + 2 * 3600000 }));
        const events = sportsEvents.eventsFromProgrammes(channels, progs, []).filter(e => e.kind === 'event').map(e => ({ ...e, league: 'Ligue 1' }));
        return { events, joined: gameJoin.matchBroadcasts([card], events).get(card.id) };
    };
    for (const titles of [
        ['Ligue 1: Olympique Lyonnais v Paris Saint-Germain', 'Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]'],
        ['Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]', 'Ligue 1: Olympique Lyonnais v Paris Saint-Germain']]) {
        const { joined } = run(titles);
        assert.equal(joined.length, 1, `${titles[0]}: the senior card keeps its join`);
        // Codex round 1 (high): and only the senior listing's channel (the two listings are two events now)
        assert.deepEqual(joined[0].channels.map(c => c.name), [`beIN Sports ${titles.findIndex(t => !t.includes('[W]')) + 1}`], titles[0]);
    }
    // the [W] listing alone (or twice) still never joins the senior card
    assert.deepEqual(run(['Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]', '(W) Ligue 1: Olympique Lyonnais v Paris Saint-Germain']).joined, []);
});

// 1.6.1 A8 (#377): the exact team-name join never read the title's squad, so "[W] Arsenal v Chelsea" (ESPN's exact names)
// joined the senior Premier League card at the same time; the game's squad is its league's (WSL: women's) and its names'
test('1.6.1 A8: the exact-name join keeps a squad\'s listing off another squad\'s card, by the league\'s squad', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const game = (id, league, a, b) => ({ id, league, title: `${a} v ${b}`, start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: `${id}a`, name: a, aliases: teamAliases(club(a, a.slice(0, 3).toUpperCase())) },
            { id: `${id}b`, name: b, aliases: teamAliases(club(b, b.slice(0, 3).toUpperCase())) }] });
    // `shown`: the merged event's display title (the guide pipeline's, which drops "[W]")
    const joins = (card, title, shown = title) => gameJoin.matchBroadcasts([card], [{ id: 'e1', kind: 'event', league: card.league, title: shown, aliases: [title],
        start: kickOff - 5 * 60000, end: kickOff + 2 * 3600000, channels: [] }]).get(card.id).length === 1;
    const senior = game('epl1', 'EPL', 'Arsenal', 'Chelsea');
    assert.equal(joins(senior, '[W] Arsenal v Chelsea'), false, 'a [W] listing: not the senior card');
    assert.equal(joins(senior, '[W] Arsenal v Chelsea', 'Arsenal v Chelsea'), false, 'nor through its display title');
    assert.equal(joins(senior, 'Women\'s Football: Arsenal v Chelsea'), false);
    assert.equal(joins(senior, 'Arsenal v Chelsea (U21)'), false, 'an U21 listing: not the senior card');
    assert.equal(joins(senior, 'Arsenal v Chelsea'), true, 'no squad named: as before');
    const women = game('wsl1', 'WSL', 'Arsenal', 'Chelsea');
    assert.equal(joins(women, '[W] Arsenal v Chelsea'), true, 'a [W] listing joins the women\'s league card');
    assert.equal(joins(women, 'Arsenal v Chelsea'), true, 'no squad named: as before');
    assert.equal(joins(women, 'Arsenal v Chelsea (U21)'), false);
    const youth = game('int1', 'Internationals', 'England U21', 'France U21');
    assert.equal(joins(youth, 'England U21 v France U21'), true, 'a squad the game\'s own names carry');
});

// #377: Sky and Sky NZ write the Premier League as a "PL:" prefix. The clubs alone fit other rosters too (the FA Cup's), so
// "Live PL: Arsenal v Bournemouth" had no league, was no event, and a recording rule for the game never found it. The prefix
// only settles which roster two of the league's own clubs are read from (Codex round 1): on its own it proves nothing.
test('1040 #377: a "PL:" prefix on two Premier League clubs is the Premier League, and on nothing else', () => {
    const club = (displayName, shortDisplayName = displayName) => ({ displayName, shortDisplayName, name: displayName, location: displayName });
    const clubs = [club('Arsenal'), club('AFC Bournemouth', 'Bournemouth'), club('Chelsea'), club('Crystal Palace'),
        club('Leeds United', 'Leeds'), club('Manchester United', 'Man Utd')];
    const follow = sportsEvents.compileFollow(['EPL', 'FA Cup'], new Map([['EPL', clubs], ['FA Cup', [...clubs, club('Bolton Wanderers', 'Bolton')]]]));
    const league = (title, extra = {}) => sportsEvents.classify({ title, ...extra }, follow)?.league ?? null;
    for (const title of ['Live PL: Arsenal v Bournemouth', 'PL: Arsenal v Bournemouth', 'PL:Crystal Palace v Man Utd', 'PL : Arsenal v Chelsea']) {
        assert.equal(league(title), 'EPL', title);
    }
    assert.deepEqual(sportsEvents.classify({ title: 'Live PL: Arsenal v Bournemouth' }, follow), { rule: 'keyword', match: 'EPL', league: 'EPL' });
    for (const title of ['Arsenal v Bournemouth', 'PL: Match Of The Day', 'Live: PL Darts', 'PL: Premier League Darts: Humphries v Littler',
        'Live PL: Legia Warszawa v Lech Poznań', 'PL: Arsenal v Chelsea [W]', 'PL: Arsenal Women v Chelsea Women',
        'PL: Arsenal U21 v Chelsea U21', 'PL: Goal Rush: Leeds United v Manchester United', 'PL: Crystal Palace v United 17/18',
        'PL: Crystal Palace v Manchester United 17/18', 'PL: Arsenal v Chelsea [17/18]', 'PL: Arsenal v Chelsea (2017-18)',
        'PL: Goal Rush - Arsenal v Chelsea', 'PL: Arsenal v Chelsea Goal Rush', 'PL: Multiview - Arsenal v Chelsea',
        'PL: Arsenal v Chelsea [2017-2018]', 'PL: Arsenal v Chelsea [17\u201318]', 'PL: Arsenal v Chelsea [1718]', 'PL: Arsenal v Chelsea [99/00]', 'PL: Arsenal v Chelsea [17\uFF0D18]', 'PL: Arsenal v Chelsea [2024/25]',
        'PL: Arsenal v Chelsea [Rugby]', 'PL: Arsenal v Chelsea - Netball']) {
        assert.equal(league(title), null, title);
    }
    const season = new Date().getUTCFullYear() - (new Date().getUTCMonth() < 6 ? 1 : 0); // this season, as the guide writes it
    for (const title of ['Live PL: Arsenal v Chelsea | 12/12', 'Live PL: Arsenal v Chelsea | 11/12', 'Live PL: Arsenal v Chelsea | 12/13',
        `Live PL: Arsenal v Chelsea [${season}/${String((season + 1) % 100).padStart(2, '0')}]`]) {
        assert.equal(league(title), 'EPL', `${title}: a date or this season is not an archive game`);
    }
    // with one roster to read the clubs from, the older inference must not let the archive game or the whip-around in either
    const only = sportsEvents.compileFollow(['EPL'], new Map([['EPL', clubs]]));
    for (const title of ['PL: Arsenal v Chelsea [17/18]', 'PL: Goal Rush - Arsenal v Chelsea', 'PL: Arsenal v Chelsea [Women]',
        'PL: Arsenal v Chelsea [Premier League 2]', 'PL: Arsenal U21 v Chelsea U21']) assert.equal(sportsEvents.classify({ title }, only), null, title);
    assert.equal(sportsEvents.classify({ title: 'PL: Arsenal v Chelsea', channelName: "Women's Football 1" }, only), null, 'a women\'s channel');
    assert.equal(sportsEvents.classify({ title: 'Arsenal v Chelsea' }, only).league, 'EPL');
    for (const category of ['Premier League 2', 'Ladies Football']) {
        assert.notEqual(sportsEvents.classify({ title: 'PL: Arsenal v Chelsea', categories: [category] }, follow)?.rule, 'keyword', category);
    }
    assert.equal(league('PL: Arsenal v Bolton'), 'FA Cup', 'one club outside the league: read as without the prefix');
    assert.notEqual(league('PL: Arsenal v Chelsea', { categories: ["Women's Super League"] }), 'EPL');
    assert.notEqual(league('PL: Arsenal v Chelsea', { categories: ["Women's Football"] }), 'EPL');
    assert.equal(league('PL: Arsenal v Chelsea', { categories: ['FA Cup'] }), 'FA Cup');
    assert.notEqual(league('PL: Arsenal v Chelsea', { categories: ['Netball'] }), 'EPL');
    assert.equal(classify.detectLeague('PL: Arsenal v Bournemouth'), null, 'the title alone still names no league');
});

// Codex fix check (high): the verdict cache shared one verdict between channels whose names classify reads differently.
test('1040 #377: a women\'s or other-code channel never joins the "PL:" game, whichever channel is read first', async () => {
    const rules = load('services/recordingRules.mts');
    const club = (displayName) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName });
    const clubs = [club('Arsenal'), club('Chelsea')];
    const follow = sportsEvents.compileFollow(['EPL'], new Map([['EPL', clubs], ['FA Cup', clubs]]));
    const kickOff = Date.parse('2026-12-12T15:00Z'); // a Saturday 3 pm: inside the league's live hours
    const now = kickOff - 5 * 3600000;
    const id = 'espn:soccer/eng.1:1';
    const game = { id, league: 'EPL', title: 'Arsenal v Chelsea', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Arsenal', aliases: ['Arsenal'] }, { id: 'b', name: 'Chelsea', aliases: ['Chelsea'] }] };
    const channel = (n, name) => ({ key: `1:${n}`, tvgId: `guide${n}`, name, sportChannel: false, sourceId: 1, id: n, stableId: `s${n}` });
    for (const other of ["Women's Football 1", 'WSL TV', 'Rugby 4']) {
        const pair = [channel('1', 'Sky Sports Main Event'), channel('2', other)];
        for (const order of [pair, [...pair].reverse()]) {
            const channels = order.map((c, i) => ({ ...c, order: i }));
            const progs = channels.map(c => ({ channel_id: c.tvgId, title: 'PL: Arsenal v Chelsea', categories: null, start_time: kickOff, end_time: kickOff + 2 * 3600000 }));
            const events = sportsEvents.eventsFromProgrammes(channels, progs, follow);
            const label = `${other}, ${channels[0].name} first`;
            assert.deepEqual(events.flatMap(e => e.channels.map(c => c.name)), ['Sky Sports Main Event'], label);
            const picks = await rules.gameCandidates({ kind: 'game', game_id: id, match: game.title, sport: 'Football', created_by: null }, now, { games: [game], events });
            assert.deepEqual(picks.map(p => p.channelName), ['Sky Sports Main Event'], label);
        }
    }
});

// 1.6.1 A8 Codex round 1 (high): a senior listing and a "[W]" listing of the same clubs at the same time were one event, so
// the senior game took both channels and its recording rule could pick the "[W]" one
test('1.6.1 A8 Codex round 1: a [W] listing at the senior game\'s time never lends its channel to the senior card or its rule', async () => {
    const rules = load('services/recordingRules.mts');
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const club = (displayName) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName });
    const follow = sportsEvents.compileFollow(['EPL'], new Map([['EPL', [club('Arsenal'), club('Chelsea')]]]));
    const kickOff = Date.parse('2026-12-12T15:00Z');
    const now = kickOff - 5 * 3600000;
    const id = 'espn:soccer/eng.1:1';
    const game = { id, league: 'EPL', title: 'Arsenal v Chelsea', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Arsenal', aliases: ['Arsenal'] }, { id: 'b', name: 'Chelsea', aliases: ['Chelsea'] }] };
    const listings = [['Sky Sports Main Event', 'Arsenal v Chelsea'], ['Sky Sports Mix', '[W] Arsenal v Chelsea']];
    for (const order of [listings, [...listings].reverse()]) {
        const channels = order.map(([name], i) => ({ key: `1:${i}`, tvgId: `guide${i}`, name, sportChannel: false, sourceId: 1, id: String(i), stableId: `s${i}`, order: i }));
        const progs = order.map(([, title], i) => ({ channel_id: `guide${i}`, title, categories: null, start_time: kickOff, end_time: kickOff + 2 * 3600000 }));
        const events = sportsEvents.eventsFromProgrammes(channels, progs, follow, undefined, now);
        const label = `${order[0][0]} first`;
        const joined = gameJoin.matchBroadcasts([game], events).get(id);
        assert.deepEqual(joined.flatMap(e => e.channels.map(c => c.name)), ['Sky Sports Main Event'], `${label}: the card's channels`);
        const picks = await rules.gameCandidates({ kind: 'game', game_id: id, match: game.title, sport: 'Football', created_by: null }, now, { games: [game], events });
        assert.deepEqual(picks.map(p => p.channelName), ['Sky Sports Main Event'], `${label}: the rule's pick`);
    }
});

// 1.6.1 A8 Codex fix check (medium): the senior and "[W]" events split by squad had the same display title and start, so
// one event id: representing the senior one hid the other, and a rule's hit for one stood for both
test('1.6.1 A8 Codex fix check: a [W] event split from the senior one has its own id; the senior id is unchanged', () => {
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const { teamAliases } = load('services/sportsScoresEspn.mts');
    const club = (displayName, abbreviation) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName, abbreviation });
    const kickOff = Date.parse('2026-12-10T20:00Z');
    const card = { id: 'espn:soccer/fra.1:1', league: 'Ligue 1', title: 'Lyon v Paris Saint-Germain', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Lyon', aliases: teamAliases(club('Lyon', 'LYON')) }, { id: 'b', name: 'Paris Saint-Germain', aliases: teamAliases(club('Paris Saint-Germain', 'PSG')) }] };
    const titles = ['Ligue 1: Olympique Lyonnais v Paris Saint-Germain', 'Ligue 1: Olympique Lyonnais v Paris Saint-Germain [W]'];
    const channels = titles.map((t, i) => ({ key: `1:${i}`, tvgId: `ch${i}`, name: `beIN Sports ${i + 1}`, order: i, sportChannel: true, sourceId: 1, id: `1:${i}` }));
    const progs = titles.map((title, i) => ({ channel_id: `ch${i}`, title, categories: '["Sport","Soccer"]', start_time: kickOff - 5 * 60000, end_time: kickOff + 2 * 3600000 }));
    const raw = sportsEvents.eventsFromProgrammes(channels, progs, []).filter(e => e.kind === 'event');
    const events = raw.map(e => ({ ...e, league: 'Ligue 1' }));
    assert.equal(events.length, 2);
    assert.notEqual(events[0].id, events[1].id, 'two events, two ids');
    const senior = events.find(e => e.channels.some(c => c.name === 'beIN Sports 1'));
    const women = events.find(e => e !== senior);
    // the senior id as it always was: the id the senior listing has on its own (whose key the [W] one never changed)
    const alone = sportsEvents.eventsFromProgrammes(channels.slice(0, 1), progs.slice(0, 1), []).filter(e => e.kind === 'event');
    assert.equal(senior.id, alone[0].id, 'the senior id is unchanged');
    assert.equal(senior.id, '2835830e43690bc8', 'as pinned before the split');
    const represented = new Set();
    gameJoin.matchBroadcasts([card], events, represented);
    assert.ok(represented.has(senior.id), 'the senior event joins the card');
    assert.equal(represented.has(women.id), false, 'the [W] event stays unrepresented (its guide card shows)');
});

// 1.6.1 A8 Codex fix check (high): a "[W]" listing with no match-up ("AFL: Grand Final [W]") still joined the senior
// match-up of its session, so the senior card took its channel and the game rule picked it (its start nearer kick-off)
test('1.6.1 A8 Codex fix check: a [W] session listing with no match-up never joins the senior game\'s event', async () => {
    const rules = load('services/recordingRules.mts');
    const dashboard = load('services/sportsDashboard.mts'), gameJoin = load('services/gameJoin.mts');
    const follow = sportsEvents.compileFollow(['AFL']);
    const kickOff = Date.parse('2026-09-26T04:30Z');
    const now = kickOff - 5 * 3600000;
    const id = 'espn:australian-football/afl:1';
    const game = { id, league: 'AFL', title: 'Carlton v Richmond', start: kickOff, end: null, format: null, session: null,
        competitors: [{ id: 'a', name: 'Carlton Blues', aliases: ['Carlton Blues', 'Carlton'] }, { id: 'b', name: 'Richmond Tigers', aliases: ['Richmond Tigers', 'Richmond'] }] };
    const listings = [['Fox Footy', 'AFL: Carlton v Richmond - Grand Final', kickOff - 15 * 60000], ['Fox Sports 503', 'AFL: Grand Final [W]', kickOff]];
    for (const order of [listings, [...listings].reverse()]) {
        const channels = order.map(([name], i) => ({ key: `1:${i}`, tvgId: `guide${i}`, name, sportChannel: true, sourceId: 1, id: String(i), stableId: `s${i}`, order: i }));
        const progs = order.map(([, title, start], i) => ({ channel_id: `guide${i}`, title, categories: null, start_time: start, end_time: kickOff + 3 * 3600000 }));
        const events = sportsEvents.eventsFromProgrammes(channels, progs, follow, undefined, now);
        const label = `${order[0][0]} first`;
        const joined = gameJoin.matchBroadcasts([game], events).get(id);
        assert.deepEqual(joined.flatMap(e => e.channels.map(c => c.name)), ['Fox Footy'], `${label}: the card's channels`);
        const picks = await rules.gameCandidates({ kind: 'game', game_id: id, match: game.title, sport: 'AFL', created_by: null }, now, { games: [game], events });
        assert.deepEqual(picks.map(p => p.channelName), ['Fox Footy'], `${label}: the rule's pick`);
    }
});

test('1041 #377: an "EFL" prefix with this season on two Championship clubs is the Championship, and on nothing else', () => {
    const club = (displayName, shortDisplayName = displayName) => ({ displayName, shortDisplayName, name: displayName, location: displayName });
    const championship = [club('Lincoln City', 'Lincoln'), club('Norwich City', 'Norwich'), club('Blackburn Rovers', 'Blackburn'),
        club('Derby County', 'Derby'), club('Stoke City', 'Stoke')];
    const premier = [club('Arsenal'), club('Manchester City', 'Man City'), club('Chelsea')];
    const follow = sportsEvents.compileFollow(['EPL', 'Championship', 'FA Cup'], new Map([['EPL', premier], ['Championship', championship],
        ['FA Cup', [...premier, ...championship, club('Bolton Wanderers', 'Bolton')]]]));
    const league = (title, extra = {}) => sportsEvents.classify({ title, ...extra }, follow)?.league ?? null;
    const now = new Date();
    const season = now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 1 : 0);
    const two = n => String(n % 100).padStart(2, '0');
    const current = `${two(season)}/${two(season + 1)}`;
    for (const title of [`EFL ${current}: Lincoln City v Norwich`, `EFL ${current}: Blackburn v Derby`, `Live EFL ${current}: Lincoln City v Stoke`,
        `EFL ${current}:Blackburn v Norwich`]) {
        assert.equal(league(title), 'Championship', title);
    }
    assert.deepEqual(sportsEvents.classify({ title: `EFL ${current}: Lincoln City v Norwich` }, follow), { rule: 'keyword', match: 'Championship', league: 'Championship' });
    // an earlier season's game (the channel's archive, "EFL 12/13" included), a whip-around, a youth or women's game: neither roster path
    for (const title of [`EFL ${two(season - 1)}/${two(season)}: Lincoln City v Norwich`, 'EFL 17/18: Blackburn v Derby', 'EFL 12/13: Lincoln City v Norwich',
        'EFL 17/18: Arsenal v Man City', `EFL ${current}: Goal Rush - Blackburn v Derby`, `EFL ${current}: Lincoln City U21 v Norwich U21`,
        `EFL ${current}: Lincoln City v Norwich [W]`, `EFL ${current}: Blackburn v Derby [Rugby]`]) {
        assert.equal(league(title), null, title);
    }
    assert.notEqual(league(`EFL ${current}: Arsenal v Chelsea`), 'Championship', 'Premier League clubs are not a Championship game');
    assert.equal(league(`EFL ${current}: Lincoln City v Bolton`), 'FA Cup', 'one club outside the league: read as without the prefix');
    assert.equal(league(`EFL ${current}: Lincoln City v Norwich`, { categories: ['FA Cup'] }), 'FA Cup');
    assert.notEqual(league(`EFL ${current}: Lincoln City v Norwich`, { channelName: "Women's Football 1" }), 'Championship');
    assert.equal(classify.detectLeague(`EFL ${current}: Lincoln City v Norwich`), null, 'the title alone still names no league');
    // Codex 1041 round 1: a youth or reserve channel or category, or a channel of another competition, outweighs the prefix
    for (const extra of [{ channelName: 'Norwich City U21' }, { channelName: 'EFL Cup 1' }, { categories: ['U21'] }, { categories: ['Reserves'] },
        { channelName: 'Carabao Cup' }]) {
        assert.notEqual(league(`EFL ${current}: Lincoln City v Norwich`, extra), 'Championship', JSON.stringify(extra));
    }
});

// 1.6.1 A9 (#377): a fullwidth slash ("25／26") was not read as a season's slash, and the archive and EFL season checks read
// the system clock rather than the build's own time
const a9Follow = () => {
    const club = (displayName, shortDisplayName = displayName) => ({ displayName, shortDisplayName, name: displayName, location: displayName });
    const championship = [club('Lincoln City', 'Lincoln'), club('Norwich City', 'Norwich')];
    const premier = [club('Arsenal'), club('Chelsea')];
    return sportsEvents.compileFollow(['EPL', 'Championship', 'FA Cup'], new Map([['EPL', premier], ['Championship', championship],
        ['FA Cup', [...premier, ...championship]]]));
};
test('1.6.1 A9: a fullwidth slash ("17／18") is a season\'s slash', () => {
    const follow = a9Follow();
    const league = (title) => sportsEvents.classify({ title }, follow)?.league ?? null;
    const now = new Date();
    const season = now.getUTCFullYear() - (now.getUTCMonth() < 6 ? 1 : 0);
    const two = n => String(n % 100).padStart(2, '0');
    assert.equal(league('PL: Arsenal v Chelsea [17／18]'), null, 'an archive season, fullwidth');
    assert.equal(league(`EFL ${two(season)}／${two(season + 1)}: Lincoln City v Norwich`), 'Championship', 'this season, fullwidth');
    assert.equal(league('EFL 17／18: Lincoln City v Norwich'), null);
});
// Codex round 1 (medium): parseMatchup stripped a "2026/27" suffix but left "2026／27" in the second side's name
test('1.6.1 A9 Codex round 1: a fullwidth season suffix ("2026／27") leaves the match-up readable', () => {
    const follow = a9Follow();
    const at = Date.UTC(2026, 9, 1); // the 2026/27 season
    const league = (title) => sportsEvents.classify({ title }, follow, {}, at)?.league ?? null;
    assert.equal(classify.parseMatchup('Arsenal v Chelsea 2026／27')?.[1]?.name, 'Chelsea');
    assert.equal(league('PL: Arsenal v Chelsea 2026/27'), 'EPL');
    assert.equal(league('PL: Arsenal v Chelsea 2026／27'), 'EPL');
    assert.equal(league('EFL 26／27: Lincoln City v Norwich 2026／27'), 'Championship');
    const kickOff = Date.UTC(2026, 9, 3, 14);
    const channels = [{ key: '1:a', tvgId: 'ch', name: 'Sky Sports Football', order: 0, sportChannel: false, sourceId: 1, id: '1:a' }];
    for (const [title, want] of [['PL: Arsenal v Chelsea 2026／27', 'EPL'], ['EFL 26／27: Lincoln City v Norwich 2026／27', 'Championship']]) {
        const progs = [{ channel_id: 'ch', title, categories: null, start_time: kickOff, end_time: kickOff + 2 * 3600000 }];
        assert.deepEqual(sportsEvents.eventsFromProgrammes(channels, progs, follow, undefined, kickOff - 3600000).map(e => e.league), [want], title);
    }
});

test('1.6.1 A9: the archive and EFL season checks judge the season at the caller\'s time, not the system clock\'s', () => {
    const follow = a9Follow();
    const league = (title, now) => sportsEvents.classify({ title }, follow, {}, now)?.league ?? null;
    const at = Date.UTC(2020, 9, 1); // the 2020/21 season
    // 2020/21 is this season then, an archive one now
    assert.equal(league('PL: Arsenal v Chelsea [20/21]', at), 'EPL');
    assert.equal(league('EFL 20/21: Lincoln City v Norwich', at), 'Championship');
    assert.equal(league('PL: Arsenal v Chelsea [20/21]', Date.UTC(2026, 9, 1)), null);
    // and through eventsFromProgrammes, at the build's time
    const kickOff = Date.UTC(2020, 9, 3, 14);
    const channels = [{ key: '1:a', tvgId: 'ch', name: 'Sky Sports Football', order: 0, sportChannel: false, sourceId: 1, id: '1:a' }];
    const progs = [{ channel_id: 'ch', title: 'PL: Arsenal v Chelsea [20/21]', categories: null, start_time: kickOff, end_time: kickOff + 2 * 3600000 }];
    const events = sportsEvents.eventsFromProgrammes(channels, progs, follow, undefined, kickOff - 3600000);
    assert.deepEqual(events.map(e => e.league), ['EPL']);
});

test('1041 #377: a club pairing two football rosters fit is the league whose ESPN fixture the airing covers live, and only then', () => {
    const fixturesApi = load('services/sportsFixtures.mts');
    const club = (displayName) => ({ displayName, shortDisplayName: displayName, name: displayName, location: displayName });
    const championship = [club('Lincoln City'), club('Norwich City')];
    const follow = sportsEvents.compileFollow(['Championship', 'FA Cup'], new Map([['Championship', championship], ['FA Cup', [...championship, club('Bolton Wanderers')]]]));
    const kickOff = Date.parse('2026-12-13T14:00Z');
    const H = 3600000;
    const fixture = { start: kickOff, end: null, teamsAliases: championship.map(c => fixturesApi.teamAliasSides(c)), session: null, location: [] };
    const snapshot = (...leagues) => new Map(leagues.map(l => [l, { fixtures: [fixture], teamsAliases: [], coverage: { from: kickOff - 96 * H, to: kickOff + 96 * H, at: kickOff - 5 * H } }]));
    const channel = (n, name) => ({ key: `1:${n}`, tvgId: `club${n}`, name, sportChannel: false, sourceId: 1, id: n, stableId: `s${n}`, order: n });
    const channels = [channel(1, 'Lincoln City'), channel(2, 'Norwich City')];
    const listing = (title, start, end) => channels.map(c => ({ channel_id: c.tvgId, title, categories: null, start_time: start, end_time: end }));
    const progs = [...listing('Next Game: Norwich City @ Lincoln City FC on 2026-12-13 at 09:00AM EST', kickOff - 4 * H, kickOff),
        ...listing('Norwich City @ Lincoln City FC', kickOff, kickOff + 2.25 * H), ...listing('Norwich City @ Lincoln City FC', kickOff + 6 * H, kickOff + 8 * H)];
    const games = (snap, list = channels) => sportsEvents.eventsFromProgrammes(list, progs.filter(p => list.some(c => c.tvgId === p.channel_id)), follow, snap)
        .map(e => `${e.league} ${e.kind} ${new Date(e.start).toISOString().slice(11, 16)} ${e.channels.map(c => c.name).join('+')}`);
    assert.deepEqual(games(snapshot('Championship')), ['Championship event 14:00 Lincoln City+Norwich City'], 'both club channels, the live airing only');
    assert.deepEqual(games(snapshot('Championship'), [channels[1]]), ['Championship event 14:00 Norwich City'], 'one channel alone');
    assert.deepEqual(games(undefined), [], 'no ESPN fixtures: still nothing');
    assert.deepEqual(games(new Map()), [], 'no fixture of the pairing');
    assert.deepEqual(games(snapshot('Championship', 'FA Cup')), [], 'a fixture in both: ESPN does not choose');
    const women = [channel(3, "Women's Football 1")];
    assert.deepEqual(sportsEvents.eventsFromProgrammes(women, [{ channel_id: 'club3', title: 'Norwich City @ Lincoln City FC', categories: null, start_time: kickOff, end_time: kickOff + 2 * H }], follow, snapshot('Championship')), [], "a women's channel");
    assert.equal(sportsEvents.classify({ title: 'Norwich City @ Lincoln City FC' }, follow), null, 'the title alone still names no league');
    // Codex 1041 round 2: a channel of another competition, read before or after a plain one, takes nothing from it
    const pl = sportsEvents.compileFollow(['EPL', 'Championship', 'League Cup'], new Map([['EPL', [club('Arsenal'), club('Chelsea')]], ['Championship', championship]]));
    const season = new Date().getUTCFullYear() - (new Date().getUTCMonth() < 6 ? 1 : 0);
    const efl = `EFL ${String(season % 100).padStart(2, '0')}/${String((season + 1) % 100).padStart(2, '0')}: Norwich City v Lincoln City`;
    for (const [title, plain, other, wanted] of [['PL: Arsenal v Chelsea', 'Sky Sports Football', 'EFL Championship TV', 'EPL'],
        [efl, 'Sky Sports Football', 'EFL Cup 1', 'Championship'], ['Norwich City v Lincoln City', 'Sky Sports Football', 'EFL Cup 1', 'Championship']]) {
        const pair = [channel(1, plain), { ...channel(5, other), tvgId: 'club5' }];
        for (const list of [pair, [...pair].reverse()]) {
            const events = sportsEvents.eventsFromProgrammes(list, list.map(c => ({ channel_id: c.tvgId, title, categories: null,
                start_time: kickOff, end_time: kickOff + 2 * H })), pl);
            assert.deepEqual(events.flatMap(e => e.channels.map(c => `${e.league} ${c.name}`)), [`${wanted} ${plain}`], `${title}, ${list[0].name} first`);
        }
    }
    assert.equal(sportsEvents.classify({ title: 'Norwich City v Lincoln City', channelName: 'EFL Cup 1' }, pl), null, 'one roster, a League Cup channel');
    // Codex 1041 round 1 (high): an airing the guide marks as shown before, or as highlights, at kick-off is still not the game
    const one = (prog, list = channels.slice(1)) => sportsEvents.eventsFromProgrammes(list, [{ channel_id: list[0].tvgId, categories: null,
        start_time: kickOff, end_time: kickOff + 2 * H, ...prog }], follow, snapshot('Championship')).map(e => `${e.league} ${e.kind}`);
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC' }), ['Championship event']);
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', flags: classify.FLAGS.PREVIOUSLY_SHOWN }), [], 'shown before');
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', categories: '["Highlights"]' }), [], 'highlights');
    assert.deepEqual(one({ title: 'Norwich City v Lincoln City Highlights' }), [], 'highlights in the title');
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', categories: '["Replay"]' }), [], 'a replay');
    // youth and reserve channels, read in either order with the senior one: only the senior channel joins
    for (const youth of ['Norwich City U21', 'Lincoln City Reserves', 'Norwich City Academy']) {
        const pair = [channel(1, 'Norwich City'), { ...channel(4, youth), tvgId: 'club4' }];
        for (const list of [pair, [...pair].reverse()]) {
            const events = sportsEvents.eventsFromProgrammes(list, list.map(c => ({ channel_id: c.tvgId, title: 'Norwich City @ Lincoln City FC',
                categories: null, start_time: kickOff, end_time: kickOff + 2 * H })), follow, snapshot('Championship'));
            assert.deepEqual(events.flatMap(e => e.channels.map(c => c.name)), ['Norwich City'], `${youth}, ${list[0].name} first`);
        }
    }
    // Codex 1041 round 1 (medium): the dashboard's own 90-minute window
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', start_time: kickOff - 90 * 60000 }), ['Championship event'], '90 minutes before');
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', start_time: kickOff - 105 * 60000 }), [], '105 minutes before');
    assert.deepEqual(one({ title: 'Norwich City @ Lincoln City FC', start_time: kickOff + 20 * 60000, end_time: kickOff + 3 * H }), [], 'from 20 minutes in');
});
