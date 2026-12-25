// A guide written as a new generation and swapped in, and an old one taken off (syncService.mts downloads it).
import { getDb } from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { sources } from '../db.mts';
import type * as epgParser from './epgParser.mts';
import * as feedCheck from './feedCheck.mts';
import * as guideEntries from './guideEntries.mts';
import * as guideReach from './guideReach.mts';
import * as programmeSearch from './programmeSearch.mts';
import * as epgMapping from './epgMapping.mts';
import { normaliseName } from './epgLogoFallback.mts';
import { SHRINK, heldError, debugSync, logMemory } from './syncChecks.mts';
import { createRequire } from 'node:module';

// Modules loaded when first needed, not at start-up.
const lazyRequire = createRequire(import.meta.url);

// 0147: a programme's XMLTV <category> values as stored in epg_programs.categories:
// a JSON array of the provider's strings, trimmed and de-duplicated (case aside),
// at most 12 of up to 100 characters; NULL when there are none.
/**
 * R5: what else the guide says about a programme, kept in epg_programs.data as JSON - `sub` (its
 * <sub-title>) and `ep` (its <episode-num>) - for series rules to tell episodes apart, and (R6)
 * `img`, its <icon>, for a recording's artwork. NULL when it has none of them.
 */
export function programmeData(p: any) {
    const clip = (v: unknown) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : null);
    const out: { sub?: string | null; ep?: string | null; img?: string } = {};
    if (clip(p.subtitle)) out.sub = clip(p.subtitle);
    if (clip(p.episodeNum)) out.ep = clip(p.episodeNum);
    // R6: the programme's image (<icon src>), http(s) only; served through the logo cache, never as is.
    if (typeof p.icon === 'string' && /^https?:\/\//i.test(p.icon.trim()) && p.icon.trim().length <= 500) out.img = p.icon.trim();
    return Object.keys(out).length ? JSON.stringify(out) : null;
}

function categoriesJson(list: unknown) {
    if (!Array.isArray(list) || !list.length) return null;
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const text = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
        const key = text.toLowerCase();
        if (!text || seen.has(key)) continue;
        seen.add(key);
        out.push(text);
        if (out.length >= 12) break;
    }
    return out.length ? JSON.stringify(out) : null;
}

/**
 * 0153: one log line saying how far ahead a synced guide reaches. The sync stores whatever the
 * feed carries (nothing is trimmed by time); the Sport list (C-I) looks up to 72 h ahead, so a
 * shorter feed is called out.
 */
export function epgCoverageLine(until: number, now = Date.now()) {
    if (!until) return '[Sync] EPG coverage: no programme has an end time';
    const ahead = Math.round((until - now) / 3600000);
    const short = ahead < 72 ? ' (less than the 72 h the Sport list looks ahead)' : '';
    return `[Sync] EPG covers until ${new Date(until).toISOString()}, ${ahead} h ahead${short}`;
}

/**
 * This generation of a source's guide is the one on screen. The primary's own (or a guide source's, when it has none) takes the place of the last primary's in
 * the same write: with both, every programme is there twice, and a rule books it again. Returns whose guide that ended.
 */
export function guideGoesLive(sourceId: number, gen: number): number[] {
    const db: Db = getDb();
    const show = db.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)');
    return withGuideMatches(() => {
        show.run(sourceId, gen);
        if (!guideIsTheMains(sourceId)) return [];
        const old = sources.listParsed().filter(s => s.role === 'backup' && s.type !== 'epg').map(s => s.id)
            .filter(id => db.prepare('SELECT 1 FROM epg_programs WHERE source_id = ? LIMIT 1').get(id));
        for (const id of old) show.run(id, -1);
        return old;
    });
}

/** Change which guides are on screen (`work`), and in the same write the guide matches they decide: a version put back right after it would look in the old one. */
function withGuideMatches<T>(work: () => T): T {
    try {
        return getDb().transaction(() => {
            const result = work();
            epgMapping.reset(); // which guide ids have programmes
            epgMapping.mirror();
            return result;
        })();
    } finally { epgMapping.reset(); }
}

/** Whether this source's guide is the primary's: its own, or a guide source's when it has none. */
export function guideIsTheMains(sourceId: number): boolean {
    const all = sources.listParsed(), source = all.find(s => s.id === sourceId), mains = all.filter(s => s.type !== 'epg' && s.role !== 'backup');
    if (source?.type !== 'epg') return mains.some(s => s.id === sourceId);
    return mains.length > 0 && !mains.some(s => s.enabled && (s.epgUrl || s.type === 'xtream'));
}

/** Whether the last primary's guide has been replaced: the primary's (guideIsTheMains) is on screen. */
export function primaryGuideIsIn(): boolean {
    return getDb().prepare<[], { id: number }>('SELECT source_id AS id FROM epg_state WHERE active_gen >= 0').all().some(r => guideIsTheMains(r.id));
}

/**
 * The guides guideGoesLive() took off the screen, removed. The provider can have become the primary since (the main one was
 * deleted) with a new guide of its own on screen or being read: that one stays. A sync of its own ends the removal, and
 * removes the old rows itself before it writes (loadEpgFile). It is never waited for: a coming primary waits for this one.
 */
export async function dropRetired(ids: number[]) {
    const state = getDb().prepare<[number], { active_gen: number }>('SELECT active_gen FROM epg_state WHERE source_id = ?');
    const { default: sync } = lazyRequire('./syncService.mts');
    for (const id of ids) await dropGuide(id, () => state.get(id)?.active_gen === -1 && !sync.isSyncing(id));
}

/** 0182: remove a provider's guide (it became a backup, or its guide address was removed). `wanted` is asked before every step: once it is not, what is left stays. */
export async function dropGuide(sourceId: number, wanted: () => boolean = () => true) {
    if (!wanted()) return;
    const db: Db = getDb();
    const had = db.prepare('SELECT 1 FROM epg_programs WHERE source_id = ? LIMIT 1').get(sourceId);
    db.prepare(`DELETE FROM sync_status WHERE source_id = ? AND type = 'epg'`).run(sourceId);
    feedCheck.forget(sourceId, 'guide');
    guideReach.forget(sourceId);
    guideEntries.forgetClosed(sourceId);
    if (!had) { db.prepare('DELETE FROM epg_state WHERE source_id = ?').run(sourceId); return; }
    withGuideMatches(() => db.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, -1)').run(sourceId)); // off the lists at once
    const removed = await purgeEpgRows(sourceId, '<>', -1, wanted);
    if (!wanted()) return;
    db.prepare('DELETE FROM epg_state WHERE source_id = ?').run(sourceId);
    epgMapping.reset();
    console.log(`[Sync] Removed ${removed} guide programmes of source ${sourceId}`);
    try { lazyRequire('./sportsEvents.mts').scheduleRebuild(); } catch (e) { /* best-effort */ }
}

/** #595: the most programmes one step deletes. At 20,000 a step held the event loop for about 0.8 s on production's disk; far fewer take longer in all. */
const PURGE_SLICE = 3000;
/**
 * #665: how long a step should take. 3,000 programmes took about 60 ms there, some far longer, and the next step came at once:
 * a request that needs several turns paid for several. So a step's size follows how long the last one took, and each is followed
 * by a pause as long as it was (within these bounds). The removal takes longer for it.
 */
const PURGE_STEP_MS = 30, PURGE_LEAST = 200, PURGE_PAUSE_MS = { least: 5, most: 100 };

/**
 * Delete a source's programmes whose generation is (op '=') or is not
 * (op '<>') the given one, in short steps with a pause after each.
 * #595: "not" is done as below, then above: both are ranges of idx_epg_source_gen, where `gen <> ?` read past every
 * programme of the live generation once a slice. Ends early once `wanted` (asked before each slice) says no.
 */
export async function purgeEpgRows(sourceId: number, op: string, gen: number, wanted: () => boolean = () => true) {
    const db: Db = getDb();
    let total = 0, size = PURGE_SLICE / 3;
    for (const side of op === '=' ? ['='] : ['<', '>']) {
        const stmt = db.prepare(`
            DELETE FROM epg_programs WHERE id IN (
                SELECT id FROM epg_programs WHERE source_id = ? AND gen ${side} ? LIMIT ?
            )
        `);
        while (wanted()) {
            const from = performance.now();
            const { changes } = stmt.run(sourceId, gen, size);
            if (!changes) break;
            total += changes;
            const took = Math.max(performance.now() - from, 1);
            if (changes === size) size = Math.round(Math.max(PURGE_LEAST, Math.min(PURGE_SLICE, size * 2, size * PURGE_STEP_MS / took))); // the last of a range says nothing
            await new Promise(resolve => setTimeout(resolve, Math.max(PURGE_PAUSE_MS.least, Math.min(PURGE_PAUSE_MS.most, took))));
        }
    }
    return total;
}

/**
 * #597: the guide channels an earlier guide of this source listed and the one just written (`listed`) does not. One stays
 * while anything can use it: it has programmes, or a channel has its guide id, own or chosen, or its name (its logo stands in
 * for a missing one, epgLogoFallback.mts). Looked for before the guide this one replaces is deleted, so one that had programmes
 * in that guide stays too: a guide that leaves a few out once takes none away. Deleted (dropGuideChannels) once the new ones are saved.
 */
export function oldGuideChannels(sourceId: number, listed: Set<string>): { id: string; item_id: string }[] {
    const db: Db = getDb();
    const old = db.prepare<[number], { id: string; item_id: string; name: string | null }>(`SELECT id, item_id, name FROM playlist_items WHERE source_id = ? AND type = 'epg_channel'`)
        .all(sourceId).filter(r => !listed.has(r.item_id));
    if (!old.length) return [];
    const ids = epgMapping.guideIdsInUse();
    const names = new Set(db.prepare<[], { name: string | null }>(`SELECT name FROM playlist_items WHERE type = 'live'`).all().map(r => normaliseName(r.name)));
    const airs = db.prepare('SELECT 1 FROM epg_programs WHERE channel_id = ? LIMIT 1');
    return old.filter(r => !ids.has(r.item_id) && !names.has(normaliseName(r.name)) && !airs.get(r.item_id));
}

export async function dropGuideChannels(unused: { id: string; item_id: string }[]): Promise<void> {
    const db: Db = getDb(), drop = db.prepare("DELETE FROM playlist_items WHERE id = ? AND type = 'epg_channel'");
    for (let i = 0; i < unused.length; i += 1000) {
        await new Promise(resolve => setImmediate(resolve));
        db.transaction(() => {
            const chosen = new Set(epgMapping.chosenGuideIds()); // read again: one may have been chosen in the pause
            for (const r of unused.slice(i, i + 1000)) if (!chosen.has(r.item_id)) drop.run(r.id);
        })();
    }
    if (unused.length) console.log(`[Sync] Removed ${unused.length} guide channels no longer in the guide`);
}

/** The guide `feed` (downloaded by feedCheck) written as the next generation, then swapped in. */
export async function loadEpgFile(sourceId: number, url: string, feed: any, activeGen: number, parse: typeof epgParser.parseFileStreaming, { acceptSmaller = false } = {}) {
    const db: Db = getDb();
    let allChannels = [];
    let totalProgrammes = 0;
    let batchCount = 0;
    let closed: boolean | undefined; // the file had its closing tag
    let skippedChannels = 0, skippedProgrammes = 0; // #630: entries that cannot be stored
    const endless: guideEntries.Endless[] = [];
    const lastEnds = new Map<string, number>(); // each guide channel's last programme end
    const newGen = activeGen + 1;
    let retired: number[] = []; // the backups whose guide this one replaces
    // Anything not live at this point is debris from an interrupted sync.
    await purgeEpgRows(sourceId, '<>', activeGen);

    const programmeStmt = db.prepare(`
        INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, gen, categories, flags, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const endsAt = (channelId: string, end: number) => { if (end > (lastEnds.get(channelId) ?? -1)) lastEnds.set(channelId, end); };

    const insertProgrammes = db.transaction((progs: any[]) => {
        for (const p of progs) {
            const start = p.start.getTime(), end = guideEntries.endOf(p);
            const { lastInsertRowid } = programmeStmt.run(
                p.channelId,
                sourceId,
                start,
                end,
                p.title,
                p.description || p.desc,
                newGen,
                categoriesJson(p.category),
                p.flags || null, // 0152: <previously-shown/>, <premiere/>, <new/>, <live/> (epgParser.PROGRAMME_FLAGS)
                programmeData(p) // R5: subtitle and episode number
            );
            if (end) endsAt(p.channelId, end);
            else endless.push({ row: lastInsertRowid, channelId: p.channelId, start });
        }
    });

    // Stream and process in batches (default 1000 programmes per batch)
    try {
        for await (const batch of parse(feed.file, url, feed.contentType)) {
            batchCount++;

            // Collect channels from first batch
            if (batch.channels) {
                allChannels = batch.channels; // the reader's own list: it goes on adding those that come later
            }
            if (batch.isLast) closed = batch.closed;

            // Save this batch of programmes immediately
            const programmes = batch.programmes.filter(guideEntries.usableProgramme);
            skippedProgrammes += batch.programmes.length - programmes.length;
            if (programmes.length > 0) {
                insertProgrammes(programmes);
                totalProgrammes += programmes.length;
            }

            // Log progress every 10 batches
            if (batchCount % 10 === 0 && debugSync()) {
                console.log(`[Sync] Processed ${totalProgrammes} programmes so far...`);
                logMemory();
            }

            // Yield to event loop
            await new Promise(resolve => setImmediate(resolve));
        }

        const listedChannels = allChannels.length;
        allChannels = allChannels.filter(guideEntries.usableChannel);
        skippedChannels = listedChannels - allChannels.length;
        const noEnd = await guideEntries.endProgrammes(sourceId, newGen, endless, endsAt);
        totalProgrammes -= noEnd;
        if (skippedProgrammes || skippedChannels || noEnd) {
            console.warn(`[Sync] Guide entries left out: ${skippedProgrammes} programmes without a channel or a start time that can be read, ${noEnd} without an end, ${skippedChannels} channels without an id`);
        }

        console.log(`[Sync] EPG Parsed: ${allChannels.length} channels, ${totalProgrammes} programmes`);
        const ends = [...lastEnds.values()];
        console.log(epgCoverageLine(guideReach.reachOf(ends))); // 0153: the Sport list looks 72 h ahead
        logMemory();

        // A feed with no programmes at all is a broken feed, not a guide
        // that has genuinely become empty. Keep what we have.
        if (totalProgrammes === 0 && skippedProgrammes + noEnd > 0) throw new Error('None of the programmes in the guide has a channel and times that can be read; the last guide is kept');
        if (totalProgrammes === 0) {
            console.warn('[Sync] EPG feed contained no programmes; keeping the existing guide');
            await purgeEpgRows(sourceId, '=', newGen);
            return false;
        }

        // #630: a file that stops part-way leaves out the channels after that point.
        if (!acceptSmaller && guideEntries.cutOff(sourceId, url, closed, ends, () => guideReach.endsOf(sourceId, activeGen))) {
            throw heldError(`Held: the guide stops part-way, after ${totalProgrammes.toLocaleString('en-AU')} programmes; the last good guide is kept`);
        }

        // #42: a guide much smaller, or with much less to come (guideReach.mts), than the one on screen is held.
        if (!acceptSmaller) {
            const prev = db.prepare('SELECT COUNT(*) AS n FROM epg_programs WHERE source_id = ? AND gen = ?').get(sourceId, activeGen) as { n: number };
            const shrunk = prev.n >= SHRINK.minGuide && totalProgrammes < prev.n * SHRINK.guide;
            const less = shrunk || !prev.n ? null : guideReach.muchLess(guideReach.endsOf(sourceId, activeGen), ends, Date.now());
            if (shrunk || less) {
                await purgeEpgRows(sourceId, '=', newGen);
                const hours = (ms: number) => Math.max(0, Math.round(ms / 3600e3));
                throw heldError(shrunk
                    ? `Held: the guide had ${totalProgrammes.toLocaleString('en-AU')} programmes against `
                      + `${prev.n.toLocaleString('en-AU')} last time; the last good guide is kept`
                    : `Held: the guide reached ${hours(less!.to)} h ahead against ${hours(less!.from)} h on average; the last good guide is kept`);
            }
        }

        // The swap: one small write, so readers see the old guide or
        // the new one and never a mixture or an empty table.
        retired = guideGoesLive(sourceId, newGen);
        guideReach.remember(sourceId, newGen, ends);
        guideEntries.rememberClosed(sourceId, url, closed, acceptSmaller);

        epgMapping.reset(); // which guide ids have programmes, before anything below reads the new guide
        // 0159: the Sport tab's event list is keyed on the guide version (among
        // other things), which just moved - rebuild it now in the background
        // rather than leaving the first request after this sync to pay for a
        // synchronous build inline.
        // R5: recording rules act on the guide that just landed: once that list is made from it (until then a pass reads
        // the list before it), and in a pass of their own, never one already under way. A game first listed minutes
        // before it starts has no later chance.
        try {
            lazyRequire('./sportsEvents.mts').afterGuide(async () => { try { await lazyRequire('./recordingRules.mts').evaluate({ fresh: true }); } catch { /* best-effort */ } });
        } catch (e) { /* best-effort */ }
        // #57: the programme search index follows the guide that just landed (built in the background, swapped whole).
        try { programmeSearch.scheduleRebuild(); } catch (e) { /* best-effort */ }
        // R4: a recording's end follows the guide that just landed.
        try { lazyRequire('./recordingEngine.mts').followGuide(); } catch (e) { /* best-effort */ }
        // 0161: an EPG sync landing is also one of the three fixture-refresh triggers
        // (services/sportsFixtures.js) - a newly-synced guide may sport-recognise a league
        // for the first time, and its fixtures should not wait up to 30 minutes for it.
        try { lazyRequire('./sportsFixtures.mts').scheduleRefresh(); } catch (e) { /* best-effort */ }
    } catch (err) {
        // The live guide was never touched; just discard the half-loaded one.
        await purgeEpgRows(sourceId, '=', newGen).catch(e =>
            console.warn('[Sync] Could not discard partial EPG load:', e.message));
        throw err;
    }

    const unused = !allChannels.length ? [] : oldGuideChannels(sourceId, new Set(allChannels.map(ch => String(ch.id))));

    // The previous generation is now unreachable. Delete it in slices so a
    // large guide does not hold the event loop (and every stream) hostage.
    const purged = await purgeEpgRows(sourceId, '<>', newGen);
    if (purged > 0) console.log(`[Sync] Removed ${purged} superseded programmes`);
    await dropRetired(retired);

    // Save EPG Channels
    if (allChannels.length > 0) {
        const channelStmt = db.prepare(`
            INSERT INTO playlist_items (
                id, source_id, item_id, type, name, stream_icon, 
                stream_url, category_id, data
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                stream_icon = excluded.stream_icon,
                data = excluded.data
            WHERE playlist_items.type = 'epg_channel' -- never a live channel whose number the guide uses as an id
        `);

        const insertChannels = db.transaction((chanList: any[]) => {
            for (const ch of chanList) {
                const id = `${sourceId}:${ch.id}`;
                channelStmt.run(
                    id,
                    sourceId,
                    ch.id,
                    'epg_channel',
                    ch.name || ch.id, // the column needs one
                    ch.icon || null,
                    null,
                    null,
                    JSON.stringify(ch)
                );
            }
        });

        insertChannels(allChannels);
        console.log(`[Sync] Saved ${allChannels.length} EPG channels`);
        await dropGuideChannels(unused);
    }

    console.log(`[Sync] Saved ${totalProgrammes} programmes`);
    return true;
}
