// #655: a request the server cannot read is the sender's to put right (400, 413), with a fixed sentence; a fault here stays a 500.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { errorHandler } = require('../server/services/serverErrors.mts');

let server, base;
const real = console.error;
before(async () => {
    const app = express();
    app.use(express.json({ limit: '1kb' }));
    app.post('/a', (req, res) => res.json({ ok: true }));
    app.get('/a/:id', (req, res) => res.json({ ok: true }));
    app.get('/file', (req, res) => res.sendFile('/no/such/file'));
    app.get('/fault', () => { throw new Error('secret words'); });
    app.use(errorHandler);
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    console.error = () => {};
});
after(() => { console.error = real; server.close(); });
const answer = async (r) => [r.status, (await r.json()).error];
const post = (body) => fetch(`${base}/a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

test('each is answered with its own status and nothing of the request', async () => {
    assert.deepEqual(await answer(await post('{"password": "secret1", ')), [400, 'That request could not be read.']);
    assert.deepEqual(await answer(await post(JSON.stringify({ a: 'x'.repeat(2000) }))), [413, 'That request is too large.']);
    assert.deepEqual(await answer(await fetch(`${base}/a/%E0%A4%A`)), [400, 'That request could not be read.']);
    assert.deepEqual(await answer(await fetch(`${base}/file`)), [500, 'Internal server error'], 'a file that is not there is no fault of the request: players try a 5xx again');
    assert.deepEqual(await answer(await fetch(`${base}/fault`)), [500, 'Internal server error']);
});
