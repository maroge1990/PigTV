// #653: a column that could not be added is not taken for one that is there: the start fails and is tried again
// (services/recorderStart.mts), until the database has everything this build uses (recorder-start.test.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { addColumn, ifTables } = require('../server/db/addColumn.mts');

test('only a column that is there, or a table that is not, is passed over', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (a INTEGER)');
    addColumn(db, 'ALTER TABLE t ADD COLUMN b TEXT');
    addColumn(db, 'ALTER TABLE t ADD COLUMN b TEXT');
    assert.throws(() => addColumn(db, 'ALTER TABLE gone ADD COLUMN b TEXT'), /no such table/);
    ifTables(db, 'CREATE TRIGGER x AFTER DELETE ON gone BEGIN DELETE FROM t; END');
    assert.throws(() => ifTables(db, 'CREATE TRIGGER x AFTER'), /incomplete input|syntax error/);
    db.close();
});
