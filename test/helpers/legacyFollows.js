'use strict';
// Tests that set what an account follows in the older C-P shape ({ spoilerFree?, sports?: [league], teams?: { [league]:
// [name] }, following?: { F1?, NFL? } }), the body PUT /api/sports/pages/preferences took until it was retired (the
// Apple builds up to 90 were its last callers). It applies the old route's rules to the account's current follows and
// saves the result through C-U's PUT /api/sports/follows, so each test keeps its meaning:
//   - `sports` replaces the followed leagues, grouped into their sports in first-seen order; a sport keeps its teams
//     while one of its leagues stays;
//   - `teams[league]` replaces the names of that league's sport (which must be followed);
//   - `following.X` replaces X's names with that one (null removes them) and follows X when it was not.
// `request(path, body)` PUTs a body and GETs without one; `sportOf(league)` is the sandbox's sportCatalog.sportOf.
// Answers the PUT's { status, body }, or a 400-shaped answer for a body the old route refused before saving.

async function setLegacyFollows(request, sportOf, patch) {
    const current = (await request('/api/sports/follows')).body;
    const sports = (current.sports || []).map(s => ({ sport: s.sport, leagues: [...s.leagues], teams: [...s.teams] }));
    const refused = (error) => ({ status: 400, body: { error } });
    const entryFor = (league, list) => list.find(s => s.leagues.includes(league));
    let next = sports;
    if ('sports' in patch) {
        next = [];
        for (const league of patch.sports) {
            const sport = sportOf(league);
            if (!sport) return refused('Unknown sports league');
            let entry = next.find(s => s.sport === sport);
            if (!entry) {
                const was = sports.find(s => s.sport === sport);
                entry = { sport, leagues: [], teams: was ? was.teams : [] };
                next.push(entry);
            }
            if (!entry.leagues.includes(league)) entry.leagues.push(league);
        }
    }
    for (const [league, names] of Object.entries(patch.teams || {})) {
        const entry = entryFor(league, next);
        if (!entry) return refused('A league with teams must be one of the followed sports');
        entry.teams = names;
    }
    for (const [page, name] of Object.entries(patch.following || {})) {
        let entry = entryFor(page, next);
        if (name === null) { if (entry) entry.teams = []; continue; }
        if (!entry) { entry = { sport: sportOf(page), leagues: [page], teams: [] }; next.push(entry); }
        entry.teams = [name];
    }
    const body = { sports: next };
    if ('spoilerFree' in patch) body.spoilerFree = patch.spoilerFree;
    const saved = await request('/api/sports/follows', body);
    return { status: saved.status, body: saved.body };
}

module.exports = { setLegacyFollows };
