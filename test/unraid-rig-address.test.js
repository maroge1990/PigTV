// The test rig's ports answer on one address of the box (PIGTV_RIG_LAN_IP), never on every address.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'unraid-rig.sh');

test('every port the rig publishes names the address', () => {
    const published = fs.readFileSync(script, 'utf8').match(/ -p \S+:\S+/g) || [];
    assert.strictEqual(published.length, 2, 'the fakes and the staging server');
    for (const p of published) assert.match(p, /^ -p \$LAN_IP:\$\w+:(\$port|3000)$/);
});

test('an address that means every address is refused before anything runs', () => {
    const run = (ip) => spawnSync('bash', [script, 'help'], { encoding: 'utf8', env: { ...process.env, PIGTV_RIG_LAN_IP: ip } });
    for (const ip of ['0.0.0.0', '::', 'localhost']) {
        const r = run(ip);
        assert.strictEqual(r.status, 1, ip);
        assert.match(r.stderr, /must be one IPv4 address/);
    }
    assert.strictEqual(run('10.0.0.5').status, 2, 'usage');
});
