// The rules of scripts/web-compare.js: what counts as a difference between two versions of the web app. The comparison
// itself runs by hand (docs/TESTING.md). Each case here is one the first version let through (Codex on the web split).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http'), os = require('node:os');
const { Compare, Front, Memory, playAsked, tally, way } = require('../scripts/web-compare');

const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
const look = (over = {}) => ({ markup: '<p>', noise: [], asked: [], unknown: [], ...over });
/** A comparison whose two sides show what they are given; `act` decides whether a step works. */
function compare(sides = [look(), look()], url = 'http://x/#live') {
    const fronts = ['ref', 'cand'].map((name, i) => ({ name, base: 'http://x', epoch: 0, shown: sides[i] }));
    const c = new Compare({ fronts, browser: null, time: 0, out: os.tmpdir() });
    c.views = async () => fronts.map(front => ({ front, page: { url: () => url }, look: async () => ({ ...front.shown }), close: async () => {} }));
    c.note = (name, diffs) => { c.count.steps++; c.report.push({ name, diffs }); };
    return c;
}

test('a step that fails is a difference, also when it fails on both sides', async () => {
    const c = compare();
    await way(c, 'live', {}, [['press', async () => { throw new Error('no such button'); }], ['fine', async () => {}]]);
    assert.deepEqual(c.report.map(r => r.diffs.length), [2, 0]);
    assert.match(c.report[0].diffs.join('\n'), /did not work on ref: no such button[\s\S]*did not work on cand/);
});

test('a control one size does not have is left out by name, not by failing', async () => {
    const c = compare(), ran = [];
    await way(c, 'live', { size: 'phone' }, [['fold', async () => ran.push('fold'), {}, o => o.size !== 'phone'], ['open', async () => ran.push('open')]]);
    assert.deepEqual(ran, ['open', 'open']);
    assert.deepEqual(c.report.map(r => r.name), ['live: open']);
});

test('two blank pages are not a match', async () => {
    const c = compare(undefined, 'about:blank');
    await way(c, 'sport', {}, [['back', async () => {}]]);
    assert.match(c.report[0].diffs[0], /has left the app/);
});

test('one request more of the same is a difference', () => {
    const c = compare(), asked = n => look({ asked: tally(Array(n).fill('POST /api/favorites {}')) });
    assert.equal(c.differences([asked(1), asked(1)]).length, 0);
    assert.equal(c.differences([asked(1), asked(2)]).length, 2);
});

test('every request is written down with its whole body, the playback ones too', async () => {
    const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end('{}'); }); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const front = new Front('ref', os.tmpdir(), { server: { base: `http://127.0.0.1:${server.address().port}` } }, new Memory(), true);
    await front.start();
    try {
        const body = JSON.stringify({ long: 'x'.repeat(400), last: 1 });
        for (const [method, url] of [['POST', '/api/playback/resolve'], ['DELETE', '/api/transcode/abc'], ['PUT', '/api/recordings/4/position'], ['PUT', '/api/settings']])
            await (await fetch(front.base + url, { method, body })).text();
        assert.deepEqual(front.asked, [`POST /api/playback/resolve ${body}`, `DELETE /api/transcode/abc ${body}`, `PUT /api/recordings/4/position ${body}`, `PUT /api/settings ${body}`]);
        front.asked = [];
        await (await fetch(`${front.base}/api/auth/login`, { method: 'POST', body: '{"password":"secret-1"}' })).text();
        assert.doesNotMatch(front.asked[0], /secret/);
    } finally { front.stop(); server.closeAllConnections(); server.close(); }
});

test('a play: only ids, tokens, times and how often it reads over and over may differ', () => {
    const start = (id, ms, extra = '') => [`GET /api/transcode/${id}/stream.m3u8?token=${ms}aa`, `GET /api/transcode/${id}/seg000${ms}.m4s?token=x`,
        `POST /api/playback/client-event {"event":"play-start","strategy":"transcode","resolveMs":${ms}}`, `DELETE /api/transcode/${id}${extra}`];
    const a = playAsked(start('0123456789abcdef', 1)), b = playAsked([...start('fedcba9876543210', 7), 'GET /api/playback/conflict']);
    assert.deepEqual(a.asked, b.asked);
    assert.ok(!a.asked.some(l => /stream\.m3u8/.test(l)) && a.over.length === 2);
    assert.notDeepEqual(a.asked, playAsked(start('fedcba9876543210', 7, '?keep=1')).asked, 'another address');
    assert.notDeepEqual(a.asked, playAsked([...start('fedcba9876543210', 7), 'DELETE /api/transcode/fedcba9876543210']).asked, 'given back twice');
    assert.notDeepEqual(a.asked, playAsked(start('fedcba9876543210', 7).map(l => l.replace('"transcode"', '"direct"'))).asked, 'another way of playing');
});
