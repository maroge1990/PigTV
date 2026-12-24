'use strict';
// Opus review of #327: Cancel recording with its 10 s Undo. As iOS: the card loses its recording at once (so the menu
// and the record page offer Record, never a Change recording of a recording about to go), through refreshes too; Undo
// puts it back; a new Record on the game during the Undo sends the waiting cancel first and then records, so the new
// recording stands and the cancel is sent once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, page } = require('./helpers/sportWeb');

async function harness({ row = {}, press = true, list = null } = {}) {
    const calls = [];
    const f = answer(); // nxt: set to record, scheduleId 4
    let deleted = false;
    const b = browser({ request: async (m, url, body) => {
        calls.push([m, url, body]);
        if (m === 'POST' && url.endsWith('/cancel')) { deleted = true; return {}; } // #417: the cancel-only route
        if (url === '/recordings/scheduled' && list) return list();
        if (url === '/recordings/scheduled') return deleted ? [] : [{ id: 4, status: 'scheduled', pre_buffer_min: 2, post_buffer_min: 15, source_id: 1, channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2', ...row }];
        if (url === '/sports/front') return JSON.parse(JSON.stringify(f)); // the server still lists it until the cancel is sent
        return url === '/sports/pages/preferences' ? { spoilerFree: false } : {};
    }, recordings: { schedule: async (d) => { calls.push(['schedule', d]); return { id: 5 }; } } });
    const p = page(b, { setLocation() {}, navigateTo() {} });
    await p.show('');
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate); };
    p.openRecord('nxt');
    await settle();
    // the notice's Undo is not drawn by the fake DOM: what it runs is kept here
    const real = b.context.UI.undoable;
    let options = null;
    b.context.UI.undoable = (message, o) => { options = o; return real.call(b.context.UI, message, o); };
    if (press) b.document.body.querySelector('dialog [data-act="r-cancel"]').click();
    return { b, p, calls, settle, undo: () => options, deletes: () => calls.filter(c => c[0] === 'POST' && String(c[1]).endsWith('/cancel')) };
}

test('cancelled with Undo open: the game has no recording at once, also after a refresh; nothing sent yet', async () => {
    const h = await harness();
    assert.equal(h.deletes().length, 0, 'held for its Undo');
    assert.equal(h.p.game('nxt').recording, null);
    await h.p.refresh();
    assert.equal(h.p.game('nxt').recording, null, 'a refresh that still lists it does not bring it back');
    assert.deepEqual(Array.from(h.p.gameMenu('nxt'), r => r.label), ['Record'], 'Record, not Change recording');
});

test('Record again during the Undo: the cancel is sent first and once, then the new recording is made', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    assert.doesNotMatch(h.b.document.body.querySelector('dialog .ui-dialog-body').innerHTML, /CHANGE RECORDING/);
    h.b.document.body.querySelector('dialog [data-act="r-save"]').click();
    await h.settle();
    const order = h.calls.filter(c => c[1] === '/recordings/scheduled/4/cancel' || c[0] === 'schedule').map(c => c[0]);
    assert.deepEqual(order, ['POST', 'schedule'], 'the waiting cancel first, then the new recording');
    await h.b.context.UI.flushPending();
    await h.settle();
    assert.equal(h.deletes().length, 1, 'never sent twice (the notice ending later sends nothing more)');
});

test('the quick Record (a race weekend\'s session) during the Undo does the same', async () => {
    const h = await harness();
    await h.p.record('nxt');
    await h.settle();
    assert.deepEqual(h.calls.filter(c => c[1] === '/recordings/scheduled/4/cancel' || c[0] === 'schedule').map(c => c[0]), ['POST', 'schedule']);
});

test('a cancel refused as started or moved since leaves the recording on the game and says so', async () => {
    for (const [code, words] of [['started', /has started recording, so it was not cancelled\.$/], ['moved', /is no longer set to record there, so nothing was cancelled\.$/]]) {
        const at = Date.now() + 3600000, h = await harness({ row: { program_start: at } });
        let body;
        const real = h.b.context.API.request;
        h.b.context.API.request = async (m, url, sent) => {
            if (!url.endsWith('/cancel')) return real(m, url, sent);
            body = JSON.parse(JSON.stringify(sent));
            throw Object.assign(new Error('No.'), { status: 409, code });
        };
        await h.undo().commit({});
        await h.settle();
        assert.deepEqual(body, { notStarted: true, expect: { sourceId: 1, channelItemId: '102', stableId: 's2', programStart: at } });
        assert.match(h.b.context.toasts.at(-1)[0], words);
        assert.ok(h.p.game('nxt').recording);
    }
});

test('recorded from Sport while a cancel made on another page waits for its Undo: that booking is put back', async () => {
    for (const quick of [true, false]) {
        const h = await harness({ press: false });
        const g = h.p.game('nxt'), did = [];
        delete g.recording;
        h.b.context.UI.keepBooking = async (airing) => { did.push(airing); return null; };
        if (quick) await h.p.record('nxt');
        else { h.p.openRecord('nxt'); await h.settle(); h.b.document.body.querySelectorAll('dialog [data-act="r-save"]')[0].click(); await h.settle(); }
        assert.ok(did.length === 1 && did[0].sourceId && did[0].channelItemId && did[0].programStart && did[0].programEnd, JSON.stringify(did));
    }
});

test('Undo puts the recording back on the game and its card', async () => {
    const h = await harness();
    assert.equal(h.p.game('nxt').recording, null);
    h.undo().undo();
    assert.deepEqual(JSON.parse(JSON.stringify(h.p.game('nxt').recording)), { scheduleId: 4, status: 'scheduled' });
    assert.equal(h.p.cancels.size, 0);
    assert.equal(h.deletes().length, 0);
});

test('a recording that began since the page was drawn asks before it is stopped', async () => {
    const h = await harness({ row: { status: 'recording' }, press: false });
    const asked = [];
    Object.assign(h.b.context.PopUp, { askStop: async (title) => { asked.push(title); return false; } });
    h.b.document.body.querySelector('dialog [data-act="r-cancel"]').click();
    await h.settle();
    assert.equal(asked.length, 1);
    assert.equal(h.deletes().length, 0);
});

test('one that begins during its Undo is not cancelled: it is back on the game, and says so', async () => {
    const row = { status: 'scheduled' };
    const h = await harness({ row });
    row.status = 'recording'; // spread into each answer: only the next one has it
    const real = h.b.context.API.recordings.getScheduled;
    h.b.context.API.recordings.getScheduled = async () => (await real()).map(r => ({ ...r, status: 'recording' }));
    await h.undo().commit({});
    await h.settle();
    assert.equal(h.deletes().length, 0);
    assert.ok(h.p.game('nxt').recording);
    assert.match(h.b.context.toasts.at(-1)[0], /has started recording, so it was not cancelled\./);
    // the page going: nobody to wait for, so its start having passed decides
    const gone = await harness({ row: { program_start: Date.now() + 60000 } }); // 2 minutes' lead-in
    await gone.undo().commit({ keepalive: true });
    assert.equal(gone.deletes().length, 0);
    const later = await harness({ row: { program_start: Date.now() + 600000 } });
    await later.undo().commit({ keepalive: true });
    assert.equal(later.deletes().length, 1);
    // #564: one still waiting for a connection has not begun, whatever its start
    const waiting = await harness({ row: { status: 'waiting', program_start: Date.now() - 600000 } });
    await waiting.undo().commit({ keepalive: true });
    assert.equal(waiting.deletes().length, 1);
});

test('Cancel waits for the booking to be read, and cancels it as it was then', async () => {
    let answer;
    const slow = await harness({ press: false, list: () => new Promise((r) => { answer = r; }) });
    const button = () => slow.b.document.body.querySelector('dialog [data-act="r-cancel"]');
    assert.ok(button().disabled || button().getAttribute('disabled') !== null, 'off until then');
    const at = Date.now() + 3600000, row = { id: 4, status: 'scheduled', source_id: 1, channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2', program_start: at, program_end: at + 7200000 };
    answer([row]);
    await slow.settle();
    assert.ok(!button().disabled && button().getAttribute('disabled') === null);

    // From a menu nothing has been read: it is read at the press, never only after the Undo, when it may have moved.
    const h = await harness({ press: false }), listed = [[row], [{ ...row, channel_item_id: '107', channel_stable_id: 's7' }]];
    h.b.context.API.recordings.getScheduled = async () => listed.shift();
    const sent = [];
    h.b.context.API.recordings.cancelScheduled = async (id, options) => { sent.push(options.booking.channel_stable_id); return {}; };
    const g = h.p.game('nxt');
    h.p.cancelRecording({ g, rec: { id: 4, status: 'scheduled' }, schedule: null, gone: false });
    await h.settle();
    await h.undo().commit({});
    assert.deepEqual(sent, ['s2']);
});

test('its booking never read, and no answer or no time for one: not sent, since its lead-in may have begun', async () => {
    for (const ctl of [{}, { keepalive: true }]) {
        const h = await harness({ press: false, list: () => { throw new Error('offline'); } });
        h.p.cancelRecording({ g: h.p.game('nxt'), rec: { id: 4, status: 'scheduled' }, schedule: null, gone: false }); // from a menu
        await h.undo().commit(ctl);
        await h.settle();
        assert.equal(h.deletes().length, 0);
        assert.equal(h.p.game('nxt').recording.status, 'scheduled', 'back on the game, not said to record');
        assert.match(h.b.context.toasts.at(-1)[0], /could not be checked, so it was not cancelled\./);
    }
});
