'use strict';
// Shared by gen-fixtures.js and check-fixtures.js. Public fixtures are GENERATED from private captures by an allowlist:
// only known keys survive, and every free-text value is replaced by synthetic text of the same shape.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

// Maps keyed by real names (a sport page's `teams`, keyed by team abbreviation): every key is remapped, never copied.
const MAP_PARENTS = new Set(['teams']);
// Per-user markers that point at one real game or programme ("you recorded this"): always null in a fixture.
const NULL_KEYS = new Set(['rec']);
// Each file gets its own random extra time shift (30-365 days plus up to a day), so times in different files cannot be
// lined up (a recording's start against a game's kickoff) and public results cannot give the shift back for another file.
const randomShiftMs = () => crypto.randomInt(30, 366) * 86400000 + crypto.randomInt(0, 86400) * 1000;

// Keys copied verbatim when the value is a short plain token (enums and flags, public sport names). Nothing else is.
const KEEP_STRING_KEYS = new Set(['status', 'state', 'kind', 'type', 'quality', 'sport', 'league', 'container', 'codec',
    'mode', 'code', 'reason', 'role', 'format', 'resolution', 'phase', 'result', 'source_type', 'ad_detect_status',
    'compress_status', 'native_status', 'tab', 'theme']);
const PLAIN_TOKEN = /^[A-Za-z0-9_.\- ]{1,32}$/;
const BASE_TIME = Date.parse('2026-11-01T00:00:00Z');
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/;

function allowedKeys(goldenDir, extraFile) {
    const keys = new Set();
    const walk = (v) => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.add(k); walk(x); } };
    for (const f of fs.readdirSync(goldenDir)) if (f.endsWith('.json') && f !== 'routes.json') walk(JSON.parse(fs.readFileSync(path.join(goldenDir, f), 'utf8')));
    if (extraFile && fs.existsSync(extraFile)) for (const k of JSON.parse(fs.readFileSync(extraFile, 'utf8'))) keys.add(k);
    for (const k of [...keys]) if (/^(password|secret|token|authorization|cookie|apikey|api_key|username|email)$/i.test(k)) keys.delete(k);
    return keys;
}

function shapeSig(v) {
    if (Array.isArray(v)) return '[' + [...new Set(v.map(shapeSig))].sort().join('|') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => `${k}:${shapeSig(v[k])}`).join(',') + '}';
    return v === null ? 'null' : typeof v;
}

class Sanitizer {
    constructor({ allowed, capturedAt, maxArray = 40, strict = false, extraShiftMs = randomShiftMs() }) {
        this.allowed = allowed; this.strict = strict; this.maxArray = maxArray;
        this.delta = BASE_TIME - capturedAt - extraShiftMs;
        this.ids = new Map(); this.words = new Map(); this.dropped = new Set(); this.nWord = 0; this.prefix = ''; this.pad = true;
        this.base = BASE_TIME - capturedAt;
    }
    id(v) { const k = this.prefix + String(v); if (!this.ids.has(k)) this.ids.set(k, this.ids.size + 1); return this.ids.get(k); }
    synthetic(key, s) {
        const mapKey = this.prefix + key + '\u0000' + s;
        if (this.words.has(mapKey)) return this.words.get(mapKey);
        const n = ++this.nWord;
        let t = `${key.replace(/[^A-Za-z0-9]+/g, ' ').trim() || 'Text'} ${n}`;
        // same shape as the real value: length bucket, a trailing space, one accented letter, one emoji (all synthetic)
        // not for the user's own activity (walkIsolated): there a length narrows down a followed team
        while (this.pad && t.length < Math.min(s.length, 120) - 1) t += ' x';
        if (/[^\x00-\x7f]/.test(s)) t = t.slice(0, -1) + 'é';
        if (/\s$/.test(s)) t += ' ';
        if (/\p{Extended_Pictographic}/u.test(s)) t += '🐷';
        this.words.set(mapKey, t);
        return t;
    }
    str(key, s) {
        if (KEEP_STRING_KEYS.has(key) && PLAIN_TOKEN.test(s)) return s;
        if (s === '') return s;
        if (ISO.test(s)) return new Date(Date.parse(s) + this.delta).toISOString().replace(/\.000Z$/, 'Z');
        if (/^https?:\/\//i.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return `https://example.invalid/${key || 'u'}/${this.id('u' + s)}`;
        if (s.startsWith('/api/')) {
            return s.split('?')[0].split('/').map((seg) => (/^[0-9a-f]{16,}$/i.test(seg) ? this.id(seg).toString(16).padStart(32, '0') : /^\d+$/.test(seg) ? String(this.id(seg)) : /^[A-Za-z0-9_.-]{0,40}$/.test(seg) ? seg : 'seg')).join('/');
        }
        if (/^\d+$/.test(s) && /(^id$|Id$|_id$|^item_id$)/.test(key)) return String(this.id(s));
        if (/^[A-Za-z0-9_-]*$/.test(s) && /(^id$|Id$|_id$)/.test(key)) return `id-${this.id(s)}`;
        if (/^(true|false|null)$/.test(s)) return s;
        return this.synthetic(key, s);
    }
    num(key, n) {
        if (/(^id$|Id$|_id$|^item_id$)/.test(key) && Number.isInteger(n)) return this.id(n);
        if (Number.isInteger(n) && n > 1e12 && n < 1e14) return n + this.delta;
        if (Number.isInteger(n) && n > 1e9 && n < 1e11) return n + Math.round(this.delta / 1000);
        return n;
    }
    // The user's own activity (a list of recordings or rules): each element gets its own id and word namespace and its
    // own random time shift, so the gaps between recordings, and a team or channel recurring across them, are gone.
    walkIsolated(list) {
        this.pad = false;
        return list.map((el, i) => { this.prefix = `${i}:`; this.delta = this.base - randomShiftMs(); return this.walk(el); });
    }
    walk(v, key = '', direct = true) { // direct: v is the value of key itself, not an element of an array under it
        if (Array.isArray(v)) {
            const seen = new Set(), kept = [];
            for (const el of v) { const sig = shapeSig(el); if (kept.length < this.maxArray || !seen.has(sig)) kept.push(el); seen.add(sig); }
            return kept.map((el) => this.walk(el, key, false));
        }
        if (v && typeof v === 'object') {
            const o = {};
            for (const [k, x] of Object.entries(v)) {
                // an id-keyed map (all-digit keys): the key is an id, remapped like any other, never copied
                if (/^\d+$/.test(k)) { o[String(this.id(k))] = this.walk(x, `${key}[]`); continue; }
                if (MAP_PARENTS.has(key) && direct) { o[`K${this.id('key:' + k)}`] = this.walk(x, `${key}[]`); continue; }
                if (NULL_KEYS.has(k) && this.allowed.has(k)) { o[k] = null; continue; }
                if (!this.allowed.has(k)) { this.dropped.add(k); continue; }
                o[k] = this.walk(x, k);
            }
            return o;
        }
        if (typeof v === 'string') return this.str(key, v);
        if (typeof v === 'number') return this.num(key, v);
        return v;
    }
}

// What may never appear in a public fixture, whatever the generator did.
const FORBIDDEN = [
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, 'JWT'],
    [/https?:\/\/(?!example\.invalid\b)[^\s"']+/i, 'URL outside example.invalid'],
    [/\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/, 'LAN IP address'],
    [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'email address'],
    [/"(?:password|pass|secret|token|authorization|username|api_?key)"\s*:/i, 'credential key'],
    [/[?&](?:token|password|username|api_key)=/i, 'credential query parameter'],
    [/\/(?:mnt|home|Users)\/[^\s"']+/, 'filesystem path'],
    [/player_api\.php|get\.php\?|\/live\/[^\s"']+\.(?:ts|m3u8)/i, 'provider path']
];

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

module.exports = { Sanitizer, allowedKeys, FORBIDDEN, sha, KEEP_STRING_KEYS, BASE_TIME };
