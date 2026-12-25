import crypto from 'node:crypto';
import fs from 'node:fs';
import appRootModule from './appRoot.mts';
const { DATA_DIR, AUTH_SECRET_FILE } = appRootModule;

// Keep one signing key across container rebuilds using the existing data mount.
// Never fall back to a public key: route authorization depends on this key.
function loadSecret(): string {
    const configured = process.env.JWT_SECRET;
    if (configured !== undefined) {
        if (configured.length < 32 || configured === 'pigtv-secret-key-change-in-production') {
            throw new Error('JWT_SECRET must be a private random value of at least 32 characters; omit it to use a persisted installation key.');
        }
        return configured;
    }

    const directory = DATA_DIR;
    const filename = AUTH_SECRET_FILE;
    fs.mkdirSync(directory, { recursive: true });
    if (!fs.existsSync(filename)) {
        // Whole or not at all (#655): a full disk left an empty file here, which every later start then refused.
        const part = `${filename}.${process.pid}.part`;
        try {
            fs.writeFileSync(part, crypto.randomBytes(48).toString('hex'), { mode: 0o600, flush: true });
            // a link never goes over one that another start has just made; some shares have none, and there it is renamed
            try { fs.linkSync(part, filename); } catch { if (!fs.existsSync(filename)) fs.renameSync(part, filename); }
        } finally {
            fs.rmSync(part, { force: true });
        }
    }
    const secret = fs.readFileSync(filename, 'utf8').trim();
    if (!/^[a-f0-9]{96}$/.test(secret)) {
        throw new Error('The persisted data/auth-secret is invalid. Restore it from backup; refusing to replace the installation key.');
    }
    return secret;
}

const secret = loadSecret();
export default secret;
