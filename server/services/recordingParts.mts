/**
 * #554: a recording that went on from another provider can hold parts in different formats (H.264 then HEVC, Dolby then
 * AAC). Its MP4 has one track of each kind, set up for the first part, so a later part can be in the file, with the right
 * length, and still have no picture or no sound. checkPrepared compares whole files and cannot see that. Here each part is
 * played for a few seconds from its own pieces and from the MP4, and the two are compared.
 */
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import * as media from './recordingMedia.mts';
import { archiveOf, epochs, epochSeconds } from './recordingEpochs.mts';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Codecs } from './recordingMedia.mts';
import * as shareFs from './shareFs.mts';
import { renderMediaPlaylist } from './hlsPlaylist.mts';

/** One part: where it starts in the recording, how long it is, and its first tracks' codecs (null: none, or not readable). */
export interface Part { list: string; startSec: number; seconds: number; video: string | null; audio: string | null; channels: number }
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
        const { video = null, audio = null, audioChannels = 2 } = await media.nativeTools.codecs(list, { signal });
        parts.push({ list, startSec, seconds, video, audio, channels: audioChannels });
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

/** Sound encoded to go on from `codec` with the same number of channels. */
function encodeAs(codec: string, channels: number): string[] {
    const many = channels > 2;
    const rate = codec === 'aac' ? (many ? '384k' : '192k') : many ? '448k' : '192k';
    return ['-af', 'aresample=async=1', '-c:a', codec, '-ar', '48000', '-ac', String(channels), '-b:a', rate];
}

/**
 * The sound of parts whose sound differs, in one format: the one most of the recording has. Parts that have it are copied as they
 * are, the others are encoded to it, each into a file with sound alone in `<work folder>/sound`, on the recording's own clock.
 * -> their playlist and its format, for the remux to take the sound from (also when only the first part has none: the remux looks for
 * the sound there); null when the parts' sound is alike, is in a format
 * that is not encoded here, or could not be made (the MP4 is then made as before, and `unplayed` finds what it lacks).
 */
async function oneSound(workDir: string, parts: Part[], signal: Signal = null): Promise<{ file: string; codecs: Codecs } | null> {
    const heard = parts.filter(p => p.audio);
    if (!heard.length || (parts[0]!.audio && new Set(heard.map(p => p.audio)).size < 2)) return null;
    const secondsOf = (codec: string | null): number => heard.filter(p => p.audio === codec).reduce((t, p) => t + p.seconds, 0);
    const main = heard.reduce((best, p) => (secondsOf(p.audio) > secondsOf(best.audio) ? p : best));
    const codec = main.audio!;
    if (!['aac', 'ac3', 'eac3'].includes(codec)) return null;
    const channels = codec === 'aac' ? main.channels : main.channels > 2 ? 6 : main.channels;
    const dir = path.join(workDir, 'sound');
    try {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir);
        const segments: { name: string; duration: number; discontinuity: boolean }[] = [];
        for (const [i, part] of heard.entries()) {
            const name = `s${i}.ts`, out = path.join(dir, name);
            const made = await media.nativeTools.ffmpeg(['-y', '-nostdin', '-copyts', '-i', part.list, '-map', '0:a:0',
                ...(part.audio === codec ? ['-c', 'copy'] : encodeAs(codec, channels)),
                '-muxdelay', '0', '-muxpreload', '0', '-mpegts_copyts', '1', '-f', 'mpegts', out], { watchFile: out, signal, sizeOf: shareFs.local.sizeOf });
            if (signal?.aborted) return null;
            if (made.code !== 0) throw new Error(made.tail.slice(-1)[0] || `ffmpeg exited with code ${made.code}`);
            segments.push({ name, duration: part.seconds, discontinuity: i > 0 });
        }
        const file = path.join(dir, 'sound.m3u8');
        fs.writeFileSync(file, renderMediaPlaylist({ segments, mediaSequence: 0, version: 3, playlistType: 'VOD', endList: true }).text);
        return { file, codecs: { audio: codec, audioChannels: channels } };
    } catch (err) {
        console.warn(`[Recordings] ${path.basename(workDir)}: the sound of its parts could not be put in one format (${(err as Error).message})`);
        return null;
    }
}

export { partsOf, oneSound, differ, formatsOf, unplayed, limits };
