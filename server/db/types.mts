/** The types every TypeScript module that reads the database shares. Types only: nothing here runs. */
import type Database from 'better-sqlite3';

/** The open database, as db/sqlite.js getDb() returns it (that module is not TypeScript yet, so it cannot say so). */
export type Db = Database.Database;

/** 0 or 1: SQLite has no boolean. */
export type Flag = 0 | 1;
