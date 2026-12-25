/**
 * Changes to the tables that were made before, or cannot be made yet, are passed over here; anything else is thrown.
 * #653: every failure used to be taken for "the column is there already", a full disk or a busy database too, and the
 * server then ran without the column until its next restart.
 */
import type { Db } from './types.mts';

const messageOf = (err: unknown): string => String((err as Error | null)?.message);

/** Run one `ALTER TABLE ... ADD COLUMN`; nothing happens when the table has the column. */
export function addColumn(db: Db, sql: string): void {
    try { db.exec(sql); } catch (err) { if (!/duplicate column name/i.test(messageOf(err))) throw err; }
}

/** Run `sql`, unless a table it names is missing (a partial test database). */
export function ifTables(db: Db, sql: string): void {
    try { db.exec(sql); } catch (err) { if (!/no such table/i.test(messageOf(err))) throw err; }
}
