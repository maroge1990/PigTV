import fs from 'node:fs';
import { createRequire } from 'node:module';
import roots from './appRoot.mts';
import * as sqlite from './db/sqlite.mts';
import RETIRED_SETTINGS from './retiredSettings.mts';
import FIXED_SETTINGS, { ENCODERS } from './fixedSettings.mts';
import * as providerFields from './services/providerFields.mts';
import { rereadValues } from './services/logFiles.mts';
import type { Db } from './db/types.mts';
import type { Statement } from 'better-sqlite3';

const lazyRequire = createRequire(import.meta.url);
const { getDb } = sqlite;

/**
 * Sources, settings and users (0135, roadmap S4.3a).
 *
 * These used to live in data/db.json, an in-memory write-through cache of a
 * JSON file: every read handed out a deep copy of the whole database,
 * and every write rewrote the file. They now live in SQLite (content.db, the
 * same database as the library), in three tables created by db/sqlite.js:
 *
 *   app_sources   (id, data)             one row per source, the object as JSON
 *   app_users     (id, username, data)   one row per user, the object as JSON
 *   app_settings  (key, value)           one row per stored setting, JSON value
 *
 * plus `next_id` in the meta table (sources and users share one id counter,
 * as they did in db.json).
 *
 * A fresh install starts with the default settings. A data/db.json from before
 * 0135 is no longer imported: the server refuses to start beside one whose
 * contents were never moved in (D-57, services/dbMinimum.mts).
 *
 * The API is unchanged: db.sources / db.settings / db.users, all async.
 *
 * Settings are on the hot path (streamAuthFromSettings reads them on every
 * media request, i.e. every HLS segment), so settings.get() returns ONE frozen
 * object, rebuilt only after a write: no clone per request. A caller that
 * needs to add to it copies it first ({ ...settings, extra }).
 *
 * A write that fails (disk full, read-only volume) is rolled back by SQLite's
 * transaction, the in-memory settings are left as they were, and the caller
 * gets a plain sentence; the raw error (which can name a file path) stays in
 * the log and on .cause.
 */

const dataDir = roots.DATA_DIR;
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

/** The settings as every reader gets them: the defaults below with the stored values over them. */
export interface Settings {
  lastVolume: number; epgRefreshInterval: string;
  userAgentPreset: string; userAgentCustom: string; hwEncoder: string;
  vaapiCpuScale: boolean; ingestReconnectRenewal: boolean; relayEnabled: boolean; standbyEnabled: boolean;
  sharedIngestEnabled: boolean; vaapiHwDecode: boolean;
  recordingsPath: string; defaultPreBufferMin: number; defaultPostBufferMin: number;
  minFreeSpaceGB: number; segmentedRecordings: boolean;
  maxProviderStreams: number; viewerIdleTimeoutSec: number; recordingPromptLeadMin: number; recordingPromptTimeoutMin: number;
  adDetectionEnabled: boolean; adAutoSkip: boolean;
  notifyWebhookUrl: string; notifyWebhookFormat: string;
}

/** A provider or guide address, as its row's JSON holds it (withDefaults fills in the role). */
export interface Source {
  id: number; type: string; name: string; url: string; username?: string | null; password?: string | null; enabled: boolean;
  role?: string; priority?: number | null; epgUrl?: string | null; idOverlayUrl?: string | null;
  created_at?: string; updated_at?: string;
}

/** A signed-in account's row. */
export interface User {
  id: number; username: string; passwordHash: string | null; role: string; email?: string | null; createdAt?: string; updatedAt?: string;
  /** Raised by a new password: a token issued under another epoch is refused (absent = 0). */
  sessionEpoch?: number;
}
export type PublicUser = Omit<User, 'passwordHash' | 'sessionEpoch'>;
type Id = number | string;
interface DataRow { data: string }

// Default settings
export function getDefaultSettings(): Settings {
  return {
    lastVolume: 80,
    epgRefreshInterval: '24',
    // User-Agent settings
    userAgentPreset: 'chrome',    // chrome | vlc | tivimate | custom
    userAgentCustom: '',          // Custom UA string when preset is 'custom'
    relayEnabled: false,           // R12: in-stream recovery (services/streamRelay.js), experimental
    standbyEnabled: false,         // R12: the hot standby; only effective while relayEnabled is on
    // DVR / Recording settings
    recordingsPath: '/app/recordings', // Where recorded files are written (mount your storage here)
    defaultPreBufferMin: 1,        // Minutes to start recording before the scheduled program start
    defaultPostBufferMin: 5,       // Minutes to keep recording after the scheduled program end
    minFreeSpaceGB: 10,            // Refuse to start (and stop) recordings below this much free space
    // Provider stream coordination
    maxProviderStreams: 1,         // How many simultaneous connections the provider allows
    viewerIdleTimeoutSec: 60,      // Silence after which a stream is treated as abandoned
    recordingPromptLeadMin: 5,     // How far ahead a viewer is warned about a due recording
    // Commercial break detection
    adDetectionEnabled: false,     // Analyse finished recordings for advert breaks
    adAutoSkip: false,             // Skip detected breaks automatically during playback
    // R11 (0215): notifications (services/notify.js); empty = off. Shown to admins only.
    notifyWebhookUrl: '',
    notifyWebhookFormat: 'json',   // 'json' (Home Assistant and most tools) or 'text' (ntfy)
    ...FIXED_SETTINGS
  };
}

// User-Agent presets
export const USER_AGENT_PRESETS: Record<string, string> = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
  vlc: 'VLC/3.0.20 LibVLC/3.0.20',
  tivimate: 'TiviMate/4.7.0',
};

export function getUserAgent(settings: Pick<Settings, 'userAgentPreset' | 'userAgentCustom'>): string {
  if (settings.userAgentPreset === 'custom' && settings.userAgentCustom) {
    return settings.userAgentCustom;
  }
  return USER_AGENT_PRESETS[settings.userAgentPreset] || USER_AGENT_PRESETS.chrome!;
}

// ---------------------------------------------------------------- storage --

let ready = false;

// 0285: settings no code reads any more (retiredSettings.js): never saved again (an older client may still send them).
export { RETIRED_SETTINGS };

// 0494 (Mark, 8 Nov): every recording is segmented (it resumes after a restart or failover, and can be watched from the
// start). Once per database, a stored "off" is dropped so the default (on) applies; the web no longer offers the switch.

function segmentedAlways(db: Db): void {
  if (metaGet(db, 'segmented_always')) return;
  const gone = db.prepare(`DELETE FROM app_settings WHERE key = 'segmentedRecordings'`).run().changes;
  metaSet(db, 'segmented_always', new Date().toISOString());
  if (gone) console.log('[Settings] Segmented recordings are always on now (the stored switch was removed)');
}

/** The SQLite handle, with the first start's setup done. */
function store(): Db {
  const db: Db = getDb();
  if (!ready) {
    firstStart(db);
    segmentedAlways(db);
    ready = true;
  }
  return db;
}

const metaGet = (db: Db, key: string): string | null | undefined => db.prepare<[string], { value: string | null }>('SELECT value FROM meta WHERE key = ?').get(key)?.value;
const metaSet = (db: Db, key: string, value: unknown) => db.prepare(`
  INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
`).run(key, String(value));

/**
 * A new database's first start: the default settings are stored and the id counter starts at 1, once
 * (meta `app_data_migrated`, the name it has had since 0135, when this step also imported db.json).
 */
function firstStart(db: Db): void {
  if (metaGet(db, 'app_data_migrated')) return;
  const insertSetting = db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
  db.transaction(() => {
    for (const [key, value] of Object.entries(getDefaultSettings())) {
      if (value !== undefined) insertSetting.run(key, JSON.stringify(value));
    }
    metaSet(db, 'next_id', 1);
    metaSet(db, 'app_data_migrated', `fresh ${new Date().toISOString()}`);
  })();
}

/** Run `fn` in a transaction; a failure becomes the plain sentence a client may be shown. */
function write<T>(fn: (db: Db) => T): T {
  const db = store();
  try {
    return db.transaction(() => fn(db))();
  } catch (err) {
    if (err && (err as { userFacing?: boolean }).userFacing) throw err;
    console.error('Error writing database:', err);
    throw new Error('The server could not save its data (is the disk full or read-only?)', { cause: err });
  }
}

/** An error meant for the caller as it is (e.g. "Username already exists"), with the status to answer it with. */
const refuse = (status: number, message: string) => Object.assign(new Error(message), { userFacing: true, status });
const adminsIn = (db: Db): number => db.prepare<[], DataRow>('SELECT data FROM app_users').all().filter(row => parseRow<User>(row).role === 'admin').length;

function takeId(db: Db): number {
  const id = parseInt(metaGet(db, 'next_id') || '1', 10) || 1;
  metaSet(db, 'next_id', id + 1);
  return id;
}

function parseRow<T>(row: DataRow): T;
function parseRow<T>(row: DataRow | undefined): T | undefined;
function parseRow<T>(row: DataRow | undefined): T | undefined { return row ? JSON.parse(row.data) : undefined; }
// 0168: a non-EPG source stored with no role reads as a primary (nothing is rewritten).
const withDefaults = providerFields.withDefaults as <T extends Source | null | undefined>(source: T) => T;
const parseSource = <R extends DataRow | undefined>(row: R) => withDefaults(parseRow<Source>(row)) as R extends DataRow ? Source : Source | undefined;

// ---------------------------------------------------------------- sources --

// I-4 (#273): the coordinator's pools, the failover plan and the Status page ask about the providers
// several times per play. They read ONE parsed, deep-frozen list (listParsed), kept per database handle
// (a re-opened handle reads afresh) and dropped before and after every write below, so a failed write
// or a reader in between can never keep a stale list. A read-only worker connection never caches it
// (the main thread writes). getAll/getById still hand out fresh objects a route may change.
let sourceList: Source[] | null = null;
let sourceListDb: Db | null = null;
const dropSourceList = () => { sourceList = null; sourceListDb = null; };

/** A source write: the cached list is dropped before it and again once it has committed (or failed). */
function writeSources<T>(fn: (db: Db) => T): T {
  dropSourceList();
  try {
    return write(fn);
  } finally {
    dropSourceList();
    rereadValues(); // the kept log: nothing of a new or changed provider is written to it
  }
}

export const sources = {
  /**
   * Every source (EPG ones included) in id order, with its role filled in (withDefaults), as one
   * deep-frozen array: the same array until a source is written. Synchronous. A row whose JSON
   * cannot be read is left out, as the coordinator and the failover plan have always done. Copy
   * before changing anything (it is frozen); routes that edit a source use getAll/getById.
   */
  listParsed(): Source[] {
    const db: Db = getDb();
    if (sourceList && sourceListDb === db) return sourceList;
    const list: Source[] = [];
    for (const r of db.prepare<[], DataRow>('SELECT data FROM app_sources ORDER BY id').all()) {
      let s: Source | null;
      try { s = withDefaults(JSON.parse(r.data)); } catch { continue; }
      if (s) list.push(s);
    }
    deepFreeze(list);
    // Not from inside a transaction: rolled back, what it wrote was never there.
    if (!db.readonly && !db.inTransaction) { sourceList = list; sourceListDb = db; }
    return list;
  },

  async getAll() {
    return store().prepare<[], DataRow>('SELECT data FROM app_sources ORDER BY id').all().map((row) => parseSource(row));
  },

  async getById(id: Id): Promise<Source | undefined> {
    return parseSource(store().prepare<[number], DataRow>('SELECT data FROM app_sources WHERE id = ?').get(parseInt(id as string)));
  },

  async create(source: Omit<Source, 'id' | 'enabled'>): Promise<Source> {
    return writeSources((db) => {
      const newSource = {
        ...source,
        id: takeId(db), // always the counter's: the row's key
        enabled: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      db.prepare('INSERT INTO app_sources (id, data) VALUES (?, ?)').run(newSource.id, JSON.stringify(newSource));
      return withDefaults(newSource);
    });
  },

  async update(id: Id, updates: Partial<Source>): Promise<Source | null> {
    const key = parseInt(id as string);
    return writeSources((db) => {
      const current = parseRow<Source>(db.prepare<[number], DataRow>('SELECT data FROM app_sources WHERE id = ?').get(key));
      if (!current) return null;
      const updated = { ...current, ...updates, id: current.id, updated_at: new Date().toISOString() };
      db.prepare('UPDATE app_sources SET data = ? WHERE id = ?').run(JSON.stringify(updated), key);
      return withDefaults(updated);
    });
  },

  /** Synchronous, so it can be part of a larger transaction. */
  delete(id: Id): void {
    writeSources((db) => { db.prepare('DELETE FROM app_sources WHERE id = ?').run(parseInt(id as string)); });
  },

  /** 0182: the role and failover place of every provider, saved together: [{ id, role, priority }]. Synchronous, so it can be part of a larger transaction. */
  setOrder(places: Pick<Source, 'id' | 'role' | 'priority'>[]): void {
    writeSources((db) => {
      const read = db.prepare<[number], DataRow>('SELECT data FROM app_sources WHERE id = ?');
      const save = db.prepare('UPDATE app_sources SET data = ? WHERE id = ?');
      for (const p of places) {
        const current = parseRow<Source>(read.get(p.id));
        if (!current) continue;
        save.run(JSON.stringify({ ...current, role: p.role, priority: p.priority, updated_at: new Date().toISOString() }), p.id);
      }
    });
  },

  async toggleEnabled(id: Id): Promise<Source | undefined> {
    const key = parseInt(id as string);
    return writeSources((db) => {
      const source = parseRow<Source>(db.prepare<[number], DataRow>('SELECT data FROM app_sources WHERE id = ?').get(key));
      if (!source) return source;
      source.enabled = !source.enabled;
      source.updated_at = new Date().toISOString();
      db.prepare('UPDATE app_sources SET data = ? WHERE id = ?').run(JSON.stringify(source), key);
      return withDefaults(source);
    });
  }
};

// --------------------------------------------------------------- settings --

// The merged, frozen settings object settings.get() hands out; null = rebuild.
let settingsCache: Settings | null = null;
// See settings._fixedForTests().
let testFixed: Partial<Settings> = {};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function storedSettings(db: Db): Partial<Settings> {
  const out: Record<string, unknown> = {};
  for (const r of db.prepare<[], { key: string; value: string }>('SELECT key, value FROM app_settings').all()) {
    // #322: a retired or fixed setting an older server stored is never handed out (nothing deletes it at start-up, D-57).
    if (RETIRED_SETTINGS.includes(r.key) || r.key in FIXED_SETTINGS) continue;
    try { out[r.key] = JSON.parse(r.value); } catch { /* a corrupt value falls back to its default */ }
  }
  return out;
}

/** D-92: the encoder chosen on an older server, which had a switch for it. */
function storedEncoder(db: Db): Partial<Settings> {
  const row = db.prepare<[], { value: string }>("SELECT value FROM app_settings WHERE key = 'hwEncoder'").get();
  const chosen = ENCODERS.find(e => JSON.stringify(e) === row?.value);
  return chosen ? { hwEncoder: chosen } : {};
}

export const settings = {
  /** The defaults with the stored values over them, and the fixed ones (fixedSettings.mts) over those: one frozen object, rebuilt only after a write. */
  async get(): Promise<Settings> {
    return settings.getSync();
  },

  /** #358: the same, for a caller that must have the saved settings before it can await (the recording engine's start-up). */
  getSync(): Settings {
    if (!settingsCache) {
      settingsCache = deepFreeze({ ...getDefaultSettings(), ...storedSettings(store()), ...FIXED_SETTINGS, ...storedEncoder(store()), ...testFixed });
    }
    return settingsCache;
  },

  async update(newSettings: Partial<Settings> | null | undefined): Promise<Partial<Settings>> {
    try {
      return write((db) => {
        const upsert = db.prepare(`
          INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `);
        // D-92: the way back from an encoder an older server stored
        if (newSettings?.hwEncoder === 'auto') db.prepare("DELETE FROM app_settings WHERE key = 'hwEncoder'").run();
        for (const [key, value] of Object.entries(newSettings || {})) {
          if (value !== undefined && !RETIRED_SETTINGS.includes(key) && !(key in FIXED_SETTINGS)) upsert.run(key, JSON.stringify(value));
        }
        return storedSettings(db);
      });
    } finally {
      settingsCache = null;
    }
  },

  /** Tests only: another value for a fixed setting, to run the code that is still there for it. Nothing in server/ calls it. */
  _fixedForTests(values: Partial<Settings>): void {
    testFixed = { ...testFixed, ...values };
    settingsCache = null;
  }
};

// ------------------------------------------------------------------ users --

/** Late: loading it reads (and on a first start creates) the token-signing secret. */
const deviceAuth = () => lazyRequire('./services/deviceAuth.mts') as typeof import('./services/deviceAuth.mts');

/** A user as answered: no password hash, no sign-in epoch. */
const withoutHash = ({ passwordHash, sessionEpoch, ...rest }: User): PublicUser => rest;

// I-1 (#273): every authenticated request looks its user up, so that statement is prepared once
// per database handle (a re-opened handle gets its own). Still a live read every time.
let byIdStmt: Statement<[number], DataRow> | null = null;
let byIdDb: Db | null = null;
function userByIdStatement(db: Db): Statement<[number], DataRow> {
  if (byIdDb !== db) {
    byIdStmt = db.prepare<[number], DataRow>('SELECT data FROM app_users WHERE id = ?');
    byIdDb = db;
  }
  return byIdStmt!;
}

/** Tables of one person's own things, some made only when first used. */
const PERSONAL = ['favorites', 'account_guide_categories', 'account_guide_category_revs', 'recording_positions', 'sports_user_preferences', 'sport_suggestion_no', 'web_sign_ins'];

export const users = {
  async getAll(): Promise<User[]> {
    return store().prepare<[], DataRow>('SELECT data FROM app_users ORDER BY id').all().map((row) => parseRow<User>(row));
  },

  async getById(id: Id): Promise<User | undefined> {
    return parseRow<User>(userByIdStatement(store()).get(parseInt(id as string)));
  },

  async getByUsername(username: unknown): Promise<User | undefined> {
    return parseRow<User>(store().prepare<[string], DataRow>('SELECT data FROM app_users WHERE username = ? ORDER BY id LIMIT 1').get(String(username)));
  },

  /** `first`: the first set-up's account, which is made only while there is none. */
  async create(userData: { username: string; passwordHash?: string | null; role?: string; email?: string | null }, { first = false }: { first?: boolean } = {}): Promise<PublicUser> {
    return write((db) => {
      if (first && db.prepare('SELECT 1 FROM app_users LIMIT 1').get()) throw refuse(400, 'Setup already completed');
      if (db.prepare('SELECT 1 FROM app_users WHERE username = ?').get(String(userData.username))) {
        throw refuse(409, 'Username already exists');
      }
      const newUser = {
        id: takeId(db),
        username: userData.username,
        passwordHash: userData.passwordHash || null,
        role: userData.role || 'viewer',
        email: userData.email || null,
        createdAt: new Date().toISOString()
      };
      db.prepare('INSERT INTO app_users (id, username, data) VALUES (?, ?, ?)')
        .run(newUser.id, String(newUser.username), JSON.stringify(newUser));
      // Return user without password hash
      return withoutHash(newUser);
    });
  },

  /**
   * 1137: a new password signs the user out everywhere, in the same write: `sessionEpoch` (absent = 0) goes up, so every
   * token issued before it is refused (auth.mts), and their paired devices are revoked.
   */
  async update(id: Id, updates: Partial<User>): Promise<PublicUser> {
    const key = parseInt(id as string);
    return write((db) => {
      const current = parseRow<User>(db.prepare<[number], DataRow>('SELECT data FROM app_users WHERE id = ?').get(key));
      if (!current) throw refuse(404, 'User not found');
      // Check if username is being changed and if it already exists
      if (updates.username && updates.username !== current.username &&
          db.prepare('SELECT 1 FROM app_users WHERE username = ?').get(String(updates.username))) {
        throw refuse(409, 'Username already exists');
      }
      if (current.role === 'admin' && updates.role && updates.role !== 'admin' && adminsIn(db) <= 1) {
        throw refuse(400, 'Cannot remove admin role from the last admin user');
      }
      const updated: User = { ...current, ...updates, id: current.id, updatedAt: new Date().toISOString() };
      if (updates.passwordHash) {
        updated.sessionEpoch = (current.sessionEpoch || 0) + 1;
        deviceAuth().revokeUserDevices(key);
      }
      db.prepare('UPDATE app_users SET username = ?, data = ? WHERE id = ?')
        .run(String(updated.username), JSON.stringify(updated), key);
      // Return user without password hash
      return withoutHash(updated);
    });
  },

  async delete(id: Id): Promise<boolean> {
    const key = parseInt(id as string);
    return write((db) => {
      const user = parseRow<User>(db.prepare<[number], DataRow>('SELECT data FROM app_users WHERE id = ?').get(key));
      if (!user) throw refuse(404, 'User not found');
      // Prevent deleting the last admin
      if (user.role === 'admin') {
        if (adminsIn(db) <= 1) throw refuse(400, 'Cannot delete the last admin user');
      }
      db.prepare('DELETE FROM app_users WHERE id = ?').run(key);
      // #300: their paired devices go too (rows and pending last-seen entries), so no token of theirs outlives them.
      deviceAuth().removeUserDevices(key);
      // #655: and what only they had. Not the sports they followed, which recording rules read, nor their recordings and rules.
      for (const table of PERSONAL) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(String(key));
      }
      return true;
    });
  },

  async count(): Promise<number> {
    return store().prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM app_users').get()!.n;
  }
};
