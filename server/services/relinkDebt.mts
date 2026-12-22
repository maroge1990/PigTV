// Which failover links still have to be rebuilt after channel rows were written (syncService.mts).
import { getDb } from '../db/sqlite.mts';

/**
 * I-7 (#273): channel rows written whose failover links have not yet been rebuilt. Since a scheduled sync skips an
 * unchanged list, a relink that failed (or a restart before a global sync's deferred relink) would otherwise never be
 * retried. Stored in `meta` as { seq, all, ids: { backupId: seq } }: `all` is owed by a primary's write (relinkAll),
 * `ids` by a backup's (relinkSource). Set before the write and again after it, in a `finally` so a write that throws
 * part-way still owes it (a relink that started in between cannot pay for it); paid only by a relink that ran to the end
 * and started after it was owed. `seq` only ever grows: the row is kept, with nothing owed, once it exists (a reset
 * would let a relink queued earlier pay for a newer debt). Every read/modify/write here is synchronous (better-sqlite3,
 * no await), so two of them never interleave.
 */
export const RELINK_OWED_KEY = 'relink_owed';
interface RelinkOwed { seq: number; all: number; ids: Record<string, number> }
export function readRelinkOwed(): RelinkOwed {
    try {
        const row = getDb().prepare<unknown[], { value: string }>('SELECT value FROM meta WHERE key = ?').get(RELINK_OWED_KEY);
        const v = row ? JSON.parse(row.value) : null;
        return v && typeof v === 'object' ? { seq: Number(v.seq) || 0, all: Number(v.all) || 0, ids: v.ids && typeof v.ids === 'object' ? v.ids : {} } : { seq: 0, all: 0, ids: {} };
    } catch { return { seq: 0, all: 0, ids: {} }; }
}
function writeRelinkOwed(owed: RelinkOwed) {
    // Never deleted: { seq, all: 0, ids: {} } is "nothing owed", and keeps the sequence (see above).
    getDb().prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(RELINK_OWED_KEY, JSON.stringify(owed));
}
/** A relink is owed: of every backup (`backupId` null, a primary's channels moved) or of one backup (its rows moved). */
export function oweRelink(backupId: number | string | null) {
    const owed = readRelinkOwed();
    owed.seq++;
    if (backupId == null) owed.all = owed.seq; else owed.ids[String(backupId)] = owed.seq;
    writeRelinkOwed(owed);
}
export const relinkIsOwed = () => { const o = readRelinkOwed(); return !!o.all || Object.keys(o.ids).length > 0; };
/**
 * A relink that started at `seq` ran to the end: relinkAll (`backupId` null) pays everything, one backup's its own.
 * Why `<= seq` is safe: `seq` is read (relink()) before channelLinks is called, and channelLinks.relink reads every
 * channel row (allVisible, loadBackup) only after that, inside its serial queue. `seq` never goes down, so a debt
 * `<= seq` was recorded before the snapshot: its write began before this relink read anything. If the write had ended
 * by then, the relink saw it; if not, the write's second oweRelink (in a `finally`, so a throw too) records a newer
 * debt that this relink does not pay. A relink queued behind another only starts later, so it pays less, never more.
 */
export function payRelink(backupId: number | string | null, seq: number) {
    const owed = readRelinkOwed();
    if (backupId == null) {
        if (owed.all && owed.all <= seq) owed.all = 0;
        for (const [id, s] of Object.entries(owed.ids)) if ((s as number) <= seq) delete owed.ids[id];
    } else if (owed.ids[String(backupId)] && owed.ids[String(backupId)]! <= seq) {
        delete owed.ids[String(backupId)];
    }
    writeRelinkOwed(owed);
}
