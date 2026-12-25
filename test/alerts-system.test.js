const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// App alerts about the server (C-AD), for admins: the real services over a sandboxed database, a push key made here and a
// stand-in for Apple's push service. What the disk, the guide and the backups folder say is set here; the provider's
// breaker, the subscription dates, the fixtures' reads and the devices are the real ones.
process.env.TZ = 'Australia/Melbourne';
delete process.env.PIGTV_DB_BACKUPS; delete process.env.PIGTV_PUSH_KEY_FILE; delete process.env.PIGTV_PUSH_TOPIC;
const sandbox = serverSandbox('alerts-system');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const alerts = load('services/alerts.mts');
const system = load('services/alertSystem.mts');
const alertDevices = load('services/alertDevices.mts');
const deviceAuth = load('services/deviceAuth.mts');
const pushSend = load('services/pushSend.mts');
const routing = load('services/providerRouting.mts');
const accounts = load('services/providerAccounts.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');
const real = { ...system.probes }, uptime = system.uptime.ms;

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const noon = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(12, 0, 0, 0); return d.getTime(); };
const NOW = noon();
let apple, asked = [], mark, anna, main, spare, wrong;
const texts = () => asked.map(a => a.body.aps.alert.body);
const pass = at => alerts.pass(() => at);
const device = (user, n, deviceId = null) => alertDevices.register({ installId: `i${n}`, userId: user.id, epoch: 0, deviceId, token: `${n}`.padStart(4, '0'), name: null, platform: 'iPhone', on: true });

before(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
        let text = '';
        stream.setEncoding('utf8'); stream.on('data', d => { text += d; });
        stream.on('end', () => { asked.push({ token: headers[':path'].split('/').at(-1), body: JSON.parse(text) }); stream.respond({ ':status': 200 }); stream.end(); });
    });
    await new Promise(r => apple.listen(0, '127.0.0.1', r));
    pushSend.tuning.origin = `http://127.0.0.1:${apple.address().port}`;
    fs.mkdirSync(path.join(sandbox, 'data/push'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'data/push/AuthKey_ABCDE12345.p8'), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    process.env.PIGTV_PUSH_TEAM_ID = 'TEAM123456';
    mark = await db.users.create({ username: 'mark', passwordHash: 'x', role: 'admin' });
    anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    main = await db.sources.create({ type: 'xtream', name: 'SecretTV', url: 'http://secret.example', username: 'u', password: 'p', role: 'primary' });
    spare = await db.sources.create({ type: 'xtream', name: 'OtherTV', url: 'http://other.example', username: 'u', password: 'p', role: 'backup' });
    initSchema();
});
after(() => { apple.close(); sqlite.getDb().close(); removeSandbox(sandbox); });
beforeEach(() => {
    asked = []; wrong = { disk: [], guide: [], backup: [] };
    Object.assign(system.probes, real);
    for (const k of Object.keys(wrong)) system.probes[k] = () => wrong[k];
    system.uptime.ms = () => 10 * DAY;
    alerts._reset(); system._reset(); routing.reset();
    sqlite.getDb().exec(`DELETE FROM push_devices; DELETE FROM alert_prefs; DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends; DELETE FROM alert_episodes; DELETE FROM alert_games;
        DELETE FROM devices; DELETE FROM provider_accounts; DELETE FROM scheduled_recordings; DELETE FROM sport_fixture_reads; DELETE FROM sync_status; DELETE FROM meta WHERE key LIKE 'groups_gone:%';`);
    // quiet hours are off until asked for; most of what is here is about them on
    for (const u of [mark, anna]) alertDevices.setPrefs(u.id, { quietHours: { on: true } });
});
const listen = async (at = NOW) => { device(mark, 1); await pass(at); assert.deepEqual(asked, []); };
const fail = (id, at) => { for (const c of ['a', 'b', 'c', 'd', 'e']) routing.noteProviderFailure(id, c, at); assert.notEqual(routing.providerState(id, at), 'up'); };

test('a provider down is told after ten minutes, once, and once more when it works again, by its part and never its name', async () => {
    await listen();
    fail(main.id, NOW + MIN);
    await pass(NOW + MIN); await pass(NOW + 5 * MIN); fail(main.id, NOW + 9 * MIN); await pass(NOW + 10 * MIN); assert.deepEqual(asked, []);
    await pass(NOW + 11 * MIN); await pass(NOW + 12 * MIN);
    assert.deepEqual(texts(), ['Your main TV provider is not working.']);
    routing.noteProviderSuccess(main.id);
    await pass(NOW + 13 * MIN); await pass(NOW + 22 * MIN); assert.equal(asked.length, 1); // it may only look so
    await pass(NOW + 23 * MIN); await pass(NOW + 24 * MIN);
    assert.deepEqual(texts().slice(1), ['The TV provider that was down works again.']);
    assert.ok(!JSON.stringify(asked).includes('SecretTV'));
    assert.equal(asked[0].body.aps['thread-id'], 'system');
});

test('a short fault says nothing, nor does its end; a restart does not claim a provider works again', async () => {
    await listen();
    fail(spare.id, NOW + MIN); await pass(NOW + MIN); routing.noteProviderSuccess(spare.id); await pass(NOW + 5 * MIN);
    await pass(NOW + 20 * MIN); assert.deepEqual(asked, []);
    fail(spare.id, NOW + 30 * MIN); await pass(NOW + 30 * MIN); fail(spare.id, NOW + 39 * MIN); await pass(NOW + 41 * MIN);
    assert.deepEqual(texts(), ['A backup TV provider is not working.']);
    routing.reset(); system._reset(); alerts._reset(); // a restart: the faults are forgotten
    await pass(NOW + 45 * MIN); await pass(NOW + 165 * MIN);
    assert.equal(asked.length, 1);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM alert_episodes').get().n, 0);
});

test('a provider nobody has tried since it failed is not said to be down, nor to work again', async () => {
    await listen();
    fail(main.id, NOW + MIN); // rests for three minutes, then waits for someone to play
    for (let m = 1; m < 90; m++) await pass(NOW + m * MIN);
    assert.deepEqual(asked, []);
    fail(main.id, NOW + 90 * MIN); // it failed again: ten minutes from now
    await pass(NOW + 90 * MIN); await pass(NOW + 95 * MIN); fail(main.id, NOW + 98 * MIN); assert.deepEqual(asked, []);
    await pass(NOW + 100 * MIN); assert.deepEqual(texts(), ['Your main TV provider is not working.']);
    for (let m = 101; m < 200; m++) await pass(NOW + m * MIN); // told, and untried since: still open
    assert.equal(asked.length, 1);
    routing.noteProviderSuccess(main.id); await pass(NOW + 200 * MIN); await pass(NOW + 210 * MIN);
    assert.deepEqual(texts().slice(1), ['The TV provider that was down works again.']);
});

test('a provider switched off while it is down is no problem any more, and does not work again', async () => {
    await listen();
    fail(spare.id, NOW + MIN); await pass(NOW + MIN); fail(spare.id, NOW + 9 * MIN); await pass(NOW + 11 * MIN);
    assert.equal(asked.length, 1);
    await db.sources.update(spare.id, { enabled: false });
    try { await pass(NOW + 12 * MIN); await pass(NOW + 30 * MIN); } finally { await db.sources.update(spare.id, { enabled: true }); }
    assert.equal(asked.length, 1);
});

test('a problem that comes and goes is told once, and once more when it has stayed away', async () => {
    await listen();
    const low = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }], stop = [{ key: 'disk:stop', kind: 'diskLow', text: 'Too full.' }];
    for (let m = 1; m <= 40; m++) { wrong.disk = m % 2 ? [...low, ...stop] : []; await pass(NOW + m * MIN); }
    assert.deepEqual(texts(), ['Nearly full. Too full.']);
    wrong.disk = [];
    for (let m = 41; m <= 60; m++) await pass(NOW + m * MIN);
    assert.deepEqual(texts().slice(1), ['The server’s disk has room again.']);
    wrong.disk = [...low, ...stop]; await pass(NOW + 61 * MIN);
    assert.deepEqual(texts().slice(2), ['Nearly full.']); // said to be over, so it is news; the other's end was never said
    await pass(NOW + 3 * HOUR); assert.deepEqual(texts().slice(3), ['Too full.']); // two hours on
});

test('one good look as an alert is due does not lose it', async () => {
    const full = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }], quiet = user => alertDevices.setPrefs(user.id, { quietHours: { on: false } });
    await listen();
    wrong.disk = full; await pass(NOW + 18 * HOUR); // 6 am: held
    wrong.disk = []; await pass(NOW + 18.5 * HOUR);
    wrong.disk = full; await pass(NOW + 18.5 * HOUR + MIN); await pass(NOW + 19 * HOUR);
    assert.deepEqual(texts(), ['Nearly full.']);
    const other = await db.users.create({ username: 'third', passwordHash: 'x', role: 'admin' });
    try { // told to one admin already, held for the other
        sqlite.getDb().exec('DELETE FROM alerts; DELETE FROM alert_sends; DELETE FROM alert_episodes; DELETE FROM alert_facts WHERE key NOT LIKE \'baseline:%\'');
        device(other, 5); quiet(other); asked = [];
        await pass(NOW + DAY + 11 * HOUR); assert.deepEqual(asked.map(a => a.token), ['0005']);
        wrong.disk = []; await pass(NOW + DAY + 19 * HOUR);
        wrong.disk = full; await pass(NOW + DAY + 19 * HOUR + MIN);
        assert.deepEqual(asked.map(a => a.token), ['0005', '0001']);
        wrong.disk = []; await pass(NOW + DAY + 20 * HOUR); await pass(NOW + DAY + 21 * HOUR);
        assert.deepEqual(texts().slice(2), Array(2).fill('The server’s disk has room again.'));
    } finally { await db.users.delete(other.id); }
});

test('a provider told as down that fails again after a restart is told once it works again; one that does not is forgotten', async () => {
    const down = async at => { fail(main.id, at); await pass(at); fail(main.id, at + 9 * MIN); await pass(at + 10 * MIN); };
    const restart = () => { routing.reset(); system._reset(); alerts._reset(); };
    await listen(); await down(NOW + MIN);
    assert.equal(asked.length, 1);
    restart(); await pass(NOW + 20 * MIN); await pass(NOW + 40 * MIN);
    await down(NOW + 50 * MIN); assert.equal(asked.length, 1); // the same trouble
    routing.noteProviderSuccess(main.id); await pass(NOW + 70 * MIN); await pass(NOW + 80 * MIN);
    assert.deepEqual(texts().slice(1), ['The TV provider that was down works again.']);
    await down(NOW + 3 * HOUR); assert.equal(asked.length, 3);
    restart(); await pass(NOW + 4 * HOUR); await pass(NOW + 6 * HOUR); await pass(NOW + 6 * HOUR + MIN);
    assert.equal(asked.length, 3);
    await down(NOW + 7 * HOUR); assert.equal(asked.length, 4); // a new one
});

test('the end of a problem goes to who was told of it, if still an admin', async () => {
    const other = await db.users.create({ username: 'second', passwordHash: 'x', role: 'admin' });
    try {
        await listen(); device(other, 5);
        wrong.disk = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }]; await pass(NOW + MIN);
        assert.deepEqual(asked.map(a => a.token).sort(), ['0001', '0005']);
        asked = [];
        await db.users.update(other.id, { role: 'viewer' });
        wrong.disk = []; await pass(NOW + 2 * MIN); await pass(NOW + 13 * MIN);
        assert.deepEqual(asked.map(a => a.token), ['0001']);
    } finally { await db.users.delete(other.id); }
});

test('a restart just as a problem is found over does not lose the news', async () => {
    await listen();
    wrong.disk = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }]; await pass(NOW + MIN);
    wrong.disk = []; await pass(NOW + 2 * MIN);
    const found = system.facts(NOW + 12 * MIN, { admins: [String(mark.id)], users: [String(mark.id)] }); // and it stops before that is written down
    assert.equal(found.filter(f => f.item.over).length, 1);
    system._reset(); alerts._reset(); await pass(NOW + 13 * MIN); await pass(NOW + 14 * MIN);
    assert.deepEqual(texts(), ['Nearly full.', 'The server’s disk has room again.']);
});

test('devices paired in one night are an alert each, and none hears of itself', async () => {
    const pairOne = async (name, n) => { const { code } = deviceAuth.startPairing({ name, platform: 'iOS' }); const { deviceId } = deviceAuth.approvePairing(code, await db.users.getById(mark.id)); await alerts.paired(); device(mark, n, deviceId); };
    await listen(Date.now());
    const soon = m => { const d = new Date(Date.now() + m * MIN); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    alertDevices.setPrefs(mark.id, { quietHours: { on: true, from: soon(-60), to: soon(60) } });
    await pairOne('First', 2); await pairOne('Second', 3); await pass(Date.now());
    assert.deepEqual(asked, []);
    await pass(Date.now() + 61 * MIN);
    assert.deepEqual(asked.map(a => `${a.token} ${/“(\w+)”/.exec(a.body.aps.alert.body)[1]}`).sort(), ['0001 First', '0001 Second', '0002 Second']);
});

test('the disk is read off the main thread, and one that does not answer holds no look up for long', async () => {
    system.probes.disk = real.disk;
    const own = fs.promises.statfs, sync = fs.statfsSync;
    let blocked = 0;
    fs.statfsSync = (...a) => { blocked++; return sync(...a); };
    fs.promises.statfs = () => new Promise(() => {});
    try {
        await listen(); assert.equal(real.disk(NOW), null); // it cannot tell
        wrong.guide = [{ key: 'guide:1', kind: 'dataStale', text: 'No guide.' }]; await pass(NOW + MIN);
        assert.deepEqual([texts(), blocked], [['No guide.'], 0]);
    } finally { fs.promises.statfs = own; fs.statfsSync = sync; }
});

const status = (id, type, value) => sqlite.getDb().prepare('INSERT OR REPLACE INTO sync_status (source_id, type, last_sync, status) VALUES (?, ?, 0, ?)').run(id, type, value);

test('#679: a channel list or guide held or failing is told after a day, through the tries in between, once, and when it updates again', async () => {
    await listen();
    status(main.id, 'all', 'success'); status(main.id, 'epg', 'held'); status(spare.id, 'epg', 'error'); // a backup's guide is not read
    await pass(NOW + MIN);
    for (const [h, value] of [[1, 'syncing'], [1.1, 'error'], [5, 'held'], [23.9, 'syncing']]) { status(main.id, 'epg', value); await pass(NOW + h * HOUR); }
    await pass(NOW + DAY + 2 * MIN); assert.deepEqual(asked, [], 'being tried just now');
    status(main.id, 'epg', 'held');
    await pass(NOW + DAY + 3 * MIN); await pass(NOW + DAY + 4 * MIN); await pass(NOW + 3 * DAY);
    assert.deepEqual(texts(), ['Your main TV provider’s guide has not updated for a day: new ones are held back. See Settings, Providers.']);
    assert.deepEqual([asked[0].body.aps.alert.title, asked[0].body.pigtv.kind], ['Channels and guide', 'updates']);
    status(main.id, 'epg', 'success'); await pass(NOW + 3 * DAY + MIN); await pass(NOW + 3 * DAY + 12 * MIN);
    assert.deepEqual(texts().slice(1), ['Your main TV provider’s guide is updating again.']);
});

test('#679: of two guides that fail, the one that updates again is named apart; one whose address was taken away is not updating', async () => {
    const other = await db.sources.create({ type: 'epg', name: 'Guide', url: 'http://guide.example/x.xml' });
    try {
        await listen();
        status(main.id, 'epg', 'error'); status(other.id, 'all', 'error');
        await pass(NOW + MIN); await pass(NOW + DAY + MIN);
        assert.deepEqual(texts(), ['Your main TV provider’s guide has not updated for a day: every try has failed. See Settings, Providers. A separate TV guide has not updated for a day: every try has failed. See Settings, Providers.']);
        status(other.id, 'all', 'success'); await pass(NOW + DAY + 2 * MIN); await pass(NOW + DAY + 13 * MIN);
        assert.deepEqual(texts().slice(1), ['A separate TV guide is updating again.']);
        sqlite.getDb().prepare("DELETE FROM sync_status WHERE source_id = ? AND type = 'epg'").run(main.id);
        await pass(NOW + DAY + 20 * MIN); await pass(NOW + DAY + 40 * MIN);
        assert.equal(asked.length, 2);
    } finally { await db.sources.delete(other.id); }
});

test('#679: an update that fails for less than a day says nothing; a provider switched off since is not updating again', async () => {
    await listen();
    status(spare.id, 'all', 'error'); await pass(NOW + MIN);
    status(spare.id, 'all', 'success'); await pass(NOW + 20 * HOUR);
    status(spare.id, 'all', 'error'); await pass(NOW + 21 * HOUR); await pass(NOW + 30 * HOUR); assert.deepEqual(asked, []);
    await pass(NOW + 46 * HOUR);
    assert.deepEqual(texts(), ['A backup TV provider’s channel list has not updated for a day: every try has failed. See Settings, Providers.']);
    await db.sources.update(spare.id, { enabled: false });
    try { await pass(NOW + 47 * HOUR); await pass(NOW + 48 * HOUR); assert.equal(asked.length, 1); } finally { await db.sources.update(spare.id, { enabled: true }); }
});

test('#679: groups gone from a provider list are told by name, those of one update together, once', async () => {
    const put = groups => sqlite.getDb().prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(`groups_gone:${main.id}`, JSON.stringify(groups));
    await listen();
    put([{ id: 'a', name: 'UK Sport', channels: 1, at: NOW + MIN }]);
    await pass(NOW + 2 * MIN); await pass(NOW + 3 * MIN);
    assert.deepEqual(texts(), ['A group you show is no longer in your TV provider’s list: “UK Sport”, with 1 channel.']);
    put(['UK Sport', 'Kids', 'News', 'Films'].map((name, i) => ({ id: name, name, channels: 10 + i, at: NOW + 9 * MIN })));
    await pass(NOW + 10 * MIN); await pass(NOW + 11 * MIN);
    assert.deepEqual(texts().slice(1), ['4 groups you show are no longer in your TV provider’s list: “UK Sport”, “Kids” and 2 more, with 46 channels in all.']);

    const night = noon() + 11 * HOUR; // quiet hours
    put([{ id: 'a', name: 'Sport', channels: 5, at: night }, { id: 'b', name: 'News', channels: 6, at: night }]);
    await pass(night + MIN);
    put([{ id: 'b', name: 'News', channels: 6, at: night }]);
    await pass(night + 9 * HOUR);
    assert.deepEqual(texts().slice(2), ['A group you show is no longer in your TV provider’s list: “News”, with 6 channels.']);
});

test('only admins are told, and only they have the switches', async () => {
    device(anna, 2); await listen();
    wrong.disk = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }];
    await pass(NOW + MIN);
    assert.equal(asked.length, 1);
    assert.ok(!alerts.kindsFor(anna).some(k => k.group === 'system'));
    assert.deepEqual(alerts.kindsFor(mark).filter(k => k.group === 'system').map(k => k.id), ['providerDown', 'diskLow', 'subscriptionEnding', 'dataStale', 'updates', 'newDevice', 'backupFailed', 'recorderOff']);
});

test('a problem that lasts is said again each day only while a recording is due', async () => {
    await listen();
    wrong.guide = [{ key: 'guide:1', kind: 'dataStale', text: 'No guide.' }];
    await pass(NOW + MIN); await pass(NOW + DAY + 2 * MIN);
    assert.equal(asked.length, 1);
    scheduled.create({ title: 'x', description: null, source_id: main.id, channel_item_id: 'c', channel_name: 'x', channel_logo: null, program_start: NOW + DAY + 5 * HOUR, program_end: NOW + DAY + 6 * HOUR, pre_buffer_min: 0, post_buffer_min: 0, created_by: mark.id, created_at: NOW });
    await pass(NOW + DAY + 3 * MIN); await pass(NOW + DAY + 4 * MIN);
    assert.deepEqual(texts(), ['No guide.', 'No guide.']);
});

test('a problem mended before its alert could go out is not told, nor its end; a part that cannot tell changes nothing', async () => {
    await listen();
    wrong.backup = [{ key: 'backup', kind: 'backupFailed', text: 'No backup.' }];
    await pass(NOW + 11 * HOUR); // 11 pm: held
    wrong.backup = []; await pass(NOW + 15 * HOUR); await pass(NOW + 20 * HOUR);
    assert.deepEqual(asked, []);
    wrong.backup = [{ key: 'backup', kind: 'backupFailed', text: 'No backup.' }]; await pass(NOW + 21 * HOUR);
    wrong.backup = null; await pass(NOW + 22 * HOUR);
    assert.deepEqual(texts(), ['No backup.']);
    wrong.backup = []; await pass(NOW + 23 * HOUR); await pass(NOW + 23 * HOUR + 10 * MIN);
    assert.deepEqual(texts(), ['No backup.', 'Backups are being made again.']);
});

test('a subscription is told seven days before it ends and one day before', async () => {
    const at = NOW + 9 * DAY;
    sqlite.getDb().prepare('INSERT INTO provider_accounts (source_id, exp_date, checked_at, ok) VALUES (?, ?, ?, 1)').run(main.id, at, NOW);
    await listen();
    for (let d = 1; d < 10; d++) await pass(NOW + d * DAY);
    assert.equal(asked.length, 2);
    assert.match(texts()[0], /^Your main TV provider’s subscription ends on \w{3} \d+ \w+\.$/);
});

test('#565: a subscription that comes to its last week after a failed first look is still told', async () => {
    const at = Date.now();
    alertDevices.setPrefs(mark.id, { quietHours: { on: false } }); // whatever the time now
    sqlite.getDb().prepare('INSERT INTO provider_accounts (source_id, exp_date, checked_at, ok) VALUES (?, ?, ?, 1)').run(main.id, at + 7 * DAY + 30e3, at);
    device(mark, 1);
    sqlite.getDb().exec('ALTER TABLE alert_episodes RENAME TO alert_episodes_away'); // the looks fail
    try { await alerts.joined(at); await pass(at); } finally { sqlite.getDb().exec('ALTER TABLE alert_episodes_away RENAME TO alert_episodes'); }
    await pass(at + MIN);
    assert.equal(asked.length, 1);
    assert.match(texts()[0], /subscription ends on/);
});

test('a new device is told to admins, but not to whoever holds it; what was there before is not told', async () => {
    const pairOne = async (user, name) => { const { code } = deviceAuth.startPairing({ name, platform: 'tvOS' }); return deviceAuth.approvePairing(code, await db.users.getById(user.id)).deviceId; };
    await pairOne(mark, 'Old');
    await listen(Date.now());
    const own = await pairOne(mark, 'My iPad'); device(mark, 2, own);
    alertDevices.setPrefs(mark.id, { quietHours: { on: false } });
    await pass(Date.now()); await pass(Date.now() + MIN);
    const tail = ' can now use your PigTV server. If that wasn’t you, remove it in Settings.';
    assert.deepEqual(asked.map(a => a.token), ['0001']); // the device that was paired is not told of itself, the account's others are
    assert.deepEqual(texts(), [`“My iPad”${tail}`]);
    asked = [];
    await pairOne(anna, 'Kitchen'); await pass(Date.now() + 2 * MIN);
    assert.deepEqual(asked.map(a => a.token).sort(), ['0001', '0002']);
});

test('a new device is written down as it is paired, and goes by the switches and quiet hours the account has without it', async () => {
    const auth = load('auth.mts'), express = require('express'), app = express();
    app.use(express.json()); app.use('/api/devices', load('routes/devices.mts').default); app.use('/api/alerts', load('routes/alerts.mts').default);
    const http = app.listen(0, '127.0.0.1'); await new Promise(r => http.once('listening', r));
    const put = async (token, url, method, body) => { const r = await fetch(`http://127.0.0.1:${http.address().port}/api/${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(r.status, 200); return r.json(); };
    const pair = async () => { const { code } = deviceAuth.startPairing({ name: 'Phone', platform: 'iOS' }); await put(admin, 'devices/pair/approve', 'POST', { code }); return deviceAuth.pollPairing(code).token; };
    const admin = auth.generateToken(await db.users.getById(mark.id)), at = Date.now();
    try {
        await listen(at); await put(admin, 'alerts', 'PUT', { quietHours: { on: false } });
        const told = async () => { asked = []; await pass(Date.now()); return asked.map(a => a.token); };
        const one = await pair();
        assert.equal(sqlite.getDb().prepare("SELECT COUNT(*) n FROM alerts WHERE kind = 'newDevice'").get().n, 1); // before any look
        await put(one, 'alerts', 'PUT', { kinds: { newDevice: false }, quietHours: { on: true, from: '00:00', to: '23:59' } });
        await put(one, 'alerts', 'PUT', { quietHours: { from: '00:01' } });
        assert.deepEqual(await told(), ['0001']);
        // the account's own choice counts, made before or after
        await put(admin, 'alerts', 'PUT', { kinds: { newDevice: true }, quietHours: { on: false } });
        const two = await pair(); await put(two, 'alerts', 'PUT', { kinds: { newDevice: false } }); await put(two, 'alerts', 'PUT', { kinds: { newDevice: true } });
        assert.deepEqual(await told(), ['0001']);
        const three = await pair(); await put(admin, 'alerts', 'PUT', { kinds: { newDevice: false } }); await put(three, 'alerts', 'PUT', { kinds: { newDevice: false } });
        assert.deepEqual(await told(), []);
        const four = await pair(); await put(four, 'alerts', 'PUT', { kinds: { newDevice: false } });
        assert.deepEqual(await told(), []);
        assert.deepEqual((await put(admin, 'alerts', 'PUT', { kinds: { newDevice: true } })).quietHours, { on: false, from: '00:01', to: '23:59' });
    } finally { http.close(); }
});

test('fixtures unread for a day count when a recording rule goes by them', async () => {
    load('services/recordingRules.mts').list();
    sqlite.getDb().prepare('INSERT INTO sport_fixture_reads (league, read_at, answered) VALUES (?, ?, 1)').run('AFL', NOW - 30 * HOUR);
    assert.deepEqual(real.fixtures(NOW), []); // no rule records from it
    load('services/sportPagePrefs.mts').setFollows(mark.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: [] }] });
    sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'AFL', 1, 1)").run();
    assert.deepEqual(real.fixtures(NOW).map(p => p.key), ['fixtures']);
    assert.deepEqual(real.fixtures(NOW - 10 * HOUR), []);
    system.uptime.ms = () => HOUR;
    assert.equal(real.fixtures(NOW), null); // it has not had the time to ask
});

test('fixtures unread for three days are told once more, as critical, whatever is due; their end once', async () => {
    const reads = at => sqlite.getDb().prepare('INSERT OR REPLACE INTO sport_fixture_reads (league, read_at, answered) VALUES (?, ?, 1)').run('AFL', at);
    load('services/recordingRules.mts').list();
    load('services/sportPagePrefs.mts').setFollows(mark.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: [] }] });
    if (!sqlite.getDb().prepare("SELECT 1 FROM recording_rules WHERE match = 'AFL'").get()) sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'AFL', 1, 1)").run();
    // (all by day: nothing is sent in the quiet hours)
    const STALE = 'Sport fixtures are not updating. A game that moves may not be recorded.', CRITICAL = /^Critical: .*three days/, OVER = 'Sport fixtures are updating again.';
    reads(NOW); await listen();
    await pass(NOW + 25 * HOUR); await pass(NOW + 50 * HOUR); await pass(NOW + 71 * HOUR);
    assert.deepEqual(texts(), [STALE]);
    await pass(NOW + 73 * HOUR); await pass(NOW + 73 * HOUR + MIN); await pass(NOW + 90 * HOUR); await pass(NOW + 100 * HOUR);
    assert.equal(asked.length, 2); assert.match(texts()[1], CRITICAL);
    reads(NOW + 101 * HOUR); await pass(NOW + 101 * HOUR); await pass(NOW + 101 * HOUR + 11 * MIN); await pass(NOW + 102 * HOUR);
    assert.deepEqual(texts().slice(2), [OVER]);

    // alerts first switched on in the middle of it: the critical one alone, and its end
    asked = []; sqlite.getDb().exec('DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends; DELETE FROM alert_episodes; DELETE FROM push_devices');
    const later = NOW + 192 * HOUR;
    reads(later); await listen(later);
    await pass(later + 73 * HOUR);
    assert.equal(asked.length, 1); assert.match(texts()[0], CRITICAL);
    // one competition is read again, another only two days old: no longer critical, and not said to be over
    reads(later + 40 * HOUR); await pass(later + 74 * HOUR); await pass(later + 74 * HOUR + 11 * MIN);
    assert.ok(!texts().includes(OVER));
    reads(later + 75 * HOUR); await pass(later + 75 * HOUR); await pass(later + 75 * HOUR + 11 * MIN); await pass(later + 76 * HOUR);
    assert.equal(texts().filter(t => t === OVER).length, 1);
});

test('an outage is called critical once: not each day a recording is due, nor again as another competition passes three days', async () => {
    const d = sqlite.getDb(), read = (league, at) => d.prepare('INSERT OR REPLACE INTO sport_fixture_reads (league, read_at, answered) VALUES (?, ?, 1)').run(league, at);
    load('services/recordingRules.mts').list();
    load('services/sportPagePrefs.mts').setFollows(mark.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: [] }, { sport: 'Basketball', leagues: ['NBA'], teams: [] }] });
    d.prepare('DELETE FROM recording_rules').run();
    for (const l of ['AFL', 'NBA']) d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', ?, 1, 1)").run(l);
    const due = at => { d.prepare('DELETE FROM scheduled_recordings').run(); scheduled.create({ title: 'x', description: null, source_id: main.id, channel_item_id: 'c', channel_name: 'x', channel_logo: null, program_start: at, program_end: at + HOUR, pre_buffer_min: 0, post_buffer_min: 0, created_by: mark.id, created_at: NOW }); };
    const critical = () => texts().filter(t => /^Critical/.test(t)).length;
    read('AFL', NOW); read('NBA', NOW + 30 * HOUR); await listen();
    for (const h of [25, 50, 73, 97, 98]) { due(NOW + (h + 5) * HOUR); await pass(NOW + h * HOUR); }
    assert.equal(critical(), 1, 'a recording due each day');
    read('AFL', NOW + 98 * HOUR); // answered again; the NBA is not, for 69 hours
    for (const h of [99, 99.5, 103, 121, 122]) { due(NOW + (h + 5) * HOUR); await pass(NOW + h * HOUR); }
    assert.equal(critical(), 1, 'the NBA passes three days in the same outage');
    for (const l of ['AFL', 'NBA']) read(l, NOW + 122 * HOUR);
    await pass(NOW + 122 * HOUR + MIN); await pass(NOW + 122 * HOUR + 12 * MIN);
    assert.equal(texts().at(-1), 'Sport fixtures are updating again.');
    await pass(NOW + 122 * HOUR + 74 * HOUR);
    assert.equal(critical(), 2, 'another outage is told');
});

test('the real disk, guide and backup checks answer', () => {
    system.uptime.ms = uptime;
    assert.equal(real.backup(NOW), null); // this server has only just started
    system.uptime.ms = () => 10 * DAY;
    assert.deepEqual(real.backup(NOW).map(p => p.key), ['backup']); // no copy was ever made here
    process.env.PIGTV_DB_BACKUPS = '0'; assert.deepEqual(real.backup(NOW), []); delete process.env.PIGTV_DB_BACKUPS;
    const min = v => { const s = db.settings; return s.update({ minFreeSpaceGB: v }); };
    return system.fresh().then(() => min(0)).then(() => { assert.deepEqual(real.disk(NOW), []); return min(1e9); })
        .then(() => {
            assert.deepEqual(real.disk(NOW).map(p => p.key), ['disk:stop', 'disk:low']);
            // over only with a margin: free is 1.1 times what recordings must have
            const st = fs.statfsSync(sandbox), free = st.bavail * st.bsize / 1024 ** 3;
            return min(free / 1.1);
        })
        .then(() => {
            assert.deepEqual(real.disk(NOW).map(p => p.key), ['disk:low']);
            sqlite.getDb().prepare("INSERT INTO alert_episodes (key, kind, since, text, over) VALUES ('disk:stop', 'diskLow', 1, 'x', 0)").run();
            assert.deepEqual(real.disk(NOW).map(p => p.key), ['disk:stop', 'disk:low']);
        });
});
