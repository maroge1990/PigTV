/**
 * Schedule and recording rows as the API lists them (R6 images, channel logos through the logo cache, #217's
 * endsWith/overrun). Split out of recordingEngine.js (audit, Dec 2026); the Sport read for a schedule's event end
 * (the score catalog) is here, not in the engine.
 */
const { getDb } = require('../db/sqlite');
const { bareChannelId } = require('./channelIds');

/**
 * R6: the programme's image as the guide gives it (epg_programs.data.img, kept since 0220's
 * sync), found by the channel's guide id and the programme's start. Null when there is none.
 */
function programmeImage(sourceId, channelItemId, programStart) {
    try {
        const db = getDb();
        const raw = bareChannelId(channelItemId);
        const row = db.prepare(`SELECT item_id, stable_id, tvg_id, data FROM playlist_items
            WHERE source_id = ? AND type = 'live' AND (item_id = ? OR stable_id = ?) LIMIT 1`).get(sourceId, raw, raw);
        if (!row) return null;
        const tvgId = require('./epgMapping').rowTvgId(sourceId, row);
        if (!tvgId) return null;
        const prog = db.prepare(`SELECT data FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ?
            ORDER BY ABS(start_time - ?) LIMIT 1`).get(tvgId, programStart - 60000, programStart + 60000, programStart);
        const img = prog && prog.data ? JSON.parse(prog.data).img : null;
        return typeof img === 'string' && /^https?:\/\//i.test(img) ? img : null;
    } catch (e) {
        return null; // artwork never stops a schedule
    }
}

/** A channel logo as clients get it: through the logo cache (/api/logo/<key>), or null when it cannot be registered. */
function channelLogo(url) {
    if (!url) return null;
    try { return require('./logoCache').registerLogo(url); } catch (e) { return null; }
}
/** A schedule or recording row's channel logo through the logo cache (rows stored before it went through it too). */
function withChannelLogo(row) {
    return row && 'channel_logo' in row ? { ...row, channel_logo: channelLogo(row.channel_logo) } : row;
}

// Every schedule and recording row a route answers with goes through this (listed, scheduled, a duplicate, cancelled,
// chosen, active): `image` in place of the stored image_url, the channel logo through the logo cache.
function withImage(row) {
    if (!row) return row;
    // #217: a schedule's link to its game and its event stop stay internal (C-M lists `endsWith`/`overrun` instead).
    const { image_url: url, sport_game_id: _game, event_stop: _stop, cancelling: _cancelling, ...rest } = withChannelLogo(row);
    let image = null;
    try { image = url ? require('./logoCache').registerLogo(url) : null; } catch (e) { image = null; }
    // #345: a schedule row names the sport game it records (null for none); recordings rows get theirs in listRecordings
    // #347: a schedule whose cancel is under way is listed as `cancelling` (C-M), whatever it was
    return { ...rest, ...(_cancelling ? { status: 'cancelling' } : {}), image, ...('sport_game_id' in row ? { gameId: _game || null } : {}) };
}

/**
 * #217 (C-M, additive): each listed schedule's `endsWith` ("event" | "guide") and, while it records past its guide end
 * because its event is still on, `overrun: true`. The internal columns are not listed. The score catalog is read once,
 * only when a row has no stored link to try the join on.
 */
function withEndView(rows) {
    let catalog = null;
    if (rows.some(r => !r.sport_game_id)) {
        try { catalog = require('./sportsDashboard').store().catalog(); } catch (e) { catalog = null; }
    }
    const guideEnd = require('./recordingGuideEnd');
    const now = Date.now();
    return (r) => {
        return { ...r, ...guideEnd.endView(r, catalog, now) }; // the internal columns go in withImage
    };
}

/**
 * 1.3.1 (C-M, additive): each row's `teams`, the two sides of the game it records (`gameId`) in the card's order, each
 * `{ name, logo }` with the badge through the logo cache (null without one); null for a row with no game, or a game the
 * server never held two sides for. From what the server holds now (the score catalogue, else the fixture schedule read,
 * #282; the other way round with the collector off), a badge it lacks kept from the saved copy, then from the other source; else the saved copy (`sport_game_teams`: the
 * catalogue prunes a game 8 days on, a recording outlives it). Codex 1.3.1 round 1: a copy is saved only when it changed,
 * every change in one transaction, and a failed save still answers with the sides found. Never throws.
 */
function withTeams(rows) {
    const ids = [...new Set(rows.map(r => r.gameId).filter(id => typeof id === 'string' && id))];
    const answer = new Map();
    let db = null;
    try { db = ids.length ? getDb() : null; } catch (e) { db = null; }
    if (db) {
        const marks = list => list.map(() => '?').join(',');
        const read = (sql, args) => { try { return db.prepare(sql).all(...args); } catch (e) { return []; } };
        const saved = new Map();
        for (const r of read(`SELECT game_id, teams FROM sport_game_teams WHERE game_id IN (${marks(ids)})`, ids)) {
            let teams = null;
            try { teams = JSON.parse(r.teams); } catch (e) { teams = null; }
            if (Array.isArray(teams) && teams.length === 2 && teams.every(t => t && typeof t.name === 'string' && t.name)) saved.set(r.game_id, teams);
        }
        const current = new Map(), second = new Map(); // second: what the other source holds of a game missing a badge
        const take = (id, sides) => {
            if (second.has(id) || !Array.isArray(sides) || sides.length !== 2 || !sides.every(c => c && typeof c.name === 'string' && c.name)) return;
            (current.has(id) ? second : current).set(id, sides.map(c => ({ ...(c.id ? { id: String(c.id) } : {}), name: c.name, logo: typeof c.logo === 'string' && c.logo ? c.logo : null })));
        };
        const wanting = () => ids.filter(id => !current.has(id) || current.get(id).some(t => !t.logo));
        const fromCatalogue = () => {
            const unheld = wanting();
            if (!unheld.length) return;
            for (const r of read(`SELECT id, data FROM sports_dashboard_catalog WHERE id IN (${marks(unheld)})`, unheld)) {
                try { take(r.id, JSON.parse(r.data).competitors); } catch (e) { /* unreadable */ }
            }
        };
        const fromFixtures = () => {
            const unheld = wanting();
            if (!unheld.length) return;
            // #282: the schedule read's games, projected as the front page's cards are (the same ids and sides)
            const tails = unheld.map(id => id.slice(id.lastIndexOf(':') + 1));
            const leagues = read(`SELECT DISTINCT league FROM sport_fixtures WHERE fixture_id IN (${marks(tails)})`, tails).map(r => r.league);
            if (leagues.length) {
                const wanted = new Set(unheld);
                try {
                    for (const g of require('./sportsFixtures').scheduleGames(db, leagues)) if (wanted.has(g.id)) take(g.id, g.competitors);
                } catch (e) { /* no fixtures: as none */ }
            }
        };
        // The front page's own precedence (sportFront.front): with the collector off its catalogue is frozen, so the
        // schedule read is the current one
        let frozen = false;
        try { frozen = !require('./sportsDashboard').collectorEnabled() && require('./sportsFixtures').enabled(); } catch (e) { frozen = false; }
        for (const source of frozen ? [fromFixtures, fromCatalogue] : [fromCatalogue, fromFixtures]) source();
        const changed = [];
        for (const id of ids) {
            const now = current.get(id), before = saved.get(id);
            // a side is the same team by its id, whatever its place or name now; without ids, by a name only one side has
            const kept = (side, held) => {
                const byId = side.id && held?.find(t => t.id === side.id);
                if (byId) return byId.logo || null;
                const named = (held || []).filter(t => t.name === side.name && !(t.id && side.id));
                return named.length === 1 ? named[0].logo || null : null;
            };
            const teams = now ? now.map(t => ({ ...t, logo: t.logo || kept(t, before) || kept(t, second.get(id)) })) : before;
            if (!teams) continue;
            answer.set(id, teams);
            if (now && JSON.stringify(teams) !== JSON.stringify(before)) changed.push([id, teams]);
        }
        if (changed.length) {
            try {
                const save = db.prepare('INSERT OR REPLACE INTO sport_game_teams (game_id, teams, saved_at) VALUES (?, ?, ?)');
                db.transaction(() => { for (const [id, teams] of changed) save.run(id, JSON.stringify(teams), Date.now()); })();
            } catch (e) { /* not saved: answered all the same, saved on a later list */ }
        }
    }
    // every badge of the list through the logo cache at once (one write for all the new ones); one that could not be
    // registered is null, never the feed's address
    const views = new Map([...answer].map(([id, teams]) => [id, teams.map(t => ({ name: t.name, logo: typeof t.logo === 'string' && t.logo ? t.logo : null }))]));
    try { require('./logoCache').applyLogoCache([...views.values()].flat()); } catch (e) { /* the names stay */ }
    for (const side of [...views.values()].flat()) if (side.logo && !side.logo.startsWith('/api/logo/')) side.logo = null;
    return rows.map(r => ({ ...r, teams: views.get(r.gameId) ?? null }));
}

/**
 * Codex fix check on 1.4.3 (high): a game's two sides saved (sport_game_teams) the moment a schedule or recording is
 * linked to it, not only when a list is read, so the front page's record hold (sportFront.heldRecords) still knows the
 * sides once the catalogue has pruned the game. Never throws.
 */
function saveGameTeams(gameId) {
    if (typeof gameId !== 'string' || !gameId) return;
    try { withTeams([{ gameId }]); } catch (e) { /* saved on a later list */ }
}

module.exports = { programmeImage, channelLogo, withChannelLogo, withImage, withEndView, withTeams, saveGameTeams };
