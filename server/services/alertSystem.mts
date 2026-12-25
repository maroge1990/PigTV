/**
 * App alerts about the server itself (C-AD, release 3), for admins: a provider is down, the disk is nearly full, a
 * subscription ends, the guide or the fixtures are not updating, a list of channels or a guide is held back or fails for a
 * day, a group of channels is gone (#679), a device was added, backups fail.
 *
 * Read once a minute from what each part already keeps, so nothing here is called by them; the Settings webhook
 * (notify.mts) goes on beside it. A problem is an episode (`alert_episodes`): told once it has lasted, told as over to
 * whoever was told of it, and said again each day only while a recording is due. An alert goes through Apple, so it never
 * names a provider: "your main TV provider". A group that is gone has its name in it.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as db from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import type { Source as TvSource } from '../db.mts';
import * as dbBackup from './dbBackup.mts';
import * as providerAccounts from './providerAccounts.mts';
import * as providerRouting from './providerRouting.mts';
import * as folderHealth from './recordingFolderHealth.mts';
import { workRoot } from './recordingEpochs.mts';
import { WARN_AFTER_MS, CRITICAL_AFTER_MS } from './fixtureWatch.mts';
import * as goneGroups from './goneGroups.mts';
import { day, several, tidy } from './alertWords.mts';
import type { Fact, Kind, Listeners } from './alerts.mts';

const lazyRequire = createRequire(import.meta.url);
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DOWN_MS = 10 * MIN;
/** Nearly full: this many times the space recordings must have; over again only at BACK times it, so it does not flicker. */
const LOW = 1.5, BACK = 1.75;
/** Too full to record, or the recordings folder is: over at this many times it. */
const ROOM = 1.25;
/** Mended once it has looked so for this long. The same problem is not told again within GAP_MS, unless its end was: some come
 * and go. As long is one of a provider kept after a restart, which forgets its faults. */
const OVER_MS = 10 * MIN, GAP_MS = 2 * HOUR;
/** A provider nobody has tried since its last fault this long ago: that it is down is old news. */
const UNTRIED_MS = 30 * MIN;
/** The guide is short at 36 hours, as Status and the webhook have it (syncService). */
const GUIDE_MS = 36 * HOUR;
/** Two nights without a copy, and the hours one may wait for plays to end. */
const BACKUP_MS = 2 * DAY + 8 * HOUR;
/** A server that was off has old answers: it must have had this long to ask again. */
const SETTLED_MS = 8 * HOUR, TRIED_MS = 2 * HOUR;
const NEWS_MS = 2 * DAY;
/** How long a look waits for the disk's free space, and how old an answer may be. */
const SPACE_WAIT_MS = 3000, SPACE_OLD_MS = 10 * MIN;

/** A problem there is now. `after`: told once it has lasted this long; `source`: only this provider's recordings are at risk.
 * `once`: not said again each day.
 * `unsure`: nothing says so now, nor that it is mended: one told stays open, one not told waits, and is forgotten once 'long'. */
interface Problem { key: string; kind: string; text: string; after?: number; source?: number; once?: boolean; unsure?: 'lately' | 'long' | undefined }
interface Item { key: string; since: number; text: string; over?: boolean; /** the paired device it is about */ device?: string }
interface Episode { key: string; kind: string; since: number; text: string; good: number | null; over: number }

const providers = (): TvSource[] => db.sources.listParsed().filter(s => s.enabled !== false && s.type !== 'epg');
const which = (s: Pick<TvSource, 'role'> | undefined): string => (s?.role === 'backup' ? 'A backup TV provider' : 'Your main TV provider');

/** What is updated and how that went, by its episode's key. Nothing for what is not read: a backup's guide, one whose address was taken away. */
function updating(): { key: string; status: string }[] {
    const rows = new Map(sqlite.getDb().prepare<[], { source_id: number; type: string; status: string }>('SELECT source_id, type, status FROM sync_status').all().map(r => [`${r.source_id}:${r.type}`, r.status]));
    return db.sources.listParsed().filter(s => s.enabled !== false).flatMap(s => {
        const part = (what: keyof typeof UPDATED, type: string) => ({ key: `updates:${what}:${s.id}`, status: rows.get(`${s.id}:${type}`) });
        const parts = s.type === 'epg' ? [part('guide', 'all')] : s.role === 'backup' ? [part('backup', 'all')] : [part('list', 'all'), part('own-guide', 'epg')];
        return parts.flatMap(({ key, status }) => (status ? [{ key, status }] : []));
    });
}
/** Told apart, so that one that updates again is not taken for another that still fails. */
const UPDATED = { list: 'Your main TV provider’s channel list', 'own-guide': 'Your main TV provider’s guide', backup: 'A backup TV provider’s channel list', guide: 'A separate TV guide' };

/** What each part says is wrong now; null: it cannot tell at the moment, so what was open stays open. By the start of the keys. */
export const probes: Record<string, (now: number) => Problem[] | null> = {
    provider(now): Problem[] {
        const states = new Map(providerRouting.snapshot(now).providers.map(p => [p.id, p]));
        return providers().filter(s => (states.get(Number(s.id))?.state ?? 'up') !== 'up').map(s => {
            // half-open: its rest is over and nobody has played from it since, so nobody knows
            const p = states.get(Number(s.id))!, known = p.state === 'down' || p.recentFailures > 0;
            if (known) lastFault.set(p.id, now);
            return { key: `provider:${s.id}`, kind: 'providerDown', text: `${which(s)} is not working.`, after: DOWN_MS, source: Number(s.id),
                unsure: known ? undefined : now - (lastFault.get(p.id) ?? 0) > UNTRIED_MS ? 'long' : 'lately' };
        });
    },
    disk(): Problem[] | null {
        const min = folderHealth.minFreeGBOf(db.settings.getSync());
        const folder = folderHealth.get(), open = episode('disk:folder') !== undefined;
        // while it cannot be reached nobody knows how full it is
        const full = folder.problem === 'low-space' || (open && (folder.problem !== null || (folder.freeBytes !== null && folder.freeBytes < min * ROOM * 1024 ** 3)));
        const out: Problem[] = full ? [{ key: 'disk:folder', kind: 'diskLow', text: 'The recordings folder is nearly full.' }] : [];
        if (min <= 0) return out;
        if (!space || Date.now() - space.at > SPACE_OLD_MS) return null;
        const { free } = space;
        if (free < min * (episode('disk:stop') ? ROOM : 1)) out.push({ key: 'disk:stop', kind: 'diskLow', text: 'The server’s disk is too full to record. Recordings wait until there is room.' });
        if (free < min * (episode('disk:low') ? BACK : LOW)) out.push({ key: 'disk:low', kind: 'diskLow', text: 'The server’s disk is nearly full. Recordings will have to stop if it fills up.' });
        return out;
    },
    guide(now): Problem[] | null {
        const reach = lazyRequire('./syncService.mts').default.guideAhead() as Map<number, number> | undefined;
        if (!reach) return null;
        return db.sources.listParsed().filter(s => s.enabled !== false && reach.has(Number(s.id)) && reach.get(Number(s.id))! - now < GUIDE_MS)
            .map(s => ({ key: `guide:${s.id}`, kind: 'dataStale', text: 'The TV guide is not updating and runs out soon. Recording rules see less until it does.' }));
    },
    // #679 (Mark, 25 Dec 2026: told after a day). Most of these mend themselves at the next try.
    updates(): Problem[] {
        return updating().filter(u => u.status !== 'success').map(({ key, status }) => ({ key, kind: 'updates', after: DAY, once: true, unsure: status === 'syncing' ? 'lately' as const : undefined, // being tried
            text: `${UPDATED[key.split(':')[1] as keyof typeof UPDATED]} has not updated for a day: ${status === 'held' ? 'new ones are held back' : 'every try has failed'}. See Settings, Providers.` }));
    },
    fixtures(now): Problem[] | null {
        if (uptime.ms() < TRIED_MS) return null;
        const late = sqlite.getDb().prepare<[number], { league: string; read_at: number }>('SELECT league, read_at FROM sport_fixture_reads WHERE read_at < ?').all(now - WARN_AFTER_MS);
        if (!late.length) return [];
        const recorded = lazyRequire('./recordingRules.mts').recordingLeagues() as Set<string>;
        const needed = late.filter(r => recorded.has(r.league));
        if (!needed.length) return [];
        const stale: Problem = { key: 'fixtures', kind: 'dataStale', text: 'Sport fixtures are not updating. A game that moves may not be recorded.' };
        // #591 (Mark, 23 Dec 2026: three days is critical): said in place of the first, which stays open until it is over, and once:
        // one told goes on until every competition is read again, though the one it was about already is
        const told = episode('fixtures:critical');
        if (!needed.some(r => r.read_at < now - CRITICAL_AFTER_MS) && !(told && toldOf(told).length)) return [stale];
        return [{ ...stale, unsure: 'lately' }, { key: 'fixtures:critical', kind: 'dataStale', once: true, text: 'Critical: sport fixtures have not updated for three days. PigTV’s server probably needs a change.' }];
    },
    backup(now): Problem[] | null {
        if (process.env.PIGTV_DB_BACKUPS === '0') return [];
        if (uptime.ms() < SETTLED_MS) return null;
        const newest = newestBackup(now);
        return newest !== null && now - newest < BACKUP_MS ? [] : [{ key: 'backup', kind: 'backupFailed', text: 'No backup has been made for two nights.' }];
    }
};
/** Tests set how long the server has run. */
export const uptime = { ms: (): number => process.uptime() * 1000 };

/** The free space (GB) where recordings are made, as last read: never here, since a disk in trouble can take its time. */
let space: { free: number; at: number } | null = null;
let reading: Promise<void> | null = null;
async function readSpace(): Promise<void> {
    let dir = workRoot();
    const there = (d: string): Promise<boolean> => fs.promises.access(d).then(() => true, () => false);
    while (path.dirname(dir) !== dir && !(await there(dir))) dir = path.dirname(dir); // made with the first recording
    const st = await fs.promises.statfs(dir);
    space = { free: (st.bavail * st.bsize) / 1024 ** 3, at: Date.now() };
}
/** Before a look: read the space again, and wait for it no longer than this. One at a time. */
async function fresh(): Promise<void> {
    const mine = reading ??= readSpace().catch((err: Error) => console.warn('[Alerts] The free space could not be read:', err.message)).finally(() => { if (reading === mine) reading = null; });
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([mine, new Promise<void>(done => { timer = setTimeout(done, SPACE_WAIT_MS); })]);
    clearTimeout(timer);
}

let backupRead: { at: number; newest: number | null } | null = null;
/** When the newest copy was made: read from the folder at most every quarter of an hour. */
function newestBackup(now: number): number | null {
    if (!backupRead || Math.abs(now - backupRead.at) >= 15 * MIN) backupRead = { at: now, newest: dbBackup.newest(sqlite.getDb().name)?.at ?? null };
    return backupRead.newest;
}

/** Said when it is over. None for a part of a problem that goes on. */
const OVER: [start: string, text: string][] = [['provider:', 'The TV provider that was down works again.'], ['disk:low', 'The server’s disk has room again.'], ['disk:folder', 'The recordings folder has room again.'],
    ['guide:', 'The TV guide is updating again.'], ...Object.entries(UPDATED).map(([what, name]): [string, string] => [`updates:${what}:`, `${name} is updating again.`]), ['fixtures', 'Sport fixtures are updating again.'], ['backup', 'Backups are being made again.']];
const overText = (key: string): string | null => OVER.find(([start]) => key.startsWith(start))?.[1] ?? null;

// ---- episodes
const store = () => sqlite.getDb();
const episode = (key: string): Episode | undefined => store().prepare<[string], Episode>('SELECT * FROM alert_episodes WHERE key = ? AND over = 0').get(key);
/** Open problems this run of the server has seen for itself: a provider's faults are forgotten in a restart, which mends nothing. */
const seenHere = new Set<string>();
/** When a provider was last seen to fail, or resting after it. */
const lastFault = new Map<number, number>();

/** Who got an alert about this episode. */
function toldOf(e: Episode): string[] {
    return store().prepare<[string, string, number], { user_id: string }>(`SELECT DISTINCT a.user_id FROM alerts a, json_each(a.items) i WHERE a.kind = ? AND json_extract(i.value, '$.key') = ?
        AND json_extract(i.value, '$.since') = ? AND EXISTS (SELECT 1 FROM alert_sends s WHERE s.alert_id = a.id AND s.state = 'sent')`).all(e.kind, e.key, e.since).map(r => r.user_id);
}
/** Was this same problem, an earlier time, the last that was sent of it, and lately? */
function toldLately(e: Episode, now: number): boolean {
    const last = store().prepare<[string, string, number], { at: number; over: number | null }>(`SELECT a.created_at AS at, json_extract(i.value, '$.over') AS over FROM alerts a, json_each(a.items) i
        WHERE a.kind = ? AND json_extract(i.value, '$.key') = ? AND json_extract(i.value, '$.since') <> ? AND EXISTS (SELECT 1 FROM alert_sends s WHERE s.alert_id = a.id AND s.state = 'sent')
        ORDER BY a.id DESC, i.key DESC LIMIT 1`).get(e.kind, e.key, e.since);
    return Boolean(last && !last.over && last.at > now - GAP_MS);
}
/** Is a recording due within a day (of this provider's)? */
function atRisk(now: number, source: number | undefined): boolean {
    return Boolean(store().prepare(`SELECT 1 FROM scheduled_recordings WHERE status IN ('scheduled', 'waiting') AND program_start < ? AND (? IS NULL OR source_id = ?) LIMIT 1`).get(now + DAY, source ?? null, source ?? null));
}

function episodes(now: number, admins: string[]): Fact<Item>[] {
    const db = store(), out: Fact<Item>[] = [];
    const seen = db.prepare<[string], { at: number }>('SELECT at FROM alert_facts WHERE key = ?');
    const fact = (key: string, e: Episode, item: Item, users: string[], done?: () => void): void => { out.push({ key, kind: e.kind, item, users, expiresAt: now + NEWS_MS, ...(done ? { done } : {}) }); };
    const held = db.prepare<[], Episode>('SELECT * FROM alert_episodes').all();
    for (const [part, probe] of Object.entries(probes)) {
        let problems: Problem[] | null = null;
        try { problems = probe(now); } catch (err) { console.warn(`[Alerts] The ${part} check failed:`, (err as Error).message); }
        if (!problems) continue;
        const own = held.filter(e => e.key.split(':')[0] === part);
        for (const p of problems) {
            let e = own.find(x => x.key === p.key && !x.over);
            if (p.unsure && (!e || (p.unsure === 'long' && !toldOf(e).length))) { if (e) db.prepare('DELETE FROM alert_episodes WHERE key = ?').run(e.key); continue; }
            if (e?.good) db.prepare('UPDATE alert_episodes SET good = NULL WHERE key = ?').run(e.key);
            if (!e) {
                e = { key: p.key, kind: p.kind, since: now, text: p.text, good: null, over: 0 };
                db.prepare('INSERT OR REPLACE INTO alert_episodes (key, kind, since, text, good, over) VALUES (@key, @kind, @since, @text, @good, @over)').run(e);
            }
            seenHere.add(p.key);
            const lasted = now - e.since, days = Math.floor(lasted / DAY), first = `${e.key}:${e.since}`, item = { key: e.key, since: e.since, text: p.text };
            if (lasted < (p.after ?? 0) || p.unsure) continue;
            if (!seen.get(first)) { if (!toldLately(e, now)) fact(first, e, item, admins); }
            else if (p.once) fact(first, e, item, admins); // (told already: keeps it from being forgotten, and so told again)
            else if (days > 0 && !seen.get(`${first}:${days}`) && atRisk(now, p.source)) fact(`${first}:${days}`, e, item, admins);
        }
        for (const e of own.filter(x => !problems.some(p => p.key === x.key))) {
            const key = `${e.key}:${e.since}:over`, text = problems.some(p => e.key.startsWith(`${p.key}:`)) ? null : overText(e.key); // (the rest of it goes on)
            const gone = (part === 'provider' && !providers().some(s => `provider:${s.id}` === e.key)) || (part === 'updates' && !updating().some(u => u.key === e.key));
            const users = e.over || !text || gone ? [] : toldOf(e).filter(u => admins.includes(u));
            // after a restart nobody knows: open a while for its next fault, then forgotten
            const unknown = part === 'provider' && !seenHere.has(e.key), stale = unknown && e.good !== null && now - e.good >= GAP_MS;
            if (!users.length || stale) { seenHere.delete(e.key); db.prepare('DELETE FROM alert_episodes WHERE key = ?').run(e.key); continue; }
            if (e.good === null) { db.prepare('UPDATE alert_episodes SET good = ? WHERE key = ?').run(now, e.key); continue; }
            if (unknown || now - e.good < OVER_MS) continue;
            // over as its alert is written down, not before: a restart in between would lose it
            fact(key, e, { key: e.key, since: e.since, text: text!, over: true }, users, () => {
                seenHere.delete(e.key);
                db.prepare('UPDATE alert_episodes SET over = 1 WHERE key = ?').run(e.key);
            });
        }
    }
    return out;
}

// ---- the kinds
const TITLES: Record<string, string> = { providerDown: 'TV provider', diskLow: 'Disk space', subscriptionEnding: 'Subscription ending', dataStale: 'Guide and fixtures', updates: 'Channels and guide', newDevice: 'New device', backupFailed: 'Backups' };
/** Of groups that are gone, some may be back since. */
const textNow = (i: Item, now: number): string => (i.key.startsWith('groups:') && groupsGone(now).find(g => g.key === i.key)?.text) || i.text;
/** All of one shape: fixed sentences, one or several. */
function kindOf(id: string, still: (i: Item, now: number) => boolean): Kind<Item> {
    return { id, group: 'system', adminOnly: true, mergeMs: 1 /* those of one look */, category: id === 'newDevice' ? 'NEW_DEVICE' : 'SERVER',
        still: (i, _user, now) => still(i, now),
        words: (items, _user, now) => ({ title: TITLES[id]!, body: [...new Set(items.map(i => textNow(i, now)))].join(' '), about: items.length > 1 ? { kind: id, count: items.length } : { kind: id } }) };
}
/** A problem until it is over (one good look is not that: it would count as told); its end unless it is back. */
function lasting(i: Item): boolean {
    const e = episode(i.key);
    return i.over ? !e : e?.since === i.since;
}

/** `at`: when it came within that many days, so that one that does after a failed first look is still news (#565). */
interface Ending { key: string; text: string; at: number }
/** Enabled providers' subscriptions: seven days before the end, and one. */
function endings(now: number): Ending[] {
    const all = providers();
    return providerAccounts.reminders(all, now).filter(r => r.expiresAt > now)
        .map(r => {
            const days = r.daysLeft <= 1 ? 1 : 7;
            return { key: `subscription:${r.id}:${r.expiresAt}:${days}`, text: `${which(all.find(s => s.id === r.id))}’s subscription ends on ${day(r.expiresAt)}.`, at: r.expiresAt - days * DAY };
        });
}
/** #679: the groups each enabled provider's list lost, those of one update together. */
function groupsGone(now: number): { key: string; text: string; at: number }[] {
    return providers().flatMap(s => [...Map.groupBy(goneGroups.lately(store(), Number(s.id), now), g => g.at)].map(([at, groups]) => {
        const channels = groups.reduce((sum, g) => sum + g.channels, 0), many = groups.length > 1;
        return { key: `groups:${s.id}:${at}`, at, text: `${many ? `${groups.length} groups` : 'A group'} you show ${many ? 'are' : 'is'} no longer in your TV provider’s list: `
            + `${several(groups.map(g => `“${tidy(g.name) || 'No name'}”`))}, with ${channels} ${channels === 1 ? 'channel' : 'channels'}${many ? ' in all' : ''}.` };
    }));
}
interface Paired { id: string; name: string | null; created_at: number }
const newDevices = (now: number): Paired[] => store().prepare<[number], Paired>('SELECT id, name, created_at FROM devices WHERE created_at > ? AND revoked_at IS NULL').all(now - NEWS_MS);

const id = 'system', kinds: Kind[] = [
    kindOf('providerDown', lasting), kindOf('diskLow', lasting),
    kindOf('subscriptionEnding', (i, now) => endings(now).some(e => e.key === i.key)),
    kindOf('dataStale', lasting),
    kindOf('updates', (i, now) => (i.key.startsWith('groups:') ? groupsGone(now).some(g => g.key === i.key) : lasting(i))),
    kindOf('newDevice', (i, now) => newDevices(now).some(d => `device:${d.id}` === i.key)),
    kindOf('backupFailed', lasting)
];

/** The devices paired lately. */
function paired(now: number, { admins, users }: Listeners): Fact<Item>[] {
    return newDevices(now).map(d => {
        const key = `device:${d.id}`;
        return { key, kind: 'newDevice', item: { key, since: now, text: `“${tidy(d.name) || 'A device'}” can now use your PigTV server. If that wasn’t you, remove it in Settings.`, device: d.id },
            users: admins.filter(a => users.includes(a)), expiresAt: now + NEWS_MS, at: d.created_at, notTo: d.id };
    });
}

/** Everything there is to tell now, told before or not (alerts.mts knows). */
function facts(now: number, { admins, users }: Listeners): Fact<Item>[] {
    const listening = admins.filter(a => users.includes(a));
    // looked at with nobody to tell too: an admin whose device joins later hears only what is new then
    const out = episodes(now, listening);
    for (const e of endings(now)) out.push({ key: e.key, kind: 'subscriptionEnding', item: { key: e.key, since: now, text: e.text }, users: listening, expiresAt: now + NEWS_MS, at: e.at });
    for (const g of groupsGone(now)) out.push({ key: g.key, kind: 'updates', item: { key: g.key, since: now, text: g.text }, users: listening, expiresAt: now + NEWS_MS, at: g.at });
    return [...out, ...paired(now, { admins, users })];
}

function _reset(): void { seenHere.clear(); lastFault.clear(); backupRead = null; space = null; reading = null; }
export { id, kinds, facts, fresh, paired, _reset };
