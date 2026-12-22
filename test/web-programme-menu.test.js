const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');
const { nameCalls } = require('./helpers/webApi');

// #321 (4): the guide's programme menu follows Apple's: Watch now when the programme is on air, Record or Cancel
// recording as it already is or not, Record every episode, and the buffers under an Options disclosure. One rose
// (primary) button. #321 (5) and #62 are in web-guide-search.test.js and web-guide-recording-marks.test.js.
const js = (f) => webSource(`js/${f}`);

function browser() {
    const document = createDocument();
    const calls = [];
    const API = {
        recordings: {
            schedule: async (body) => { calls.push(['schedule', body]); return {}; },
            addRule: async (body) => { calls.push(['addRule', body]); return { scheduled: 3 }; },
            cancelScheduled: async (id) => { calls.push(['cancel', id]); return {}; },
            getScheduledWithRecent: async () => []
        },
        settings: { get: async () => ({}) }
    };
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {}, API,
        localStorage: { getItem: () => 'tok' }, CSS: { escape: (s) => s }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(webSource('js/components/EpgGuide.js'), context);
    const guide = Object.create(context.EpgGuide.prototype);
    Object.assign(guide, { schedules: [] });
    const played = [];
    guide.playChannel = async (...args) => { played.push(args); };
    return { context, document, guide, calls, played };
}
const programme = (over = {}) => ({
    title: 'Evening News', description: 'The day <b>in</b> review', channelName: 'ABC', channelId: 'pos_4', sourceId: '1',
    start: new Date(Date.now() - 600000).toISOString(), stop: new Date(Date.now() + 1800000).toISOString(),
    recordable: 'true', ...over
});
const dialogEl = (document) => document.body.querySelectorAll('dialog')[0];
const button = (document, id) => dialogEl(document).querySelector(`#${id}`);

test('a programme on air offers Watch now as the one rose button, and plays it on Live TV', async () => {
    const { document, guide, played } = browser();
    await guide.showProgramDetails(programme());
    const watch = button(document, 'modal-watch');
    assert.ok(watch, 'Watch now');
    assert.ok(watch.classList.contains('btn-primary'));
    assert.equal(dialogEl(document).querySelectorAll('.btn-primary').length, 1, 'only one rose button');
    assert.ok(!button(document, 'modal-record').classList.contains('btn-primary'), 'Record steps back');
    watch.onclick({});
    assert.deepEqual(played, [['ABC', 'pos_4', '1']]);
    assert.equal(dialogEl(document), undefined, 'the menu closes');
});

test('a programme that has not started has no Watch now; Record is the rose button', async () => {
    const { document, guide } = browser();
    await guide.showProgramDetails(programme({ start: new Date(Date.now() + 3600000).toISOString(), stop: new Date(Date.now() + 7200000).toISOString() }));
    assert.equal(button(document, 'modal-watch'), null);
    assert.ok(button(document, 'modal-record').classList.contains('btn-primary'));
});

test('an already scheduled programme says so and offers Cancel recording, not Record', async () => {
    const { document, guide, calls } = browser();
    const p = programme();
    guide.schedules = [{ id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    assert.equal(button(document, 'modal-record'), null);
    assert.match(dialogEl(document).querySelector('.ui-dialog-body').innerHTML, /id="programme-menu-status"[^>]*>\s*Recording scheduled/);
    button(document, 'modal-cancel-recording').onclick({});
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [['cancel', 41]]);
});

test('Record every episode adds a series rule; the buffers sit under an Options disclosure that holds them', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme());
    const options = button(document, 'record-options');
    assert.equal(options.tagName.toLowerCase(), 'details');
    assert.match(dialogEl(document).querySelector('.ui-dialog-body').innerHTML, /<summary>Options<\/summary>/);
    assert.match(dialogEl(document).querySelector('.ui-dialog-body').innerHTML.replace(/\s+/g, ' '), /<summary>Options<\/summary>.*record-pre-buffer.*record-post-buffer/);
    button(document, 'record-pre-buffer').value = '2'; button(document, 'record-post-buffer').value = '10';
    button(document, 'modal-record-series').onclick({});
    await new Promise((r) => setImmediate(r));
    assert.equal(calls[0][0], 'addRule');
    assert.deepEqual({ kind: calls[0][1].kind, match: calls[0][1].match, sourceId: calls[0][1].sourceId, channelId: calls[0][1].channelId,
        pre: calls[0][1].preBufferMin, post: calls[0][1].postBufferMin }, { kind: 'series', match: 'Evening News', sourceId: 1, channelId: 'pos_4', pre: 2, post: 10 });
    assert.strictEqual(calls[0][1].newOnly, false, 'every episode sends newOnly false, as the Apple app does');
});

test('#62: Record every new episode sends the same rule with newOnly true, and nothing else differs', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme());
    assert.match(dialogEl(document).querySelector('.ui-dialog-footer').innerHTML, />Record every new episode<[\s\S]*>Record every episode</);
    button(document, 'record-pre-buffer').value = '2'; button(document, 'record-post-buffer').value = '10';
    button(document, 'modal-record-series-new').onclick({});
    await new Promise((r) => setImmediate(r));
    await guide.showProgramDetails(programme());
    button(document, 'record-pre-buffer').value = '2'; button(document, 'record-post-buffer').value = '10';
    button(document, 'modal-record-series').onclick({});
    await new Promise((r) => setImmediate(r));
    const [a, b] = calls.filter(c => c[0] === 'addRule').map(c => c[1]);
    assert.strictEqual(a.newOnly, true);
    assert.strictEqual(b.newOnly, false);
    assert.deepEqual({ ...a, newOnly: 0 }, { ...b, newOnly: 0 });
});

test('a bad buffer opens Options and sends nothing; the description is escaped', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme({ start: new Date(Date.now() + 3600000).toISOString(), stop: new Date(Date.now() + 7200000).toISOString() }));
    assert.doesNotMatch(dialogEl(document).querySelector('.ui-dialog-body').innerHTML, /<b>in<\/b>/);
    button(document, 'record-post-buffer').value = '5';
    button(document, 'record-pre-buffer').value = 'abc'; button(document, 'record-pre-buffer').insertAdjacentElement = () => {}; // the fake has no field-error host
    button(document, 'modal-record').onclick({});
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 0);
    assert.equal(button(document, 'record-options').open, true);
});

test('a recording in progress says Stop recording and waits 10 s behind an Undo before it stops anything', async () => {
    const { document, guide, calls, context } = browser();
    const requests = [];
    context.API.request = async (...a) => { requests.push(a.slice(0, 2)); return {}; };
    delete context.API.recordings.cancelScheduled; // the real call, so the route itself is seen
    nameCalls(context);
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push({ message, ...opts }); };
    const p = programme();
    const row = { id: 41, status: 'recording', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    await guide.showProgramDetails(p);
    const stop = button(document, 'modal-cancel-recording');
    assert.match(dialogEl(document).querySelector('.ui-dialog-footer').innerHTML, />Stop recording</);
    stop.onclick({});
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(requests, [], 'nothing is sent at once');
    assert.deepEqual(calls, []);
    assert.equal(undoables.length, 1);
    assert.equal(guide.schedules.length, 0);
    undoables[0].undo();
    assert.ok(guide.schedules.length === 1 && guide.schedules[0] === row, 'Undo puts it back');
    await undoables[0].commit();
    assert.deepEqual(requests, [['POST', '/recordings/scheduled/41/cancel']]); // #417: the cancel-only route, never the DELETE
});

// #417: a recording that failed during the Undo answers 409 `ended`: nothing more is sent (never the DELETE, which would
// remove its failed recordings and files) and it is said plainly, not as an error. The same for Cancel recording.
test('a stop or cancel that finds the recording already ended sends nothing more and is not an error', async () => {
    const ended = () => Object.assign(new Error('That recording has already ended.'), { status: 409, code: 'ended' });
    const { document, guide, calls, context } = browser();
    const requests = [];
    context.API.request = async (...a) => { requests.push(a.slice(0, 2)); throw ended(); };
    delete context.API.recordings.cancelScheduled; // the real call, so the route itself is seen
    nameCalls(context);
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push({ message, ...opts }); };
    const p = programme();
    guide.schedules = [{ id: 41, status: 'recording', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    button(document, 'modal-cancel-recording').onclick({});
    await new Promise((r) => setImmediate(r));
    await undoables[0].commit(); // does not reject: UI.undoable would show its failText as an error
    assert.deepEqual(requests, [['POST', '/recordings/scheduled/41/cancel']]);
    assert.equal(context.toasts.at(-1)[0], 'Evening News had already ended, so there was nothing to cancel.');

    guide.schedules = [{ id: 42, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    assert.deepEqual(calls, []);
    const [message, options] = context.toasts.at(-1);
    assert.equal(message, 'Evening News had already ended, so there was nothing to cancel.');
    assert.notEqual(options && options.kind, 'error');
    assert.deepEqual(requests, [['POST', '/recordings/scheduled/41/cancel'], ['POST', '/recordings/scheduled/42/cancel']], 'no DELETE after a refusal');
});

test('after a reorder the menu never cancels another channel\'s recording, and Record names the channel by its identity', async () => {
    const { document, guide, calls } = browser();
    const p = programme({ stableId: 's1' });
    const press = async (id) => {
        button(document, 'record-pre-buffer').value = '2'; button(document, 'record-post-buffer').value = '10';
        await button(document, id).onclick({});
    };
    guide.schedules = [{ id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's7', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    assert.equal(button(document, 'modal-cancel-recording'), null);
    await press('modal-record');
    assert.deepEqual([calls[0][0], calls[0][1].channelItemId, calls[0][1].stableId], ['schedule', 'pos_4', 's1']);
    guide.schedules = [];
    await guide.showProgramDetails(p);
    await press('modal-record-series');
    assert.deepEqual([calls[1][0], calls[1][1].channelId, calls[1][1].stableId], ['addRule', 'pos_4', 's1']);
    // A channel without an identity sends none.
    guide.schedules = [];
    await guide.showProgramDetails(programme());
    await press('modal-record');
    assert.ok(!('stableId' in calls[2][1]));
    const row = guide.programmeData({ id: 'pos_4', sourceId: 1, stableId: 's1', name: 'ABC' }, { title: 'x', start: p.start, stop: p.stop, stopMs: Date.parse(p.stop) });
    assert.equal(row.stableId, 's1', 'from the guide search too');
});

test('Cancel in an open menu leaves a recording alone that was moved to another channel since', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme({ stableId: 's1' });
    const booked = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start) };
    guide.schedules = [booked];
    await guide.showProgramDetails(p);
    context.API.recordings.getScheduledWithRecent = async () => [{ ...booked, channel_item_id: 'pos_7', channel_stable_id: 's7' }];
    await button(document, 'modal-cancel-recording').onclick({});
    assert.equal(calls.filter(c => c[0] === 'cancel').length, 0);
    assert.equal(dialogEl(document), undefined, 'the menu closes');
    context.API.recordings.getScheduledWithRecent = async () => { throw new Error('offline'); };
    guide.schedules = [booked];
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    assert.equal(calls.filter(c => c[0] === 'cancel').length, 0, 'not known whether it moved: nothing is sent');
    assert.ok(dialogEl(document), 'the menu stays, to try again');
    context.API.recordings.getScheduledWithRecent = async () => [booked];
    await button(document, 'modal-cancel-recording').onclick({});
    assert.deepEqual(calls.filter(c => c[0] === 'cancel').map(c => c[1]), [41], 'not moved: cancelled');
});
