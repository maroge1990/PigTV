/**
 * #237: has a provider's playlist or guide changed since the last good sync?
 *
 * A scheduled sync used to re-parse and rewrite the whole guide (495,000 programmes on production) every run, though
 * the feed rarely changes between runs. Here the feed is downloaded once, to a temporary file, and fingerprinted on
 * the way: the host's ETag / Last-Modified when it sends them (asked back with If-None-Match / If-Modified-Since, so
 * an unchanged feed is a 304 and no download at all), and a SHA-256 of the bytes always. The caller parses the file,
 * and only after its write succeeded calls `commit()`, so a failed, held or empty sync never becomes "the last good".
 *
 * The fingerprint is stored in `meta` under `feed:<sourceId>:<kind>`, with a hash of the address (and of READ_AS):
 * change it and the next sync is a full one.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import streamApi from 'stream';
import streamPromises from 'stream/promises';
import * as sqlite from '../db/sqlite.mts';
import { providerFetch } from './providerFetch.mts';

const { Readable } = streamApi;
const { pipeline } = streamPromises;
const { getDb } = sqlite;

const sha = (s: unknown) => crypto.createHash('sha256').update(String(s)).digest('hex');
/** #631: raised when a feed is read another way than before, so one that has not changed is read once more. ('' as before there were any.) */
const READ_AS = { playlist: '2', guide: '' };
const metaKey = (sourceId: number | string, kind: string) => `feed:${sourceId}:${kind}`;

function stored(sourceId: number | string, kind: string) {
    try {
        const row = getDb().prepare<unknown[], { value: string }>('SELECT value FROM meta WHERE key = ?').get(metaKey(sourceId, kind));
        return row ? JSON.parse(row.value) : null;
    } catch { return null; }
}

/** Forget a feed's fingerprint (its rows were removed): the next sync is a full one. */
function forget(sourceId: number | string, kind: string) {
    const keys = kind ? [metaKey(sourceId, kind)] : [metaKey(sourceId, 'playlist'), metaKey(sourceId, 'guide')];
    for (const key of keys) getDb().prepare('DELETE FROM meta WHERE key = ?').run(key);
}

/**
 * I-7 (#273): a fingerprint of a RESULT (the channel rows a sync is about to write) rather than of a download: the
 * Xtream primary and the backups have no single file to hash. `matches` is true when the last good write of this
 * `kind` had the same hash; `remember` is called only after that write succeeded (and `forget` before it starts, so
 * a write that dies part-way is never taken for the last good one).
 */
const fingerprint = (value: unknown) => sha(JSON.stringify(value));
/** One of lists by name, 2,000 items at a time with a pause between them (#635). */
async function fingerprintInSlices(lists: Record<string, unknown[] | null>) {
    const hash = crypto.createHash('sha256');
    for (const [name, list] of Object.entries(lists)) {
        hash.update(`${JSON.stringify([name, list?.length ?? null])}\n`);
        for (let i = 0; list && i < list.length; i += 2000) {
            hash.update(`${JSON.stringify(list.slice(i, i + 2000))}\n`);
            await new Promise(resolve => setImmediate(resolve));
        }
    }
    return hash.digest('hex');
}
function matches(sourceId: number | string, kind: string, hash: string) {
    const last = stored(sourceId, kind);
    return !!last && last.sha256 === hash;
}
function remember(sourceId: number | string, kind: string, hash: string) {
    getDb().prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(metaKey(sourceId, kind), JSON.stringify({ sha256: hash }));
}

const LEFTOVER = 'pigtv-feed-';
/** #636: the folders of downloads a crash cut off, up to a guide each. Hours old: another server on this machine may be downloading. */
function dropLeftovers(now = Date.now()) {
    try {
        for (const name of fs.readdirSync(os.tmpdir())) {
            if (!name.startsWith(LEFTOVER)) continue;
            const dir = path.join(os.tmpdir(), name);
            try { if (now - fs.statSync(dir).mtimeMs > 6 * 3600e3) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* another took it, or it is not ours */ }
        }
    } catch { /* best-effort */ }
}

/**
 * Download `url` (`kind`: 'playlist' | 'guide') for source `sourceId`.
 * `compare`: true for a scheduled or start-up sync, which may skip; false for "Sync now", which never does.
 * `hasRows`: whether the rows this feed wrote are still there (a fingerprint without them must not skip).
 * Resolves to { unchanged: true, how } or { unchanged: false, file, contentType, commit(), discard() }.
 */
async function fetchFeed({ sourceId, kind, url, compare = false, hasRows = true }: { sourceId: number | string; kind: 'playlist' | 'guide'; url: string; compare?: boolean; hasRows?: boolean }) {
    const scopeHash = sha(`${url}\n${READ_AS[kind]}`);
    const last = compare && hasRows ? stored(sourceId, kind) : null;
    const usable = last && last.scope === scopeHash ? last : null;
    const headers: Record<string, string> = {};
    if (usable && usable.etag) headers['If-None-Match'] = usable.etag;
    if (usable && usable.lastModified) headers['If-Modified-Since'] = usable.lastModified;

    const response = await providerFetch(url, kind, headers);
    if (usable && response.status === 304) {
        try { await response.body?.cancel?.(); } catch { /* nothing to drain */ }
        return { unchanged: true, how: 'the host answered "not modified"' };
    }
    if (!response.ok) {
        throw new Error(`Failed to fetch ${kind === 'guide' ? 'EPG' : 'M3U'}: ${response.status} ${response.statusText}`);
    }

    dropLeftovers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), LEFTOVER));
    const file = path.join(dir, kind);
    const discard = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ } };
    const hash = crypto.createHash('sha256');
    try {
        const body = response.body
            ? (typeof (response.body as any).pipe === 'function' ? (response.body as any) : Readable.fromWeb(response.body as any))
            : Readable.from([]);
        body.on('data', (chunk: Buffer) => hash.update(chunk));
        await pipeline(body, fs.createWriteStream(file));
    } catch (e) {
        discard();
        throw e;
    }
    const fingerprint = {
        scope: scopeHash,
        sha256: hash.digest('hex'),
        etag: response.headers.get('etag') || null,
        lastModified: response.headers.get('last-modified') || null
    };
    if (usable && usable.sha256 === fingerprint.sha256) {
        discard();
        return { unchanged: true, how: 'the same bytes as the last good sync' };
    }
    // The caller is about to write this feed: whatever it had is no longer known to be what the rows hold, so a write
    // that fails part-way can never be mistaken for the last good one when its bytes come back (0477 Codex round 2).
    forget(sourceId, kind);
    return {
        unchanged: false,
        file,
        contentType: response.headers.get('content-type') || '',
        discard,
        commit() {
            getDb().prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
                .run(metaKey(sourceId, kind), JSON.stringify(fingerprint));
        }
    };
}

export { fetchFeed, forget, metaKey, fingerprint, fingerprintInSlices, matches, remember };
