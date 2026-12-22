const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');

/** The ingest functions the coordinator reads (C-2), over the stubbed ingests, as ingest.mts defines them. */
function stubIngest(list) {
    const open = () => list.filter(i => !i.closed);
    return {
        idleInPool: () => [],
        pinnedInPool: (pool) => open().filter(i => i.pool === pool && i.subs && i.subs.size > 0
            && [...i.subs].every(s => s.info && s.info.purpose === 'renewal-pin')),
        keyOf: (pool, url) => `${pool}|${url}`, retire() {}, unretire() {}, closeRetired: () => true, closeIfIdle: () => true, recordingStarts: () => [], readByOthers: () => false,
        openId: (key) => open().find(i => i.key === key)?.id ?? null,
        holdsConnection: (key, pool) => open().some(i => i.key === key && i.pool === pool && i.state !== 'connecting')
    };
}

/**
 * A fresh streamCoordinator (its own leases and prompts) over these sessions and ingests, with no database and no
 * network: its types are stripped and its imports and exports turned into the stubs below, then it runs in a vm. A
 * module it names that is not stubbed throws when it is used.
 */
function loadCoordinator(sessions, ingests = []) {
    const file = path.join(__dirname, '../../server/services/streamCoordinator.mts');
    const stubs = {
        './recordingWindow.mts': require('../../server/services/recordingWindow.mts'), // the window's one owner (item 1)
        './transcodeSession.mts': { getAllSessions: () => sessions, peekSession: () => null },
        '../db/sqlite.mts': { isOpen: () => false },
        './ingest.mts': stubIngest(ingests)
    };
    const absent = (name) => new Proxy({}, { get() { throw new Error(`${name} is not stubbed`); } });
    const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'))
        .replace(/^import \* as (\w+) from '([^']+)';$/gm, "const $1 = load('$2');")
        .replace(/^import (\w+) from '([^']+)';$/gm, "const $1 = load('$2');")
        .replace(/^import \{ (\w+) \} from '([^']+)';$/gm, "const $1 = (...args) => load('$2').$1(...args);")
        .replace(/^export (\{[^}]*\});/m, (_, names) => `exported = ${names.replace(/(\w+) as (\w+)/g, '$2: $1')};`);
    const context = { exported: null, load: (name) => stubs[name] || absent(name),
        console: { log() {}, warn() {}, error() {} }, process, Date, Map, Set, Number, String, Math };
    vm.runInNewContext(source, context, { filename: file });
    return context.exported;
}

module.exports = { loadCoordinator };
