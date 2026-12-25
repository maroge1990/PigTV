const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// #199 (D-41, C-U): Settings › Sports › "Your sport", a panel of its own (public/js/pages/SportSettings.js). The model
// is pure; the panel is driven here through a fake root and a fake API. The old web has no such panel.
const source = fs.readFileSync(path.join(__dirname, '../public/js/pages/SportSettings.js'), 'utf8');
const { loadUi, globalUi } = require('./helpers/webUi');
globalUi();
const { SportFollowModel: M } = require('../public/js/pages/SportSettings.js');
const { nameCalls } = require('./helpers/webApi');
const catalog = [
    { sport: 'Football', leagues: [{ league: 'EPL', label: 'EPL', heading: 'Domestic leagues' }, { league: 'FA Cup', label: 'FA Cup', heading: 'Domestic cups' },
        { league: 'Champions League', label: 'Champions League', heading: 'European club competitions' }] },
    { sport: 'Tennis', leagues: [{ league: 'Grand Slams', label: 'Grand Slams', heading: null }, { league: 'ATP Tour', label: 'ATP Tour', heading: null }] },
    { sport: 'American football', leagues: [{ league: 'NFL', label: 'NFL', heading: null }] }];

test('#199: the model: a sport starts with its first league, keeps at least one, names once, order by moves', () => {
    let s = { spoilerFree: false, sports: [] };
    s = M.addSport(s, 'Football', catalog);
    assert.deepEqual(s.sports, [{ sport: 'Football', leagues: ['EPL'], teams: [] }]);
    assert.equal(M.addSport(s, 'Football', catalog), s, 'once');
    s = M.addLeague(M.addLeague(s, 'Football', 'Champions League'), 'Football', 'FA Cup');
    assert.deepEqual(s.sports[0].leagues, ['EPL', 'Champions League', 'FA Cup']);
    assert.deepEqual(M.move(['a', 'b', 'c'], 2, -1), ['a', 'c', 'b']);
    assert.deepEqual(M.move(['a', 'b'], 0, -1), ['a', 'b']);
    let r = M.addName(s, 'Football', '  Arsenal ');
    assert.deepEqual(r.state.sports[0].teams, ['Arsenal']);
    assert.match(M.addName(r.state, 'Football', 'arsenal').error, /followed already/);
    s = M.addName(r.state, 'Football', 'Celtic').state;
    // removing a league: a team only it lists goes with it (after a warning); unknown lists never count against a team
    const names = { EPL: ['Arsenal', 'Chelsea'], 'Champions League': ['Arsenal', 'Celtic'], 'FA Cup': null };
    const namesOf = (l) => names[l] ?? null;
    r = M.removeLeague(s, 'Football', 'Champions League', namesOf);
    assert.deepEqual(r.orphans, [], 'the FA Cup\'s list is not known yet: Celtic may play there');
    names['FA Cup'] = ['Arsenal'];
    r = M.removeLeague(s, 'Football', 'Champions League', namesOf);
    assert.deepEqual([r.state.sports[0].leagues, r.orphans], [['EPL', 'FA Cup'], ['Celtic']]);
    const one = { spoilerFree: false, sports: [{ sport: 'American football', leagues: ['NFL'], teams: [] }] };
    assert.match(M.removeLeague(one, 'American football', 'NFL').error, /at least one league/);
    assert.equal(M.ruleFor([{ id: 3, kind: 'team', sport: 'Football', match: 'ARSENAL' }], 'Football', 'Arsenal').id, 3);
    assert.equal(M.ruleFor([{ id: 3, kind: 'sport', match: 'Arsenal' }], 'Football', 'Arsenal'), null);
});

const element = () => ({ innerHTML: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector: () => null, querySelectorAll: () => [], focus() {} });
function panel(responses, { answer = true } = {}) {
    const calls = [], asked = [], sheets = [];
    const root = element();
    const ctx = vm.createContext({ confirm: (q) => { asked.push(q); return answer; }, CSS: { escape: (v) => v }, console,
        API: { request: async (method, url, body, opts) => {
            calls.push([method, url, body, opts]);
            const key = `${method} ${url.split('?')[0]}`;
            const r = await (typeof responses[key] === 'function' ? responses[key](body, url) : responses[key]);
            if (r instanceof Error) throw r;
            return JSON.parse(JSON.stringify(r ?? {}));
        } } });
    nameCalls(ctx);
    loadUi(ctx);
    ctx.fakeDialog = ({ title, onClose }) => { const s = { title, body: element(), open() {}, close: () => onClose() }; s.body.querySelector = () => (s.results ||= element()); sheets.push(s); return s; };
    vm.runInContext('UI.dialog = { create: fakeDialog };', ctx);
    vm.runInContext(`${source}\nthis.SportFollowSettings = SportFollowSettings;`, ctx);
    const settings = new ctx.SportFollowSettings(root, { currentUser: () => ctx.me || { username: 'mark' } });
    return { settings, root, calls, asked, ctx, sheets };
}
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };

test('#199: the panel shows the account\'s sports, leagues under headings, names, suggestions and Record every game', async () => {
    const follows = { spoilerFree: true, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal', '<b>x</b>'] },
        { sport: 'Tennis', leagues: ['ATP Tour'], teams: ['Jannik Sinner'] }] };
    const { settings, root, sheets } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': follows,
        'GET /recordings/rules': [{ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true, createdByName: 'sam' }],
        'GET /sports/suggestions': { suggestions: [{ sport: 'Football', team: 'Arsenal', league: 'Champions League', label: 'Champions League', start: Date.parse('2026-11-04T20:00Z') }] },
        'GET /sports/names': (b, url) => ({ names: url.includes('EPL') ? ['Arsenal', 'Chelsea'] : ['Jannik Sinner'] }) });
    await settings.load();
    const html = root.innerHTML;
    assert.match(html, /id="sport-follow-spoilers" data-key="spoilers" checked/);
    const tiles = [...html.matchAll(/<button type="button" class="(sport-tile[^"]*)" data-act="([^"]+)" data-sport="([^"]+)"/g)].map(m => m.slice(1));
    assert.deepEqual(tiles, [['sport-tile', 'open-sport', 'Football'], ['sport-tile', 'open-sport', 'Tennis'], ['sport-tile is-off', 'sport-add', 'American football']], 'followed first, in order; the rest faded');
    assert.match(html, /Champions League has <b>Arsenal<\/b> games too/);
    assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/, 'names are escaped');
    assert.ok(!html.includes('<b>x</b>'));
    assert.deepEqual([...html.matchAll(/data-act="open-team" data-sport="[^"]+" data-name="([^"]+)"/g)].map(m => m[1]), ['Arsenal', '&lt;b&gt;x&lt;/b&gt;', 'Jannik Sinner']);

    await settings.act({ act: 'open-sport', sport: 'Football' });
    assert.equal(sheets.at(-1).title, 'Football');
    assert.match(sheets.at(-1).body.innerHTML, /<h3 class="sport-sheet-heading">Domestic cups<\/h3>[\s\S]*data-add-league="Football" value="FA Cup" data-key="league FA Cup" >/, 'a switch per competition, under its heading');
    assert.match(sheets.at(-1).body.innerHTML, /data-remove-league="Football" value="EPL" data-key="league EPL" checked>/);
    sheets.at(-1).close();
    await settings.act({ act: 'open-team', sport: 'Football', name: 'Arsenal' });
    assert.match(sheets.at(-1).body.innerHTML, /Record every game<span class="settings-note">Set by sam<\/span>[\s\S]*data-record-every="Arsenal" data-sport="Football"[^>]*checked>/);
    sheets.at(-1).close();
    await settings.act({ act: 'open-team', sport: 'Tennis', name: 'Jannik Sinner' });
    assert.ok(!/data-record-every/.test(sheets.at(-1).body.innerHTML), 'people are followed, not recorded by "every game"');
});

test('#199 / #276: changes save the whole list; unfollowing a team is at once, its "Record every game" stops when the notice ends, Undo keeps both', async () => {
    const plain = (v) => JSON.parse(JSON.stringify(v));
    for (const undo of [false, true]) {
        let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'Champions League'], teams: ['Arsenal'] }] };
        const { settings, root, calls, asked, ctx } = panel({
            'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = plain(body)),
            'GET /recordings/rules': [{ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true }], 'DELETE /recordings/rules/9': { success: true },
            'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal'] } });
        await settings.load();
        const click = (data) => root.listeners.click({ target: { closest: () => ({ dataset: data }) } });
        await click({ act: 'name-remove', sport: 'Football', name: 'Arsenal' });
        assert.deepEqual(stored.sports[0].teams, [], 'unfollowed at once');
        assert.deepEqual(asked, [], 'no question');
        const [message, options] = ctx.toasts.at(-1);
        assert.equal(message, 'Unfollowed Arsenal. Recording every Arsenal game stops too.');
        assert.equal(options.action.label, 'Undo');
        assert.equal(calls.some(c => c[0] === 'DELETE'), false, 'the rule is untouched while Undo is open');
        if (undo) {
            await options.action.run(); options.onEnd('action'); await settle();
            assert.deepEqual(stored.sports[0].teams, ['Arsenal'], 'Undo saves the old list again');
            assert.equal(calls.some(c => c[0] === 'DELETE'), false, 'and the rule was never deleted');
        } else {
            options.onEnd('timeout'); await settle();
            assert.equal(calls.some(c => c[0] === 'DELETE' && c[1] === '/recordings/rules/9'), true, 'the rule stops when the notice ends');
        }
    }
});

test('#276 (C12): stopping a sport and removing a league are at once with Undo, not a question; Undo puts the list back', async () => {
    const plain = (v) => JSON.parse(JSON.stringify(v));
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'Champions League'], teams: ['Celtic'] }, { sport: 'Tennis', leagues: ['ATP Tour'], teams: [] }] };
    const { settings, root, asked, ctx } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = plain(body)),
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] },
        'GET /sports/names': (b, url) => ({ names: url.includes('Champions') ? ['Celtic'] : ['Arsenal'] }) });
    await settings.load();
    const click = (data) => root.listeners.click({ target: { closest: () => ({ dataset: data }) } });
    await click({ act: 'league-remove', sport: 'Football', league: 'Champions League' });
    assert.deepEqual(stored.sports[0].leagues, ['EPL']);
    assert.deepEqual(stored.sports[0].teams, [], 'the team only that league lists goes with it');
    assert.match(ctx.toasts.at(-1)[0], /^Removed Champions League\. Celtic plays in no other league you follow in Football, so it is unfollowed too\.$/);
    await ctx.toasts.at(-1)[1].action.run(); await settle();
    assert.deepEqual(stored.sports[0].leagues, ['EPL', 'Champions League']);
    assert.deepEqual(stored.sports[0].teams, ['Celtic'], 'Undo puts the league and the team back');
    await click({ act: 'sport-remove', sport: 'Tennis' });
    assert.deepEqual(stored.sports.map(x => x.sport), ['Football']);
    assert.equal(ctx.toasts.at(-1)[0], 'Stopped following Tennis.');
    await ctx.toasts.at(-1)[1].action.run(); await settle();
    assert.deepEqual(stored.sports.map(x => x.sport), ['Football', 'Tennis']);
    assert.deepEqual(asked, [], 'no confirm for any of them');
});

test('#276 (C12): switching "Record every game" off is at once on the page; the rule is deleted when the notice ends, Undo keeps it', async () => {
    const rules = [{ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true }];
    const stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] };
    const { settings, calls, asked, ctx, sheets } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': stored, 'GET /recordings/rules': rules, 'DELETE /recordings/rules/9': { success: true },
        'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal'] } });
    await settings.load();
    await settings.act({ act: 'open-team', sport: 'Football', name: 'Arsenal' });
    const shown = () => sheets[0].body.innerHTML;
    const off = () => settings.onChange({ target: { dataset: { recordEvery: 'Arsenal', sport: 'Football' }, checked: false } });
    await off();
    assert.deepEqual(asked, []);
    assert.doesNotMatch(shown(), /data-record-every="Arsenal"[^>]*checked/, 'shown off at once');
    assert.equal(calls.some(c => c[0] === 'DELETE'), false);
    const [message, options] = ctx.toasts.at(-1);
    assert.equal(message, 'Stopped recording every Arsenal game. Recordings already made stay.');
    options.action.run(); options.onEnd('action');
    assert.match(shown(), /data-record-every="Arsenal"[^>]*checked/, 'Undo: on again, nothing was deleted');
    assert.equal(calls.some(c => c[0] === 'DELETE'), false);
    await off();
    ctx.toasts.at(-1)[1].onEnd('timeout'); await settle();
    assert.equal(calls.some(c => c[0] === 'DELETE' && c[1] === '/recordings/rules/9'), true);
});

// 0420 (0419 Codex round 1): two high, two medium.
test('0420: two quick changes both land: each save is built from what the one before left (high)', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: [] }] };
    const pending = [];
    const { settings, root } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored,
        'PUT /sports/follows': (body) => new Promise(resolve => pending.push(() => resolve((stored = JSON.parse(JSON.stringify(body)))))),
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] } });
    await settings.load();
    const change = (league) => root.listeners.change({ target: { dataset: { addLeague: 'Football' }, value: league } });
    const a = change('FA Cup'), b = change('Champions League');
    while (pending.length < 1) await new Promise(r => setImmediate(r));
    pending.shift()();
    while (pending.length < 1) await new Promise(r => setImmediate(r));
    pending.shift()();
    await Promise.all([a, b]);
    assert.deepEqual(stored.sports[0].leagues, ['EPL', 'FA Cup', 'Champions League']);
});

test('0420: a rule that could not be stopped is said, never "Unfollowed" alone (high); a rule switched off shows off and is switched back on (medium)', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal', 'Chelsea'] }] };
    const rules = [{ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true }, { id: 10, kind: 'team', sport: 'Football', match: 'Chelsea', enabled: false }];
    const { settings, root, calls, ctx } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = JSON.parse(JSON.stringify(body))),
        'GET /recordings/rules': rules, 'DELETE /recordings/rules/9': new Error('Server unavailable'), 'PUT /recordings/rules/10': { id: 10, enabled: true },
        'PUT /recordings/rules/9': () => (refuseOff ? new Error('Server unavailable') : { id: 9, enabled: false }),
        'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal', 'Chelsea'] } }, { answer: false });
    let refuseOff = true;
    await settings.load();
    const rows = (name) => settings.teamSheet({ sport: 'Football', name });
    assert.match(rows('Arsenal'), /data-record-every="Arsenal"[^>]*checked>/);
    assert.doesNotMatch(rows('Chelsea'), /data-record-every="Chelsea"[^>]*checked>/, 'switched off in Recordings: shown off');
    await root.listeners.change({ target: { dataset: { recordEvery: 'Chelsea', sport: 'Football' }, checked: true } });
    assert.ok(calls.some(c => c[0] === 'PUT' && c[1] === '/recordings/rules/10' && c[2].enabled === true), 'switched back on, not a second rule');
    assert.ok(!calls.some(c => c[0] === 'POST' && c[1] === '/recordings/rules'));
    // #276 review: the rule is switched off before anything is unfollowed; when that is refused, nothing is unfollowed.
    const toasts = ctx.toasts.length;
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(stored.sports[0].teams, ['Arsenal', 'Chelsea'], 'not unfollowed: its rule would go on recording');
    assert.match(root.innerHTML, /Nothing was unfollowed: recording every Arsenal game could not be stopped\./);
    assert.equal(ctx.toasts.length, toasts, 'no Undo notice for a change not made');
    refuseOff = false;
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(stored.sports[0].teams, ['Chelsea']);
    ctx.toasts.at(-1)[1].onEnd('timeout'); await settle(); // the notice ends: the rule (off) is deleted, and that fails
    assert.match(root.innerHTML, /Recording every Arsenal game is off, but the rule could not be deleted: delete it in Recordings › Recording rules\./);
});

// #276 review (Codex high, Opus M2/M4): what is waiting for its notice is never lost, and Undo puts back only what went.
function ruleServer(follows) {
    const server = { stored: JSON.parse(JSON.stringify(follows)), rules: [{ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true }] };
    const rule = (url) => server.rules.find(r => `/recordings/rules/${r.id}` === url.split('?')[0]);
    const responses = {
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => server.stored,
        'PUT /sports/follows': (body) => (server.stored = JSON.parse(JSON.stringify(body))),
        'GET /recordings/rules': () => server.rules, 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal', 'Chelsea'] } };
    for (const id of [9]) {
        responses[`PUT /recordings/rules/${id}`] = (body, url) => { const r = rule(url); if (!r) return Object.assign(new Error('gone'), { status: 404 }); Object.assign(r, body); return r; };
        responses[`DELETE /recordings/rules/${id}`] = (body, url) => { server.rules = server.rules.filter(r => r !== rule(url)); return { success: true }; };
    }
    return { server, responses };
}

test('#276 review: unfollowing a team switches its "Record every game" off before the list is saved, so a page closed at any moment never leaves it recording', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal', 'Chelsea'] }] });
    const order = [];
    const put = responses['PUT /sports/follows'];
    responses['PUT /sports/follows'] = (body) => { order.push(['follows', server.rules[0]?.enabled]); return put(body); };
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(order, [['follows', false]], 'the rule was off when the list was saved');
    assert.deepEqual(server.stored.sports[0].teams, ['Chelsea']);
    assert.equal(server.rules[0].enabled, false, 'closed now, with nothing more sent: the rule records nothing');
    assert.equal(ctx.toasts.at(-1)[0], 'Unfollowed Arsenal. Recording every Arsenal game stops too.');
    // The page goes (pagehide, tab hidden, sign-out): the delete is sent at once, with keepalive, and once only.
    await vm.runInContext('UI.flushPending()', ctx);
    const deletes = calls.filter(c => c[0] === 'DELETE');
    assert.equal(deletes.length, 1);
    assert.equal(deletes[0][3]?.keepalive, true, 'sent so that it outlives the page');
    assert.deepEqual(server.rules, []);
    ctx.toasts.at(-1)[1].onEnd('closed'); await settle();
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 1, 'the notice ending later sends nothing again');
});

test('#276 review: Undo puts back only what was removed, onto the list as it is now, and switches the rule back on', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal', 'Chelsea'] }] });
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    const [, notice] = ctx.toasts.at(-1);
    await root.listeners.change({ target: { id: 'sport-follow-spoilers', checked: true, dataset: {} } });
    await root.listeners.change({ target: { dataset: { addLeague: 'Football' }, value: 'FA Cup' } });
    assert.equal(server.stored.spoilerFree, true);
    notice.onEnd('action'); await notice.action.run(); await settle();
    assert.equal(server.stored.spoilerFree, true, 'Hide scores, turned on in the 10 s, stays on');
    assert.deepEqual(server.stored.sports[0].leagues, ['EPL', 'FA Cup'], 'the league added in the 10 s stays');
    assert.deepEqual(server.stored.sports[0].teams, ['Arsenal', 'Chelsea'], 'the team is back in its place');
    assert.equal(server.rules[0].enabled, true, 'and its rule records again');
    await vm.runInContext('UI.flushPending()', ctx);
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 0, 'nothing is sent after Undo');
});

test('#276 review: a team followed again inside the 10 s keeps its rule when the notice ends', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    const [, notice] = ctx.toasts.at(-1);
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-add', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(server.stored.sports[0].teams, ['Arsenal']);
    notice.onEnd('timeout'); await settle();
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 0, 'the rule is not deleted');
    assert.equal(server.rules.length, 1, 'the rule survives');
    assert.equal(server.rules[0].enabled, true, 'and records again: re-following is Undo by another route');
});

test('#276 review: a team followed again whose rule cannot be switched back on stays followed, and a notice says so', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const { settings, root, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    const [, notice] = ctx.toasts.at(-1);
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-add', sport: 'Football', name: 'Arsenal' } }) } });
    const put = responses['PUT /recordings/rules/9'];
    responses['PUT /recordings/rules/9'] = (body, url) => (body.enabled ? new Error('Server unavailable') : put(body, url));
    notice.onEnd('timeout'); await settle();
    assert.deepEqual(server.stored.sports[0].teams, ['Arsenal'], 'the follow stands');
    assert.equal(server.rules[0].enabled, false);
    const [message, options] = ctx.toasts.at(-1);
    assert.equal(options.kind, 'error');
    assert.match(message, /^Following Arsenal again, but recording every Arsenal game could not be switched back on/);
});

test('#276 review: a list that fails to save switches the rule back on; nothing waits for Undo', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    responses['PUT /sports/follows'] = () => new Error('Server unavailable');
    const { settings, root, ctx } = panel(responses);
    await settings.load();
    const toasts = ctx.toasts.length;
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(server.stored.sports[0].teams, ['Arsenal']);
    assert.equal(server.rules[0].enabled, true, 'still followed, still recorded');
    assert.equal(ctx.toasts.length, toasts);
});

test('#276 review: switching "Record every game" off and leaving the page sends the delete once, with keepalive', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const { settings, calls, ctx } = panel(responses);
    await settings.load();
    await settings.onChange({ target: { dataset: { recordEvery: 'Arsenal', sport: 'Football' }, checked: false } });
    await vm.runInContext('UI.flushPending()', ctx);
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 1);
    assert.equal(calls.find(c => c[0] === 'DELETE')[3]?.keepalive, true);
    assert.deepEqual(server.rules, []);
    ctx.toasts.at(-1)[1].onEnd('timeout'); await settle();
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 1, 'once');
});

// 0421 (0420 Codex round 2, high): rules that could not be read were taken as none, so unfollowing said nothing of them.
test('0421: when the recording rules cannot be read, unfollowing says any "Record every game" is still on', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] };
    const { settings, root, ctx } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = JSON.parse(JSON.stringify(body))),
        'GET /recordings/rules': new Error('Server unavailable'), 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal'] } });
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(stored.sports[0].teams, []);
    assert.match(root.innerHTML, /The recording rules could not be read, so any &quot;Record every game&quot; on it is still on/);
    assert.equal(ctx.toasts.at(-1)[0], 'Unfollowed Arsenal.');
});

// #208 (as Apple 93): a change the server kept whose answer was lost, with the re-read failing too, left the old list
// on show; the next queued change was built from it and its whole-list PUT undid the kept one. Now the panel goes
// read-only and drops queued changes until a load reads the server again.
test('#208: a lost answer that cannot be read again stops queued changes until the panel loads again', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: [] }] };
    let reads = 'ok', puts = 0, release;
    const { settings, root } = panel({
        'GET /sports/catalog': { sports: catalog },
        'GET /sports/follows': () => (reads === 'fail' ? new Error('offline') : stored),
        'PUT /sports/follows': (body) => {
            puts++;
            stored = JSON.parse(JSON.stringify(body)); // kept...
            if (puts === 1) return new Promise(r => { release = () => r(new Error('the answer was lost')); }); // ...answer lost
            return stored;
        },
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] } });
    await settings.load();
    const change = (league) => root.listeners.change({ target: { dataset: { addLeague: 'Football' }, value: league } });
    const a = change('FA Cup');
    while (!release) await new Promise(r => setImmediate(r));
    const b = change('Champions League'); // queued behind the first
    reads = 'fail';
    release();
    await Promise.all([a, b]);
    assert.deepEqual(stored.sports[0].leagues, ['EPL', 'FA Cup'], 'the kept change is never undone');
    assert.equal(puts, 1, 'the queued change was dropped');
    assert.match(root.innerHTML, /could not be read again/i);
    await change('Champions League');
    assert.equal(puts, 1, 'read-only until it loads again');
    reads = 'ok';
    await settings.load();
    await change('Champions League');
    assert.deepEqual(stored.sports[0].leagues, ['EPL', 'FA Cup', 'Champions League'], 'after a load, changes save again');
});

// Codex sign-off (high): a save kept by the server whose answer was lost was taken as failed, and the rule switched
// back on for a team no longer followed. A rule goes back on only for a team the server confirms is still followed.
test('sign-off: the list saved but its answer lost, read back unfollowed: the unfollow stands, rule off, its deletion waits for the notice', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const put = responses['PUT /sports/follows'];
    responses['PUT /sports/follows'] = (body) => { put(body); return new Error('the answer was lost'); };
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.deepEqual(server.stored.sports[0].teams, []);
    assert.equal(server.rules[0].enabled, false, 'not switched back on');
    assert.equal(ctx.toasts.at(-1)[0], 'Unfollowed Arsenal. Recording every Arsenal game stops too.');
    assert.doesNotMatch(root.innerHTML, /Not saved/);
    ctx.toasts.at(-1)[1].onEnd('timeout'); await settle();
    assert.equal(calls.filter(c => c[0] === 'DELETE' && c[1] === '/recordings/rules/9').length, 1, 'its deletion was registered');
});

test('sign-off: the answer lost and the list cannot be read again: the rule stays off, the page says so, nothing more', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const put = responses['PUT /sports/follows'];
    let readable = true;
    const get = responses['GET /sports/follows'];
    responses['GET /sports/follows'] = () => (readable ? get() : new Error('offline'));
    responses['PUT /sports/follows'] = (body) => { put(body); readable = false; return new Error('the answer was lost'); };
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    const toasts = ctx.toasts.length;
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    assert.equal(server.rules[0].enabled, false, 'off');
    assert.ok(!calls.some(c => c[0] === 'PUT' && c[1] === '/recordings/rules/9' && c[2].enabled === true), 'never switched back on');
    assert.ok(!calls.some(c => c[0] === 'DELETE'));
    assert.equal(ctx.toasts.length, toasts, 'no Undo notice');
    assert.match(root.innerHTML, /Could not confirm whether Arsenal is still followed, so recording every Arsenal game is off for now\. Reload this page\./);
});

test('sign-off: Undo whose save was kept but whose answer was lost switches the rule on (read back as followed); unknown keeps it off', async () => {
    for (const readable of [true, false]) {
        const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
        const put = responses['PUT /sports/follows'];
        const get = responses['GET /sports/follows'];
        let lose = false, canRead = true;
        responses['PUT /sports/follows'] = (body) => { const r = put(body); if (!lose) return r; canRead = readable; return new Error('the answer was lost'); };
        responses['GET /sports/follows'] = () => (canRead ? get() : new Error('offline'));
        const { settings, root, calls, ctx } = panel(responses);
        await settings.load();
        await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
        const [, notice] = ctx.toasts.at(-1);
        lose = true;
        notice.onEnd('action'); await notice.action.run(); await settle();
        assert.deepEqual(server.stored.sports[0].teams, ['Arsenal']);
        assert.equal(server.rules[0].enabled, readable, `readable=${readable}`);
        if (!readable) assert.match(root.innerHTML, /Could not confirm whether Arsenal is followed again/);
        assert.ok(!calls.some(c => c[0] === 'DELETE'));
    }
});

test('sign-off: when the notice ends with the list unknown, the rule is neither deleted nor switched on', async () => {
    const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'FA Cup'], teams: ['Arsenal'] }] });
    const { settings, root, calls, ctx } = panel(responses);
    await settings.load();
    await root.listeners.click({ target: { closest: () => ({ dataset: { act: 'name-remove', sport: 'Football', name: 'Arsenal' } }) } });
    const [, notice] = ctx.toasts.at(-1);
    settings.unknown = true; // a later change's answer was lost and could not be read again (#208)
    notice.onEnd('timeout'); await settle();
    assert.ok(!calls.some(c => c[0] === 'DELETE'));
    assert.equal(server.rules[0].enabled, false);
    assert.match(root.innerHTML, /Could not confirm whether Arsenal is still followed/);
});

test('Score delay: kept between 0 and 300; changed on another device meanwhile, it shows that value and says so', async () => {
    let held = { scoreDelaySeconds: 295, revision: 7 };
    const { settings, root, calls } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': { spoilerFree: false, sports: [] }, 'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] },
        'GET /sports/preferences': () => held, 'PUT /sports/preferences': () => { held = { scoreDelaySeconds: 40, revision: 9 }; return Object.assign(new Error('changed'), { status: 409 }); } });
    await settings.load();
    const saving = settings.act({ act: 'delay', step: '10' });
    assert.match(root.innerHTML, />300 seconds<[\s\S]*aria-label="10 seconds more" disabled>/);
    await saving;
    assert.deepEqual(calls.filter(c => c[0] === 'PUT').map(c => c[2].scoreDelaySeconds), [300]);
    assert.match(root.innerHTML, />40 seconds</);
    assert.match(root.innerHTML, /changed on another device/);
});

test('#323: a server without the score delay shows no row', async () => {
    const { settings, root } = panel({ 'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': { spoilerFree: false, sports: [] },
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/preferences': Object.assign(new Error('Not found'), { status: 404 }) });
    await settings.load();
    assert.doesNotMatch(root.innerHTML, /Score delay/);
});

// The tiles page (web design, Dec 2026).
const plain = (v) => JSON.parse(JSON.stringify(v));
function served(follows, extra = {}) {
    const server = { stored: plain(follows) };
    return { server, ...panel({ 'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => server.stored, 'PUT /sports/follows': (body) => (server.stored = plain(body)),
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] }, ...extra }) };
}

test('a faded tile follows its sport at once, with Undo; the last competition switched off unfollows it, and on again brings back what it had', async () => {
    const { server, settings, ctx } = served({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['FA Cup'], teams: [] }] });
    await settings.load();
    await settings.act({ act: 'sport-add', sport: 'Tennis' });
    assert.deepEqual(server.stored.sports.map(s => s.sport), ['Football', 'Tennis']);
    assert.equal(ctx.toasts.at(-1)[0], 'Following Tennis: Grand Slams.');
    await ctx.toasts.at(-1)[1].action.run(); await settle();
    assert.deepEqual(server.stored.sports.map(s => s.sport), ['Football']);
    await settings.act({ act: 'open-sport', sport: 'Football' });
    await settings.onChange({ target: { dataset: { removeLeague: 'Football' }, value: 'FA Cup' } });
    assert.deepEqual(server.stored.sports, []);
    await settings.onChange({ target: { dataset: { act: 'sport-add', sport: 'Football' } } });
    assert.deepEqual(server.stored.sports, [{ sport: 'Football', leagues: ['FA Cup'], teams: [] }]);
});

test('a sport switched off and on again in its pop-up has its place, competitions, favourites and their ids back', async () => {
    const before = [{ sport: 'Football', leagues: ['EPL', 'FA Cup'], teams: ['Arsenal'], teamIds: [{ name: 'Arsenal', espnId: '359', league: 'EPL' }] }, { sport: 'Tennis', leagues: ['ATP Tour'], teams: [] }];
    const { server, settings } = served({ spoilerFree: false, sports: before });
    await settings.load();
    await settings.act({ act: 'open-sport', sport: 'Football' });
    await settings.act({ act: 'sport-remove', sport: 'Football' });
    assert.deepEqual(server.stored.sports.map(s => s.sport), ['Tennis']);
    await settings.act({ act: 'sport-add', sport: 'Football' });
    assert.deepEqual(server.stored.sports, before);
});

test('unfollowing a team leaves a "Record every game" another account made, and says so', async () => {
    for (const [me, rule, stops] of [[{ id: 2, role: 'viewer' }, { createdBy: 1, createdByName: 'mark' }, false], [{ id: 2, role: 'viewer' }, { createdBy: 2 }, true],
        [{ id: 1, role: 'admin' }, { createdBy: 2, createdByName: 'sam' }, false], [{ id: 2, role: 'viewer' }, { createdBy: null }, false], [{ id: 1, role: 'admin' }, { createdBy: null }, true]]) {
        const { server, responses } = ruleServer({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
        Object.assign(server.rules[0], rule);
        const { settings, calls, ctx } = panel(responses);
        ctx.me = me;
        await settings.load();
        await settings.act({ act: 'name-remove', sport: 'Football', name: 'Arsenal' });
        assert.deepEqual(server.stored.sports[0].teams, []);
        const words = ctx.toasts.at(-1)[0];
        ctx.toasts.at(-1)[1].onEnd('timeout'); await settle();
        const what = JSON.stringify([me, rule]);
        assert.equal(calls.some(c => /^(PUT|DELETE)$/.test(c[0]) && c[1].startsWith('/recordings/rules')), stops, what);
        assert.equal(server.rules.length, stops ? 0 : 1, what);
        if (!stops) assert.equal(words, `Unfollowed Arsenal. ${rule.createdByName || 'Someone else'} still records every Arsenal game.`);
    }
});

test('a dragged tile, or Earlier and Later, moves a sport to another\'s place', async () => {
    const { server, root, settings } = served({ spoilerFree: false, sports: ['Football', 'Tennis', 'American football'].map(sport => ({ sport, leagues: [catalog.find(c => c.sport === sport).leagues[0].league], teams: [] })) });
    await settings.load();
    const on = (sport) => ({ closest: () => ({ dataset: { sport }, classList: { add() {} } }) });
    root.listeners.dragstart({ type: 'dragstart', target: on('American football'), dataTransfer: { setData() {} } });
    root.listeners.drop({ type: 'drop', target: on('Football'), preventDefault() {} });
    await settle(); await settle();
    assert.deepEqual(server.stored.sports.map(s => s.sport), ['American football', 'Football', 'Tennis']);
    await settings.act({ act: 'sport-move', sport: 'American football', target: 'Football' });
    assert.deepEqual(server.stored.sports.map(s => s.sport), ['Football', 'American football', 'Tennis']);
});

test('team ids: kept by every save, gone with their team, back with Undo and with following again', async () => {
    const id = { name: 'Arsenal', espnId: '359', league: 'EPL', logo: '/api/logo/a', shortName: 'Arsenal' };
    const { server, settings, ctx } = served({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'], teamIds: [id] }] });
    await settings.load();
    await settings.onChange({ target: { id: 'sport-follow-spoilers', checked: true, dataset: {} } });
    assert.deepEqual(server.stored.sports[0].teamIds, [id]);
    await settings.act({ act: 'open-team', sport: 'Football', name: 'Arsenal' });
    await settings.act({ act: 'name-remove', sport: 'Football', name: 'Arsenal' });
    assert.equal(server.stored.sports[0].teamIds, undefined);
    await ctx.toasts.at(-1)[1].action.run(); await settle();
    assert.deepEqual(server.stored.sports[0].teamIds, [id]);
    await settings.act({ act: 'name-remove', sport: 'Football', name: 'Arsenal' });
    await settings.act({ act: 'name-add', sport: 'Football', name: 'Arsenal' });
    assert.deepEqual(server.stored.sports[0].teamIds, [id]);
});

test('Add favourite: one search across every sport; a result brings its id, and its competition only when none followed lists it', async () => {
    const rows = [{ name: 'Celtic', espnId: '256', league: 'Champions League', sport: 'Football', logo: null, kind: 'team' }, { name: 'Celtic', espnId: '256', league: 'FA Cup', sport: 'Football', logo: null, kind: 'team' },
        { name: 'Packers', espnId: '9', league: 'NFL', sport: 'American football', logo: null, kind: 'team' }];
    const { server, settings, sheets } = served({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'FA Cup'], teams: [] }] }, { 'GET /sports/names/search': { results: rows } });
    await settings.load();
    await settings.act({ act: 'open-add' });
    await settings.search('cel');
    assert.equal((sheets[0].results.innerHTML.match(/>Follow</g) || []).length, 3);
    await settings.act({ act: 'result-follow', index: '0' });
    assert.deepEqual(server.stored.sports[0], { sport: 'Football', leagues: ['EPL', 'FA Cup'], teams: ['Celtic'], teamIds: [{ name: 'Celtic', espnId: '256', league: 'Champions League' }] });
    assert.equal((sheets[0].results.innerHTML.match(/>Follow</g) || []).length, 1, 'both of its rows show it followed');
    await settings.act({ act: 'result-follow', index: '2' });
    assert.deepEqual(server.stored.sports[1], { sport: 'American football', leagues: ['NFL'], teams: ['Packers'], teamIds: [{ name: 'Packers', espnId: '9', league: 'NFL' }] });
});

test('Add favourite: an older answer arriving last is dropped', async () => {
    const waiting = [];
    const { settings, sheets } = served({ spoilerFree: false, sports: [] }, { 'GET /sports/names/search': () => new Promise(r => waiting.push(r)) });
    await settings.load();
    await settings.act({ act: 'open-add' });
    const old = settings.search('ce'), now = settings.search('cel');
    await settle();
    const answer = (name) => ({ results: [{ name, espnId: null, league: 'EPL', sport: 'Football', logo: null, kind: 'team' }] });
    waiting[1](answer('Celtic')); waiting[0](answer('Old')); await old; await now;
    assert.match(sheets[0].results.innerHTML, /Celtic/);
    assert.doesNotMatch(sheets[0].results.innerHTML, /Old/);
});

test('Score delay: each press shows at once; the presses made while one is saving go as one, with the newest revision', async () => {
    const puts = [];
    const { settings, root } = served({ spoilerFree: false, sports: [] }, { 'GET /sports/preferences': { scoreDelaySeconds: 30, revision: 4 }, 'PUT /sports/preferences': (body) => new Promise(r => puts.push([plain(body), r])) });
    await settings.load();
    const done = settings.act({ act: 'delay', step: '10' });
    settings.act({ act: 'delay', step: '10' }); settings.act({ act: 'delay', step: '10' });
    assert.match(root.innerHTML, />60 seconds</);
    await settle();
    puts[0][1]({ scoreDelaySeconds: 40, revision: 5 }); await settle();
    assert.match(root.innerHTML, />60 seconds</, 'an older answer does not take it back');
    puts[1][1]({ scoreDelaySeconds: 60, revision: 6 }); await done;
    assert.deepEqual(puts.map(p => p[0]), [{ scoreDelaySeconds: 40, revision: 4 }, { scoreDelaySeconds: 60, revision: 5 }]);
});

test('a team\'s pop-up opened from Search: a new one is followed with its id and its league; a followed one opens as it is', async () => {
    let follows = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] };
    const { settings, sheets, calls } = panel({ 'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => follows, 'GET /recordings/rules': [],
        'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] }, 'GET /sports/preferences': {}, 'PUT /sports/follows': (body) => (follows = body) });
    await settings.openTeam({ id: '256', name: 'Celtic', league: 'Champions League' });
    assert.equal(sheets[0].title, 'Celtic');
    assert.match(sheets[0].body.innerHTML, /data-act="name-add"[^>]*data-name="Celtic"/, 'not followed yet: its switch follows it');
    await settings.act({ act: 'name-add', sport: 'Football', name: 'Celtic' });
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find((c) => c[0] === 'PUT')[2].sports)), [{ sport: 'Football', leagues: ['EPL', 'Champions League'], teams: ['Arsenal', 'Celtic'],
        teamIds: [{ name: 'Celtic', espnId: '256', league: 'Champions League' }] }]);
    sheets[0].close();
    await settings.openTeam({ id: '359', name: 'arsenal', league: 'EPL' });
    assert.match(sheets[1].body.innerHTML, /data-act="name-remove"[^>]*data-name="Arsenal"/);
});

test('#557: "Record every game" switched on and the team unfollowed at once: the rule still being made is switched off', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] };
    const rules = [];
    let made;
    const { settings, calls, sheets } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = JSON.parse(JSON.stringify(body))),
        'GET /recordings/rules': () => rules, 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: ['Arsenal'] },
        'POST /recordings/rules': () => new Promise(res => { made = () => { rules.push({ id: 9, kind: 'team', sport: 'Football', match: 'Arsenal', enabled: true }); res({ id: 9 }); }; }),
        'PUT /recordings/rules/9': { id: 9 } });
    await settings.load();
    await settings.act({ act: 'open-team', sport: 'Football', name: 'Arsenal' });
    const on = settings.onChange({ target: { dataset: { recordEvery: 'Arsenal', sport: 'Football' }, checked: true } });
    const gone = settings.act({ act: 'name-remove', sport: 'Football', name: 'Arsenal' });
    await settle(); made(); await on; await gone; await settle();
    assert.ok(sheets.length);
    assert.ok(calls.some(c => c[0] === 'PUT' && c[1] === '/recordings/rules/9' && c[2].enabled === false), 'the new rule is switched off');
});

test('#557: two competitions switched off at once: nothing is said to be removed that was not', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'Champions League'], teams: [] }] };
    const { settings, ctx, root } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored, 'PUT /sports/follows': (body) => (stored = JSON.parse(JSON.stringify(body))),
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] } });
    await settings.load();
    const click = (data) => root.listeners.click({ target: { closest: () => ({ dataset: data }) } });
    await Promise.all([click({ act: 'league-remove', sport: 'Football', league: 'Champions League' }), click({ act: 'league-remove', sport: 'Football', league: 'EPL' })]);
    await settle();
    assert.deepEqual(stored.sports, [], 'the last one unfollows the sport');
    assert.match(ctx.toasts.at(-1)[0], /^Stopped following Football/);
    const said = ctx.toasts.length;
    await click({ act: 'league-remove', sport: 'Football', league: 'EPL' });
    assert.equal(ctx.toasts.length, said, 'already gone: nothing more is said');
});

test('#557: a league ticked again while removals are still saving ends followed', async () => {
    let stored = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'Champions League', 'FA Cup'], teams: [] }] };
    const pending = [];
    const { settings, root } = panel({
        'GET /sports/catalog': { sports: catalog }, 'GET /sports/follows': () => stored,
        'PUT /sports/follows': (body) => new Promise(resolve => pending.push(() => resolve((stored = JSON.parse(JSON.stringify(body)))))),
        'GET /recordings/rules': [], 'GET /sports/suggestions': { suggestions: [] }, 'GET /sports/names': { names: [] } });
    await settings.load();
    const change = (key, league) => root.listeners.change({ target: { dataset: { [key]: 'Football' }, value: league } });
    const all = [change('removeLeague', 'Champions League'), change('removeLeague', 'FA Cup'), change('addLeague', 'FA Cup')];
    for (let i = 0; i < 30; i++) { await settle(); pending.shift()?.(); }
    await Promise.all(all);
    assert.ok(stored.sports[0].leagues.includes('FA Cup'), 'ticked last');
    assert.ok(!stored.sports[0].leagues.includes('Champions League'));
});
