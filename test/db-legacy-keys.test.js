const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// The JSON-file collections db.json once held are gone from the store module. (The import of a
// db.json itself went with D-57.) A copy of the server with its own data/ folder (same approach as
// access.test.js; a junction so it works on Windows without admin).
const sandbox = serverSandbox('dblegacy');
fs.mkdirSync(path.join(sandbox, 'data'), { recursive: true });

const db = require(path.join(sandbox, 'server', 'db.mts'));

after(() => {
    removeSandbox(sandbox);
});

test('the JSON-file hidden items and favourites collections are gone from the module', () => {
    assert.equal(db.hiddenItems, undefined);
    assert.equal(db.favorites, undefined);
    assert.equal(typeof db.sources.getAll, 'function', 'sources, settings and users are untouched');
    assert.equal(typeof db.settings.get, 'function');
    assert.equal(typeof db.users.getByUsername, 'function');
});
