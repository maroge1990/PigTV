'use strict';
// #417: the web's cancels went as `DELETE /api/recordings/scheduled/:id` after their 10 s Undo. A booking that failed or
// was missed inside those 10 s took the 0207 path: deleted with its failed recordings and their partial files. As the
// Apple app since 1.18.0, every cancel or stop now goes to `POST .../cancel` (C-M "Cancel only"), which answers 409
// `ended` for one that ended and deletes nothing; the DELETE stays only for the explicit Delete of one that failed or was missed. "Record
// this one instead" goes to `POST .../choose/checked` with the winners shown (C-M "Checked choice").
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const sport = require('./helpers/sportWeb');
const { webSource } = require('./helpers/webSource');
const { recordingsPage: harness } = require('./helpers/recordingsWeb');

const root = path.join(__dirname, '..');
const js = (f) => webSource(`js/${f}`);

const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body });
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };

/** The page over the shared harness; `calls` are [method, address after /api, body] as sent. */
function recordingsPage(respond) {
    const calls = [];
    const h = harness((url, method, body) => { calls.push([method, url.replace(/^\/api/, ''), body]); return respond(url.replace(/^\/api/, ''), method, body); }, { app: { recordingsFeed: { latest: [] } } });
    return { ...h, calls, writes: () => calls.filter(c => c[0] !== 'GET').map(c => c.slice(0, 2).join(' ')) };
}

const LATER = Date.now() + 3600e3;
const upcoming = (over = {}) => ({ id: 5, title: 'Derby', channel_name: 'Fox', status: 'scheduled', program_start: LATER, program_end: LATER + 1, ...over });

test('Recordings: Cancel after its Undo goes to the cancel-only route, never the DELETE', async () => {
    const h = recordingsPage((url) => json(url.startsWith('/recordings/scheduled?') ? [upcoming()] : url.includes('/cancel') ? { cancelled: true } : []));
    await h.page.refresh();
    h.page.cancelScheduled('5');
    await h.toasts.at(-1)[1].onEnd('timeout');
    await settle();
    assert.deepEqual(h.writes(), ['POST /recordings/scheduled/5/cancel']);
});

test('a deleted recording is taken out of Search\'s results too, only once its Undo is over', async () => {
    const h = recordingsPage(() => json([])), gone = [];
    h.page.app.pages = { search: { forgetRecording: (id) => gone.push(id) } };
    h.page.deleteRecording(7);
    assert.deepEqual(gone, []);
    await h.toasts.at(-1)[1].onEnd('timeout');
    await settle();
    assert.deepEqual(gone, ['7']);
});

test('Recordings: a booking that failed during the Undo answers 409 ended: nothing deleted, a plain notice, the page refreshed', async () => {
    let status = 'scheduled';
    const h = recordingsPage((url) => {
        if (url.startsWith('/recordings/scheduled?')) return json([upcoming({ status })]);
        if (url.endsWith('/cancel')) return json({ error: 'That recording has already ended.', code: 'ended', status: 'failed' }, 409);
        return json([]);
    });
    await h.page.refresh();
    h.page.cancelScheduled('5');
    const [, notice] = h.toasts.at(-1);
    status = 'failed'; // the server's booking fails while the notice is up
    await notice.onEnd('timeout');
    await settle();
    assert.deepEqual(h.writes(), ['POST /recordings/scheduled/5/cancel'], 'no DELETE follows the refusal');
    const [message, options] = h.toasts.at(-1);
    assert.equal(message, 'Derby had already ended, so there was nothing to cancel.');
    assert.notEqual(options && options.kind, 'error');
    const reads = h.calls.filter(c => c[0] === 'GET' && c[1].startsWith('/recordings/scheduled?')).length;
    assert.ok(reads >= 3, 'refreshed after the answer (load, the check before sending, then the refresh)');
});

test('Recordings: 410 gone on a cancel is nothing to cancel too, never a DELETE', async () => {
    const h = recordingsPage((url) => url.endsWith('/cancel') ? json({ error: 'gone', code: 'gone' }, 410)
        : json(url.startsWith('/recordings/scheduled?') ? [upcoming()] : []));
    await h.page.refresh();
    h.page.cancelScheduled('5');
    await h.toasts.at(-1)[1].onEnd('timeout');
    await settle();
    assert.deepEqual(h.writes(), ['POST /recordings/scheduled/5/cancel']);
    assert.match(h.toasts.at(-1)[0], /nothing to cancel/);
});

test('Recordings: Stop on a recording in progress goes to the cancel-only route', async () => {
    const h = recordingsPage((url) => json(url.endsWith('/cancel') ? {} : []));
    h.page.renderScheduled([upcoming({ id: 6, status: 'recording' })]);
    await h.page.cancelScheduled('6');
    assert.deepEqual(h.writes(), ['POST /recordings/scheduled/6/cancel']);
});

test('Recordings: only a failed or missed booking\'s explicit Delete sends the DELETE', async () => {
    const h = recordingsPage(() => json([]));
    h.page.renderRecentProblems([{ id: 7, title: 'Derby', channel_name: 'Fox', status: 'failed', program_start: 1, program_end: 2 }]);
    h.page.deleteProblem('7');
    await h.toasts.at(-1)[1].onEnd('timeout');
    await settle();
    assert.deepEqual(h.writes(), ['DELETE /recordings/scheduled/7']);
});

test('Recordings: "Record this one instead" sends the winners shown to the checked route', async () => {
    const h = recordingsPage((url) => json(url.endsWith('/choose/checked') ? { id: 2 } : []));
    h.page.renderScheduled([upcoming({ id: 1 }), upcoming({ id: 2, conflictsWith: [1], beatenBy: [1] })]);
    h.page.openBooking('2');
    await h.popups[0].press('Record this one instead');
    const sent = h.calls.filter(c => c[0] === 'POST');
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['POST', '/recordings/scheduled/2/choose/checked', { beatenBy: [1] }]]);
});

test('Recordings: a list refreshed under the open pop-up does not change the winners its button sends', async () => {
    // Codex R2 on 1115: the server now names winner 3, the pop-up still shows winner 1; the press must send [1], so the
    // server answers 409 clashChanged rather than displacing 3, which the viewer never saw.
    const h = recordingsPage((url) => {
        if (url.startsWith('/recordings/scheduled?')) return json([upcoming({ id: 1 }), upcoming({ id: 3 }), upcoming({ id: 2, conflictsWith: [3], beatenBy: [3] })]);
        return json(url.endsWith('/choose/checked') ? { id: 2 } : []);
    });
    h.page.renderScheduled([upcoming({ id: 1 }), upcoming({ id: 2, conflictsWith: [1], beatenBy: [1] })]);
    h.page.openBooking('2');
    await h.page.loadScheduled();
    assert.deepEqual([...h.page.data.upcoming.find(x => x.id === 2).beatenBy], [3]);
    await h.popups[0].press('Record this one instead');
    const sent = h.calls.filter(c => c[0] === 'POST');
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [['POST', '/recordings/scheduled/2/choose/checked', { beatenBy: [1] }]]);
});

test('Recordings: 409 clashChanged chooses nothing, refreshes and shows the clash as it is now', async () => {
    let winners = [1];
    const h = recordingsPage((url) => {
        if (url.endsWith('/choose/checked')) { winners = [3]; return json({ error: 'That clash has changed. Look at it again, then choose.', code: 'clashChanged', beatenBy: [3] }, 409); }
        if (url.startsWith('/recordings/scheduled?')) return json([upcoming({ id: 1 }), upcoming({ id: 3, title: 'Final' }), upcoming({ id: 2, conflictsWith: winners, beatenBy: winners })]);
        return json([]);
    });
    h.page.renderScheduled([upcoming({ id: 1 }), upcoming({ id: 2, conflictsWith: [1], beatenBy: [1] })]);
    h.page.openBooking('2');
    await h.popups[0].press('Record this one instead');
    await settle();
    assert.deepEqual(h.writes(), ['POST /recordings/scheduled/2/choose/checked'], 'never the unchecked choose, never forced');
    assert.ok(h.calls.some(c => c[0] === 'GET' && c[1].startsWith('/recordings/scheduled?')), 'refreshed');
    assert.equal(h.toasts.at(-1)[0], 'That clash has changed. Look at it again, then choose.');
    assert.notEqual(h.toasts.at(-1)[1] && h.toasts.at(-1)[1].kind, 'error');
    assert.match(h.context.document.getElementById('scheduled-recordings-list').innerHTML, /clashes with Final \(Fox\)/);
});

// The Sport page's Cancel recording (its own Undo).
async function sportCancel(answerCancel, { status = 'scheduled', answer } = {}) {
    const calls = [];
    const f = sport.answer(); // nxt: set to record, scheduleId 4
    const b = sport.browser({ request: async (m, url, body) => {
        calls.push([m, url]);
        if (m !== 'GET' && url.startsWith('/recordings/scheduled/')) return answerCancel(m, url);
        if (url === '/recordings/scheduled') return [{ id: 4, status, program_start: Date.now() + 7200000, program_end: Date.now() + 14400000, pre_buffer_min: 2, post_buffer_min: 15, source_id: 1, channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2' }];
        if (url === '/sports/front') return JSON.parse(JSON.stringify(f));
        return url === '/sports/pages/preferences' ? { spoilerFree: false } : {};
    }, recordings: { schedule: async () => ({ id: 5 }) } });
    if (status === 'recording') for (const list of Object.values(f)) if (Array.isArray(list)) for (const g of list) if (g && g.id === 'nxt' && g.recording) g.recording.status = status;
    const asked = [];
    Object.assign(b.context.PopUp, { askStop: async (title) => { asked.push(title); return answer; } });
    const p = sport.page(b, { setLocation() {}, navigateTo() {} });
    await p.show('');
    p.openRecord('nxt');
    await settle();
    b.document.body.querySelector('dialog [data-act="r-cancel"]').click();
    await b.context.UI.flushPending();
    await settle();
    return { calls, writes: calls.filter(c => c[0] !== 'GET').map(c => c.join(' ')), toasts: b.context.toasts, asked };
}

test('Sport: stopping a recording in progress asks first, then stops at once by the cancel-only route', async () => {
    for (const answer of [false, true]) {
        const h = await sportCancel(() => ({}), { status: 'recording', answer });
        assert.equal(h.asked.length, 1);
        assert.deepEqual(h.writes, answer ? ['POST /recordings/scheduled/4/cancel'] : []);
    }
});

test('Sport: Cancel recording after its Undo goes to the cancel-only route', async () => {
    const h = await sportCancel(() => ({}));
    assert.deepEqual(h.writes, ['POST /recordings/scheduled/4/cancel']);
});

test('Sport: a booking that ended during the Undo (409 ended) is no error and is never deleted', async () => {
    const h = await sportCancel(() => { throw Object.assign(new Error('That recording has already ended.'), { status: 409, code: 'ended' }); });
    assert.deepEqual(h.writes, ['POST /recordings/scheduled/4/cancel']);
    assert.ok(!h.toasts.some(([, o]) => o && o.kind === 'error'), 'no error notice');
});

// Every other place: no cancel in the web sends the DELETE of a schedule.
test('no web file sends DELETE /recordings/scheduled/:id except a failed or missed booking\'s Delete', () => {
    const dir = path.join(root, 'public/js');
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { if (e.name !== 'vendor') walk(path.join(d, e.name)); } else if (e.name.endsWith('.js')) files.push(path.join(d, e.name));
    } };
    walk(dir);
    const hits = files.filter(f => !/api\.js$/.test(f)).flatMap(f => [...fs.readFileSync(f, 'utf8').matchAll(/deleteScheduled\(|'DELETE',\s*`\/recordings\/scheduled\/\$\{/g)].map(() => f));
    assert.deepEqual([...new Set(hits.map(f => path.relative(root, f)))], [path.join('public', 'js', 'pages', 'recordings', 'Undo.js')]);
    const api = fs.readFileSync(path.join(dir, 'api.js'), 'utf8');
    assert.deepEqual([...api.matchAll(/(\w+): \([^\n]*'DELETE',\s*[`'"]\/recordings\/scheduled\//g)].map(m => m[1]), ['deleteScheduled'], 'one call in api.js sends it, by a name that says so');
    const recordings = webSource('js/pages/RecordingsPage.js');
    const del = recordings.match(/\n    deleteProblem\(id\) \{([\s\S]*?)\n    \}/);
    assert.ok(del && del[1].includes('send: (options) => API.recordings.deleteScheduled(id, options) })') && !del[1].includes('cancel:'),
        'the explicit Delete keeps the DELETE (a defer with no cancel)');
    assert.equal(recordings.split('deleteScheduled(').length - 1, 2, 'and in several deleted together');
});
