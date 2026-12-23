/**
 * Apple's push key (C-AD): the file `AuthKey_<key id>.p8` as Apple names it, in data/push/ (or where PIGTV_PUSH_KEY_FILE
 * says), and the team it belongs to (PIGTV_PUSH_TEAM_ID). Without both there is no key, and app alerts do nothing.
 *
 * The key stays in that file: never in the database (so in no backup of it), a log line or an answer. What it signs, the
 * provider token, lives at most an hour (Apple's rule: made again no more often than every 20 minutes) and only in memory.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import roots from '../appRoot.mts';

export interface PushKey { keyId: string; teamId: string; topic: string; /** changes with the file or the settings */ mark: string; key: crypto.KeyObject }
export type KeyState = 'ready' | 'none' | 'no-team' | 'unreadable';

const NAME = /^AuthKey_([A-Z0-9]{10})\.p8$/, TEAM = /^[A-Z0-9]{10}$/;
/** The app's bundle id. Another build of the app has its own. */
const TOPIC = 'au.markrogers.PigTV';
const TOKEN_MS = 50 * 60e3, TOKEN_MIN_MS = 20 * 60e3;

let held: PushKey | null = null;
let said: string | null = null; // the last problem logged: once, not every minute
let token: { mark: string; at: number; value: string } | null = null;

function find(): string | null {
    const file = String(process.env.PIGTV_PUSH_KEY_FILE || '').trim();
    if (file) return file;
    let names: string[] = [];
    try { names = fs.readdirSync(roots.PUSH_KEY_DIR).filter(n => NAME.test(n)); } catch { /* no folder: no key */ }
    // two while one replaces the other: the newer file
    const at = (n: string): number => { try { return fs.statSync(path.join(roots.PUSH_KEY_DIR, n)).mtimeMs; } catch { return 0; } };
    names.sort((a, b) => at(b) - at(a) || (a < b ? -1 : 1));
    return names[0] ? path.join(roots.PUSH_KEY_DIR, names[0]) : null;
}

/** Never the file's name or what is in it: only what to do. */
function problem(state: KeyState, text: string): { key: null; state: KeyState } {
    held = null;
    if (said !== text) { said = text; console.warn(`[Alerts] ${text}`); }
    return { key: null, state };
}

/** The key as it is on disk now (read again only when the file or a setting has changed), or why there is none. */
function read(): { key: PushKey; state: 'ready' } | { key: null; state: KeyState } {
    const file = find();
    if (!file) { held = null; said = null; return { key: null, state: 'none' }; }
    const teamId = String(process.env.PIGTV_PUSH_TEAM_ID || '').trim(), topic = String(process.env.PIGTV_PUSH_TOPIC || '').trim() || TOPIC;
    if (!TEAM.test(teamId)) return problem('no-team', 'A push key is installed, but PIGTV_PUSH_TEAM_ID is not the 10-character team id: app alerts are off.');
    const keyId = NAME.exec(path.basename(file))?.[1];
    if (!keyId) return problem('unreadable', 'The push key does not have the name Apple gave it (AuthKey_ and its 10-character id, .p8): app alerts are off.');
    try {
        const st = fs.statSync(file), mark = [file, st.mtimeMs, st.size, teamId, topic].join('|');
        if (held?.mark === mark) return { key: held, state: 'ready' };
        // only this server's user may read it, however it was copied in
        if (process.platform !== 'win32' && st.mode & 0o077) {
            try { fs.chmodSync(file, 0o600); } catch { /* looked at again below */ }
            if (fs.statSync(file).mode & 0o077) return problem('unreadable', 'Other users of this machine can read the push key, and PigTV may not change that: set the file’s mode to 600. App alerts are off until then.');
        }
        const key = crypto.createPrivateKey(fs.readFileSync(file));
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('not a P-256 key');
        held = { keyId, teamId, topic, mark, key };
    } catch {
        return problem('unreadable', 'The push key could not be read: app alerts are off.');
    }
    said = null;
    console.log('[Alerts] A push key is installed');
    return { key: held, state: 'ready' };
}

/** What each request to Apple carries. `renew`: Apple called the last one too old. */
function providerToken(key: PushKey, now = Date.now(), renew = false): string {
    const age = token && token.mark === key.mark ? now - token.at : Infinity;
    if (age >= 0 && age < (renew ? TOKEN_MIN_MS : TOKEN_MS)) return token!.value;
    const value = jwt.sign({ iss: key.teamId, iat: Math.floor(now / 1000) }, key.key, { algorithm: 'ES256', keyid: key.keyId });
    token = { mark: key.mark, at: now, value };
    return value;
}

function _reset(): void { held = null; said = null; token = null; }

export { read, providerToken, _reset };
