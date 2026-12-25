/**
 * #635: a provider's channel list kept in a table of its own (backup_channels, provider_raw_channels; key: source_id and
 * stream_id), brought to what the provider sent now. Only rows that differ are written, a slice at a time: deleting and writing
 * all 56,000 again in one piece held the server for a second.
 *
 * Between two slices a reader finds some rows as they were and some as they are; each is whole. A write that fails part-way
 * leaves that: its caller still owes the relink and has forgotten the fingerprint, so the next sync goes over all of it.
 */
import { getDb } from '../db/sqlite.mts';

const SLICE = 2000;

type Value = string | number | null;
/** The columns kept, and their values by stream id, in that order. */
export interface Rows { table: 'backup_channels' | 'provider_raw_channels'; columns: string[]; values: Map<string, Value[]> }

/** Resolves how many rows were written and removed. The first slice is written before it first waits. */
export async function bringTo(sourceId: number, { table, columns, values }: Rows): Promise<{ written: number; removed: number }> {
    const db = getDb(), now = Date.now(), done = { written: 0, removed: 0 };
    const page = db.prepare<[number, string, number], Value[]>(`SELECT stream_id, ${columns.join(', ')} FROM ${table} WHERE source_id = ? AND stream_id > ? ORDER BY stream_id LIMIT ?`).raw();
    const write = db.prepare(`INSERT INTO ${table} (source_id, stream_id, ${columns.join(', ')}, updated_at) VALUES (?, ?, ${columns.map(() => '?').join(', ')}, ?)
        ON CONFLICT(source_id, stream_id) DO UPDATE SET ${[...columns, 'updated_at'].map(c => `${c} = excluded.${c}`).join(', ')}`);
    const drop = db.prepare(`DELETE FROM ${table} WHERE source_id = ? AND stream_id = ?`);
    const save = (id: string, row: Value[]) => { write.run(sourceId, id, ...row, now); done.written++; };

    const added = new Set(values.keys());
    for (let after = ''; ;) {
        const stored = page.all(sourceId, after, SLICE);
        db.transaction(() => {
            for (const [key, ...old] of stored) {
                const id = String(key), row = values.get(id);
                added.delete(id);
                if (!row) { drop.run(sourceId, id); done.removed++; } else if (row.some((v, i) => v !== old[i])) save(id, row);
            }
        })();
        if (stored.length < SLICE) break;
        after = String(stored.at(-1)![0]);
        await pause();
    }
    const fresh = [...added];
    for (let i = 0; i < fresh.length; i += SLICE) {
        if (i) await pause();
        db.transaction(() => { for (const id of fresh.slice(i, i + SLICE)) save(id, values.get(id)!); })();
    }
    return done;
}

const pause = () => new Promise(resolve => setImmediate(resolve));

/** A value as a TEXT column holds it. */
export const text = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
