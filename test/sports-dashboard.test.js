const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Database = require('better-sqlite3');
const espn = require('../server/services/sportsScoresEspn.mts');
const { createStore } = require('../server/services/sportsDashboardStore.mts');
const dashboard = require('../server/services/sportsDashboard.mts'), sportCards = require('../server/services/sportCards.mts'), gameJoin = require('../server/services/gameJoin.mts');
const evidence = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sports-feed-evidence.json')));
const sample = label => evidence.samples.find(s => s.label === label);
const H = 3600000, NOW = Date.parse('2026-10-29T01:00Z');
const databases = [];
const store = () => { const db = new Database(':memory:'); databases.push(db); return createStore(db); };
after(() => databases.forEach(db => db.close()));
const parse = (label, league, source) => espn.normalize(sample(label), league, source || 'football/nfl');
const game = (extra = {}) => ({ id: 'espn:football/nfl:1', league: 'NFL', start: NOW - H, end: null,
    title: 'Kansas City Chiefs v Buffalo Bills', session: null, circuit: null,
    competitors: [{ id: '12', name: 'Kansas City Chiefs', aliases: ['Kansas City Chiefs', 'Chiefs', 'KC'], logo: null },
        { id: '2', name: 'Buffalo Bills', aliases: ['Buffalo Bills', 'Bills', 'BUF'], logo: null }],
    snapshot: { state: 'live', progress: { clock: '5:00', period: 2 }, scores: ['17', '14'], situation: { down: 3 } }, ...extra });

test('all followed team sports retain real score/clock fields; pregame zero is not a score', () => {
    for (const [label, league, source] of [['AFL','AFL','australian-football/afl'],['NFL-final','NFL','football/nfl'],
        ['NBA-final-retry','NBA','basketball/nba'],['MLB-final','MLB','baseball/mlb'],['EPL-final','EPL','soccer/eng.1'],
        ['FA-Cup-final','FA Cup','soccer/eng.fa'],['UEFA-Champions-final','UEFA','soccer/uefa.champions'],
        ['UEFA-Europa-final','UEFA','soccer/uefa.europa'],['Championship-final','Championship','soccer/eng.2']]) {
        const [g] = parse(label, league, source);
        assert.equal(g.snapshot.state, 'finished', league);
        assert.equal(g.snapshot.scores.length, 2, league);
        assert.ok(g.competitors.every(c => c.id && c.name), league);
        assert.ok(g.snapshot.progress.period > 0, league);
    }
    const payload = structuredClone(sample('NFL-final'));
    payload.events[0].competitions[0].status.type = { state: 'pre' };
    assert.equal(espn.normalize(payload, 'NFL', 'football/nfl')[0].snapshot.scores, null);
});

test('F1 is one session card per competition, with no driver positions, scores or inferred clock', () => {
    const games = parse('F1-final', 'F1', 'racing/f1');
    assert.equal(games.length, 5);
    assert.equal(new Set(games.map(g => g.id)).size, 5);
    assert.deepEqual(games.map(g => g.session), ['Practice 1','Practice 2','Practice 3','Qualifying','Race']);
    for (const g of games) {
        assert.deepEqual(g.competitors, []);
        assert.equal(g.snapshot.scores, null);
        assert.deepEqual(g.snapshot.progress, {});
        assert.ok(g.circuit.name);
        const { players, ...shown } = g;
        assert.ok(!JSON.stringify(shown).includes('Antonelli'));
        // #197: the entry list (what a followed driver is found by) is in name order, never the session's result order
        assert.deepEqual(players, [...players].sort((a, b) => a.localeCompare(b)));
    }
});

test('cricket stumps is a break, preserves batting innings/overs, and excludes placeholder opposition rows', () => {
    const [g] = parse('Cricket-international', 'Cricket', 'cricket/24203');
    assert.equal(g.snapshot.state, 'break');
    assert.equal(g.snapshot.breakLabel, 'Stumps');
    assert.equal(g.snapshot.progress.day, 'Day 2');
    assert.equal(g.snapshot.progress.overs, '90');
    assert.deepEqual(g.snapshot.scores, ['329','330/4 (90 ov)']);
    assert.equal(g.snapshot.situation.innings[0].length, 1);
    assert.equal(g.snapshot.situation.innings[1].length, 1);
    const p = structuredClone(sample('Cricket-international'));
    p.events[0].competitions[0].status = { type: { state: 'in', description: 'Live' }, summary: 'Starts at 10:30 local time' };
    assert.equal(espn.normalize(p, 'Cricket', 'cricket/24203')[0].snapshot.state, 'scheduled');
});

test('malformed data cannot publish raw status prose, unsafe artwork, or fake clocks', () => {
    assert.deepEqual(espn.normalize({ events: [null, {}] }, 'NFL', 'football/nfl'), []);
    const p = structuredClone(sample('NFL-final'));
    const c = p.events[0].competitions[0];
    c.status.displayClock = 'Chiefs win 21-7';
    c.status.type.description = 'http://provider.invalid/password';
    c.competitors[0].team.logo = 'http://provider.invalid/token';
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.equal(g.competitors[0].logo, null);
    assert.equal(g.snapshot.progress.clock, undefined);
    assert.ok(!JSON.stringify(g).includes('provider.invalid'));
});

test('preferences persist per person, enforce revisions, reject coercions and protect other users', () => {
    const s = store();
    assert.deepEqual(s.preferences('1'), { avoidSpoilers: false, scoreDelaySeconds: 90, revision: 0 });
    const updated = s.updatePreferences('1', { avoidSpoilers: true, scoreDelaySeconds: 120, revision: 0 });
    assert.equal(updated.revision, 1);
    assert.equal(s.preferences('1').avoidSpoilers, true);
    assert.equal(s.preferences('2').avoidSpoilers, false);
    assert.throws(() => s.updatePreferences('1', { avoidSpoilers: false, revision: 0 }), /conflict/);
    for (const patch of [{ avoidSpoilers:'false', revision:1 },{ scoreDelaySeconds:301,revision:1 },{ userId:'2',revision:1 },{revision:1}])
        assert.throws(() => s.updatePreferences('1', patch), /Invalid/);
});

test('whole snapshots honor the delay boundary, buffer on startup and survive a reopened store', () => {
    const s = store();
    s.ingest([game()], NOW);
    const later = game(); later.snapshot.scores = ['20','14']; later.snapshot.progress.clock = '4:32';
    s.ingest([later], NOW + 30000);
    assert.equal(s.delayed(game().id, NOW + 89999, 90), null);
    assert.equal(s.delayed(game().id, NOW + 90000, 90).data.progress.clock, '5:00');
    assert.deepEqual(s.delayed(game().id, NOW + 120000, 90).data.scores, ['20','14']);
    assert.equal(s.delayed(game().id, NOW + 120000, 180), null);
    const file = path.join(os.tmpdir(), `pigtv-score-${process.pid}.db`);
    try {
        let db = new Database(file); createStore(db).ingest([game()], NOW); db.close();
        db = new Database(file); assert.equal(createStore(db).delayed(game().id, NOW + 90000, 90).data.progress.clock, '5:00'); db.close();
    } finally { fs.rmSync(file, { force:true }); }
});

test('out-of-order observations are ignored, history bounded, and repeated finals do not extend the result hour', () => {
    const s=store(); s.ingest([game()],NOW);
    const final=game({snapshot:{state:'finished',progress:{period:4},scores:['24','21'],situation:null}});
    s.ingest([final],NOW+60000); s.ingest([final],NOW+120000); s.ingest([game()],NOW+30000);
    assert.equal(s.catalog()[0].finishedAt,NOW+60000);
    assert.equal(s.latest(game().id).data.state,'finished');
    s.prune(NOW+24*H);
    assert.equal(s.delayed(game().id,NOW+24*H,90).data.state,'finished','last-known completion survives history pruning');
});

const airing = (extra={}) => ({id:'event1',league:'NFL',title:'Chiefs v Bills',kind:'event',start:NOW-H,end:NOW+2*H,live:true,
    channels:[{sourceId:1,id:'pos_1',stableId:'301',name:'ESPN',quality:'HD'}],...extra});

test('broadcast matching needs both teams, the right time, and a unique game; replays never match', () => {
    const games=[game()];
    assert.equal(gameJoin.matchBroadcasts(games,[airing()]).get(games[0].id).length,1);
    assert.equal(gameJoin.matchBroadcasts(games,[airing({title:'Bills v Chiefs'})]).get(games[0].id).length,1);
    for (const a of [airing({title:'Chiefs v Cowboys'}),airing({kind:'replay'}),airing({start:NOW+6*H,end:NOW+9*H}),airing({title:'Kansas v Buffalo'})])
        assert.equal(gameJoin.matchBroadcasts(games,[a]).get(games[0].id).length,0);
    const second=game({id:'espn:football/nfl:2',start:NOW-H+60000});
    const matches=gameJoin.matchBroadcasts([...games,second],[airing()]);
    assert.equal(matches.get(games[0].id).length,0,'ambiguous doubleheader must not auto-tune');
});

test('today respects Melbourne midnight and DST; sport views retain a rolling 72 hours', () => {
    assert.equal(sportCards.localDay(Date.parse('2026-10-28T23:00Z'),'Australia/Melbourne'),'2026-10-29');
    assert.notEqual(sportCards.localDay(Date.parse('2026-10-03T13:30Z'),'Australia/Melbourne'),sportCards.localDay(Date.parse('2026-10-03T14:30Z'),'Australia/Melbourne'));
    const s=store(); const future=game({id:'future',start:NOW+71*H,snapshot:{state:'scheduled',progress:{},scores:null,situation:null}});s.ingest([future],NOW);
    assert.equal(sportCards.buildDashboard(s,{now:NOW,league:'NFL',timezone:'Australia/Melbourne',userId:'1',events:[]}).games.length,1);
    assert.equal(sportCards.buildDashboard(s,{now:NOW,timezone:'Australia/Melbourne',userId:'1',events:[]}).games.length,0);
});

test('spoiler projection removes all result fields, does not leak current final status, and keeps progress/actions', () => {
    const s=store();s.ingest([game()],NOW);s.updatePreferences('1',{avoidSpoilers:true,revision:0});
    const args={now:NOW+90000,userId:'1',timezone:'Australia/Melbourne',events:[airing()]};
    const r=sportCards.buildDashboard(s,args);const card=r.games[0];
    assert.equal(card.status,'live');assert.equal(card.progress.clock,'5:00');
    assert.equal(card.scores,undefined);assert.equal(card.situation,undefined);
    assert.equal(card.channels[0].stableId,'301');
    assert.ok(!JSON.stringify(card).includes('\"17\"'));
    assert.equal(card.aliases,undefined);
    assert.deepEqual(sportCards.buildDashboard(s,{...args,userId:'2'}).games[0].scores,['17','14']);
    s.ingest([game({snapshot:{state:'finished',progress:{period:4},scores:['24','21'],situation:null}})],NOW+100000);
    const delayed=sportCards.buildDashboard(s,{...args,now:NOW+110000}).games[0];
    assert.equal(delayed.status,'live');assert.equal(delayed.channels.length,1,'undelayed completion must not change the delayed card eligibility');
});

test('unmatched and stale games remain visible; stale data loses clock/score, old finals disappear', () => {
    const s=store();s.ingest([game()],NOW);
    const args={now:NOW+90000,userId:'1',timezone:'Australia/Melbourne',events:[]};
    let card=sportCards.buildDashboard(s,args).games[0];assert.equal(card.availability,'unmatched');assert.equal(card.status,'live');
    card=sportCards.buildDashboard(s,{...args,now:NOW+90*1000+121000}).games[0];
    assert.equal(card.freshness,'stale');assert.equal(card.scores,undefined);assert.deepEqual(card.progress,{});
    s.ingest([game({snapshot:{state:'finished',progress:{},scores:['20','14'],situation:null}})],NOW+300000);
    assert.equal(sportCards.buildDashboard(s,{...args,now:NOW+300000+90000+H}).games.length,0);
});

test('collector is opt-in, uses single UTC days, deduplicates overlapping refreshes and discovers future cricket series', async () => {
    const s=store();const calls=[];
    // #195: a series joins the International group by its matches' international class (here a men's Test).
    const fetchJson=async url=>{calls.push(url);if(url.includes('scorepanel'))return {scores:[{leagues:[{id:url.includes('20261031')?'999':'24203'}],
        events:[{competitions:[{class:{internationalClassId:'1'}}]}]},{leagues:[{id:'21284'}],events:[{competitions:[{class:{internationalClassId:'0'}}]}]}]};
        return sample('Cricket-international');};
    const c=dashboard.createCollector({store:s,fetchJson,leagues:()=>new Set(['Cricket']),clock:()=>NOW,enabled:()=>true});
    await Promise.all([c.refresh(),c.refresh()]);
    assert.equal(calls.filter(u=>u.includes('scorepanel')).length,4);
    assert.ok(calls.some(u=>u.includes('/cricket/999/scoreboard')));
    assert.ok(!calls.some(u=>u.includes('/cricket/21284/')),'the WBBL is its own league, never the International group\'s (#195)');
    assert.ok(!calls.some(u=>/dates=\d+-\d+/.test(u)));
    const off=dashboard.createCollector({store:s,fetchJson,leagues:()=>new Set(['NFL']),clock:()=>NOW,enabled:()=>false});
    const n=calls.length;await off.refresh();assert.equal(calls.length,n);off.stop();c.stop();
});

// #212 (Mark, Apple TV): following only the men's internationals (`Cricket`), its rail held domestic and women's matches:
// series filed under `Cricket` before 0397 (every scorepanel series was) are kept by the retention above, re-fetched
// under `Cricket` and re-ingested as `Cricket` cards on every tick; a men's tour's own tour match is `Cricket` too. Now a
// match is a group's only by its own international class, and a stored card its class contradicts is forgotten.
test('#212: an International cricket group\'s cards are only its own class\'s; misfiled stored cards are forgotten', async () => {
    const s=store();
    const match=(id,cls,a,b,start=NOW+H)=>({id,competitions:[{id,date:new Date(start).toISOString(),class:{internationalClassId:cls},
        status:{type:{state:'pre'}},competitors:[{order:1,team:{id:`${id}a`,displayName:a}},{order:2,team:{id:`${id}b`,displayName:b}}]}]});
    const boards={
        '24203':{leagues:[{name:'Australia tour of South Africa 2026/27'}],events:[match('1525661','1','South Africa','Australia'),
            match('1525650','0','South Africa A','Australians')]}, // the tour's own tour match is not a men's international
        '777':{leagues:[{name:'Ranji Trophy 2026/27'}],events:[match('7771','0','Mumbai','Delhi')]},
        '888':{leagues:[{name:'England Women tour of India 2026/27'}],events:[match('8881','9','India Women','England Women')]}
    };
    // Cards filed under `Cricket` before 0397: a domestic and a women's international series.
    const legacy=(series,eventId,a,b)=>game({id:`espn:cricket/${series}:${eventId}`,league:'Cricket',start:NOW+H,title:`${a} v ${b}`,format:null,
        competitors:[{id:'1',name:a,aliases:[a],logo:null},{id:'2',name:b,aliases:[b],logo:null}],snapshot:{state:'scheduled',progress:{},scores:null,situation:null}});
    s.ingest([legacy('777','7771','Mumbai','Delhi'),legacy('888','8881','India Women','England Women')],NOW-60000);
    const fetchJson=async url=>{
        if(url.includes('scorepanel'))return {scores:[{leagues:[{id:'24203'}],events:[{competitions:[{class:{internationalClassId:'1'}}]}]},
            {leagues:[{id:'888'}],events:[{competitions:[{class:{internationalClassId:'9'}}]}]}]};
        const series=/\/cricket\/(\d+)\/scoreboard/.exec(url)?.[1];
        return structuredClone(boards[series] || {events:[]});
    };
    const c=dashboard.createCollector({store:s,fetchJson,leagues:()=>new Set(['Cricket']),clock:()=>NOW,enabled:()=>true});
    await c.refresh();c.stop();
    const shown=sportCards.buildDashboard(s,{now:NOW,userId:'1',timezone:'UTC',leagues:new Set(['Cricket']),events:[]}).games;
    assert.deepEqual(shown.map(g=>g.id),['espn:cricket/24203:1525661'],'only the men\'s international on the Cricket rail');
    assert.deepEqual(s.catalog().filter(g=>g.league==='Cricket').map(g=>g.id),['espn:cricket/24203:1525661'],'the misfiled cards are forgotten');
    // Following the women's too, their tour is theirs.
    const both=dashboard.createCollector({store:s,fetchJson,leagues:()=>new Set(['Cricket',"Women's Cricket"]),clock:()=>NOW+H,enabled:()=>true});
    await both.refresh();both.stop();
    assert.deepEqual(s.catalog().filter(g=>g.league==="Women's Cricket").map(g=>g.id),['espn:cricket/888:8881']);
    assert.deepEqual(espn.normalize(boards['24203'],'Sheffield Shield','cricket/8043').length,2,'a fixed league keeps every match its series lists');
});

// #212 (Mark, iPhone, server 0451 / Apple 149): the International (men) page still listed a WBBL match and a Sheffield
// Shield match. Production's catalogue held them as `Cricket` cards stored by a build before 0435 (observed 1 Nov); their
// series are fixed leagues', which the group never reads again, so the misfiled check above never saw them. A card of a
// fixed league's series is never a group's: not shown, and forgotten by the next tick.
test('#212: a stored International group card from a fixed league\'s series (WBBL, Shield) is never shown, and is forgotten', async () => {
    const s=store();
    const card=(series,eventId,a,b,start)=>game({id:`espn:cricket/${series}:${eventId}`,league:'Cricket',start,title:`${a} v ${b}`,format:null,
        competitors:[{id:'1',name:a,aliases:[a],logo:null},{id:'2',name:b,aliases:[b],logo:null}],snapshot:{state:'scheduled',progress:{},scores:null,situation:null}});
    s.ingest([card('21284','1543952','Hobart Hurricanes Women','Melbourne Renegades Women',NOW+7*H),
        card('8043','1544872','Queensland','Victoria',NOW-12*H),card('24469','1539437','New Zealand','India',NOW+H)],NOW-3*24*H);
    const args={now:NOW,userId:'1',timezone:'UTC',leagues:new Set(['Cricket']),events:[]};
    assert.deepEqual(sportCards.buildDashboard(s,args).games.map(g=>g.id),['espn:cricket/24469:1539437'],'only the men\'s international is shown');
    const fetchJson=async url=>url.includes('scorepanel') ? {scores:[{leagues:[{id:'24469'}],events:[{competitions:[{class:{internationalClassId:'2'}}]}]}]} : {events:[]};
    const c=dashboard.createCollector({store:s,fetchJson,leagues:()=>new Set(['Cricket']),clock:()=>NOW,enabled:()=>true});
    await c.refresh();c.stop();
    assert.deepEqual(s.catalog().filter(g=>g.league==='Cricket').map(g=>g.id),['espn:cricket/24469:1539437'],'the stray cards are forgotten');
});

// #230 (Mark, 4 Nov): "All other cricket" follows every match no listed league or International group owns, taken from
// ESPN's daily list the collector already reads (no request of its own): never a fixed league's (WBBL) nor an
// international (NZ v India), and nothing at all unless it is followed.
test('#230: Other cricket takes the daily list\'s non-international matches of unlisted series, and nothing else', async () => {
    const match = (id, cls, a, b) => ({ id, competitions: [{ id, date: new Date(NOW + H).toISOString(), class: { internationalClassId: cls },
        status: { type: { state: 'pre' } }, competitors: [{ order: 1, team: { id: `${id}a`, displayName: a } }, { order: 2, team: { id: `${id}b`, displayName: b } }] }] });
    const panelAnswer = { scores: [
        { leagues: [{ id: '8880', name: 'The Ford Trophy' }], events: [match('1550287', '0', 'Northern Districts', 'Auckland')] },
        { leagues: [{ id: '21284', name: "Women's Big Bash League" }], events: [match('1543952', '0', 'Hobart Hurricanes Women', 'Melbourne Renegades Women')] },
        { leagues: [{ id: '24469', name: 'India tour of New Zealand' }], events: [match('1539437', '2', 'New Zealand', 'India')] },
        { leagues: [{ id: '1558428', name: 'Under-19s Asia Cup' }], events: [match('1558500', '15', 'Afghanistan U19', 'Bangladesh U19'), match('1558501', undefined, 'Malaysia U19', 'Sri Lanka U19')] }] };
    for (const followed of [['Other cricket'], ['Cricket']]) {
        const s = store(), calls = [];
        const fetchJson = async url => { calls.push(url); return url.includes('scorepanel') ? structuredClone(panelAnswer) : { events: [] }; };
        const c = dashboard.createCollector({ store: s, fetchJson, leagues: () => new Set(followed), clock: () => NOW, enabled: () => true });
        await c.refresh(); c.stop();
        const others = s.catalog().filter(g => g.league === 'Other cricket');
        if (followed[0] === 'Other cricket') {
            assert.deepEqual(others.map(g => g.id).sort(), ['espn:cricket/1558428:1558500', 'espn:cricket/8880:1550287'],
                'the Ford Trophy and the U19 match of known class; never WBBL, the international or an unknown class');
            assert.equal(others.find(g => g.id.includes('8880')).competition, 'The Ford Trophy');
            assert.ok(!calls.some(u => /\/cricket\/(8880|1558428)\/scoreboard/.test(u)), 'no request of its own');
        } else assert.deepEqual(others, [], 'not followed: nothing');
    }
});

// #230 (0461 Codex round 1, medium): Other cricket's cards come from the daily list, read every 15 min, while a live
// score is trusted for ~3.5 min: a live match went unknown between reads. While one plays, its day's list is live-polled.
test('#230: a live Other cricket match keeps its day\'s list polled every 30 s, so its card stays fresh', async () => {
    let time = NOW, panels = 0;
    const live = { id: '1550287', competitions: [{ id: '1550287', date: new Date(NOW - H).toISOString(), class: { internationalClassId: '0' },
        status: { type: { state: 'in' }, summary: 'Auckland need 40 runs' }, competitors: [
            { order: 1, score: '210/4', team: { id: 'a', displayName: 'Northern Districts' } }, { order: 2, score: '170/3', team: { id: 'b', displayName: 'Auckland' } }] }] };
    const s = store();
    const fetchJson = async url => {
        if (!url.includes('scorepanel')) return { events: [] };
        panels++;
        return { scores: [{ leagues: [{ id: '8880', name: 'The Ford Trophy' }], events: [structuredClone(live)] }] };
    };
    const c = dashboard.createCollector({ store: s, fetchJson, leagues: () => new Set(['Other cricket']), clock: () => time, enabled: () => true });
    await c.refresh();
    const id = 'espn:cricket/8880:1550287', first = s.latest(id).observedAt;
    const before = panels;
    time += 40000; await c.refresh();
    assert.ok(panels > before, 'the day\'s list read again within a minute');
    assert.ok(s.latest(id).observedAt > first, 'a newer observation');
    time += 200000; await c.refresh();
    const card = sportCards.buildDashboard(s, { now: time, userId: '1', timezone: 'UTC', leagues: new Set(['Other cricket']), events: [] }).games.find(g => g.id === id);
    assert.equal(card.freshness, 'fresh', 'still fresh four minutes on');
    c.stop();
});

// #235 (Mark, 4 Nov): cricket cards showed no score. ESPN's text carries overs and a target ("283 (45.5/50 ov, target
// 358)") and a side yet to bat has none (""); either made the whole match's score null. Both are kept, the target dropped.
test('#235: cricket scores with overs, a target or a side yet to bat are kept; other text is still refused', () => {
    const card = (a, b, state = 'in') => espn.normalize({ leagues: [{ name: 'Ford Trophy' }], events: [{ id: '9', competitions: [{ id: '9',
        date: new Date(NOW).toISOString(), class: { internationalClassId: '0' }, status: { type: { state } }, competitors: [
            { order: 1, score: a, team: { id: 'x', displayName: 'Auckland' } }, { order: 2, score: b, team: { id: 'y', displayName: 'Central Districts' } }] }] }] },
    'Other cricket', 'cricket/8880')[0].snapshot.scores;
    assert.deepEqual(card('357/7', '283 (45.5/50 ov, target 358)', 'post'), ['357/7', '283 (45.5/50 ov)']);
    assert.deepEqual(card('214/3 (38.2 ov)', ''), ['214/3 (38.2 ov)', ''], 'a side yet to bat');
    assert.deepEqual(card('312 & 145/2d', '201'), ['312 & 145/2d', '201']);
    assert.equal(card('', ''), null, 'nothing yet');
    assert.equal(card('<b>99</b>', '12'), null, 'anything else is refused');
});

// #235 (Mark, 4 Nov: football too): a final from today kept its result on the card ("a final does not go stale") but
// was labelled `stale` once its last reading was a few minutes old, and both clients draw scores only when `fresh`:
// the result vanished minutes after full time. A final from today is fresh: a result does not change.
test('#235: a final from today is fresh, with its result, however long ago it was last read', () => {
    const s = store();
    s.ingest([game({ start: NOW - 50 * 60000, snapshot: { state: 'finished', progress: {}, scores: ['24', '21'], situation: null } })], NOW - 20 * 60000);
    const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', timezone: 'UTC', events: [], keepFinishedToday: true }).games[0];
    assert.equal(card.status, 'finished');
    assert.deepEqual(card.scores, ['24', '21']);
    assert.equal(card.freshness, 'fresh', 'clients draw the result');
});

test('cached future payloads never become new score observations, and malformed success retries quickly', async () => {
    const s=store();let time=NOW;let calls=0;
    const payload=sample('NFL-final');
    const c=dashboard.createCollector({store:s,leagues:()=>new Set(['NFL']),clock:()=>time,enabled:()=>true,
        fetchJson:async()=>{calls++;return payload;}});
    await c.refresh();const first=s.catalog()[0].observedAt;
    time+=1000;await c.refresh();assert.equal(s.catalog()[0].observedAt,first,'cache hits cannot extend data freshness');
    time+=30000;await c.refresh();assert.equal(s.catalog()[0].observedAt,first,'inactive catalog uses the slow cadence');
    time+=900000;await c.refresh();assert.equal(s.catalog()[0].observedAt,time);
    // five window days twice, and (#218: nothing due within 72 hours) the 11 days after the window once, kept 6 hours
    assert.equal(calls,21);c.stop();
});

test('future scheduled cards keep their scheduled label between the slower catalog polls', () => {
    const s=store();s.ingest([game({start:NOW+24*H,snapshot:{state:'scheduled',progress:{},scores:null,situation:null}})],NOW);
    const r=sportCards.buildDashboard(s,{now:NOW+10*60000,userId:'1',league:'NFL',events:[]});
    assert.equal(r.games[0].status,'scheduled');assert.equal(r.games[0].scores,undefined);
});

test('pruning retains last-known completion so old broadcasts cannot become playable after an outage', () => {
    const s=store();s.ingest([game()],NOW);
    s.ingest([game({snapshot:{state:'finished',progress:{},scores:['20','14'],situation:null}})],NOW+1000);
    s.prune(NOW+H);
    assert.equal(s.latest(game().id).data.state,'finished');
    assert.equal(sportCards.buildDashboard(s,{now:NOW+H,userId:'1',events:[airing({end:NOW+3*H})]}).games[0]?.canWatch || false,false);
});

test('unfollowed leagues and non-followed teams disappear without clearing the shared score catalog', () => {
    const s=store();s.ingest([game()],NOW);
    const args={now:NOW+90000,userId:'1',events:[]};
    assert.equal(sportCards.buildDashboard(s,{...args,leagues:new Set(['NBA'])}).games.length,0);
    assert.equal(sportCards.buildDashboard(s,{...args,follow:['NFL: Dallas Cowboys']}).games.length,0);
    assert.equal(sportCards.buildDashboard(s,{...args,follow:['NFL: Kansas City Chiefs']}).games.length,1);
});

test('collector checks the previous UTC day for games still in progress across midnight', async () => {
    const s=store(),calls=[];
    const c=dashboard.createCollector({store:s,leagues:()=>new Set(['NBA']),clock:()=>NOW,enabled:()=>true,
        fetchJson:async url=>{calls.push(url);return {events:[]};}});
    await c.refresh();c.stop();assert.ok(calls.some(u=>u.includes('dates=20261028')));
});

test('F1 broadcast matching requires the right GP and the exact session, including race and sprint qualifying', () => {
    const games=parse('F1-final','F1','racing/f1');
    const practice=games[0],race=games[4];
    const event=airing({league:'F1',title:'United States GP · Practice 1',start:practice.start,end:practice.start+H});
    assert.equal(gameJoin.matchBroadcasts(games,[event]).get(practice.id).length,1);
    assert.equal(gameJoin.matchBroadcasts(games,[{...event,title:'United States GP · Qualifying'}]).get(practice.id).length,0);
    assert.equal(gameJoin.matchBroadcasts(games,[{...event,title:'Mexico GP · Practice 1'}]).get(practice.id).length,0);
    assert.equal(gameJoin.matchBroadcasts(games,[airing({league:'F1',title:'United States Grand Prix',start:race.start,end:race.start+3*H})]).get(race.id).length,1);
});

test('a source outage cannot refresh old scores, and a stopped collector cannot publish in-flight data', async () => {
    const s=store();let time=NOW,fail=false;
    const c=dashboard.createCollector({store:s,leagues:()=>new Set(['NFL']),clock:()=>time,enabled:()=>true,
        fetchJson:async()=>{if(fail)throw new Error('https://secret.invalid/password');return sample('NFL-final');}});
    await c.refresh();const first=s.catalog()[0].observedAt;fail=true;time+=31000;await c.refresh();
    assert.equal(s.catalog()[0].observedAt,first);c.stop();
    let resolve;const deferred=new Promise(r=>{resolve=r;});
    const stopping=dashboard.createCollector({store:s,leagues:()=>new Set(['NFL']),clock:()=>time,enabled:()=>true,fetchJson:()=>deferred});
    const running=stopping.refresh();stopping.stop();resolve(sample('NFL-final'));await running;
    assert.equal(s.catalog()[0].observedAt,first);
});

test('malformed successful HTTP payloads are retried as failures, never authoritative empty schedules', async () => {
    const s=store();let time=NOW,calls=0;
    const c=dashboard.createCollector({store:s,leagues:()=>new Set(['NFL']),clock:()=>time,enabled:()=>true,
        fetchJson:async()=>{calls++;return {not:'a scoreboard'};}});
    await c.refresh();const initial=calls;time+=31000;await c.refresh();assert.ok(calls>initial);assert.deepEqual(s.catalog(),[]);c.stop();
});

test('network adapter bounds response bodies, refuses redirects/other origins, and never follows provider-shaped refs', async () => {
    const original=global.fetch;let seen;
    try {
        global.fetch=async(url,options)=>{seen=options;return new Response(JSON.stringify(sample('NFL-final')));};
        assert.ok(Array.isArray((await espn.fetchJson(espn.BASE+'football/nfl/scoreboard?dates=20261026')).events));
        assert.equal(seen.redirect,'manual'); // 0547: the one sport fetch refuses a 3xx itself (sport-fetch.test.js)
        await assert.rejects(()=>espn.fetchJson('https://provider.invalid/password'),/Invalid score source/);
        global.fetch=async()=>new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(2*1024*1024+1));c.close();}}));
        await assert.rejects(()=>espn.fetchJson(espn.BASE+'football/nfl/scoreboard'),/too large/);
    } finally {global.fetch=original;}
});

test('MLB preserves top/bottom inning as spoiler-safe progress and cricket never joins a different format', () => {
    const p=structuredClone(sample('MLB-final'));p.events[0].competitions[0].status={type:{state:'in',description:'In Progress',detail:'Top 7th'},period:7};
    assert.equal(espn.normalize(p,'MLB','baseball/mlb')[0].snapshot.progress.half,'top');
    const [cricket]=parse('Cricket-international','Cricket','cricket/24203');
    assert.equal(cricket.format,'test');
    const e=airing({league:'Cricket',title:'South Africa v Australia · T20',start:cricket.start,end:cricket.start+4*H});
    assert.equal(gameJoin.matchBroadcasts([cricket],[e]).get(cricket.id).length,0);
});

test('location-only roster aliases cannot authorize a broadcast match', () => {
    const p=structuredClone(sample('NFL-final'));
    const t=p.events[0].competitions[0].competitors[0].team;
    t.location='Philadelphia';t.shortDisplayName='Philadelphia';
    const [g]=espn.normalize(p,'NFL','football/nfl');
    assert.ok(!g.competitors[0].aliases.includes('Philadelphia'));
});

test('upcoming matched games retain channel choices and event references without becoming watchable', () => {
    const s=store();const future=game({start:NOW+2*H,snapshot:{state:'scheduled',progress:{},scores:null,situation:null}});s.ingest([future],NOW);
    const e=airing({start:NOW+2*H,end:NOW+5*H,live:false});
    const card=sportCards.buildDashboard(s,{now:NOW+90000,userId:'1',events:[e]}).games[0];
    assert.equal(card.channels[0]?.stableId,'301');assert.equal(card.canWatch,false);
    assert.equal(card.broadcastStatus,'scheduled');assert.equal(card.events[0].id,e.id);
});

test('a partially malformed status cannot replace known completion and revive an old broadcast', () => {
    const s=store();s.ingest([game()],NOW);
    s.ingest([game({snapshot:{state:'finished',progress:{},scores:['24','21'],situation:null}})],NOW+1000);
    s.ingest([game({snapshot:{state:'unknown',progress:{},scores:null,situation:null}})],NOW+2000);
    assert.equal(s.latest(game().id).data.state,'finished');
    assert.equal(sportCards.buildDashboard(s,{now:NOW+100000,userId:'1',events:[airing()]}).games[0].canWatch,false);
});

// #218: a weekly league with nothing within the 72-hour window shows its next round, asked ahead once every 6 hours.
const D = 24 * H;
const espnEvent = (id, start, home, away, state = 'pre') => ({ id, date: new Date(start).toISOString(), competitions: [{ id, date: new Date(start).toISOString(),
    status: { type: { state } }, competitors: [home, away].map(([tid, name]) => ({ score: '0', team: { id: tid, displayName: name, abbreviation: name.slice(0, 3).toUpperCase() } })) }] });
// the window's days at NOW are 20261028 to 20261101; a later day is the look-ahead's
const aheadUrls = calls => calls.filter(u => (/dates=(\d{8})/.exec(u)?.[1] || '') >= '20261102');
const day = u => /dates=(\d{8})/.exec(u)?.[1];
test('#218: a league with nothing within 72 hours scans ahead day by day to its next round, then every day its 96 hours reach, once in 6 h', async () => {
    const s = store(), calls = []; let time = NOW;
    const byDay = { 20261105: [espnEvent('501', Date.parse('2026-11-05T18:00Z'), ['9', 'Packers'], ['8', 'Lions'])],
        20261106: [espnEvent('502', Date.parse('2026-11-06T18:00Z'), ['12', 'Chiefs'], ['2', 'Bills'])],
        20261109: [espnEvent('503', Date.parse('2026-11-09T18:00Z'), ['9', 'Packers'], ['2', 'Bills'])] };
    const c = dashboard.createCollector({ store: s, leagues: () => new Set(['NFL']), clock: () => time, enabled: () => true,
        fetchJson: async url => { calls.push(url); return { events: byDay[day(url)] || [] }; } });
    await c.refresh();
    assert.equal(aheadUrls(calls).length, 7, 'the tick budget (12) ends the scan after 5 window days and 7 ahead');
    time += 31000; await c.refresh(); // the next tick resumes from the cached days
    assert.deepEqual(aheadUrls(calls), ['20261102', '20261103', '20261104', '20261105', '20261106', '20261107', '20261108', '20261109']
        .map(d => `${espn.BASE}football/nfl/scoreboard?dates=${d}&limit=1000`), 'one day at a time to the first with games, then the 4 days its 96 hours reach');
    assert.deepEqual(s.catalog().map(g => g.id).sort(), ['espn:football/nfl:501', 'espn:football/nfl:502', 'espn:football/nfl:503'],
        'the next round, through the first game + 96 h (Thursday to Monday)');
    time += 5 * H; await c.refresh();
    assert.equal(aheadUrls(calls).length, 8, 'not asked again within 6 hours');
    time = NOW + 6 * H + 1000; await c.refresh();
    assert.ok(aheadUrls(calls).length > 8, 'asked again after 6 hours');
    c.stop();
});

test('#592: a day the look-ahead read is read again within 15 minutes once it is in the window', async () => {
    const calls = [], start = Date.parse('2026-10-28T23:30Z'); let time = start;
    const c = dashboard.createCollector({ store: store(), leagues: () => new Set(['NFL']), clock: () => time, enabled: () => true,
        fetchJson: async url => { calls.push([day(url), time]); return { events: [] }; } });
    for (; time < start + 2 * H; time += 60000) await c.refresh();
    c.stop();
    const midnight = Date.parse('2026-10-29T00:00Z'), of = calls.filter(([d]) => d === '20261101').map(([, at]) => at); // 72 hours after it
    assert.ok(of[0] < midnight, 'read ahead first');
    assert.ok(of.some(at => at >= midnight && at <= midnight + 16 * 60000), 'and again as soon as it counts');
});

test('#218: a daily league with a game tomorrow, or a window not yet answered, makes no look-ahead request', async () => {
    const s = store(), calls = [];
    const c = dashboard.createCollector({ store: s, leagues: () => new Set(['NBA']), clock: () => NOW, enabled: () => true,
        fetchJson: async url => { calls.push(url); return { events: url.includes('dates=20261029') ? [espnEvent('601', NOW + 20 * H, ['1', 'Lakers'], ['2', 'Celtics'])] : [] }; } });
    await c.refresh(); c.stop();
    assert.ok(calls.length >= 5, 'the window was read');
    assert.equal(s.catalog().length, 1);
    assert.deepEqual(aheadUrls(calls), []);
    const s2 = store(), calls2 = [];
    const failing = dashboard.createCollector({ store: s2, leagues: () => new Set(['NFL']), clock: () => NOW, enabled: () => true,
        fetchJson: async url => { calls2.push(url); if (url.includes('dates=20261030')) throw new Error('down'); return { events: [] }; } });
    await failing.refresh(); failing.stop();
    assert.ok(calls2.length >= 5);
    assert.deepEqual(aheadUrls(calls2), [], 'a window day that failed is not "nothing"');
    const s3 = store(), calls3 = [];
    const group = dashboard.createCollector({ store: s3, leagues: () => new Set(['Internationals']), clock: () => NOW, enabled: () => true,
        fetchJson: async url => { calls3.push(url); return { events: [] }; } });
    for (let i = 0; i < 10; i++) await group.refresh();
    group.stop();
    assert.ok(calls3.length >= 12);
    assert.deepEqual(aheadUrls(calls3), [], 'a group of many paths never looks ahead');
});

test('#218: the front page\'s options show a league\'s next round past 72 hours as cards with nextRound, channels []', () => {
    const s = store(), sched = { state: 'scheduled', progress: {}, scores: null, situation: null };
    s.ingest([game({ id: 'espn:football/nfl:501', start: NOW + 5 * D, snapshot: sched }), game({ id: 'espn:football/nfl:502', start: NOW + 6 * D, snapshot: sched }),
        game({ id: 'espn:football/nfl:503', start: NOW + 10 * D, snapshot: sched })], NOW - 1000);
    const opts = { now: NOW, userId: '1', events: [], leagues: new Set(['NFL']), keepFinishedToday: true, channelTimes: true, upcomingHours: 72, guideCards: false };
    const r = sportCards.buildDashboard(s, opts);
    assert.deepEqual(r.games.map(g => [g.id, g.nextRound, g.channels]), [['espn:football/nfl:501', true, []], ['espn:football/nfl:502', true, []]]);
    assert.equal(sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [] }).games.length, 0, 'the legacy dashboard is unchanged');
    s.ingest([game({ id: 'espn:football/nfl:500', start: NOW + 2 * D, snapshot: sched })], NOW - 1000);
    assert.deepEqual(sportCards.buildDashboard(s, opts).games.map(g => [g.id, g.nextRound]), [['espn:football/nfl:500', undefined]],
        'a game within 72 hours: no next round');
});

// #223: a followed team with no game within 72 hours, in a league that has games inside the window (so no next round),
// gets its own next game from ESPN's team schedule, however far ahead.
const schedule = events => ({ team: {}, events });
test('#223: a followed team with nothing ahead asks its own schedule (by roster id; football: fixture list, its competition only), once in 6 h', async () => {
    const s = store(), calls = []; let time = NOW;
    const cards = espnEvent('701', NOW + 40 * H, ['9', 'Green Bay Packers'], ['8', 'Detroit Lions']); // a game inside the window: no next round
    const ari = [espnEvent('700', NOW - 3 * D, ['22', 'Arizona Cardinals'], ['26', 'Seattle Seahawks'], 'post'),
        espnEvent('702', NOW + 18 * D, ['26', 'Seattle Seahawks'], ['22', 'Arizona Cardinals']),
        espnEvent('703', NOW + 25 * D, ['22', 'Arizona Cardinals'], ['9', 'Green Bay Packers'])];
    const arsenal = [{ ...espnEvent('801', NOW + 20 * D, ['359', 'Arsenal'], ['306', 'Hull City']), league: { slug: 'uefa.champions' } },
        { ...espnEvent('802', NOW + 30 * D, ['359', 'Arsenal'], ['382', 'Manchester City']), league: { slug: 'eng.1' } }];
    const c = dashboard.createCollector({ store: s, leagues: () => new Set(['NFL', 'EPL']), clock: () => time, enabled: () => true,
        followed: () => new Map([['NFL', new Set(['Arizona Cardinals', 'Green Bay Packers'])], ['EPL', new Set(['Arsenal'])]]),
        roster: league => league === 'NFL' ? [{ id: '22', displayName: 'Arizona Cardinals', abbreviation: 'ARI' }, { id: '9', displayName: 'Green Bay Packers' }]
            : [{ id: '359', displayName: 'Arsenal', name: 'Arsenal', location: 'Arsenal' }],
        fetchJson: async url => {
            calls.push(url);
            if (url.includes('/teams/22/schedule')) return schedule(ari);
            if (url.includes('/teams/359/schedule')) return schedule(arsenal);
            if (url.includes('/teams/')) return schedule([]);
            return { events: url.includes('football/nfl/scoreboard?dates=20261030') ? [cards] : [] };
        } });
    for (let i = 0; i < 4; i++) { await c.refresh(); time += 31000; }
    const teamCalls = () => calls.filter(u => u.includes('/teams/'));
    assert.deepEqual(teamCalls(), [`${espn.BASE}football/nfl/teams/22/schedule`, `${espn.BASE}soccer/eng.1/teams/359/schedule?fixture=true`],
        'only the teams with nothing ahead (the Packers play inside the window), each once');
    assert.deepEqual(s.catalog().map(g => g.id).sort(), ['espn:football/nfl:701', 'espn:football/nfl:702', 'espn:soccer/eng.1:802'],
        'the Cardinals\' next unplayed game (18 days ahead), Arsenal\'s next league game (not the Champions League one)');
    time = NOW + 5 * H; await c.refresh();
    assert.equal(teamCalls().length, 2, 'not asked again within 6 hours');
    c.stop();
});

// 0450 Codex round 1 (medium): a stored distant game must not stop the asking, or a moved, removed or newly earlier
// fixture would show as the team's next game for weeks.
test('#223: a team whose next game is past the window is asked again after 6 hours; a game it no longer lists is forgotten, an earlier one shown', async () => {
    const s = store(), calls = []; let time = NOW;
    let ari = [espnEvent('702', NOW + 18 * D, ['26', 'Seattle Seahawks'], ['22', 'Arizona Cardinals'])];
    const c = dashboard.createCollector({ store: s, leagues: () => new Set(['NFL']), clock: () => time, enabled: () => true,
        followed: () => new Map([['NFL', new Set(['Arizona Cardinals'])]]), roster: () => [{ id: '22', displayName: 'Arizona Cardinals' }],
        fetchJson: async url => {
            calls.push(url);
            if (url.includes('/teams/22/schedule')) return schedule(ari);
            return { events: url.includes('dates=20261030') ? [espnEvent('701', NOW + 40 * H, ['9', 'Green Bay Packers'], ['8', 'Detroit Lions'])] : [] };
        } });
    for (let i = 0; i < 3; i++) { await c.refresh(); time += 31000; }
    assert.deepEqual(s.catalog().map(g => g.id).sort(), ['espn:football/nfl:701', 'espn:football/nfl:702']);
    ari = [espnEvent('704', NOW + 9 * D, ['22', 'Arizona Cardinals'], ['8', 'Detroit Lions'])]; // 702 moved off, 704 added earlier
    time = NOW + 6 * H + 60000; await c.refresh();
    assert.equal(calls.filter(u => u.includes('/teams/22/schedule')).length, 2, 'asked again after 6 hours');
    assert.deepEqual(s.catalog().map(g => g.id).sort(), ['espn:football/nfl:701', 'espn:football/nfl:704'], 'the unlisted game is forgotten');
    const r = sportCards.buildDashboard(s, { now: time, userId: '1', events: [], leagues: new Set(['NFL']), keepFinishedToday: true, channelTimes: true,
        upcomingHours: 72, guideCards: false, teams: { NFL: ['Arizona Cardinals'] } });
    assert.deepEqual(r.games.filter(g => g.nextRound).map(g => g.id), ['espn:football/nfl:704']);
    c.stop();
});

test('#223: the front page shows a followed team\'s next game past 72 hours (nextRound) when its league has other games inside the window', () => {
    const s = store(), sched = { state: 'scheduled', progress: {}, scores: null, situation: null };
    const g = (id, start, home, away) => game({ id: `espn:football/nfl:${id}`, start, snapshot: sched, title: `${home} v ${away}`,
        competitors: [{ id: 'h', name: home, aliases: [home], logo: null }, { id: 'a', name: away, aliases: [away], logo: null }] });
    s.ingest([g('701', NOW + 40 * H, 'Green Bay Packers', 'Detroit Lions'), g('702', NOW + 18 * D, 'Seattle Seahawks', 'Arizona Cardinals'),
        g('703', NOW + 25 * D, 'Arizona Cardinals', 'Green Bay Packers'), g('704', NOW + 9 * D, 'Chicago Bears', 'Detroit Lions')], NOW - 1000);
    const opts = teams => ({ now: NOW, userId: '1', events: [], leagues: new Set(['NFL']), keepFinishedToday: true, channelTimes: true,
        upcomingHours: 72, guideCards: false, teams });
    assert.deepEqual(sportCards.buildDashboard(s, opts({ NFL: ['Arizona Cardinals'] })).games.map(x => [x.id, x.nextRound]),
        [['espn:football/nfl:701', undefined], ['espn:football/nfl:702', true]], 'its next game only, not the one after; no other team\'s');
    assert.deepEqual(sportCards.buildDashboard(s, opts(null)).games.map(x => x.id), ['espn:football/nfl:701'], 'nobody follows it: unchanged');
    assert.deepEqual(sportCards.buildDashboard(s, opts({ NFL: ['Green Bay Packers'] })).games.map(x => [x.id, x.nextRound]),
        [['espn:football/nfl:701', undefined]], 'a team playing inside the window: nothing more');
});

// #334 (C-O additive): a card's competitors carry ESPN's team code, what the web's live-games list shows; absent when unknown.
test('#334: competitors carry ESPN\'s abbreviation from the feed to the card, and none when ESPN gives none or a bad one', () => {
    const p = structuredClone(sample('NFL-final'));
    const [a, b] = p.events[0].competitions[0].competitors;
    a.team.abbreviation = 'ARI';
    b.team.abbreviation = '<script>';
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.equal(g.competitors[0].abbreviation, 'ARI');
    const s = store();
    s.ingest([{ ...g, start: NOW - H }], NOW - 1000);
    const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [] }).games.find(x => x.id === g.id);
    assert.ok(card, 'the game is on the dashboard');
    assert.equal(card.competitors[0].abbreviation, 'ARI');
    assert.ok(!('abbreviation' in card.competitors[1]), 'a code that is not a team code is left out');
    delete a.team.abbreviation;
    const [plain] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.ok(!('abbreviation' in plain.competitors[0]), 'absent when ESPN gives none');
});

// L5 (C-O additive, 1.6.2): a card's competitors carry ESPN's short team name ("Eagles", "Man City"), what the Apple live
// switcher shows; absent (no key) when ESPN gives none.
test('L5: competitors carry ESPN\'s shortDisplayName as shortName from the feed to the card, and no key when ESPN gives none', () => {
    const p = structuredClone(sample('NFL-final'));
    const [a, b] = p.events[0].competitions[0].competitors;
    a.team.shortDisplayName = 'Cardinals';
    delete b.team.shortDisplayName;
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.equal(g.competitors[0].shortName, 'Cardinals');
    assert.ok(!('shortName' in g.competitors[1]), 'absent in the catalogue when ESPN gives none');
    const s = store();
    s.ingest([{ ...g, start: NOW - H }], NOW - 1000);
    const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [] }).games.find(x => x.id === g.id);
    assert.ok(card, 'the game is on the dashboard');
    assert.equal(card.competitors[0].shortName, 'Cardinals');
    assert.ok(!('shortName' in card.competitors[1]), 'no key on the card when ESPN gives none');
    b.team.shortDisplayName = '   ';
    assert.ok(!('shortName' in espn.normalize(p, 'NFL', 'football/nfl')[0].competitors[1]), 'a blank one is none');
});

// O4 (C-O/C-R additive): a card's ground from ESPN's competition venue, and each side's record as ESPN words it; the record
// never reaches an account that avoids spoilers, nor a card still behind a final the collector has seen.
test('O4: a card carries ESPN\'s venue and each side\'s ESPN record; no record with spoilers avoided or behind a final', () => {
    const p = structuredClone(sample('NFL-final'));
    const c = p.events[0].competitions[0];
    c.status.type = { state: 'pre' };
    c.venue = { fullName: 'Lambeau Field', address: { city: 'Green Bay', state: 'WI' } };
    const [a, b] = c.competitors;
    a.records = [{ name: 'Home', type: 'home', summary: '4-2' }, { name: 'Overall', type: 'total', summary: '7-6' }];
    b.records = [{ name: 'Home', type: 'home', summary: '3-3' }];
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.deepEqual(g.venue, { name: 'Lambeau Field', city: 'Green Bay' });
    assert.deepEqual(g.competitors.map(x => x.record), ['7-6', '3-3'], 'the total entry, else the first');
    // absent: no records (never a 0-0 made up), no city, no venue
    delete a.records; b.records = [{ type: 'total', summary: '' }];
    delete c.venue.address;
    const [bare] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.deepEqual(bare.competitors.map(x => 'record' in x), [false, false]);
    assert.deepEqual(bare.venue, { name: 'Lambeau Field', city: null });
    delete c.venue;
    assert.equal(espn.normalize(p, 'NFL', 'football/nfl')[0].venue, null);

    const s = store();
    s.ingest([{ ...g, start: NOW + H }], NOW - 3 * H);
    const cardFor = (opts = {}) => sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [], league: 'NFL', ...opts }).games.find(x => x.id === g.id);
    const shown = cardFor();
    assert.deepEqual(shown.venue, { name: 'Lambeau Field', city: 'Green Bay' });
    assert.deepEqual(shown.competitors.map(x => x.record), ['7-6', '3-3']);
    s.updatePreferences('1', { avoidSpoilers: true, revision: 0 });
    const avoided = cardFor();
    assert.deepEqual(avoided.competitors.map(x => 'record' in x), [false, false], 'Avoid spoilers: no record');
    assert.deepEqual(avoided.venue, { name: 'Lambeau Field', city: 'Green Bay' }, 'the venue is no spoiler');
    assert.deepEqual(cardFor({ spoilerFree: false }).competitors.map(x => x.record), ['7-6', '3-3'], 'the household switch off');
    s.updatePreferences('1', { avoidSpoilers: false, revision: 1 });
    // the game is played and ends: the record ESPN now gives counts it, so a delayed card still live shows none
    const live = { ...g, start: NOW - 2 * H, snapshot: { state: 'live', progress: { period: 4 }, scores: ['20', '17'], situation: null } };
    s.ingest([live], NOW - 100000);
    assert.deepEqual(cardFor().competitors.map(x => x.record), ['7-6', '3-3'], 'live, nothing final seen: the record before the game');
    const ended = structuredClone(live);
    ended.snapshot = { state: 'finished', progress: {}, scores: ['27', '17'], situation: null };
    ended.competitors = ended.competitors.map((x, i) => ({ ...x, record: ['8-6', '3-4'][i] }));
    s.ingest([ended], NOW - 30000);
    const behind = cardFor(); // the account's 90 s delay: still live
    assert.equal(behind.status, 'live');
    assert.deepEqual(behind.competitors.map(x => 'record' in x), [false, false]);
    assert.deepEqual(cardFor({ now: NOW + 5 * 60000 }).competitors.map(x => x.record), ['8-6', '3-4'], 'once final on the card');
});

// O4, Codex round 2 on 1.4.3 (high): a record is the team's latest, counting every game, so the Packers' final still under
// the score delay leaked through their next card (9-4 where the delayed view knows 8-4): no record for them on any card.
test('O4: a team whose final is still under the score delay has no record on its next card either', () => {
    const s = store();
    const packers = { id: '9', name: 'Green Bay Packers', aliases: ['Green Bay Packers', 'Packers'], logo: null };
    const lions = { id: '8', name: 'Detroit Lions', aliases: ['Detroit Lions', 'Lions'], logo: null };
    const bears = { id: '3', name: 'Chicago Bears', aliases: ['Chicago Bears', 'Bears'], logo: null };
    const final = (snapshot) => ({ id: 'espn:football/nfl:801', league: 'NFL', start: NOW - 3 * H, end: null, title: 'Green Bay Packers v Detroit Lions',
        session: null, circuit: null, competitors: [packers, lions], snapshot });
    const next = { id: 'espn:football/nfl:802', league: 'NFL', start: NOW + 5 * H, end: null, title: 'Green Bay Packers v Chicago Bears',
        session: null, circuit: null, competitors: [{ ...packers, record: '9-4' }, { ...bears, record: '6-7' }],
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };
    s.ingest([final({ state: 'live', progress: { period: 4 }, scores: ['20', '17'], situation: null })], NOW - 100000);
    s.ingest([next], NOW - 90000);
    s.ingest([final({ state: 'finished', progress: {}, scores: ['27', '17'], situation: null })], NOW - 30000); // inside the 90 s delay
    const records = (now) => sportCards.buildDashboard(s, { now, userId: '1', events: [], league: 'NFL' }).games
        .find(x => x.id === next.id).competitors.map(x => x.record);
    assert.deepEqual(records(NOW), [undefined, '6-7'], 'the Packers\' final is held: their record too; the Bears\' shows');
    assert.deepEqual(records(NOW + 5 * 60000), ['9-4', '6-7'], 'the final released: shown');
});

// O4, Codex check on 1050 (high): the hold read a final ahead of the delayed view by the catalogue's finishedAt, which the
// store leaves null when the collector's first observation of the game is already final: the next card showed 9-4.
test('O4: a final whose first observation is already final, still under the delay, holds the team\'s record too', () => {
    const s = store();
    const packers = { id: '9', name: 'Green Bay Packers', aliases: ['Green Bay Packers', 'Packers'], logo: null };
    const lions = { id: '8', name: 'Detroit Lions', aliases: ['Detroit Lions', 'Lions'], logo: null };
    const bears = { id: '3', name: 'Chicago Bears', aliases: ['Chicago Bears', 'Bears'], logo: null };
    const next = { id: 'espn:football/nfl:812', league: 'NFL', start: NOW + 5 * H, end: null, title: 'Green Bay Packers v Chicago Bears',
        session: null, circuit: null, competitors: [{ ...packers, record: '9-4' }, { ...bears, record: '6-7' }],
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };
    s.ingest([next], NOW - 90000);
    s.ingest([{ id: 'espn:football/nfl:811', league: 'NFL', start: NOW - 3 * H, end: null, title: 'Green Bay Packers v Detroit Lions',
        session: null, circuit: null, competitors: [packers, lions],
        snapshot: { state: 'finished', progress: {}, scores: ['27', '17'], situation: null } }], NOW - 30000); // first seen final, inside the 90 s delay
    assert.equal(s.catalog().find(g => g.id === 'espn:football/nfl:811').finishedAt, null, 'the store has no finishedAt for it');
    const records = (now) => sportCards.buildDashboard(s, { now, userId: '1', events: [], league: 'NFL' }).games
        .find(x => x.id === next.id).competitors.map(x => x.record);
    assert.deepEqual(records(NOW), [undefined, '6-7']);
    assert.deepEqual(records(NOW + 5 * 60000), ['9-4', '6-7'], 'released: shown');
});

// A final that started on the household's yesterday (Melbourne) and ended within the hour was drawn `unknown`, with no
// result, from local midnight until it dropped off (the #235 vanishing result, kept only for games that started today).
test('#235: just after local midnight, a final from last evening keeps its result while it is recent', () => {
    const s = store(), now = Date.parse('2026-11-17T00:45+11:00'); // 13:45 UTC 16 Nov
    s.ingest([game({ start: now - 4 * H, snapshot: { state: 'live', progress: {}, scores: ['7', '3'], situation: null } })], now - 3 * H);
    s.ingest([game({ start: now - 4 * H, snapshot: { state: 'finished', progress: {}, scores: ['24', '17'], situation: null } })], now - 20 * 60000);
    const card = sportCards.buildDashboard(s, { now, userId: '1', timezone: 'Australia/Melbourne', events: [], keepFinishedToday: true }).games[0];
    assert.equal(card?.status, 'finished');
    assert.deepEqual(card.scores, ['24', '17']);
    assert.equal(card.freshness, 'fresh');
    // Once no longer recent, yesterday's final leaves the front page, as before.
    assert.equal(sportCards.buildDashboard(s, { now: now + 2 * H, userId: '1', timezone: 'Australia/Melbourne', events: [], keepFinishedToday: true }).games.length, 0);
});

// #343: a final shown on a league page or /dashboard (no keepFinishedToday) kept its score only while its last reading was
// at most the delay and two minutes old: nothing reads a final again, so its score vanished minutes after full time while
// the card stayed listed. A final that is listed shows its result, delayed and hidden exactly as before.
test('#343: a listed final keeps its score on a league page whatever the age of its last reading, and the spoiler switch still hides it', () => {
    const s = store();
    s.ingest([game({ start: NOW - 3 * H, snapshot: { state: 'live', progress: {}, scores: ['7', '3'], situation: null } })], NOW - 2 * H);
    s.ingest([game({ start: NOW - 3 * H, snapshot: { state: 'finished', progress: {}, scores: ['24', '21'], situation: null } })], NOW - 20 * 60000);
    for (const opts of [{ league: 'NFL' }, {}]) {
        const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', timezone: 'UTC', events: [], ...opts }).games[0];
        assert.equal(card.status, 'finished', JSON.stringify(opts));
        assert.deepEqual(card.scores, ['24', '21'], JSON.stringify(opts));
        assert.equal(card.freshness, 'fresh', 'clients draw the result');
    }
    const hidden = sportCards.buildDashboard(s, { now: NOW, userId: '1', timezone: 'UTC', events: [], league: 'NFL', spoilerFree: true }).games[0];
    assert.equal(hidden.scores, undefined, 'spoiler-free still hides it');
});
