/**
 * #374: the strong ETag of a finished recording's file, which an iPad download resumes against with If-Range.
 *
 * A finished recording is never written in place (D-83), so which file it is (device, inode, size, modified and birth
 * times: shareFsWorker.identityOfStat) names its bytes. When a recording's MP4 moves from appdata to the share (the
 * share was down when it was finished, recordingSegments.moveNow) the copy is a different file with the same bytes: once
 * a byte-for-byte check proves it, the copy keeps the original's ETag (table recording_etag_alias), so a download that
 * started before the move resumes after it.
 */
const crypto = require('crypto');
const shareFs = require('./shareFs');
const { getDb } = require('../db/sqlite');

// Its own table (not a column of recordings, which the API lists whole): which file of a recording keeps which ETag.
let ready = false;
function table() {
    const db = getDb();
    if (!ready) {
        db.exec(`CREATE TABLE IF NOT EXISTS recording_etag_alias (
            recording_id INTEGER PRIMARY KEY, file_path TEXT NOT NULL, identity TEXT NOT NULL, etag TEXT NOT NULL)`);
        ready = true;
    }
    return db;
}

/** A strong ETag from a file's identity: another file never shares it. */
const strongEtag = (identity) => `"${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 32)}"`;

/** The ETag of `filePath` (identity `identity`), the recording `rec`'s file: its moved-from ETag when the row says so. */
function etagFor(rec, filePath, identity) {
    if (rec && filePath === rec.file_path) {
        try {
            const alias = table().prepare('SELECT etag FROM recording_etag_alias WHERE recording_id = ? AND file_path = ? AND identity = ?')
                .get(rec.id, filePath, identity);
            if (alias) return alias.etag;
        } catch (e) { /* none: the file's own */ }
    }
    return strongEtag(identity);
}

/** The recording's file moved without a proof of the same bytes: no alias (its file has its own ETag). */
function forget(recId) {
    try { table().prepare('DELETE FROM recording_etag_alias WHERE recording_id = ?').run(recId); } catch (e) { /* none */ }
}

/**
 * After a move: `target` (on the share) keeps `source`'s ETag only when it is byte for byte `source` (a helper process
 * compares them; a share that does not answer, or any doubt, keeps nothing, and the copy has its own ETag). Never throws.
 * `ioFor` gives the calls for a path (recordingSegments.ioFor).
 */
async function keepAcrossMove(rec, source, target, ioFor) {
    try {
        const before = await ioFor(source).identity(source);
        if (!before) return false;
        const etag = etagFor(rec, source, before); // a file moved twice keeps its first ETag
        if (!(await shareFs.sameBytes(target, [source]))) return false;
        const after = await ioFor(target).identity(target);
        if (!after || after.split(':')[2] !== before.split(':')[2]) return false;
        table().prepare(`INSERT INTO recording_etag_alias (recording_id, file_path, identity, etag) VALUES (?, ?, ?, ?)
            ON CONFLICT(recording_id) DO UPDATE SET file_path = excluded.file_path, identity = excluded.identity, etag = excluded.etag`)
            .run(rec.id, target, after, etag);
        return true;
    } catch (err) {
        console.warn(`[Recordings] #${rec.id}: its moved file keeps no download validator (${err.message})`);
        return false;
    }
}

module.exports = { strongEtag, etagFor, keepAcrossMove, forget };
