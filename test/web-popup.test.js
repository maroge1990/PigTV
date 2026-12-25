const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument, FakeEvent } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// The pop-up of rows and the picture card (23 Dec 2026), shared by Recordings, the Guide and Sport.
function browser() {
    const document = createDocument();
    const context = vm.createContext({ console, document, setTimeout, clearTimeout, addEventListener() {} });
    context.window = context;
    loadUi(context);
    for (const f of ['js/components/ChannelList.js', 'js/pages/SportView.js', 'js/components/GameCard.js', 'js/components/PopUp.js']) vm.runInContext(webSource(f), context);
    const dialog = () => document.body.querySelectorAll('dialog')[0];
    /** A press on row `i`: the fake page has no parsed rows, so one is put there. */
    const press = (i, event) => {
        const row = document.createElement('button');
        row.setAttribute('data-row', String(i));
        dialog().querySelector('.ui-dialog-body').appendChild(row);
        if (event) row.dispatchEvent(new FakeEvent('click', event)); else row.click();
    };
    const body = () => dialog().querySelector('.ui-dialog-body').innerHTML;
    return { context, PopUp: context.PopUp, GameCard: context.GameCard, dialog, press, body };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a pop-up: its rows in order, escaped; a press closes it, then acts; an empty row is left out', () => {
    const { PopUp, dialog, press, body } = browser();
    const did = [];
    PopUp.open({ title: 'A <b> v B', meta: ['One & two', ''], rows: [{ label: 'Play <i>', value: '38:00', run: () => did.push(!!dialog()) }, false,
        { label: 'New only', on: true }, { label: 'Delete', danger: true }, { label: 'Day 1', sub: 'x', percent: 40, dim: true }, { label: 'Cricket', checked: true }] });
    const html = body();
    assert.match(html, /data-row="0"><span class="popup-words"><span class="popup-label">Play &lt;i&gt;<\/span><\/span><span class="popup-value pig-amount">38:00</);
    assert.match(html, /data-row="1" role="switch" aria-checked="true"/);
    assert.match(html, /popup-row is-danger" data-row="2"/);
    assert.match(html, /popup-row is-dim" data-row="3"[\s\S]*width:40%/);
    assert.match(html, /data-row="4" aria-pressed="true"[\s\S]*popup-tick/);
    assert.equal(dialog().querySelector('.popup-meta').innerHTML, '<p class="pig-amount">One &amp; two</p>');
    press(0);
    assert.deepEqual(did, [false], 'closed before it acted');
});

test('a row with a menu of its own: its ⋯ beside it, a choice closes the pop-up first, a link leaves it open', () => {
    const { context, PopUp, dialog, body } = browser();
    const did = [], attached = [];
    context.UI.menu.attach = (button, items, options) => attached.push({ items, options });
    const all = context.document.createElement('div').constructor.prototype, find = all.querySelectorAll;
    all.querySelectorAll = function (q) { // the fake page has no parsed rows
        return q === '.popup-more' ? [...String(this.innerHTML).matchAll(/class="popup-more" aria-label="([^"]*)"/g)].map(([, label]) => ({ getAttribute: () => label })) : find.call(this, q);
    };
    PopUp.open({ title: 'Bluey', rows: [{ label: 'Plain' }, { label: 'Ep <1>', more: () => [{ label: 'Download', href: '/x' }, { label: 'Delete', run: () => did.push(!!dialog()) }] }] });
    assert.equal(body().match(/popup-line/g).length, 1);
    assert.equal(attached.length, 1);
    const [link, remove] = attached[0].items();
    assert.equal(link.href, '/x');
    assert.equal(link.run, undefined);
    remove.run();
    assert.deepEqual(did, [false], 'closed before it acted');
});

test('a row that stays keeps the pop-up open and can show other rows', () => {
    const { PopUp, press, dialog, body } = browser();
    const popup = PopUp.open({ title: 'Filter', rows: [{ label: 'Sport', stay: true, run: () => popup.update({ title: 'Sport', rows: [{ label: 'Cricket' }] }) }] });
    press(0);
    assert.ok(dialog().open);
    assert.match(body(), /Cricket/);
});

test('a question is true only for its yes: No, Escape and a click outside all mean no', async () => {
    for (const [how, want] of [['yes', true], ['no', false], ['escape', false], ['outside', false]]) {
        const { PopUp, dialog, press, body } = browser();
        const answer = PopUp.askStop('Derby');
        assert.match(body(), /is-danger" data-row="0">[\s\S]*Stop recording<[\s\S]*Keep recording</);
        assert.match(dialog().textContent + dialog().querySelector('.popup-meta').innerHTML, /Stop recording Derby\?[\s\S]*What it has recorded so far is kept\./);
        if (how === 'yes') press(0); else if (how === 'no') press(1); else if (how === 'escape') dialog().escape(); else dialog().backdropClick();
        assert.equal(await answer, want, how);
        await tick();
    }
});

test('a question is not answered by the second half of a double-click, or by a key held down, that opened it', async () => {
    const { context, PopUp, dialog, press } = browser();
    context.performance = { now: () => 1000 };
    let answer;
    PopUp.askStop('Derby').then((a) => { answer = a; });
    press(0, { timeStamp: 1150 });
    await tick();
    assert.equal(answer, undefined);
    assert.ok(dialog().open);
    const held = new FakeEvent('keydown', { key: 'Enter', repeat: true });
    dialog().dispatchEvent(held);
    assert.equal(held.defaultPrevented, true);
    press(0, { timeStamp: 1600 });
    await tick();
    assert.equal(answer, true);
});

// The card's colours: each side's own, dark enough for white text, and never two alike.
const light = (css) => { const [r, g, b] = css.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

test('any two team colours give a card white text reads on (at least 4.5 to 1), and two different sides', () => {
    const { GameCard } = browser();
    const colours = ['#ffffff', '#000000', '#e20520', '#ffdd00', '#00ff00', '#144992', '#0b0b3b', '#7f7f7f', '#ff8800', 'nonsense'];
    for (const a of colours) for (const b of colours) {
        const [one, two] = GameCard.pair([{ color: a, alternateColor: '#ffffff' }, { color: b, alternateColor: '#222222' }]);
        for (const c of [one, two]) assert.ok(1.05 / (light([...c]) + 0.05) >= 4.5, `${a} ${b}: ${[...c]}`);
        if (a !== 'nonsense' && b !== 'nonsense') assert.notDeepEqual([...one], [...two], `${a} ${b}`);
    }
});

test('when both sides wear the same colour, the one not followed takes its second', () => {
    const { GameCard } = browser();
    const red = { color: '#e20520', alternateColor: '#ffffff' }, scarlet = { color: '#d01010', alternateColor: '#0033aa' };
    const pair = (...x) => GameCard.pair(...x).map((c) => [...c].join());
    const [first, second] = pair([red, scarlet]);
    assert.equal(first, pair([red, { color: '#0033aa' }])[0], 'the first keeps its red');
    assert.equal(second, pair([{ color: '#ffdd00' }, { color: '#0033aa' }])[1]);
    assert.equal(pair([red, scarlet], [1])[1], pair([{ color: '#ffdd00' }, scarlet])[1], 'followed: it keeps its own');
});

test('a card escapes what it is given and has one button with a name', () => {
    const { GameCard } = browser();
    const html = GameCard.html({ key: 'a"b', label: 'X <1>', title: '<img src=x>', from: '<b>', corner: { text: '<i>', tone: 'live' }, sub: '<u>', image: 'x" onerror="1' });
    assert.doesNotMatch(html, /<img src=x>|<b>|<i>|<u>|onerror="1"/);
    assert.equal((html.match(/<button/g) || []).length, 1);
    assert.match(html, /class="live-dot"/);
});

test('#573 #564 the second press of a double click, landing outside, leaves the pop-up open: a question is not answered No by it', async () => {
    const { PopUp, dialog } = browser();
    let answer = null;
    PopUp.askStop('Arsenal').then((a) => { answer = a; });
    const d = dialog();
    d.dispatchEvent(new FakeEvent('mousedown', { clientX: 0, clientY: 0 }));
    d.dispatchEvent(new FakeEvent('click', { clientX: 0, clientY: 0, detail: 2 }));
    await tick();
    assert.deepEqual([dialog() === d, answer], [true, null]);
    d.backdropClick();
    await tick();
    assert.equal(answer, false, 'a single press outside still leaves it');
});

test('#573 long team names leave the pop-up heading room for its date on a small phone (checked in Chromium at 320 x 568)', () => {
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/css/cards.css'), 'utf8');
    assert.match(css, /\.popup \.ui-dialog-header \{[^}]*max-height: 60dvh/);
});
