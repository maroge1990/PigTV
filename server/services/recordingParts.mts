/**
 * #554: a recording that went on from another provider can hold parts in different formats (H.264 then HEVC, Dolby then
 * AAC). Its MP4 has one track of each kind, set up for the first part, so a later part can be in the file, with the right
 * length, and still have no picture or no sound. checkPrepared compares whole files and cannot see that. Here each part is
 * played for a few seconds from its own pieces and from the MP4, and the two are compared.
 */
import { spawn } from 'node:child_process';
import * as media from './recordingMedia.mts';
import { archiveOf, epochs, epochSeconds } from './recordingEpochs.mts';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

/** One part: where it starts in the recording, how long it is, and its first tracks' codecs (null: none, or not readable). */
export interface Part { list: string; startSec: number; seconds: number; video: string | null; audio: string | null }
type Kind = 'picture' | 'sound';
/** What playing a few seconds gave: `amount` frames, or samples of sound; `level`: how loud (0 to 32767; pictures 0). */
interface Played { amount: number; level: number }
type Signal = AbortSignal | null;

const limits = { sampleMs: 2 * 60 * 1000 };
const SAMPLE_SEC = 4;
const FRAME = 16; // a picture is counted as 16 x 16 grey points
const SOUND_HZ = 8000;
// Quieter than about -60 dB says nothing: a gap in the sound is filled with silence, so silence in the MP4 may be either.
const AUDIBLE = 32;

/** The parts that recorded something, in order. */
async function partsOf(workDir: string, signal: Signal = null): Promise<Part[]> {
    const parts: Part[] = [];
    let startSec = 0;
    for (const e of epochs(workDir)) {
        const seconds = archiveOf(e.dir).segments.length ? epochSeconds(e.dir) ?? 0 : 0;
        if (!(seconds > 0)) continue;
        const list = path.join(e.dir, 'archive.m3u8');
        const { video = null, audio = null } = await media.nativeTools.codecs(list, { signal });
        parts.push({ list, startSec, seconds, video, audio });
        startSec += seconds;
    }
    return parts;
}

/** Do the parts differ in format? True also when one cannot be read: it is then not known that they don't. */
function differ(parts: Part[]): boolean {
    const first = parts[0];
    return parts.length > 1 && parts.some(p => p.video !== first!.video || p.audio !== first!.audio || (!p.video && !p.audio));
}

const formatOf = (p: Part): string => [p.video, p.audio].filter(Boolean).join(' and ') || 'unreadable';
/** "h264 and ac3, then h264 and aac" */
const formatsOf = (parts: Part[]): string => parts.map(formatOf).filter((f, i, all) => f !== all[i - 1]).join(', then ');

/** Play `seconds` of `file` from `from`; null when that could not be done in time. A track that is not there gives nothing. */
function play(file: string, kind: Kind, from: number, seconds: number, signal: Signal): Promise<Played | null> {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const out = kind === 'picture'
            ? ['-map', '0:v:0', '-vf', `scale=${FRAME}:${FRAME}`, '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo']
            : ['-map', '0:a:0', '-ac', '1', '-ar', String(SOUND_HZ), '-f', 's16le'];
        let proc: ChildProcess;
        try {
            proc = spawn(media.tools.ffmpegPath, ['-nostdin', '-v', 'quiet', '-ss', from.toFixed(3), '-t', String(seconds), '-i', file, ...out, 'pipe:1'],
                { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (e) { return resolve(null); }
        const chunks: Buffer[] = [];
        let done = false;
        const finish = (answer: Played | null): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', kill);
            resolve(answer);
        };
        const kill = (): void => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } };
        // A read the share never answers can leave ffmpeg past killing: the answer does not wait for it to exit.
        const timer = setTimeout(() => { kill(); finish(null); }, limits.sampleMs);
        signal?.addEventListener('abort', kill, { once: true });
        proc.stdout!.on('data', d => { chunks.push(d); });
        proc.on('error', () => finish(null));
        proc.on('close', () => {
            if (signal?.aborted) return finish(null);
            const data = Buffer.concat(chunks);
            if (kind === 'picture') return finish({ amount: Math.floor(data.length / (FRAME * FRAME)), level: 0 });
            const samples = Math.floor(data.length / 2);
            let squares = 0;
            for (let i = 0; i < samples; i++) squares += data.readInt16LE(i * 2) ** 2;
            finish({ amount: samples, level: samples ? Math.sqrt(squares / samples) : 0 });
        });
    });
}

/** Where in a part to listen and look: near its start, its middle and near its end; once for a short one. */
function placesIn(seconds: number): number[] {
    const last = Math.max(0, seconds - SAMPLE_SEC);
    return seconds <= SAMPLE_SEC * 3 ? [last / 2] : [seconds * 0.1, last / 2, Math.min(last, seconds * 0.9 - SAMPLE_SEC / 2)];
}

/** Does the MP4 play this part's picture or sound? 'unknown' when its own pieces gave nothing to compare with. */
async function plays(part: Part, kind: Kind, mp4: string, signal: Signal): Promise<boolean | 'unknown'> {
    let compared = false;
    for (const at of placesIn(part.seconds)) {
        const [own, made] = await Promise.all([play(part.list, kind, at, SAMPLE_SEC, signal), play(mp4, kind, part.startSec + at, SAMPLE_SEC, signal)]);
        if (!own || !made) return 'unknown';
        if (!own.amount) continue;
        if (made.amount < own.amount / 2) return false;
        if (kind === 'sound' && own.level < AUDIBLE) continue;
        if (made.level < own.level / 10) return false;
        compared = true;
    }
    // A part without the track has nothing to lose.
    return compared || ((kind === 'picture' ? part.video : part.audio) || !(part.video || part.audio) ? 'unknown' : true);
}

const clock = (sec: number): string => {
    const s = Math.round(sec), two = (n: number): string => String(n).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

/** What the MP4 of parts that differ in format does not play, or cannot be shown to, in words; null when it plays them all. */
async function unplayed(parts: Part[], mp4: string, signal: Signal = null): Promise<string | null> {
    const found: string[] = [];
    for (const part of parts) {
        const where = `from ${clock(part.startSec)} to ${clock(part.startSec + part.seconds)}`;
        const kinds: Kind[] = ['picture', 'sound'];
        const answers: (boolean | 'unknown')[] = [];
        for (const kind of kinds) answers.push(await plays(part, kind, mp4, signal));
        const lost = kinds.filter((_, i) => answers[i] === false), unsure = kinds.filter((_, i) => answers[i] === 'unknown');
        if (lost.length) found.push(`no ${lost.join(' or ')} ${where}`);
        if (unsure.length) found.push(`${unsure.join(' and ')} not checked ${where}`);
    }
    return found.length ? found.join('; ') : null;
}

export { partsOf, differ, formatsOf, unplayed, limits };
