const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #630: a guide entry that cannot be stored is left out, where it ended the whole update; a file that stops part-way is held.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('guide-bad-entries');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), { getDb } = load('db/sqlite.mts'), sync = load('services/syncService.mts').default;
const { parseXmltvDate } = load('services/epgParser.mts');

const H = 3600e3, CHANNELS = 40, EACH = 50;
const base = Math.floor(Date.now() / H) * H - H;
const at = ms => `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)} +0000`;
const entry = (channel, start, stop, title) => `<programme${start ? ` start="${start}"` : ''}${stop ? ` stop="${stop}"` : ''}${channel ? ` channel="${channel}"` : ''}><title>${title}</title></programme>`;
/** 2,000 good programmes named `title`, then `extra`; `end` is what follows them. */
function guide(title, extra = [], { end = '</tv>', first = '', each = EACH } = {}) {
    const lines = ['<?xml version="1.0"?>', '<tv>', first];
    for (let c = 0; c < CHANNELS; c++) lines.push(`<channel id="ch${c}"><display-name>Channel ${c}</display-name></channel>`);
    for (let c = 0; c < CHANNELS; c++) for (let i = 0; i < each; i++) lines.push(entry(`ch${c}`, at(base + i * H), at(base + (i + 1) * H), title));
    return [...lines, ...extra, end].join('\n');
}

let source, xml, server, address;
const listed = title => getDb().prepare('SELECT COUNT(*) AS n FROM epg_live WHERE title = ?').get(title).n;
const row = title => getDb().prepare('SELECT start_time AS start, end_time AS stop FROM epg_live WHERE title = ?').get(title);
const status = () => getDb().prepare("SELECT status, error FROM sync_status WHERE source_id = ? AND type = 'epg'").get(source.id);
/** Sync `text`; returns what the log says of entries left out. */
async function read(text, options) {
    xml = text;
    const warn = console.warn, said = [];
    console.warn = (...args) => said.push(args.join(' '));
    try { await sync.syncSource(source.id, options).catch(() => {}); } finally { console.warn = warn; }
    return said.find(line => line.includes('Guide entries left out')) || '';
}

before(async () => {
    server = http.createServer((req, res) => {
        if (req.url.startsWith('/guide')) return res.end(xml);
        res.end(['#EXTM3U', ...Array.from({ length: 5 }, (_, i) => `#EXTINF:-1 tvg-id="ch${i}" group-title="G",Channel ${i}\nhttp://p.invalid/live/u/p/${100 + i}.ts`)].join('\n'));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    address = `http://127.0.0.1:${server.address().port}`;
    source = await db.sources.create({ type: 'm3u', name: 'Main', url: `${address}/list.m3u`, epgUrl: `${address}/guide.xml` });
});
after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    try { getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
beforeEach(async () => {
    await read(guide('Old'), { acceptSmaller: true });
    assert.equal(listed('Old'), CHANNELS * EACH);
});

for (const [name, bad] of [
    ['a start that cannot be read', entry('ch1', 'soon', at(base + H), 'Bad')],
    ['no start', entry('ch1', '', at(base + H), 'Bad')],
    ['no channel', entry('', at(base), at(base + H), 'Bad')],
]) test(`one programme with ${name} is left out, the rest is saved`, async () => {
    const said = await read(guide('New', [bad]));
    assert.equal(listed('New'), CHANNELS * EACH, JSON.stringify(status()));
    assert.equal(status().status, 'success');
    assert.equal(row('Bad'), undefined);
    assert.match(said, /left out: 1 programmes/);
});

test('one guide channel without an id is left out, the others are saved', async () => {
    const said = await read(guide('New', [], { first: '<channel><display-name>Nobody</display-name></channel><channel id="late"><display-name>Late</display-name></channel>' }));
    assert.equal(status().status, 'success', JSON.stringify(status()));
    assert.ok(getDb().prepare("SELECT 1 FROM playlist_items WHERE type = 'epg_channel' AND item_id = 'late'").get());
    assert.match(said, /, 1 channels without an id/);
});

test('a programme without an end that can be read ends where the next one starts', async () => {
    const said = await read(guide('New', [
        entry('open', at(base), '', 'No end'), entry('open', at(base + 2 * H), 'later', 'Bad end'), entry('open', at(base + 3 * H), at(base + 4 * H), 'Next'),
        entry('gap', at(base), '', 'Before a gap'), entry('gap', at(base + 20 * H), '', 'Last'),
    ]));
    assert.deepEqual(row('No end'), { start: base, stop: base + 2 * H });
    assert.deepEqual(row('Bad end'), { start: base + 2 * H, stop: base + 3 * H });
    assert.equal(row('Before a gap'), undefined);
    assert.equal(row('Last'), undefined);
    assert.match(said, /, 2 without an end/);
});

test('a guide that stops part-way is held, and read once accepted', async () => {
    const whole = guide('New');
    const cut = whole.slice(0, Math.floor(whole.length * 0.9));
    await read(cut);
    assert.equal(listed('Old'), CHANNELS * EACH);
    assert.match(status().error, /^Held: the guide stops part-way/);
    await read(cut, { acceptSmaller: true });
    assert.equal(status().status, 'success');
    assert.ok(listed('New') > 0);
});

test('a provider that never sends the closing tag is not held for it', async () => {
    await read(guide('First', [], { end: '' }), { acceptSmaller: true });
    await read(guide('Second', [], { end: '' }));
    assert.equal(listed('Second'), CHANNELS * EACH);
    await read(guide('Third', [], { end: '</tv>\n<!-- made by a tool -->\n' }));
    const fourth = guide('Fourth');
    await read(fourth.slice(0, Math.floor(fourth.length * 0.9)));
    assert.equal(listed('Third'), CHANNELS * EACH, 'it sends one now');
});

test('a guide cut off is read when the one on screen has run out, and from another address', async () => {
    const cut = title => { const whole = guide(title); return whole.slice(0, Math.floor(whole.length * 0.95)); };
    try {
        await db.sources.update(source.id, { epgUrl: `${address}/guide2.xml` });
        await read(guide('Second', [], { end: '' }));
        assert.equal(listed('Second'), CHANNELS * EACH, 'nothing says this address ever sends the tag');
    } finally { await db.sources.update(source.id, { epgUrl: `${address}/guide.xml` }); }

    await read(guide('Third'));
    await read(cut('Fourth'));
    assert.equal(listed('Fourth'), 0);
    getDb().prepare('UPDATE epg_programs SET end_time = ?').run(Date.now() + H); // as time goes by
    load('services/guideReach.mts').forget(source.id);
    await read(cut('Fourth'));
    assert.ok(listed('Fourth') > CHANNELS * EACH * 0.9);
});

test('a guide that only lacks the closing tag is read', async () => {
    await read(guide('Fifth'));
    await read(guide('Sixth', [], { end: '' }));
    assert.equal(listed('Sixth'), CHANNELS * EACH);
});

test('a guide cut off is held though its channels list further ahead, also after one that only lacked the tag', async () => {
    const cut = (title, share) => { const whole = guide(title, [], { each: 70 }); return whole.slice(0, Math.floor(whole.length * share)); };
    await read(cut('Ahead', 0.85));
    assert.match(status().error, /^Held: the guide stops part-way/);
    await read(guide('Seventh', [], { end: '' }));
    await read(cut('Ahead', 0.85));
    assert.equal(listed('Seventh'), CHANNELS * EACH);
});

test('a guide in which nothing can be read is an error, tried again; the usual ways to write UTC are read', async () => {
    await read(guide('New').replaceAll(' +0000"', ' Somewhere"'));
    assert.equal(status().status, 'error');
    assert.match(status().error, /None of the programmes/);
    assert.equal(listed('Old'), CHANNELS * EACH);
    for (const zone of [' UTC', ' GMT', 'Z', ' +00:00']) assert.equal(parseXmltvDate(`20261225120000${zone}`)?.toISOString(), '2026-12-25T12:00:00.000Z', zone);
});

test('guide channels listed after their programmes began are saved too', async () => {
    const lines = ['<tv>'];
    for (let c = 0; c < 60; c++) {
        lines.push(`<channel id="mix${c}"><display-name>Mix ${c}</display-name></channel>`);
        for (let i = 0; i < EACH; i++) lines.push(entry(`mix${c}`, at(base + i * H), at(base + (i + 1) * H), 'Mixed'));
    }
    await read([...lines, '</tv>'].join('\n'));
    assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM playlist_items WHERE type = 'epg_channel' AND item_id LIKE 'mix%'").get().n, 60);
});

test('a fault in the text does not make a whole guide look cut off', async () => {
    await read(guide('New', ['<programme start="x" channel="ch1"><title>A & B < C</programme>']));
    assert.equal(listed('New'), CHANNELS * EACH, JSON.stringify(status()));
});

test('#637: a time is read in the zone it is given in, on its way into the guide too', async () => {
    const utc = text => parseXmltvDate(text).toISOString();
    assert.equal(utc('20261225120000 +1100'), '2026-12-25T01:00:00.000Z');
    assert.equal(utc('20261225003000 +0530'), '2026-12-24T19:00:00.000Z');
    assert.equal(utc('20261225120000 -0330'), '2026-12-25T15:30:00.000Z');
    assert.equal(utc('20261225120000'), '2026-12-25T12:00:00.000Z', 'none given: UTC');
    const sydney = ms => `${new Date(ms + 11 * H).toISOString().replace(/[-:T]/g, '').slice(0, 14)} +1100`;
    await read(guide('New', [entry('syd', sydney(base), sydney(base + H), 'In Sydney')]));
    assert.deepEqual(row('In Sydney'), { start: base, stop: base + H });
});

test('times: seconds may be missing, and what cannot be read is no time', () => {
    assert.equal(parseXmltvDate('202612251230 +0000').toISOString(), '2026-12-25T12:30:00.000Z');
    for (const bad of ['', null, undefined, 'soon', '20261399120000 +0000']) assert.equal(parseXmltvDate(bad), null);
});
