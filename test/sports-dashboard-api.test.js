const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const express=require('express');
const sandbox=fs.mkdtempSync(path.join(os.tmpdir(),'pigtv-dashboard-api-'));
fs.cpSync(path.join(__dirname,'../server'),path.join(sandbox,'server'),{recursive:true});
fs.copyFileSync(path.join(__dirname,'../package.json'),path.join(sandbox,'package.json'));
fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(sandbox,'node_modules'),'junction');
const load=p=>require(path.join(sandbox,'server',p));
process.env.JWT_SECRET='test-only-sports-dashboard-key-at-least-32-characters';
process.env.PIGTV_DB_BACKUPS='0';
const auth=load('auth'),db=load('db'),dashboard=load('services/sportsDashboard.mts');
let server,base,one,two,first,now;
before(async()=>{
    first=await db.users.create({username:'first',role:'viewer'});
    const second=await db.users.create({username:'second',role:'viewer'});
    one=auth.generateToken(first);two=auth.generateToken(second);
    load('services/sportPagePrefs.mts').setFollows(first.id,{sports:[{sport:'American football',leagues:['NFL']}]});
    load('services/sportPagePrefs.mts').setFollows(second.id,{sports:[{sport:'American football',leagues:['NFL']}]});
    load('db/recordingsDb.mts').initSchema(); // the front page reads the schedules for its recording marks
    load('services/sportsEvents.mts').stubs.eventsFor=async()=>{throw new Error('H1: reference eventsFor must not run on the serving loop');};
    dashboard.stubs.buildDashboard=()=>{throw new Error('H1: projection must run on its worker');};
    load('services/sportsEvents.mts').stubs.eventsResponse=async()=>({body:Buffer.from(JSON.stringify({events:[{id:'real-join',league:'NFL',title:'Chiefs v Bills',kind:'event',start:now-3600000,end:now+3600000,live:true,channels:[{sourceId:1,id:'pos_7',stableId:'stable7',name:'Sports HD',quality:'HD',providerPassword:'must-not-project'}]}]}))});
    now=Date.now();
    dashboard.store().ingest([{id:'espn:football/nfl:1',league:'NFL',title:'Chiefs v Bills',start:now-3600000,end:null,session:null,circuit:null,
        competitors:[{id:'12',name:'Chiefs',aliases:['Chiefs'],logo:null},{id:'2',name:'Bills',aliases:['Bills'],logo:null}],
        snapshot:{state:'live',progress:{clock:'5:00',period:2},scores:['17','14'],situation:{down:3}}}],now-100000);
    const app=express();app.use(express.json());app.use('/api/sports',load('routes/sports.mts').default);
    server=await new Promise((resolve,reject)=>{const s=app.listen(0,'127.0.0.1',err=>err?reject(err):resolve(s));});base=`http://127.0.0.1:${server.address().port}`;
});
after(async()=>{dashboard.stop();load('services/sportsEvents.mts').shutdown();if(server?.listening) await new Promise(r=>server.close(r));load('db/sqlite').getDb().close();fs.rmSync(sandbox,{recursive:true,force:true});});
async function request(url,token=one,body){const r=await fetch(base+url,{method:body?'PUT':'GET',headers:{...(token?{authorization:`Bearer ${token}`} : {}),'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,cache:r.headers.get('cache-control'),text:await r.text()};}

test('preferences authenticate and are open while the collector runs; with PIGTV_SPORTS_DASHBOARD=0 no collector starts',async()=>{
    // 0381 (D-39): the collector runs by default (the front page). 1161: the legacy /dashboard route is retired.
    delete process.env.PIGTV_SPORTS_DASHBOARD;
    assert.equal(dashboard.collectorEnabled(),true);
    // 0446: the front page applies the score delay, so its preferences are open whenever the collector runs.
    assert.equal((await request('/api/sports/preferences')).status,200);
    assert.equal((await request('/api/sports/preferences',null)).status,401);
    process.env.PIGTV_SPORTS_DASHBOARD='0';
    // Count every kind of work start() or a request could begin: score fetches, the 30 s timer and the worker.
    const espn=load('services/sportsScoresEspn.mts'),worker=load('services/sportsDashboardResponse.mts');
    const original={fetchJson:espn.stubs.fetchJson,response:worker.stubs.response,setInterval:global.setInterval},work=[];
    espn.stubs.fetchJson =async url=>{work.push(`fetch ${url}`);return {events:[]};};
    worker.stubs.response =async()=>{work.push('worker');throw new Error('disabled');};
    global.setInterval=(...args)=>{work.push('timer');const t=original.setInterval(...args);clearInterval(t);return t;};
    try {
        dashboard.start();
        assert.equal((await request('/api/sports/preferences')).status,404);
        await new Promise(setImmediate);
        assert.deepEqual(work,[]);
    } finally { dashboard.stop();Object.assign(espn.stubs, {fetchJson:original.fetchJson});worker.stubs.response =original.response;global.setInterval=original.setInterval; }
});
test('two devices for one account share preferences; other accounts cannot read/write them',async()=>{
    delete process.env.PIGTV_SPORTS_DASHBOARD;
    const a=await request('/api/sports/preferences');assert.equal(a.status,200);assert.match(a.cache,/private.*no-store/);
    const revision=JSON.parse(a.text).revision;
    assert.equal((await request('/api/sports/preferences',one,{avoidSpoilers:true,revision})).status,200);
    const paired=load('services/deviceAuth');
    // A second valid bearer for this account uses the same server-backed preference row.
    const pairing=paired.startPairing({name:'Second TV',platform:'tvOS'});
    paired.approvePairing(pairing.code,first,{});
    const secondDevice=paired.pollPairing(pairing.code).token;
    assert.equal(JSON.parse((await request('/api/sports/preferences',secondDevice)).text).avoidSpoilers,true);
    assert.equal(JSON.parse((await request('/api/sports/preferences',two)).text).avoidSpoilers,false);
    assert.equal((await request('/api/sports/preferences',one,{userId:'2',avoidSpoilers:false,revision:1})).status,400);
    assert.equal((await request('/api/sports/preferences',one,{avoidSpoilers:false,revision:0})).status,409);
    assert.ok(secondDevice,'a real paired-device token reads the same user preference');
});
test('the front page projects scores for the authenticated preference, on its worker, and never a provider secret',async()=>{
    // 1161: was the legacy /dashboard's test; the same projection (sportsDashboardResponse) serves the front page.
    delete process.env.PIGTV_SPORTS_DASHBOARD;
    assert.equal((await request('/api/sports/follows',one,{spoilerFree:true})).status,200); // the front page's Hide scores (C-R)
    const hidden=await request('/api/sports/front');assert.equal(hidden.status,200,hidden.text);assert.match(hidden.cache,/private.*no-store/);
    assert.doesNotMatch(hidden.text,/must-not-project/);
    const a=JSON.parse(hidden.text);const game=a.games.find(g=>g.id==='espn:football/nfl:1');
    assert.ok(game,hidden.text);assert.equal(game.scores,undefined,'scores hidden for the account that avoids spoilers');
    assert.equal(game.progress.clock,'5:00');
    assert.equal(game.channels[0].stableId,'stable7');
    assert.equal(game.channels[0].providerPassword,undefined);
    const shown=JSON.parse((await request('/api/sports/front',two)).text).games.find(g=>g.id==='espn:football/nfl:1');
    assert.deepEqual(shown?.scores,['17','14']);
});
test('preferences stay open with PIGTV_SPORTS_DASHBOARD=1 and fixtures off: the name searches still apply the saved delay',async()=>{
    process.env.PIGTV_SPORTS_DASHBOARD='1';process.env.PIGTV_SPORT_FIXTURES='0';
    try {
        assert.equal(dashboard.collectorEnabled(),false);
        const r=await request('/api/sports/preferences');assert.equal(r.status,200);
        const {revision}=JSON.parse(r.text);
        assert.equal((await request('/api/sports/preferences',one,{scoreDelaySeconds:120,revision})).status,200);
        assert.equal((await request('/api/sports/dashboard')).status,404,'the dashboard itself stays retired');
    } finally { delete process.env.PIGTV_SPORTS_DASHBOARD;delete process.env.PIGTV_SPORT_FIXTURES; }
});
