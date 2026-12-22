// A copy of the server in a folder of its own, so that what a test's server writes (data/, transcode-cache/) stays out of
// the repo: server/ finds its data beside itself (server/appRoot.mts).
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');

/**
 * A new temporary folder `pigtv-<name>-XXXXXX` holding server/, package.json and node_modules (a link), and the web app too
 * with `{ web: true }`. Returns its path. Load modules from it, `require(path.join(sandbox, 'server/db.mts'))`, never from the repo.
 */
function serverSandbox(name, { web = false } = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pigtv-${name}-`)));
    for (const part of web ? ['server', 'public'] : ['server']) fs.cpSync(path.join(REPO, part), path.join(dir, part), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'package.json'), path.join(dir, 'package.json'));
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
    return dir;
}

/** Remove it, leaving it first if it is the working folder. The link goes before the rest, so nothing follows it. */
function removeSandbox(dir) {
    if (path.resolve(process.cwd()).startsWith(dir)) process.chdir(os.tmpdir());
    try { fs.unlinkSync(path.join(dir, 'node_modules')); } catch { /* already gone */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left to the OS temp cleaner */ }
}

module.exports = { serverSandbox, removeSandbox };
