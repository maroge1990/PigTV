'use strict';
// Build 2 D10 (Codex high on the Apple batch): a reorder is an order-only change applied to the stored follows, so it
// never overwrites a follow or Hide scores another device saved after this one read them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-follows-order-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));

test('PUT follows { order }: reorders what is stored now; follows and spoilerFree saved meanwhile survive', async () => {
    console.log = () => {};
    const prefs = load('services/sportPagePrefs.mts');
    const user = await load('db').users.create({ username: 'mark', role: 'admin' });
    prefs.setFollows(user.id, { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'] }, { sport: 'Cricket', leagues: ['Cricket'] }, { sport: 'Golf', leagues: ['PGA Tour'] }] });
    // another device: Hide scores on and a team added, after this device read the list
    prefs.setFollows(user.id, { spoilerFree: true, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }, { sport: 'Cricket', leagues: ['Cricket'] }, { sport: 'Golf', leagues: ['PGA Tour'] }] });
    const after = prefs.setFollows(user.id, { order: ['Golf', 'Football'] });
    assert.deepEqual(after.sports.map(s => s.sport), ['Golf', 'Football', 'Cricket']);
    assert.equal(after.spoilerFree, true);
    assert.deepEqual(after.sports.find(s => s.sport === 'Football').teams, ['Arsenal']);
    // names not followed are ignored; a twice-listed name, a non-list and order with sports are 400s
    assert.deepEqual(prefs.setFollows(user.id, { order: ['Tennis', 'Cricket'] }).sports.map(s => s.sport), ['Cricket', 'Golf', 'Football']);
    for (const bad of [{ order: ['Golf', 'Golf'] }, { order: 'Golf' }, { order: [1] }, { order: ['Golf'], sports: [] },
        { order: ['Golf'], spoilerFree: false }]) {
        assert.throws(() => prefs.setFollows(user.id, bad), e => e.status === 400, JSON.stringify(bad));
    }
    // Codex on 1022: a rejected order with a stale spoilerFree leaves Hide scores and the order as they were
    const kept = prefs.follows(user.id);
    assert.equal(kept.spoilerFree, true);
    assert.deepEqual(kept.sports.map(s => s.sport), ['Cricket', 'Golf', 'Football']);
});

test("1.6.1 A3: an order-only or Hide-scores-only save starts no sport rebuild; a league or team change does", async () => {
    console.log = () => {};
    const prefs = load("services/sportPagePrefs.mts");
    const events = load("services/sportsEvents.mts");
    let rebuilds = 0;
    const real = events.stubs.followsChanged;
    events.stubs.followsChanged = () => { rebuilds++; };
    try {
        const user = await load("db").users.create({ username: "a3", role: "viewer" });
        prefs.setFollows(user.id, { sports: [{ sport: "Football", leagues: ["EPL"] }, { sport: "Golf", leagues: ["PGA Tour"] }] });
        assert.equal(rebuilds, 1, "the first follows change what is sport");
        prefs.setFollows(user.id, { order: ["Golf", "Football"] });
        prefs.setFollows(user.id, { spoilerFree: true });
        prefs.setFollows(user.id, { sports: [{ sport: "Golf", leagues: ["PGA Tour"] }, { sport: "Football", leagues: ["EPL"] }] });
        assert.equal(rebuilds, 1, "order and Hide scores leave the followed leagues as they were");
        prefs.setFollows(user.id, { sports: [{ sport: "Golf", leagues: ["PGA Tour"] }, { sport: "Football", leagues: ["EPL"], teams: ["Arsenal"] }] });
        assert.equal(rebuilds, 2, "a followed team is a change");
        prefs.setFollows(user.id, { sports: [{ sport: "Golf", leagues: ["PGA Tour"] }] });
        assert.equal(rebuilds, 3, "an unfollowed league is a change");
    } finally { events.stubs.followsChanged = real; }
});
