/**
 * Settings › Sport (#199, D-41; a panel of its own out of Settings.js, #64). Per account, on every device it signs in on.
 *
 * My sports: a tile per sport, the followed ones first in the account's order, the rest faded. A faded tile follows its
 * sport (Undo); a followed one opens its pop-up (Following, a switch per competition, its place); a mouse drags it to another place.
 * My favourites: a tile per followed team or person, opening its pop-up (Following, Record every game: a household recording
 * rule, kind `team`), and Add favourite, one search across every sport. Scores: Hide scores, Score delay.
 * Unfollowing a team that has a rule switches the rule off at once and deletes it when the Undo notice ends (Undo switches it back on).
 * Uses GET /api/sports/catalog, GET+PUT /api/sports/follows, GET /api/sports/names and /names/search, GET /api/sports/suggestions,
 * POST /api/sports/suggestions/decline (C-U), GET+PUT the C-O preferences and /api/recordings/rules (C-M).
 *
 * SportFollowModel holds the pure helpers (tested without a DOM).
 */

const SportFollowModel = {
    MAX_NAMES: 20,

    same(a, b) { return String(a).trim().toLowerCase() === String(b).trim().toLowerCase(); },

    copy(state) { return { spoilerFree: !!state.spoilerFree, sports: state.sports.map(s => ({ sport: s.sport, leagues: [...s.leagues], teams: [...s.teams], ...(s.teamIds ? { teamIds: [...s.teamIds] } : {}) })) }; },

    /** What is saved: a sport's team ids go with the names it still follows (C-U `teamIds`), and only those. */
    toSave(state) {
        const next = SportFollowModel.copy(state);
        for (const s of next.sports) {
            const ids = (s.teamIds || []).filter(t => s.teams.some(n => SportFollowModel.same(n, t.name)));
            if (ids.length) s.teamIds = ids; else delete s.teamIds;
        }
        return next;
    },

    /** Sport `sport` moved to where `target` is. */
    moveSport(state, sport, target) {
        const next = SportFollowModel.copy(state), at = (name) => next.sports.findIndex(s => s.sport === name);
        const from = at(sport), to = at(target);
        if (from >= 0 && to >= 0) next.sports.splice(to, 0, ...next.sports.splice(from, 1));
        return next;
    },

    /** `list` with item `index` moved by `delta` (-1 up, +1 down); unchanged at either end. */
    move(list, index, delta) {
        const to = index + delta;
        if (to < 0 || to >= list.length) return list;
        const out = [...list];
        [out[index], out[to]] = [out[to], out[index]];
        return out;
    },

    /** A followed sport added at the end with its first league (a sport needs one; a one-league sport has only that). */
    addSport(state, sport, catalog) {
        const entry = catalog.find(c => c.sport === sport);
        if (!entry || state.sports.some(s => s.sport === sport)) return state;
        const next = SportFollowModel.copy(state);
        next.sports.push({ sport, leagues: [entry.leagues[0].league], teams: [] });
        return next;
    },

    /** Follow a league; a sport not followed yet starts with it. */
    addLeague(state, sport, league) {
        const next = SportFollowModel.copy(state);
        const s = next.sports.find(x => x.sport === sport);
        if (!s) next.sports.push({ sport, leagues: [league], teams: [] });
        else if (!s.leagues.includes(league)) s.leagues.push(league);
        return next;
    },

    /** Whether a search result ({ name, espnId, league, sport }) is followed: its name, and its id where the follow has ids. */
    followsResult(state, result) {
        const s = state.sports.find(x => x.sport === result.sport);
        if (!s || !SportFollowModel.follows(state, result.sport, result.name)) return false;
        const ids = (s.teamIds || []).filter(t => SportFollowModel.same(t.name, result.name));
        return !result.espnId || !ids.length || ids.some(t => t.espnId === result.espnId);
    },

    /**
     * Follow a search result: its name and id. Its league is followed too when no followed league lists it (`results`: every
     * row of the search, a club once per league), so its games show. -> { state, error }
     */
    followResult(state, result, results = [result]) {
        const M = SportFollowModel, { sport, league, name, espnId } = result;
        const chosen = state.sports.find(s => s.sport === sport)?.leagues || [];
        const listed = results.some(r => r.sport === sport && M.same(r.name, name) && r.espnId === espnId && chosen.includes(r.league));
        let next = listed ? state : M.addLeague(state, sport, league);
        if (!M.follows(next, sport, name)) {
            const added = M.addName(next, sport, name);
            if (added.error) return { state, error: added.error };
            next = added.state;
        }
        if (!espnId) return { state: next };
        next = M.copy(next);
        const s = next.sports.find(x => x.sport === sport), ids = (s.teamIds ||= []);
        if (!ids.some(t => M.same(t.name, name) && t.espnId === espnId)) ids.push({ name: s.teams.find(t => M.same(t, name)), espnId, league });
        return { state: next };
    },

    /**
     * Remove a league. -> { state, error } (a sport keeps at least one) and `orphans`: the followed names the league's
     * list has and no other chosen league's does (D-41: removed with it, after a warning). A league whose names are not
     * known yet (`namesOf` null) is never taken to lack a team.
     */
    removeLeague(state, sport, league, namesOf = () => null) {
        const s = state.sports.find(x => x.sport === sport);
        if (!s || !s.leagues.includes(league)) return { state, orphans: [] };
        if (s.leagues.length === 1) return { state, orphans: [], error: 'A sport needs at least one league: remove the sport instead.' };
        const rest = s.leagues.filter(l => l !== league);
        const has = (l, name) => { const names = namesOf(l); return names === null ? null : names.some(n => SportFollowModel.same(n, name)); };
        const orphans = s.teams.filter(t => has(league, t) === true && rest.every(l => has(l, t) === false));
        const next = SportFollowModel.copy(state);
        const entry = next.sports.find(x => x.sport === sport);
        entry.leagues = rest;
        return { state: next, orphans };
    },

    /** Follow `name` in `sport`: once (any case), at most MAX_NAMES. -> { state, error } */
    addName(state, sport, name) {
        const clean = String(name || '').replace(/\s+/g, ' ').trim();
        const s = state.sports.find(x => x.sport === sport);
        if (!s || !clean) return { state };
        if (s.teams.some(t => SportFollowModel.same(t, clean))) return { state, error: `${clean} is followed already.` };
        if (s.teams.length >= SportFollowModel.MAX_NAMES) return { state, error: `At most ${SportFollowModel.MAX_NAMES} in one sport.` };
        const next = SportFollowModel.copy(state);
        next.sports.find(x => x.sport === sport).teams.push(clean);
        return { state: next };
    },

    removeNames(state, sport, names) {
        const next = SportFollowModel.copy(state);
        const s = next.sports.find(x => x.sport === sport);
        if (s) s.teams = s.teams.filter(t => !names.some(n => SportFollowModel.same(n, t)));
        return next;
    },

    /**
     * #276: Undo of a removal, onto the state as it is now: put back only what `removed` took ({ sport, index, before:
     * the sport's entry then, leagues, names }), each in its old place where it can be, keeping every change made since.
     */
    restore(state, removed) {
        const next = SportFollowModel.copy(state);
        let s = next.sports.find(x => x.sport === removed.sport);
        if (!s) {
            s = { sport: removed.sport, leagues: [], teams: [] };
            next.sports.splice(Math.min(removed.index, next.sports.length), 0, s);
        }
        const at = (list, item, old) => list.splice(Math.min(old.indexOf(item), list.length), 0, item);
        for (const l of removed.before.leagues) if (removed.leagues.includes(l) && !s.leagues.includes(l)) at(s.leagues, l, removed.before.leagues);
        for (const n of removed.before.teams) {
            if (!removed.names.some(r => SportFollowModel.same(r, n)) || s.teams.some(t => SportFollowModel.same(t, n))) continue;
            at(s.teams, n, removed.before.teams);
            const ids = (removed.before.teamIds || []).filter(t => SportFollowModel.same(t.name, n));
            if (ids.length) s.teamIds = [...(s.teamIds || []), ...ids];
        }
        return next;
    },

    /** Whether `name` is followed in `sport` in `state`. */
    follows(state, sport, name) {
        const s = state.sports.find(x => x.sport === sport);
        return !!s && s.teams.some(t => SportFollowModel.same(t, name));
    },

    /** The "Record every game" rule on a followed name, if any (`rules`: GET /api/recordings/rules). */
    ruleFor(rules, sport, name) {
        return (rules || []).find(r => r.kind === 'team' && r.sport === sport && SportFollowModel.same(r.match, name)) || null;
    },

    /** "Tue 4 Nov", local time. */
    day(ms) {
        const d = new Date(ms);
        return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${d.getDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]}`;
    }
};

class SportFollowSettings {
    constructor(root, { currentUser = () => null, onState = null } = {}) {
        this.root = root;
        this.currentUser = currentUser;
        this.onState = onState; // told what is followed, each time it is drawn
        this.catalog = [];
        this.state = { spoilerFree: false, sports: [] };
        this.names = new Map(); // league -> [names] (absent: not asked yet)
        this.rules = [];
        this.suggestions = [];
        this.message = '';
        this.queue = Promise.resolve(); // 0420: one change at a time, each built from the state the last one left
        this.pendingRules = new Set();  // #276: rule ids whose switch-off waits for the end of its Undo notice
        this.lastSaveOk = false;
        this.sheet = null; // the open pop-up: { kind: 'sport' | 'team' | 'add', sport, name, ctl }
        this.listen(root);
        root?.addEventListener('dragstart', (e) => this.onDrag(e));
        for (const type of ['dragover', 'drop', 'dragend']) root?.addEventListener(type, (e) => this.onDrag(e));
    }

    listen(el) {
        el?.addEventListener('click', (e) => this.onClick(e));
        el?.addEventListener('change', (e) => this.onChange(e));
        // A badge that cannot be loaded is the name's letters.
        el?.addEventListener('error', (e) => { if (e.target?.matches?.('img.sport-badge')) e.target.outerHTML = SportFollowSettings.badge(null, e.target.dataset.name); }, true);
    }

    namesOf = (league) => (this.names.has(league) ? this.names.get(league) : null);

    async load() {
        if (!this.root) return;
        // #276: nothing is drawn until what the account follows is known: first a loading block, and on a failed load an
        // error with Try again, never the form (it showed "You follow no sport yet" and saved over the real list).
        if (!this.loaded) UI.setState(this.root, 'loading', 'Loading what you follow…');
        try {
            const [catalog, follows] = await Promise.all([API.sports.catalog(), API.sports.follows()]);
            this.catalog = catalog.sports || [];
            this.state = follows;
            this.unknown = false; // #208: read again: changes save again
            this.loaded = true;
            this.loadFailed = false;
            this.message = '';
        } catch (err) {
            console.error('What you follow failed to load:', err);
            this.loadFailed = true;
            UI.setState(this.root, 'error', 'What you follow could not be loaded.', { run: () => this.load() });
            return;
        }
        this.render();
        await Promise.all([this.loadRules(), this.loadSuggestions(), this.loadNames(), this.loadDelay()]);
        this.render();
    }

    /** #323 (C-O since 0446, as Apple's Settings › Sport): the account's score delay; a server without it shows no row. */
    async loadDelay() {
        try {
            const p = await API.sports.preferences();
            this.delay = p && Number.isInteger(p.scoreDelaySeconds) && Number.isInteger(p.revision) ? p : null;
        } catch { this.delay = null; }
    }
    /** Ten seconds more or less (0-300): shown at once, saved one at a time with the revision last read, the latest value last. */
    stepDelay(step) {
        if (!this.delay) return undefined;
        const seconds = Math.max(0, Math.min(300, this.delay.scoreDelaySeconds + step));
        if (seconds === this.delay.scoreDelaySeconds) return this.delaySaving;
        this.delay = { ...this.delay, scoreDelaySeconds: seconds };
        this.delayWanted = seconds;
        this.message = '';
        this.render();
        this.delaySaving ||= this.saveDelay().finally(() => { this.delaySaving = null; });
        return this.delaySaving;
    }
    async saveDelay() {
        while (this.delayWanted !== undefined) {
            const seconds = this.delayWanted;
            this.delayWanted = undefined;
            try {
                const kept = await API.sports.savePreferences({ scoreDelaySeconds: seconds, revision: this.delay.revision });
                this.delay = this.delayWanted === undefined ? kept : { ...kept, scoreDelaySeconds: this.delayWanted };
            } catch (err) {
                this.delayWanted = undefined;
                await this.loadDelay();
                this.message = err && err.status === 409 ? 'Score delay was changed on another device. It shows that value now.' : UI.errorText(err, 'Score delay was not saved.');
            }
        }
        this.render();
    }

    // 0421 (0420 Codex round 2, high): a list that could not be read is unknown, never taken as "no rules"
    async loadRules() {
        try { this.rules = await API.recordings.getRules(); this.rulesKnown = true; } catch { this.rules = []; this.rulesKnown = false; }
    }
    async loadSuggestions() { try { this.suggestions = (await API.sports.suggestions()).suggestions || []; } catch { this.suggestions = []; } }
    async loadNames() {
        const wanted = [...new Set(this.state.sports.flatMap(s => s.leagues))].filter(l => !this.names.has(l));
        await Promise.all(wanted.map(async (l) => {
            try { this.names.set(l, (await API.sports.names(l)).names || []); } catch { /* unknown for now */ }
        }));
    }

    /**
     * Save the whole list (PUT replaces it), then show what the server kept; on failure, what it has. 0420 (0419 Codex
     * round 1, high): changes run one at a time, and `next` may be a function of the state when its turn comes, so two
     * quick changes never build on the same old list.
     */
    save(next, done = '') {
        // #208: while what the server holds is unknown, a change (queued or new) is dropped, never built on a stale list.
        if (this.unknown || this.loadFailed) { this.lastSaveOk = false; this.render(); return Promise.resolve(); }
        const run = this.queue.then(() => (this.unknown ? undefined : this.saveNow(typeof next === 'function' ? next(this.state) : next, done)));
        this.queue = run.catch(() => {});
        return run;
    }
    async saveNow(next, done) {
        this.lastSaveOk = false;
        try {
            this.state = await API.sports.setFollows(SportFollowModel.toSave(next));
            this.lastSaveOk = true;
            this.message = typeof done === 'function' ? done() : done;
            await Promise.all([this.loadNames(), this.loadSuggestions()]);
        } catch (err) {
            this.message = UI.errorText(err, 'Not saved.');
            try { this.state = await API.sports.follows(); } catch {
                // #208: the PUT may have been kept: what is shown may be stale, so nothing more is saved until a load.
                this.unknown = true;
                this.message = 'Not saved, and what you follow could not be read again. Reload this page before changing anything.';
            }
        }
        this.render();
    }

    async onChange(e) {
        const t = e.target;
        if (t.id === 'sport-follow-spoilers') { const on = t.checked; return this.save(s => ({ ...SportFollowModel.copy(s), spoilerFree: on })); }
        if (t.dataset.addLeague !== undefined && t.value) { const sport = t.dataset.addLeague, league = t.value; return (this.removing = Promise.resolve(this.removing).catch(() => {}).then(() => this.save(s => SportFollowModel.addLeague(s, sport, league)))); } // after any removal still saving
        if (t.dataset.removeLeague !== undefined) return this.act({ act: 'league-remove', sport: t.dataset.removeLeague, league: t.value });
        if (t.dataset.act) return this.act(t.dataset);
        if (t.dataset.recordEvery !== undefined) return this.toggleRecording(t.dataset.sport, t.dataset.recordEvery, t.checked, t);
    }

    async onClick(e) {
        const b = e.target?.closest?.('button[data-act]');
        return b ? this.act(b.dataset) : undefined;
    }

    async act({ act, sport, league, name, step, target, index: row }) {
        const M = SportFollowModel;
        if (act === 'delay') return this.stepDelay(Number(step));
        if (act === 'open-sport') return this.openSheet({ kind: 'sport', sport });
        if (act === 'open-team') {
            const entry = this.state.sports.find(s => s.sport === sport);
            return this.openSheet({ kind: 'team', sport, name, teamIds: (entry?.teamIds || []).filter(t => M.same(t.name, name)), leagues: entry?.leagues || [] });
        }
        if (act === 'open-add') return this.openSheet({ kind: 'add', results: [] });
        if (act === 'sport-move') return this.save(st => M.moveSport(st, sport, target));
        if (act === 'result-follow') return this.followResult(this.sheet?.results?.[Number(row)]);
        // #557: one at a time, so the second of two quick removals sees what the first left
        if (act === 'league-remove') return (this.removing = Promise.resolve(this.removing).catch(() => {}).then(() => this.removeLeague(sport, league)));
        if (act === 'sport-add') {
            if (this.state.sports.some(s => s.sport === sport) || this.adding === sport) return;
            this.adding = sport;
            const before = this.sheet?.removed; // switched off and on again in its pop-up: the competitions and favourites it had
            await this.save(st => (before ? M.restore(st, before) : M.addSport(st, sport, this.catalog)));
            this.adding = null;
            if (!this.lastSaveOk || this.sheet) return; // in its pop-up the switch is the way back
            const first = this.state.sports.find(s => s.sport === sport)?.leagues;
            UI.undoable(`Following ${sport}: ${(first || []).map(l => this.label(l)).join(', ')}.`, {
                undo: () => this.save(st => ({ ...M.copy(st), sports: st.sports.filter(s => s.sport !== sport || s.teams.length > 0) })),
                focus: { undo: () => this.control(`sport ${sport}`), end: () => this.control(`sport ${sport}`) }
            });
            return;
        }
        if (act === 'sport-remove') {
            const entry = this.state.sports.find(s => s.sport === sport);
            if (!entry) return;
            if (this.sheet) this.sheet.removed = { sport, index: this.state.sports.indexOf(entry), before: { ...entry }, leagues: entry.leagues, names: entry.teams };
            return this.removeWithUndo({ message: `Stopped following ${sport}${entry.teams.length ? ` and ${entry.teams.join(', ')}` : ''}.`, sport, names: entry.teams, leagues: entry.leagues,
                next: st => ({ ...M.copy(st), sports: st.sports.filter(s => s.sport !== sport) }),
                undoFocus: `sport ${sport}` });
        }
        if (act === 'name-add') return this.addName(sport, name);
        if (act === 'name-remove') {
            return this.removeWithUndo({ message: `Unfollowed ${name}.`, sport, names: [name], leagues: [], next: st => M.removeNames(st, sport, [name]),
                undoFocus: `team ${sport} ${name}` });
        }
        if (act === 'suggest-add') return this.save(st => M.addLeague(st, sport, league));
        if (act === 'suggest-no') {
            try { await API.sports.declineSuggestion(name, league); } catch (err) { this.message = UI.errorText(err, 'Not saved.'); }
            await this.loadSuggestions();
            return this.render();
        }
    }

    /** One competition switched off; with it, the followed names only it lists. */
    async removeLeague(sport, league) {
        const M = SportFollowModel;
        // already gone (#557): nothing to say it removed
        if (!this.state.sports.find(s => s.sport === sport)?.leagues.includes(league)) return undefined;
        // The last one: the sport is no longer followed.
        if (this.state.sports.find(s => s.sport === sport)?.leagues.length === 1) return this.act({ act: 'sport-remove', sport });
        const { orphans } = M.removeLeague(this.state, sport, league, this.namesOf);
        // #276 (C12): no question; Undo for 10 s puts the league (and any team it took with it) back.
        const alone = orphans.length ? ` ${orphans.join(', ')} ${orphans.length === 1 ? 'plays' : 'play'} in no other league you follow in ${sport}, so ${orphans.length === 1 ? 'it is' : 'they are'} unfollowed too.` : '';
        return this.removeWithUndo({ message: `Removed ${this.label(league)}.${alone}`, sport, names: orphans, leagues: [league],
            next: st => M.removeNames(M.removeLeague(st, sport, league).state, sport, orphans),
            undoFocus: `league ${league}` });
    }

    /** Followed again from its own pop-up: with the ids and, if its sport went meanwhile, the leagues it had. */
    addName(sport, name) {
        const M = SportFollowModel, { teamIds = [], leagues = [], result } = this.sheet || {};
        if (result) return this.followResult(result);
        return this.save(st => {
            let next = st.sports.some(s => s.sport === sport) ? st : leagues.reduce((to, l) => M.addLeague(to, sport, l), st);
            const added = M.addName(next, sport, name);
            next = M.copy(added.state);
            const entry = next.sports.find(s => s.sport === sport);
            if (entry && teamIds.length && !added.error) entry.teamIds = [...(entry.teamIds || []), ...teamIds];
            return next;
        });
    }

    followResult(result) {
        if (!result) return undefined;
        const M = SportFollowModel, results = this.sheet?.results || [result];
        const { error } = M.followResult(this.state, result, results);
        if (error) { this.message = error; this.render(); return undefined; }
        return this.save(st => M.followResult(st, result, results).state);
    }

    /** What the search box holds, looked for in every sport; an older answer arriving last is dropped. */
    async search(q) {
        const sheet = this.sheet, mine = (sheet.asked = (sheet.asked || 0) + 1);
        const text = q.trim();
        let results = [], failed = false;
        if (text.length >= 2) {
            try { results = (await API.sports.searchNames(text)).results || []; } catch (err) { console.error('The search failed:', err); failed = true; }
        }
        if (this.sheet !== sheet || sheet.asked !== mine) return;
        Object.assign(sheet, { q: text, results: results.filter(r => r.sport), failed });
        this.renderSheet();
    }

    /**
     * D-41 point 11, #276 (C12): unfollowing used to ask whether to keep a team's "Record every game". It asks nothing now:
     * the change happens at once, its recording rules stop with it, and Undo for 10 s puts it all back. -> the rules that
     * are on now for `names`, or `unknown` when the rules could not be read (0421: said, never taken as "none"). Only this
     * account's own: a rule is the household's, and someone else still wants the games. Those are `others`, and are said.
     */
    async activeRules(sport, names) {
        if (!names.length) return { rules: [], others: [], unknown: false };
        await this.ruleWrites;
        await this.loadRules(); // what is set now, not when the page opened
        if (!this.rulesKnown) return { rules: [], others: [], unknown: true };
        const on = this.rules.filter(r => r.enabled), mine = on.filter(r => this.isMine(r));
        const found = (rules) => names.map(name => ({ name, rule: SportFollowModel.ruleFor(rules, sport, name) })).filter(x => x.rule);
        return { rules: found(mine), others: found(on.filter(r => !mine.includes(r))), unknown: false };
    }

    /** Whether this account made the rule. One from before rules had a maker is the admins'. */
    isMine(rule) {
        const me = this.currentUser();
        return rule.createdBy === null || rule.createdBy === undefined ? me?.role !== 'viewer' : String(rule.createdBy) === String(me?.id);
    }

    /** Switch rules on or off, all at once. -> { done, failed } ({ name, rule } each). A rule already gone is off. */
    async setRules(found, enabled) {
        const done = [], failed = [];
        await Promise.all(found.map(async (x) => {
            try { await API.recordings.updateRule(x.rule.id, { enabled }); done.push(x); }
            catch (err) {
                if (!enabled && err && err.status === 404) { done.push(x); return; }
                console.error('A recording rule was not changed:', err);
                failed.push(x);
            }
        }));
        return { done, failed };
    }

    /**
     * Delete the rules found (already switched off), all requests started at once, with keepalive (a page left while
     * they are on their way does not drop them).
     * -> the names whose rule could not be deleted. A rule already gone counts as deleted.
     */
    async stopRules(found, { leaving = false } = {}) {
        const failed = [];
        await Promise.all(found.map(({ name, rule }) => API.recordings.deleteRule(rule.id, { keepalive: true })
            .catch((err) => { if (!(err && err.status === 404)) { console.error('A recording rule was not deleted:', err); failed.push(name); } })));
        if (!leaving) await this.loadRules();
        return failed;
    }

    /**
     * Unfollow (a team, a league and the teams only it lists, or a sport), with Undo for 10 s.
     * 0420/0421, #276 review: a team's "Record every game" must never go on recording for a team no longer followed,
     * whatever happens in between (the page closed or reloaded, sign-out, Undo, a refused request). So its rule is
     * switched off BEFORE the list is saved, and the unfollow is refused if it cannot be; a list that fails to save
     * switches it back on. The rule (off by then) is deleted when the notice ends, or with keepalive when the page goes
     * first; a lost delete leaves it off, never on. Undo puts back only what was removed, onto the list as it is now,
     * then switches the rule back on. A team followed again within the 10 s keeps its rule, switched back on.
     */
    async removeWithUndo({ message, sport, names, leagues, next, undoFocus }) {
        const M = SportFollowModel;
        const index = this.state.sports.findIndex(s => s.sport === sport);
        const entry = this.state.sports[index];
        if (!entry) return;
        const removed = { sport, index, before: { leagues: [...entry.leagues], teams: [...entry.teams], teamIds: entry.teamIds || [] }, leagues, names };
        const found = await this.activeRules(sport, names);
        if (found.rules.length) {
            const off = await this.setRules(found.rules, false);
            if (off.failed.length) {
                const back = await this.setRules(off.done, true);
                await this.loadRules();
                this.message = `Nothing was unfollowed: recording every ${off.failed.map(x => x.name).join(', ')} game could not be stopped.`
                    + (back.failed.length ? ` Recording every ${back.failed.map(x => x.name).join(', ')} game is now off: switch it on again below.` : '');
                this.render();
                return;
            }
        }
        await this.save(next, '');
        if (!this.lastSaveOk) {
            // Codex sign-off (high): a rule goes back on only for a team the server is CONFIRMED to follow still. The
            // save may have been kept with its answer lost: then the read-back shows the team unfollowed, and the
            // unfollow stands. If the read-back failed too, nothing is known: the rules stay off and the page says so.
            if (this.unknown) {
                const off = found.rules.map(x => x.name);
                if (off.length) this.message = `Could not confirm whether ${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} still followed, so recording every ${off.join(', ')} game is off for now. Reload this page.`;
                this.render();
                return;
            }
            const still = found.rules.filter(x => M.follows(this.state, sport, x.name));
            const back = await this.setRules(still, true);
            if (back.failed.length) this.message += ` Recording every ${back.failed.map(x => x.name).join(', ')} game is now off: switch it on again below.`;
            const landed = names.length > 0 && names.every(n => !M.follows(this.state, sport, n));
            if (!landed) {
                await this.loadRules();
                this.render();
                return;
            }
            // The unfollow was kept: go on as a saved one, for the rules of the teams no longer followed.
            this.message = '';
            found.rules = found.rules.filter(x => !still.includes(x));
        }
        await this.loadRules();
        const stops = found.rules.map(x => x.name);
        if (found.unknown) this.message = this.after('', { unknown: true, length: 0 });
        this.render();
        const kept = (found.others || []).map(x => ` ${x.rule.createdByName || 'Someone else'} still records every ${x.name} game.`).join('');
        UI.undoable(`${message}${stops.length ? ` Recording every ${stops.join(', ')} game stops too.` : ''}${kept}`, {
            undo: async () => {
                await this.save(st => M.restore(st, removed), '');
                // Back on only for a team the server confirms is followed again (a kept save whose answer was lost
                // reads back as followed); unknown: they stay off and the page says so.
                if (this.unknown) {
                    const off = found.rules.map(x => x.name);
                    if (off.length) this.message = `Could not confirm whether ${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} followed again, so recording every ${off.join(', ')} game is off for now. Reload this page.`;
                    this.render();
                    return;
                }
                const back = await this.setRules(found.rules.filter(x => M.follows(this.state, sport, x.name)), true);
                if (back.failed.length) this.message = `Following again, but recording every ${back.failed.map(x => x.name).join(', ')} game could not be switched back on: switch it on below.`;
                await this.loadRules();
                this.render();
            },
            commit: async (ctl = {}) => {
                const leaving = () => !!(ctl.leaving ?? ctl.keepalive);
                // Decide on the confirmed list: wait for a save still on its way, unless the page is going.
                ctl.hold?.();
                if (!leaving()) await Promise.race([this.queue, ctl.left || new Promise(() => {})].filter(Boolean));
                if (this.unknown) {
                    // Whether these teams are followed is not known: their rules stay off, neither deleted nor back on.
                    ctl.dispatched?.();
                    if (!leaving()) {
                        this.message = `Could not confirm whether ${stops.join(', ')} ${stops.length === 1 ? 'is' : 'are'} still followed, so recording every ${stops.join(', ')} game is off for now. Reload this page.`;
                        this.render();
                    }
                    return;
                }
                // A team followed again in the 10 s is Undo by another route: its rule is kept and switched back on.
                const again = found.rules.filter(x => M.follows(this.state, sport, x.name));
                const gone = found.rules.filter(x => !again.includes(x));
                const back = Promise.all(again.map(x => API.recordings.updateRule(x.rule.id, { enabled: true }, { keepalive: true })
                    .then(() => null, (err) => { console.error('A recording rule was not switched back on:', err); return x.name; })));
                const stopping = this.stopRules(gone, { leaving: leaving() });
                ctl.dispatched?.();
                const failed = await stopping;
                const notOn = (await back).filter(Boolean);
                if (leaving()) return;
                if (notOn.length) {
                    UI.toast(`Following ${notOn.join(', ')} again, but recording every ${notOn.join(', ')} game could not be switched back on: switch it on in Settings › Sport.`, { kind: 'error' });
                }
                if (again.length || notOn.length) { await this.loadRules(); this.render(); }
                if (failed.length) {
                    this.message = `Recording every ${failed.join(', ')} game is off, but the rule could not be deleted: delete it in Recordings › Recording rules.`;
                    this.render();
                }
            },
            focus: {
                undo: () => this.control(undoFocus),
                end: () => this.control(undoFocus) || this.control(`sport ${sport}`)
            }
        });
    }

    /** What could not be done about the recording rules of something just unfollowed. */
    after(done, failed) {
        if (failed.unknown) return `${done} The recording rules could not be read, so any "Record every game" on it is still on: check Recordings › Recording rules.`.trim();
        return failed.length ? `${done} Every ${failed.join(', ')} game is still being recorded: stop it in Recordings › Recording rules.`.trim() : done;
    }

    toggleRecording(sport, name, on, box) {
        const run = this.changeRecording(sport, name, on, box);
        // #557: unfollowing waits for this, so a rule still being made is there to be switched off
        this.ruleWrites = Promise.all([this.ruleWrites, run.catch(() => {})]);
        return run;
    }

    async changeRecording(sport, name, on, box) {
        try {
            const rule = SportFollowModel.ruleFor(this.rules, sport, name);
            // 0420 (0419 Codex round 1, medium): a rule switched off in Recordings is switched back on, keeping its settings
            if (on) {
                if (rule) this.pendingRules.delete(rule.id); // switched on again inside the Undo time: keep it
                await (rule ? API.recordings.updateRule(rule.id, { enabled: true }) : API.recordings.addRule({ kind: 'team', match: name, sport }));
            } else if (rule && rule.enabled) {
                // #276 (C12): off at once on the page; the rule is deleted when the notice ends, Undo keeps it.
                this.pendingRules.add(rule.id);
                this.message = '';
                const box = () => this.control(`record ${sport} ${name}`) || this.control(`team ${sport} ${name}`);
                UI.undoable(`Stopped recording every ${name} game. Recordings already made stay.`, {
                    undo: () => { this.pendingRules.delete(rule.id); this.render(); },
                    // Sent once (UI.undoable), always with keepalive.
                    commit: async (ctl = {}) => {
                        if (!this.pendingRules.has(rule.id)) return;
                        try { await API.recordings.deleteRule(rule.id, { keepalive: true }); }
                        catch (err) { this.message = UI.errorText(err, `Every ${name} game is still being recorded.`); }
                        this.pendingRules.delete(rule.id);
                        if (ctl.leaving ?? ctl.keepalive) return;
                        await this.loadRules();
                        this.render();
                    },
                    focus: { undo: box, end: box }
                });
            }
        } catch (err) {
            this.message = UI.errorText(err, 'Not saved.');
            if (box) box.checked = !on;
        }
        await this.loadRules();
        this.render();
    }

    label(league) {
        for (const s of this.catalog) for (const l of s.leagues) if (l.league === league) return l.label;
        return league;
    }

    /** Drag a followed tile onto another: it takes that place. (By touch or keyboard: Earlier and Later in the pop-up.) */
    onDrag(e) {
        const tile = e.target?.closest?.('.sport-tile[draggable="true"]'), sport = tile?.dataset.sport;
        const mark = (el) => { this.root.querySelectorAll('.is-target').forEach(t => t.classList.remove('is-target')); el?.classList.add('is-target'); };
        if (e.type === 'dragstart') {
            this.dragged = sport;
            if (sport) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', sport); }
            return;
        }
        if (!this.dragged) return;
        if (e.type === 'dragend') { this.dragged = null; mark(null); return; }
        if (sport) e.preventDefault();
        if (e.type === 'dragover') { mark(sport && sport !== this.dragged ? tile : null); return; }
        const dragged = this.dragged;
        this.dragged = null;
        mark(null);
        if (sport && sport !== dragged) this.act({ act: 'sport-move', sport: dragged, target: sport });
    }

    /** The control a key names, in the open pop-up or on the page. */
    control(key) {
        const find = (el) => el?.querySelector?.(`[data-key="${CSS.escape(key)}"]`) || null;
        return find(this.sheet?.ctl.body) || (this.sheet ? null : find(this.root));
    }

    /** New contents for `el`; the control that had the focus has it again. */
    fill(el, html) {
        const active = typeof document === 'undefined' ? null : document.activeElement;
        const key = active && el.contains?.(active) ? active.dataset.key : null;
        el.innerHTML = html;
        if (!key) return;
        const same = el.querySelector(`[data-key="${CSS.escape(key)}"]`);
        // At the end of its run (first place, 300 seconds) it is off: its partner has the focus.
        (same?.disabled ? same.parentElement.querySelector('button:enabled') : same)?.focus({ preventScroll: true });
    }

    /**
     * A team's pop-up opened from Search (C-Y's `{ id, name, league }`), followed or not; followed from there, its id goes
     * with it and its league is followed too, as from Add favourite.
     */
    async openTeam({ id, name, league }, still = () => true) {
        await this.load(); // what is followed now
        if (!still()) return; // left, or something else pressed, while it loaded
        const sport = this.sportOf(league);
        if (this.loadFailed || !sport) { UI.toast(this.loadFailed ? 'What you follow could not be loaded.' : `${name} can’t be followed.`, { kind: 'error' }); return; }
        const M = SportFollowModel, entry = this.state.sports.find(s => s.sport === sport), kept = entry?.teams.find(t => M.same(t, name));
        const teamIds = (entry?.teamIds || []).filter(t => M.same(t.name, name));
        const result = kept ? null : { sport, league, name, ...(/^\d+$/.test(String(id)) ? { espnId: String(id) } : {}) };
        this.openSheet({ kind: 'team', sport, name: kept || name, teamIds, leagues: entry?.leagues || [league], result });
    }
    sportOf(league) { return this.catalog.find(c => c.leagues.some(l => l.league === league))?.sport || null; }

    openSheet(sheet) {
        const title = sheet.kind === 'sport' ? sheet.sport : sheet.kind === 'team' ? this.team(sheet.sport, sheet.name).title : 'Add favourite';
        this.message = '';
        this.sheet = sheet;
        const opener = sheet.kind === 'sport' ? `sport ${sheet.sport}` : sheet.kind === 'team' ? `team ${sheet.sport} ${sheet.name}` : 'add';
        sheet.ctl = UI.dialog.create({ title, className: 'sport-sheet', onClose: () => {
            this.sheet = null;
            this.message = '';
            this.render();
            (this.control(opener) || this.control('add'))?.focus();
        } });
        this.listen(sheet.ctl.body);
        if (sheet.kind === 'add') {
            sheet.ctl.body.innerHTML = `<input type="search" class="search-input sport-search" placeholder="Search teams and people" aria-label="Search teams and people" maxlength="60" autocomplete="off">
                <div class="sport-results"></div>`;
            const input = sheet.ctl.body.querySelector('input'), look = UI.debounce(() => { if (this.sheet === sheet) this.search(input.value); }, 250);
            input.addEventListener('input', look);
        }
        this.renderSheet();
        sheet.ctl.open();
    }

    /** A followed name as it is shown: its club's short name and badge when the server knows them (C-U `teamIds`). */
    team(sport, name) {
        const known = (this.state.sports.find(s => s.sport === sport)?.teamIds || []).find(t => SportFollowModel.same(t.name, name));
        return { title: known?.shortName || name, badge: SportFollowSettings.badge(known?.logo, known?.shortName || name) };
    }

    static badge(logo, name) {
        if (logo && /^\/api\/logo\//.test(logo)) return `<img class="sport-badge" src="${UI.escape(Theme.pageLogo(logo))}" data-page-logo="${UI.escape(logo)}" data-name="${UI.escape(name)}" alt="" loading="lazy">`;
        const letters = String(name).split(/\s+/).map(w => w[0]).filter(Boolean);
        return `<span class="sport-badge sport-badge-letters" aria-hidden="true">${UI.escape((letters[0] || '') + (letters.length > 1 ? letters.at(-1) : ''))}</span>`;
    }

    /** "AFL", "EPL, FA Cup", else "3 of 19 competitions". */
    leaguesLine(s) {
        const all = this.catalog.find(c => c.sport === s.sport)?.leagues.length || s.leagues.length;
        const names = s.leagues.map(l => this.label(l)).join(', ');
        return names.length <= 22 ? names : `${s.leagues.length} of ${all} competitions`;
    }

    /** A line with its switch. `attrs` says what a change does (onChange). */
    static line(label, on, attrs, note = '') {
        const e = UI.escape;
        return `<label class="settings-line"><span>${e(label)}${note ? `<span class="settings-note">${e(note)}</span>` : ''}</span>
            <span class="setting-toggle"><input type="checkbox" ${attrs} ${on ? 'checked' : ''}><span class="toggle-slider"></span></span></label>`;
    }

    render() {
        if (!this.root || this.loadFailed) return;
        this.onState?.(this.state);
        const e = UI.escape, M = SportFollowModel;
        const followed = this.state.sports;
        const art = (sport) => `<img class="sport-art" src="/img/sport/${e(sport.toLowerCase().replace(/ /g, '-'))}.svg" alt="" draggable="false">`;
        const tiles = followed.map(s => `<li><button type="button" class="sport-tile" data-act="open-sport" data-sport="${e(s.sport)}" data-key="sport ${e(s.sport)}" draggable="true" aria-haspopup="dialog">
                <span class="sport-tile-name">${e(s.sport)}</span><span class="sport-tile-line">${e(this.leaguesLine(s))}</span>${art(s.sport)}</button></li>`)
            .concat(this.catalog.filter(c => !followed.some(s => s.sport === c.sport)).map(c => `<li><button type="button" class="sport-tile is-off" data-act="sport-add" data-sport="${e(c.sport)}" data-key="sport ${e(c.sport)}" aria-label="Follow ${e(c.sport)}">
                <span class="sport-tile-name">${e(c.sport)}</span>${art(c.sport)}</button></li>`)).join('');
        const suggestions = this.suggestions.map(s => `<li class="sport-follow-suggestion"><span>${e(s.label)} has <b>${e(s.team)}</b> games too
            (the first ${e(M.day(s.start))}).</span>
            <button type="button" class="btn btn-secondary" data-act="suggest-add" data-sport="${e(s.sport)}" data-league="${e(s.league)}">Add ${e(s.label)}</button>
            <button type="button" class="btn btn-secondary" data-act="suggest-no" data-name="${e(s.team)}" data-league="${e(s.league)}">No thanks</button></li>`).join('');
        const favourites = followed.flatMap(s => s.teams.map(name => {
            const { title, badge } = this.team(s.sport, name);
            return `<li><button type="button" class="favourite-tile" data-act="open-team" data-sport="${e(s.sport)}" data-name="${e(name)}" data-key="team ${e(s.sport)} ${e(name)}" aria-haspopup="dialog">
                ${badge}<span class="favourite-tile-words"><span class="sport-tile-name">${e(title)}</span><span class="sport-tile-line">${e(s.sport)}</span></span></button></li>`;
        })).join('');
        const delay = this.delay && this.delay.scoreDelaySeconds;
        this.fill(this.root, `<fieldset class="sport-follow-body" ${this.unknown ? 'disabled' : ''}>
            <section><h3 class="settings-heading">My sports</h3><ul class="sport-tiles">${tiles}</ul>
            ${suggestions ? `<ul class="sport-follow-suggestions">${suggestions}</ul>` : ''}</section>
            <section><h3 class="settings-heading">My favourites</h3><ul class="sport-tiles">${favourites}
                <li><button type="button" class="favourite-tile is-add" data-act="open-add" data-key="add" aria-haspopup="dialog"><span aria-hidden="true">+</span> Add favourite</button></li></ul></section>
            <section class="sport-scores"><h3 class="settings-heading">Scores</h3><div class="settings-list">
                ${SportFollowSettings.line('Hide scores', this.state.spoilerFree, 'id="sport-follow-spoilers" data-key="spoilers"')}
                ${this.delay ? `<div class="settings-line"><span>Score delay</span><span class="score-delay">
                    <button type="button" data-act="delay" data-step="-10" data-key="delay less" aria-label="10 seconds less" ${delay <= 0 ? 'disabled' : ''}>−10</button>
                    <output aria-live="polite">${e(delay)} second${delay === 1 ? '' : 's'}</output>
                    <button type="button" data-act="delay" data-step="10" data-key="delay more" aria-label="10 seconds more" ${delay >= 300 ? 'disabled' : ''}>+10</button></span></div>` : ''}
            </div></section>
            </fieldset>
            <p class="lineup-status" role="status">${e(this.message)}</p>`);
        this.renderSheet();
    }

    renderSheet() {
        const sheet = this.sheet;
        if (!sheet) return;
        const html = sheet.kind === 'sport' ? this.sportSheet(sheet) : sheet.kind === 'team' ? this.teamSheet(sheet) : this.resultRows(sheet);
        const into = sheet.kind === 'add' ? sheet.ctl.body.querySelector('.sport-results') : sheet.ctl.body;
        this.fill(into, `<fieldset class="sport-follow-body" ${this.unknown ? 'disabled' : ''}>${html}</fieldset>
            ${this.message ? `<p class="lineup-status" role="status">${UI.escape(this.message)}</p>` : ''}`);
    }

    /** A sport's pop-up: Following, its place among My sports, a switch per competition under the catalogue's headings. */
    sportSheet({ sport }) {
        const e = UI.escape, sports = this.state.sports, at = sports.findIndex(s => s.sport === sport), chosen = sports[at]?.leagues || [];
        const groups = new Map();
        for (const l of this.catalog.find(c => c.sport === sport)?.leagues || []) {
            const heading = l.heading || 'Competitions';
            if (!groups.has(heading)) groups.set(heading, []);
            groups.get(heading).push(l);
        }
        const move = (words, to) => `<button type="button" class="btn btn-secondary" data-act="sport-move" data-sport="${e(sport)}" data-target="${e(sports[to]?.sport || '')}" data-key="move ${words}" ${at < 0 || !sports[to] ? 'disabled' : ''}>${words}</button>`;
        return `<div class="settings-list">
                ${SportFollowSettings.line('Following', at >= 0, `data-act="${at >= 0 ? 'sport-remove' : 'sport-add'}" data-sport="${e(sport)}" data-key="sport ${e(sport)}"`)}
                <div class="settings-line"><span>Order</span><span class="sport-place">${move('Earlier', at - 1)}${move('Later', at < 0 ? -1 : at + 1)}</span></div></div>
            ${[...groups].map(([heading, ls]) => `<h3 class="sport-sheet-heading">${e(heading)}</h3><div class="settings-list">${ls.map(l => {
                const on = chosen.includes(l.league);
                return SportFollowSettings.line(l.label, on, `data-${on ? 'remove' : 'add'}-league="${e(sport)}" value="${e(l.league)}" data-key="league ${e(l.league)}"`);
            }).join('')}</div>`).join('')}`;
    }

    /** A team's or person's pop-up. A person has no Record every game (a rule is by team). */
    teamSheet({ sport, name }) {
        const e = UI.escape, M = SportFollowModel, on = M.follows(this.state, sport, name);
        const rule = M.ruleFor(this.rules, sport, name), by = rule?.createdByName;
        const person = ['Tennis', 'Golf', 'Combat', 'Motorsport'].includes(sport);
        return `<div class="settings-list">
            ${SportFollowSettings.line('Following', on, `data-act="${on ? 'name-remove' : 'name-add'}" data-sport="${e(sport)}" data-name="${e(name)}" data-key="team ${e(sport)} ${e(name)}"`)}
            ${person ? '' : SportFollowSettings.line('Record every game', on && rule?.enabled && !this.pendingRules.has(rule.id),
                `data-record-every="${e(name)}" data-sport="${e(sport)}" data-key="record ${e(sport)} ${e(name)}" ${on ? '' : 'disabled'}`, by && by !== this.currentUser()?.username ? `Set by ${by}` : '')}
            </div>`;
    }

    resultRows({ q = '', results, failed }) {
        const e = UI.escape;
        if (failed) return UI.stateBlock('error', 'The search did not work. Try again.');
        if (q.length < 2) return '';
        if (!results.length) return UI.stateBlock('empty', { title: `Nothing found for “${q}”` });
        return `<ul class="sport-result-list">${results.map((r, i) => {
            const on = SportFollowModel.followsResult(this.state, r), label = this.label(r.league);
            return `<li class="settings-line${on ? ' is-followed' : ''}">${SportFollowSettings.badge(r.logo, r.name)}
                <span class="favourite-tile-words"><span class="sport-tile-name">${e(r.name)}${on ? ' <span class="sport-star" role="img" aria-label="followed">★</span>' : ''}</span>
                <span class="sport-tile-line">${e(label === r.sport ? label : `${label} · ${r.sport}`)}</span></span>
                ${on ? '' : `<button type="button" class="btn btn-secondary" data-act="result-follow" data-index="${i}" data-key="result ${i}" aria-label="Follow ${e(r.name)}, ${e(label)}">Follow</button>`}</li>`;
        }).join('')}</ul>`;
    }
}

if (typeof module !== 'undefined') module.exports = { SportFollowModel, SportFollowSettings };
