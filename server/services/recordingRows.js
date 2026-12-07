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

module.exports = { programmeImage, channelLogo, withChannelLogo, withImage, withEndView };
