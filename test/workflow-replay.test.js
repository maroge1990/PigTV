// The comparison rules of scripts/workflow-replay.js: what may differ between two servers doing the same jobs, and that
// nothing else passes. The jobs themselves run by hand (docs/TESTING.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diff, mask, Pairs, options, JOBS } = require('../scripts/workflow-replay');

const places = (a, b, pairs = new Pairs()) => diff(a, b, '', pairs).map(([where]) => where);
const UUID = n => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-${String(n).repeat(12)}`;

test('any changed, missing or added value is a difference, named by its place', () => {
    const a = { db: { t: [{ name: 'One', n: 1, on: null }] }, status: 200 };
    assert.deepEqual(places(a, structuredClone(a)), []);
    assert.deepEqual(places(a, { db: { t: [{ name: 'Two', n: 2, on: 0 }] }, status: 404 }), ['.db.t[0].name', '.db.t[0].n', '.db.t[0].on', '.status']);
    assert.deepEqual(places({ x: 1 }, { y: 1 }), ['.x', '.y']);
    assert.deepEqual(places([1, 2], [2, 1]), ['[0]', '[1]'], 'order counts');
    assert.deepEqual(places([1], [1, 2]), [''], 'and how many');
    assert.deepEqual(places({ n: 1 }, { n: '1' }), ['.n'], 'and the type');
});

test('a time may be a few seconds off, never more, and never something else', () => {
    const t = Date.UTC(2026, 11, 22);
    assert.deepEqual(places({ created_at: t }, { created_at: t + 5000 }), []);
    assert.deepEqual(places({ created_at: t }, { created_at: t + 7000 }), ['.created_at']);
    assert.deepEqual(places({ created_at: t }, { created_at: null }), ['.created_at']);
    assert.deepEqual(places({ since: 3 }, { since: 4 }), ['.since'], 'a small number is not a time');
    assert.deepEqual(places({ name: t }, { name: t + 1 }), ['.name'], 'only in a field that holds one');
});

test('random ids must match one to one everywhere they appear', () => {
    const pairs = new Pairs();
    assert.deepEqual(places({ sessionId: 'x1' }, { sessionId: 'y1' }, pairs), []);
    assert.deepEqual(places({ sessionId: 'x1' }, { sessionId: 'y2' }, pairs), ['.sessionId'], 'x1 is y1');
    assert.deepEqual(places({ sessionId: 'x2' }, { sessionId: 'y1' }, pairs), ['.sessionId']);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(2)}/a.ts` }, pairs), []);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(3)}/a.ts` }, pairs), ['.url']);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(2)}/b.ts` }, pairs), ['.url'], 'the rest of the text counts');
    assert.equal(mask(`a ${UUID(1)} b`)[0], 'a <id> b');
});

test('the options, and a job list that names real jobs', () => {
    assert.deepEqual(options(['--ref', 'main', '--only', 'play,signin']).only, ['signin', 'play'], 'in their own order');
    assert.ok(options(['--ref', 'main', '--ignore', '^db\\.x']).ignore[0].test('db.x'));
    assert.deepEqual(options(['--ref', 'main']).only, Object.keys(JOBS));
    assert.throws(() => options([]), /--ref/);
    assert.throws(() => options(['--ref', 'main', '--only', 'signin,plya']), /Unknown job plya/);
    assert.throws(() => options(['--ref', 'main', '--nope']), /Unknown option/);
});
