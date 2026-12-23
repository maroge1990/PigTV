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
        DELETE FROM devices; DELETE FROM provider_accounts; DELETE FROM scheduled_recordings; DELETE FROM sport_fixture_reads;`);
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
    await pass(NOW + 45 * MIN);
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
    wrong.disk = low; await pass(NOW + 61 * MIN); assert.equal(asked.length, 2); // back within two hours
    await pass(NOW + 3 * HOUR); assert.equal(asked.length, 3); // and still so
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

test('only admins are told, and only they have the switches', async () => {
    device(anna, 2); await listen();
    wrong.disk = [{ key: 'disk:low', kind: 'diskLow', text: 'Nearly full.' }];
    await pass(NOW + MIN);
    assert.equal(asked.length, 1);
    assert.ok(!alerts.kindsFor(anna).some(k => k.group === 'system'));
    assert.deepEqual(alerts.kindsFor(mark).filter(k => k.group === 'system').map(k => k.id), ['providerDown', 'diskLow', 'subscriptionEnding', 'dataStale', 'newDevice', 'backupFailed']);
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

test('the real disk, guide and backup checks answer', () => {
    system.uptime.ms = uptime;
    assert.equal(real.backup(NOW), null); // this server has only just started
    system.uptime.ms = () => 10 * DAY;
    assert.deepEqual(real.backup(NOW).map(p => p.key), ['backup']); // no copy was ever made here
    process.env.PIGTV_DB_BACKUPS = '0'; assert.deepEqual(real.backup(NOW), []); delete process.env.PIGTV_DB_BACKUPS;
    const min = v => { const s = db.settings; return s.update({ minFreeSpaceGB: v }); };
    return min(0).then(() => { assert.deepEqual(real.disk(NOW), []); return min(1e9); })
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
