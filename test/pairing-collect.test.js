// Pairing (#664): how long a code lasts, that it is approved once, and the sign-in a device is given when it collects it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

process.env.PIGTV_DB_BACKUPS = '0';
process.env.JWT_SECRET ||= 'test-only-signing-key-not-used-outside-fixtures-12345';
const sandbox = serverSandbox('pairing-collect');
const load = (f) => require(path.join(sandbox, 'server', f));
const db = load('db.mts'), auth = load('auth.mts'), sqlite = load('db/sqlite.mts'), deviceAuth = load('services/deviceAuth.mts');
let admin;
before(async () => { admin = await db.users.create({ username: 'owner', passwordHash: 'x', role: 'admin' }); });
after(() => { sqlite.getDb().close(); removeSandbox(sandbox); });

test('pairing: a code lasts ten minutes, is approved once, and the sign-in made when it is collected lasts a year', async () => {
    const { code, expiresInSec } = deviceAuth.startPairing({ name: 'TV', platform: 'tvOS' });
    assert.equal(expiresInSec, 600);
    const row = () => sqlite.getDb().prepare('SELECT * FROM pairing_codes WHERE code = ?').get(code);
    assert.equal(row().expires_at - row().created_at, 600000);
    const { deviceId } = deviceAuth.approvePairing(code, await db.users.getById(admin.id));
    assert.throws(() => deviceAuth.approvePairing(code, admin), { status: 409 });
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM devices').get().n, 1);
    assert.doesNotMatch(String(row().token), /\./, 'no sign-in is kept in the database');
    const got = deviceAuth.pollPairing(code);
    assert.equal(got.status, 'approved');
    const claims = jwt.decode(got.token);
    assert.equal(claims.deviceId, deviceId);
    assert.equal(claims.exp - claims.iat, 365 * 86400);
    const req = { headers: { authorization: `Bearer ${got.token}` } };
    await new Promise((resolve, reject) => auth.requireAuth(req, { status: (n) => reject(new Error(`refused with ${n}`)) }, resolve));
    assert.equal(req.user.username, 'owner');
    assert.equal(deviceAuth.pollPairing(code).status, 'claimed');
});

test('pairing: a device removed, or signed out by a new password, before it collected its sign-in gets none', async () => {
    const paired = async () => { const { code } = deviceAuth.startPairing({}); return { code, ...deviceAuth.approvePairing(code, await db.users.getById(admin.id)) }; };
    const one = await paired();
    deviceAuth.revokeDevice(admin.id, one.deviceId);
    assert.deepEqual(deviceAuth.pollPairing(one.code), { status: 'expired' });
    const two = await paired();
    await db.users.update(admin.id, { passwordHash: 'y' });
    assert.deepEqual(deviceAuth.pollPairing(two.code), { status: 'expired' });
});

test('#655: a device whose answer was lost is handed its sign-in again, and nobody else is', async () => {
    const paired = async () => { const { code } = deviceAuth.startPairing({}); return { code, ...deviceAuth.approvePairing(code, await db.users.getById(admin.id)) }; };
    const tv = '10.0.0.5 PigTV/90 (tvOS 26.1; AppleTV14,1)';
    const one = await paired();
    assert.equal(deviceAuth.pollPairing(one.code, tv).status, 'approved');
    assert.equal(deviceAuth.pollPairing(one.code, '10.0.0.9 PigTV/90 (tvOS 26.1; AppleTV14,1)').status, 'claimed', 'another address');
    assert.equal(deviceAuth.pollPairing(one.code, null).status, 'claimed', 'nothing to tell it by');
    const again = deviceAuth.pollPairing(one.code, tv);
    assert.equal(again.status, 'approved');
    assert.equal(jwt.decode(again.token).deviceId, one.deviceId);
    deviceAuth.touchDevice(one.deviceId);
    assert.equal(deviceAuth.pollPairing(one.code, tv).status, 'claimed', 'it has used its sign-in');
    const two = await paired();
    deviceAuth.pollPairing(two.code, tv);
    const real = Date.now;
    try {
        Date.now = () => real() + 3 * 60e3;
        assert.equal(deviceAuth.pollPairing(two.code, tv).status, 'claimed', 'long after');
    } finally { Date.now = real; }
});
