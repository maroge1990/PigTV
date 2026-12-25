const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');
const { nameCalls } = require('./helpers/webApi');

// #321 (4): the guide's programme menu follows Apple's: Watch now when the programme is on air, Record or Cancel
// recording as it already is or not, Record every episode, and Extra time on a page of its own. One rose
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
        settings: { get: async () => ({ defaultPreBufferMin: 1, defaultPostBufferMin: 5 }) }
    };
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {}, API,
        localStorage: { getItem: () => 'tok' }, CSS: { escape: (s) => s }
    });
    context.window = context;
    loadUi(context);
    for (const f of ['js/components/PopUp.js', 'js/components/ExtraTime.js', 'js/components/EpgGuide.js']) vm.runInContext(webSource(f), context);
    // The one question before a recording in progress is stopped (the real one is in web-popup.test.js).
    const asked = [];
    context.PopUp.askStop = async (title) => { asked.push(title); return asked.answer !== false; };
    const guide = Object.create(context.EpgGuide.prototype);
    Object.assign(guide, { schedules: [], cancelled: new Set() });
    const played = [];
    guide.playChannel = async (...args) => { played.push(args); };
    return { context, document, guide, calls, played, asked };
}
const programme = (over = {}) => ({
    title: 'Evening News', description: 'The day <b>in</b> review', channelName: 'ABC', channelId: 'pos_4', sourceId: '1',
    start: new Date(Date.now() - 600000).toISOString(), stop: new Date(Date.now() + 1800000).toISOString(),
    recordable: 'true', ...over
});
const SOON = { start: new Date(Date.now() + 3600000).toISOString(), stop: new Date(Date.now() + 7200000).toISOString() };
const dialogEl = (document) => document.body.querySelectorAll('dialog')[0];
const button = (document, id) => dialogEl(document).querySelector(`#${id}`);

test('a programme on air offers Watch now as the one rose button, and plays it on Live TV', async () => {
    const { document, guide, played } = browser();
    await guide.showProgramDetails(programme({ stableId: 's4' }));
    const watch = button(document, 'modal-watch');
    assert.ok(watch, 'Watch now');
    assert.ok(watch.classList.contains('btn-primary'));
    assert.equal(dialogEl(document).querySelectorAll('.btn-primary').length, 1, 'only one rose button');
    assert.ok(button(document, 'modal-record'), 'Record is a row');
    watch.onclick({});
    assert.deepEqual(played, [['ABC', 'pos_4', '1', 's4']]);
    assert.equal(dialogEl(document), undefined, 'the menu closes');
});

test('a programme that has not started has no Watch now; Record is the rose button', async () => {
    const { document, guide } = browser();
    await guide.showProgramDetails(programme({ start: new Date(Date.now() + 3600000).toISOString(), stop: new Date(Date.now() + 7200000).toISOString() }));
    assert.equal(button(document, 'modal-watch'), null);
    assert.ok(button(document, 'modal-record').classList.contains('btn-primary'));
});

test('an already scheduled programme says so and offers Cancel recording, not Record', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme(SOON);
    const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    context.API.recordings.getScheduledWithRecent = async () => [row];
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push({ message, ...opts }); };
    await guide.showProgramDetails(p);
    assert.equal(button(document, 'modal-record'), null);
    assert.match(dialogEl(document).querySelector('.popup-meta').innerHTML, /<p class="pig-amount">Set to record<\/p>$/);
    assert.equal(dialogEl(document).querySelectorAll('.btn-primary').length, 0, 'a cancel is never rose');
    button(document, 'modal-cancel-recording').onclick({});
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(guide.schedules.length, 0, 'gone at once');
    assert.deepEqual(calls, [], 'nothing sent while Undo is there');
    await undoables[0].undo();
    assert.deepEqual([...guide.schedules], [row], 'Undo puts it back');
    assert.deepEqual(calls, []);
    await undoables[0].commit();
    assert.deepEqual(calls, [['cancel', 41]]);
});

/** Presses a control of the pop-up as its markup has it (the fake document parses only what has an id). */
function press(document, attrs) {
    const b = document.createElement('button');
    for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
    dialogEl(document).querySelector('.ui-dialog-body').appendChild(b);
    b.click();
}
/** What the control `id` shows (the fake document keeps no text inside markup). */
const shown = (document, id) => new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(dialogEl(document).querySelector('.ui-dialog-body').innerHTML)?.[1];
const step = (document, field, delta) => press(document, { 'data-act': 'r-step', 'data-field': field, 'data-delta': String(delta) });

test('Extra time opens a page of steppers from the usual; only what was changed is sent, with Record and with every episode', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme(SOON));
    await new Promise((r) => setImmediate(r));
    assert.equal(shown(document, 'modal-extra-value'), 'Usual');
    press(document, { 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.equal(button(document, 'modal-record'), null, 'a page of its own');
    assert.deepEqual([shown(document, 'extra-pre'), shown(document, 'extra-post')], ['1 min', '5 min']);
    step(document, 'pre', 1); step(document, 'pre', -1); step(document, 'post', 1); step(document, 'post', 1);
    assert.equal(shown(document, 'extra-post'), '7 min');
    press(document, { 'data-act': 'r-screen', 'data-to': 'main' });
    assert.equal(shown(document, 'modal-extra-value'), '1 min early, 7 min late');
    await button(document, 'modal-record').onclick({});
    assert.deepEqual([calls[0][0], calls[0][1].preBufferMin, calls[0][1].postBufferMin], ['schedule', undefined, 7], 'back on the usual: the server\'s to apply');

    await guide.showProgramDetails(programme());
    await new Promise((r) => setImmediate(r));
    step(document, 'pre', 1);
    await button(document, 'modal-record-series').onclick({});
    assert.equal(calls[1][0], 'addRule');
    const { kind, match, sourceId, channelId, preBufferMin, newOnly } = calls[1][1];
    assert.deepEqual({ kind, match, sourceId, channelId, preBufferMin, newOnly }, { kind: 'series', match: 'Evening News', sourceId: 1, channelId: 'pos_4', preBufferMin: 2, newOnly: false });
    assert.ok(!('postBufferMin' in calls[1][1]));
});

test('the usual not known (Settings unread): the steppers wait, and Record sends no padding', async () => {
    const { document, guide, calls, context } = browser();
    context.API.settings.get = async () => { throw new Error('offline'); };
    await guide.showProgramDetails(programme(SOON));
    await new Promise((r) => setImmediate(r));
    press(document, { 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.equal(shown(document, 'extra-pre'), '—');
    step(document, 'pre', 1);
    press(document, { 'data-act': 'r-screen', 'data-to': 'main' });
    await button(document, 'modal-record').onclick({});
    assert.deepEqual([calls[0][1].preBufferMin, calls[0][1].postBufferMin], [undefined, undefined]);
});

test('#62: Record every new episode sends the same rule with newOnly true, and nothing else differs', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme());
    assert.match(dialogEl(document).querySelector('.ui-dialog-body').innerHTML, />Record every new episode<[\s\S]*>Record every episode</);
    button(document, 'modal-record-series-new').onclick({});
    await new Promise((r) => setImmediate(r));
    await guide.showProgramDetails(programme());
    button(document, 'modal-record-series').onclick({});
    await new Promise((r) => setImmediate(r));
    const [a, b] = calls.filter(c => c[0] === 'addRule').map(c => c[1]);
    assert.strictEqual(a.newOnly, true);
    assert.strictEqual(b.newOnly, false);
    assert.deepEqual({ ...a, newOnly: 0 }, { ...b, newOnly: 0 });
});

test('the description is escaped, and none is no line at all; the button to close it is Escape', async () => {
    const { document, guide } = browser();
    await guide.showProgramDetails(programme());
    const body = () => dialogEl(document).querySelector('.ui-dialog-body').innerHTML;
    assert.doesNotMatch(body(), /<b>in<\/b>/);
    assert.doesNotMatch(dialogEl(document).querySelector('.ui-dialog-footer').innerHTML, /Close|Cancel/);
    dialogEl(document).escape();
    await guide.showProgramDetails(programme({ description: '' }));
    assert.doesNotMatch(body(), /popup-text|No description/);
});

test('a recording in progress says Stop recording and asks first; then it stops at once, by the cancel-only route', async () => {
    for (const answer of [false, true]) {
        const { document, guide, calls, context, asked } = browser();
        asked.answer = answer;
        const requests = [];
        context.API.request = async (...a) => { requests.push(a.slice(0, 2)); return {}; };
        delete context.API.recordings.cancelScheduled; // the real call, so the route itself is seen
        nameCalls(context);
        const p = programme();
        guide.schedules = [{ id: 41, status: 'recording', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
        await guide.showProgramDetails(p);
        assert.match(dialogEl(document).querySelector('.ui-dialog-body').innerHTML, />Stop recording</);
        await button(document, 'modal-cancel-recording').onclick({});
        assert.deepEqual([...asked], ['Evening News']);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, answer ? [['POST', '/recordings/scheduled/41/cancel']] : []); // #417: never the DELETE
    }
});

test('a cancel whose recording has started during its Undo is not sent, and says why', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    let now = row;
    guide.schedules = [row];
    context.API.recordings.getScheduledWithRecent = async () => [now];
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push({ message, ...opts }); };
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    now = { ...row, status: 'recording' };
    await undoables[0].commit();
    assert.deepEqual(calls, []);
    assert.equal(context.toasts.at(-1)[0], 'Evening News has started recording, so it was not cancelled.');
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
    const p = programme(SOON);
    guide.schedules = [{ id: 41, status: 'recording', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    assert.deepEqual(requests, [['POST', '/recordings/scheduled/41/cancel']]);
    assert.equal(context.toasts.at(-1)[0], 'Evening News had already ended, so there was nothing to cancel.');

    guide.schedules = [{ id: 42, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    await undoables[0].commit(); // does not reject: UI.undoable would show its failText as an error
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
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push({ message, ...opts }); };
    const p = programme({ stableId: 's1', ...SOON });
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
    assert.equal(undoables.length, 1);
    await undoables[0].commit();
    assert.deepEqual(calls.filter(c => c[0] === 'cancel').map(c => c[1]), [41], 'not moved: cancelled');
});

test('two presses on Cancel recording, the first still being checked: one cancel, and its Undo still puts it back', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    let answer;
    context.API.recordings.getScheduledWithRecent = () => new Promise((r) => { answer = () => r([row]); });
    const undoables = [];
    context.UI.undoable = (message, opts) => { undoables.push(opts); };
    await guide.showProgramDetails(p);
    const cancel = button(document, 'modal-cancel-recording');
    const presses = [cancel.onclick({}), cancel.onclick({})];
    answer();
    await Promise.all(presses);
    assert.equal(undoables.length, 1);
    assert.deepEqual(calls, []);
});

test('a cancel after its Undo goes by a fresh answer; without one, by the start less its lead-in having passed', async () => {
    const run = async ({ start, pre, status = 'scheduled', ctl, fail = false }) => {
        const { document, guide, calls, context } = browser();
        const p = programme({ start: new Date(start).toISOString(), stop: new Date(start + 3600000).toISOString() });
        const row = { id: 41, status, source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start), pre_buffer_min: pre };
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => [row];
        const undoables = [];
        context.UI.undoable = (message, opts) => { undoables.push(opts); };
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        guide.schedules = [row];
        if (fail) context.API.recordings.getScheduledWithRecent = async () => { throw new Error('offline'); };
        await undoables[0].commit(ctl);
        return calls.length;
    };
    const MIN = 60000, now = Date.now();
    assert.equal(await run({ start: now - 5 * MIN, pre: 1, status: 'waiting' }), 1, 'still waiting for a connection past its start: cancelled');
    assert.equal(await run({ start: now - 5 * MIN, pre: 1, status: 'waiting', ctl: { keepalive: true } }), 1, 'waiting, the page going: the server says if it has begun since');
    assert.equal(await run({ start: now + 2 * MIN, pre: 5, fail: true }), 0, 'no answer, and its lead-in has begun');
    assert.equal(await run({ start: now + 10 * MIN, pre: 5, fail: true }), 1, 'no answer, not begun');
    assert.equal(await run({ start: now + 2 * MIN, pre: 5, ctl: { keepalive: true } }), 0, 'the page going, its lead-in begun');
});

// Undo held the cancel for 10 s; the server answered a Record meanwhile with the booking it still had, which the cancel
// then removed: the page said it was booked and nothing was.
// (Record every episode of one booked by hand is the next test: its own rule books that episode, or not, once the cancel is done.)
test('Record while the cancel waits for its Undo puts the booking back and sends no cancel; Record every episode too, of one a rule booked', async () => {
    for (const [id, sent, rule_id] of [['modal-record', 'schedule', null], ['modal-record-series', 'addRule', 3], ['modal-record-series-new', 'addRule', 3]]) {
        for (const changed of [false, true]) {
            const { document, guide, calls, context } = browser();
            const p = programme({ ...SOON, stableId: 's1' });
            const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start), rule_id };
            guide.schedules = [row];
            context.API.recordings.getScheduledWithRecent = async () => [row];
            context.API.recordings.schedule = async () => { calls.push(['schedule']); return row; }; // the one it has
            context.API.recordings.updateScheduled = async (...a) => { calls.push(['update', ...a]); };
            await guide.showProgramDetails(p);
            await button(document, 'modal-cancel-recording').onclick({});
            const held = context.toasts.at(-1)[1];
            await guide.showProgramDetails(p);
            await new Promise((r) => setImmediate(r));
            if (changed) step(document, 'post', 1);
            await button(document, id).onclick({});
            held.onEnd('replaced'); // by the notice that says it is booked
            await new Promise((r) => setTimeout(r, 5));
            assert.deepEqual(calls.filter(c => c[0] !== 'update').map(c => c[0]), [sent], `${id}: no cancel`);
            assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(c => c[0] === 'update'))), changed ? [['update', 41, { postBufferMin: 6 }]] : [], 'its own minutes stay, but for those changed');
            assert.deepEqual([...guide.schedules].map(r => r.id), [41], 'marked again');
        }
    }
});

test('Record every episode while the cancel of one booked by hand waits: the cancel goes first, whatever the rule then does', async () => {
    for (const fails of [false, true]) {
        const { document, guide, calls, context } = browser();
        const p = programme({ ...SOON, stableId: 's1' });
        const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start), rule_id: null };
        let answer, rows = [row];
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => rows;
        context.API.recordings.cancelScheduled = (id) => { calls.push(['cancel', id]); return new Promise((r) => { answer = () => { rows = []; r({}); }; }); };
        if (fails) context.API.recordings.addRule = async () => { calls.push(['addRule']); throw new Error('No.'); };
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        await guide.showProgramDetails(p);
        const pressed = button(document, 'modal-record-series-new').onclick({});
        await new Promise((r) => setTimeout(r, 5));
        assert.deepEqual(calls.map(c => c[0]), ['cancel'], 'its answer first');
        answer();
        await pressed;
        assert.deepEqual(calls.map(c => c[0]), ['cancel', 'addRule']);
        assert.equal(guide.schedules.length, 0);
    }
});

// The Guide reads its list before and after a cancel: a read that never answers kept Record waiting, and nothing was booked.
test('Record does not wait for a page that is still reading its list, before the cancel is sent or after its answer', async () => {
    for (const when of ['waiting', 'before', 'after']) {
        const { document, guide, calls, context } = browser();
        const p = programme({ ...SOON, stableId: 's1' });
        const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start) };
        guide.schedules = [row];
        let hangs = false;
        context.API.recordings.getScheduledWithRecent = () => (hangs ? new Promise(() => {}) : Promise.resolve([row]));
        context.API.recordings.cancelScheduled = async (id) => { calls.push(['cancel', id]); hangs = true; return {}; };
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        if (when !== 'after') hangs = true;
        if (when !== 'waiting') context.toasts.at(-1)[1].onEnd('timeout');
        await new Promise((r) => setTimeout(r, 5));
        await Promise.race([guide.scheduleRecording({ ...p, preBufferMin: 1, postBufferMin: 5 }), new Promise((r) => setTimeout(r, 200))]);
        assert.deepEqual(calls.map(c => c[0]), when === 'after' ? ['cancel', 'schedule'] : ['schedule'], when);
    }
});

// The cancel's Undo is over and it is asking whether the recording has begun: a rule added then would find the booking, which then goes.
test('Record every episode while the cancel is still checking waits until that one is sent and answered', async () => {
    const { context } = browser();
    const at = Date.now() + 3600000, did = [], airing = { sourceId: 1, channelItemId: 'pos_4', programStart: at };
    let answer;
    const start = (rule_id) => context.UI.undoable('Recording cancelled', { booking: { id: 41, rule_id, source_id: 1, channel_item_id: 'pos_4', program_start: at }, undo() {}, commit: async (ctl) => {
        ctl.hold();
        await Promise.race([new Promise(() => {}), ctl.left]); // the list never answers
        if (ctl.withdrawn) { did.push('withdrawn'); ctl.dispatched(); return; }
        const sent = new Promise((r) => { answer = r; });
        did.push('sent'); ctl.dispatched(sent);
        await sent;
    } });
    start(null);
    context.toasts.at(-1)[1].onEnd('timeout');
    let settled = false;
    const waits = context.UI.settleBooking(airing).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([did, settled], [['sent'], false], 'sent at once, its answer waited for');
    answer();
    await waits;
    start(3);
    context.toasts.at(-1)[1].onEnd('timeout');
    assert.equal(context.UI.waitingCancel(airing).rule_id, 3, 'one a rule booked can still be put back');
});

test('recording another listing that starts within the same minute leaves the cancel of the first alone', async () => {
    const { context } = browser();
    const at = Date.now() + 3600000, airing = { sourceId: 1, channelItemId: 'pos_4', programStart: at + 30000 };
    context.UI.undoable('Recording cancelled', { booking: { id: 41, source_id: 1, channel_item_id: 'pos_4', program_start: at }, undo: () => assert.fail('undone'), commit: async () => {} });
    assert.equal(await context.UI.keepBooking(airing), null);
    assert.equal(context.UI.waitingCancel({ ...airing, programStart: at }).id, 41);
});

test('Record while the cancel is on its way waits for it, then books it anew', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme({ ...SOON, stableId: 's1' });
    const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start) };
    let rows = [row], answer;
    guide.schedules = [row];
    context.API.recordings.getScheduledWithRecent = async () => rows;
    context.API.recordings.cancelScheduled = (id) => { calls.push(['cancel', id]); return new Promise((r) => { answer = () => { rows = []; r({}); }; }); };
    await guide.showProgramDetails(p);
    await button(document, 'modal-cancel-recording').onclick({});
    context.toasts.at(-1)[1].onEnd('timeout');
    await new Promise((r) => setTimeout(r, 5));
    guide.schedules = [];
    const recording = guide.scheduleRecording({ ...p, preBufferMin: 1, postBufferMin: 5 });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(calls.map(c => c[0]), ['cancel']);
    answer();
    await recording;
    assert.deepEqual(calls.map(c => c[0]), ['cancel', 'schedule']);
});

test('the player\'s Record puts back a booking whose cancel waits, too', async () => {
    const { context, calls } = browser();
    const now = Date.now(), row = { id: 41, source_id: 1, channel_item_id: 'pos_4', program_start: now - 1000 };
    context.UI.undoable('Recording cancelled', { booking: row, undo: () => calls.push(['undo']), commit: async () => { calls.push(['cancel']); } });
    context.UI.undoable('Another channel\'s', { booking: { ...row, channel_item_id: 'pos_5' }, undo: () => assert.fail('not its'), commit: async () => {} });
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const player = Object.assign(Object.create(context.VideoPlayer.prototype), { currentChannel: { id: 'pos_4', sourceId: 1, name: 'ABC' }, playerNotice() {},
        inEarlierProgramme: () => false, currentProgramme: () => ({ title: 'News', start: now - 1000, stop: now + 60000 }) });
    await player.recordThis();
    assert.deepEqual(calls.map(c => c[0]), ['undo', 'schedule']);
});

test('a cancel refused as started or moved since says so, and is not an error', async () => {
    for (const [code, words] of [['started', 'Evening News has started recording, so it was not cancelled.'], ['moved', 'Evening News is no longer set to record there, so nothing was cancelled.']]) {
        const { document, guide, context } = browser();
        const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => [row];
        const bodies = [];
        context.API.request = async (method, url, body) => { bodies.push([url, body]); throw Object.assign(new Error('No.'), { status: 409, code }); };
        delete context.API.recordings.cancelScheduled;
        nameCalls(context);
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        await context.toasts.at(-1)[1].onEnd('timeout');
        assert.deepEqual(JSON.parse(JSON.stringify(bodies)), [['/recordings/scheduled/41/cancel', { notStarted: true, expect: { sourceId: 1, channelItemId: 'pos_4', stableId: null, programStart: row.program_start } }]]);
        assert.deepEqual([context.toasts.at(-1)[0], context.toasts.at(-1)[1]?.kind], [words, undefined]);
        assert.equal(guide.schedules.length, 1, 'marked again');
    }
});

test('Cancel, Close, open again, Cancel on a slow server: one cancel, and its Undo is the last word', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    const answers = [], undoables = [];
    context.API.recordings.getScheduledWithRecent = () => new Promise((r) => { answers.push(() => r([row])); });
    context.UI.undoable = (message, opts) => { undoables.push(opts); };
    await guide.showProgramDetails(p);
    const first = button(document, 'modal-cancel-recording').onclick({});
    dialogEl(document).close();
    await guide.showProgramDetails(p);
    const dialogs = document.body.querySelectorAll('dialog');
    const second = dialogs[dialogs.length - 1].querySelector('#modal-cancel-recording').onclick({});
    answers.forEach(a => a());
    await Promise.all([first, second]);
    assert.equal(undoables.length, 1, 'the closed menu cancels nothing');
    // a refresh of the Guide during the Undo does not list it again, to be cancelled a second time
    context.API.recordings.getScheduledWithRecent = async () => [row];
    await guide.loadSchedules();
    assert.equal(guide.schedules.length, 0);
    await undoables[0].undo();
    assert.equal(guide.schedules.length, 1);
    assert.deepEqual(calls, []);
});

test('Cancel, then the menu closed while it is checked: nothing is cancelled', async () => {
    const { document, guide, calls, context } = browser();
    const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    let answer;
    context.API.recordings.getScheduledWithRecent = () => new Promise((r) => { answer = () => r([row]); });
    context.UI.undoable = () => assert.fail('cancelled');
    await guide.showProgramDetails(p);
    const pressed = button(document, 'modal-cancel-recording').onclick({});
    dialogEl(document).close();
    answer();
    await pressed;
    assert.deepEqual([calls.length, guide.schedules.length], [0, 1]);
});

test('a booked programme: Cancel recording comes first, and no press left over from the one that opened the window counts', async () => {
    const { document, guide, calls, context } = browser();
    context.performance = { now: () => 1000 };
    const p = programme(SOON);
    guide.schedules = [{ id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) }];
    await guide.showProgramDetails(p);
    const html = dialogEl(document).querySelector('.ui-dialog-body').innerHTML;
    assert.ok(html.indexOf('modal-cancel-recording') < html.indexOf('modal-record-series-new'), 'it has the focus, and an Undo');
    await button(document, 'modal-record-series-new').onclick({ timeStamp: 1200 });
    assert.equal(calls.length, 0);
    await button(document, 'modal-record-series-new').onclick({ timeStamp: 1500 });
    assert.equal(calls.length, 1);
});

test('while something is sent nothing else is, and Extra time stays as it was sent', async () => {
    const { document, guide, calls, context } = browser();
    let answer;
    context.API.recordings.addRule = (body) => { calls.push(['addRule', body]); return new Promise((r) => { answer = r; }); };
    await guide.showProgramDetails(programme(SOON));
    await new Promise((r) => setImmediate(r));
    const sent = button(document, 'modal-record-series').onclick({});
    button(document, 'modal-record-series-new').onclick({});
    button(document, 'modal-record').onclick({});
    press(document, { 'data-act': 'r-screen', 'data-to': 'extra' });
    step(document, 'post', 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls.length, 1);
    assert.equal(shown(document, 'modal-extra-value'), 'Usual');
    answer({ scheduled: 1 });
    await sent;
    assert.equal(dialogEl(document), undefined);
});

// #582: the Undo of a rule's booking ran out, its cancel was still checking (or ran out while the rule was being asked
// for): the cancel went out during the request, a no to that episode which the new rule then counted as booked.
test('#582 a rule\'s cancel cannot go out while a new series rule is being added; without a rule it still does', async () => {
    for (const fails of [false, true]) {
        const { document, guide, calls, context } = browser();
        context.API.recordings.nothingToCancel = () => false;
        const p = programme({ ...SOON, stableId: 's1' });
        const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start), rule_id: 3 };
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => [row];
        let held;
        context.API.recordings.addRule = async () => {
            calls.push(['addRule']);
            held.onEnd('timeout'); // the Undo runs out while the rule is being asked for
            await new Promise((r) => setTimeout(r, 5));
            if (fails) throw Object.assign(new Error('No.'), { status: 400 });
            return { scheduled: 1 };
        };
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        held = context.toasts.at(-1)[1];
        await guide.showProgramDetails(p);
        await button(document, 'modal-record-series-new').onclick({});
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(calls.map(c => c[0]), fails ? ['addRule', 'cancel'] : ['addRule'], fails ? 'no rule: cancelled after all' : 'no cancel');
    }
});

test('#576 Escape on the Extra time page goes back to the menu, keeping the minutes', async () => {
    const { document, guide, calls } = browser();
    await guide.showProgramDetails(programme(SOON));
    await new Promise((r) => setImmediate(r));
    press(document, { 'data-act': 'r-screen', 'data-to': 'extra' });
    step(document, 'post', 1);
    dialogEl(document).escape();
    assert.equal(shown(document, 'modal-extra-value'), '1 min early, 6 min late');
    await button(document, 'modal-record').onclick({});
    assert.equal(calls[0][1].postBufferMin, 6);
});

test('#576 a programme that could not be saved keeps its window and the minutes chosen', async () => {
    for (const id of ['modal-record', 'modal-record-series']) {
        const { document, guide, context } = browser();
        context.API.recordings.schedule = async () => { throw new Error('No.'); };
        context.API.recordings.addRule = async () => { throw new Error('No.'); };
        context.console.error = () => {};
        await guide.showProgramDetails(programme(SOON));
        await new Promise((r) => setImmediate(r));
        press(document, { 'data-act': 'r-screen', 'data-to': 'extra' });
        step(document, 'post', 1);
        press(document, { 'data-act': 'r-screen', 'data-to': 'main' });
        await button(document, id).onclick({});
        assert.ok(dialogEl(document), `${id}: still open`);
        assert.equal(shown(document, 'modal-extra-value'), '1 min early, 6 min late');
    }
});

test('#564 Cancel says it is cancelling while the server is slow to answer', async () => {
    const { document, guide, context } = browser();
    const p = programme(SOON), row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: Date.parse(p.start) };
    guide.schedules = [row];
    let answer;
    context.API.recordings.getScheduledWithRecent = () => new Promise((r) => { answer = r; });
    context.UI.undoable = () => {};
    await guide.showProgramDetails(p);
    const pressed = button(document, 'modal-cancel-recording').onclick({});
    assert.match(button(document, 'modal-cancel-recording').innerHTML, /Cancelling…/);
    answer([row]);
    await pressed;
});

// #582: the answer to a new rule can be lost after the server saved it: a cancel sent then is a no to that episode.
test('#582 a series rule with no clear refusal: the held cancel goes only if the rules say it is not there', async () => {
    const run = async (failure, rules) => {
        const { document, guide, calls, context } = browser();
        context.API.recordings.nothingToCancel = () => false;
        const p = programme({ ...SOON, stableId: 's1' });
        const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start), rule_id: 3 };
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => [row];
        context.API.recordings.addRule = async () => { calls.push(['addRule']); throw failure; };
        context.API.recordings.getRules = rules;
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        const notice = context.toasts.at(-1)[1];
        await guide.showProgramDetails(p);
        await button(document, 'modal-record-series-new').onclick({});
        await new Promise((r) => setTimeout(r, 10));
        const said = context.toasts.at(-1)[0];
        notice.onEnd('timeout'); // whatever still waits for its Undo goes now
        await new Promise((r) => setTimeout(r, 10));
        return { sent: calls.map(c => c[0]), said, open: !!dialogEl(document) };
    };
    const rule = { id: 3, kind: 'series', match: 'evening news', sourceId: 1, channelId: 'pos_9', stableId: 's1', enabled: true };
    const other = { ...rule, stableId: 's2' };
    const lost = new TypeError('Failed to fetch'), broke = Object.assign(new Error('boom'), { status: 500 });
    for (const failure of [lost, broke]) {
        let got = await run(failure, async () => [rule]);
        assert.deepEqual(got.sent, ['addRule'], 'the rule is there: nothing cancelled');
        assert.equal(got.said, 'Series rule added: Evening News (new episodes only)');
        assert.equal(got.open, false);
        got = await run(failure, async () => [other, { ...rule, enabled: false }]);
        assert.deepEqual(got.sent, ['addRule', 'cancel'], 'no such rule: cancelled after all');
        got = await run(failure, async () => { throw new Error('offline'); });
        assert.deepEqual(got.sent, ['addRule'], 'not known: nothing cancelled');
        assert.equal(got.said, 'Could not check whether the series rule was added, so Evening News was not cancelled.');
    }
    const got = await run(Object.assign(new Error('At most 100 rules.'), { status: 400 }), async () => assert.fail('a refusal needs no read'));
    assert.deepEqual(got.sent, ['addRule', 'cancel']);
});

test('#564 a channel without a stable id: the programme that starts under a minute from the booked one is not offered its Cancel', async () => {
    const { document, guide } = browser();
    const p = programme(SOON), at = Date.parse(p.start);
    const next = programme({ title: 'Weather', start: new Date(at + 30000).toISOString(), stop: p.stop });
    guide.schedules = [{ id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: at + 30000 }];
    guide.rows = [{ id: 'pos_4', sourceId: 2, programmes: [] }, { id: 'pos_4', sourceId: 1, programmes: [{ startMs: at }, { startMs: at + 30000 }] }];
    assert.equal(guide.scheduleFor('1', 'pos_4', at), null, 'the neighbour is not booked');
    assert.equal(guide.scheduleFor('1', 'pos_4', at + 30000).id, 41);
    await guide.showProgramDetails(p);
    assert.equal(button(document, 'modal-cancel-recording'), null);
    dialogEl(document).escape();
    await guide.showProgramDetails(next);
    assert.ok(button(document, 'modal-cancel-recording'));
});

// #582: a refused rule used to send the cancel at once, and a page closed while the rule was asked for never sent it.
test('#582 a refused rule leaves the cancel its Undo; a page that goes meanwhile sends it', async () => {
    for (const leaves of [false, true]) {
        const { document, guide, calls, context } = browser();
        context.API.recordings.nothingToCancel = () => false;
        const p = programme({ ...SOON, stableId: 's1' });
        const row = { id: 41, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', title: p.title, program_start: Date.parse(p.start), rule_id: 3 };
        guide.schedules = [row];
        context.API.recordings.getScheduledWithRecent = async () => [row];
        context.API.recordings.addRule = async () => {
            calls.push(['addRule']);
            if (leaves) context.UI.flushPending();
            throw Object.assign(new Error('No.'), { status: 400 });
        };
        await guide.showProgramDetails(p);
        await button(document, 'modal-cancel-recording').onclick({});
        const notice = context.toasts.at(-1)[1];
        await guide.showProgramDetails(p);
        await button(document, 'modal-record-series-new').onclick({});
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(calls.map(c => c[0]), leaves ? ['addRule', 'cancel'] : ['addRule'], leaves ? 'sent as the page goes' : 'not yet: its Undo is still there');
        if (leaves) continue;
        assert.ok(context.UI.waitingCancel(guide.airingOf(p)), 'and can still be put back');
        notice.onEnd('timeout');
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(calls.map(c => c[0]), ['addRule', 'cancel'], 'sent when its time is up');
    }
});
