/**
 * #554: a recording that went on from another provider can hold parts in different formats (H.264 then HEVC, Dolby then
 * AAC, another picture size). Its MP4 has one track of each kind, set up for the first part, so a later part can be in the
 * file, with the right length, and have no picture or no sound; checkPrepared compares whole files and cannot see that.
 * `differ` alone decides that the pieces are kept: what plays here says nothing certain about another player. `unplayed`
 * only finds the words for the recording's note: a few seconds of each part, played from its own pieces and from the MP4.
 */
import { spawn } from 'node:child_process';
import * as media from './recordingMedia.mts';
import { epochs, epochSeconds } from './recordingEpochs.mts';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

/** One part: where it starts in the recording, how long it is, its first tracks' codecs (null: none, or not readable) and `format`, all that is compared. */
export interface Part { list: string; startSec: number; seconds: number; video: string | null; audio: string | null; format: string }
type Kind = 'picture' | 'sound';
/** What playing a few seconds gave: `amount` frames, or samples of sound; `level`: how loud (0 to 32767), or the brightest point (0 to 255). */
interface Played { amount: number; level: number }
type Signal = AbortSignal | null;

/** The longest one sample may take, and all of them together: the finishing queue waits for them. */
const limits = { sampleMs: 60 * 1000, allMs: 3 * 60 * 1000 };
const SAMPLE_SEC = 4;
const FRAME = 16; // a picture is counted as 16 x 16 grey points
const SOUND_HZ = 8000;
// Quieter than about -60 dB says nothing: a gap in the sound is filled with silence, so silence in the MP4 may be either.
const AUDIBLE = 32;

/** #558: one stream's format as partsOf compares it; '' when it could not be read. */
export function formatOf(c: media.Codecs): string {
    const sound = c.audio && media.isDolby(c.audio) ? `${c.audio} ${c.audioChannels ?? '?'} channels ${c.audioRate ?? '?'} Hz` : c.audio;
    return [c.video && `${c.video} ${c.picture ?? ''}`.trim(), sound].filter(Boolean).join(', ');
}

/** The parts that recorded something, in order. One alone has nothing to differ from: its format is not read. */
async function partsOf(workDir: string, signal: Signal = null): Promise<Part[]> {
    const parts: Part[] = [];
    let startSec = 0;
    for (const e of epochs(workDir)) {
        const seconds = epochSeconds(e.dir);
        if (!seconds) continue;
        parts.push({ list: path.join(e.dir, 'archive.m3u8'), startSec, seconds, video: null, audio: null, format: '' });
        startSec += seconds;
    }
    if (parts.length < 2) return parts;
    for (const part of parts) {
        const c = await media.nativeTools.codecs(part.list, { signal });
        part.video = c.video ?? null;
        part.audio = c.audio ?? null;
        const sound = !part.audio ? '' : media.isDolby(part.audio) ? `${part.audio} ${c.audioChannels ?? '?'} channels ${c.audioRate ?? '?'} Hz`
            : part.audio; // decoded and encoded again as one format, whatever its channels and rate (buildNativeRemuxArgs)
        part.format = [part.video && `${part.video} ${c.picture ?? ''}`.trim(), sound].filter(Boolean).join(', ');
    }
    return parts;
}

/** Do the parts differ in format? True also when one cannot be read: it is then not known that they don't. */
function differ(parts: Part[]): boolean {
    return parts.length > 1 && parts.some(p => !p.format || p.format !== parts[0]!.format);
}

/** "h264 640x360 High yuv420p, ac3 6 channels 48000 Hz; then h264 640x360 High yuv420p, aac" */
const formatsOf = (parts: Part[]): string => parts.map(p => p.format || 'unreadable').filter((f, i, all) => f !== all[i - 1]).join('; then ');

/**
 * Play `file` from `from` to `from + seconds`; null when that could not be done in time. A track that is not there gives nothing.
 * Only what is stamped inside that window counts (trim on the file's own clock): where nothing can be played ffmpeg reads on, and
 * the next part's footage would pass for this one's.
 */
function play(file: string, kind: Kind, from: number, seconds: number, signal: Signal, waitMs: number): Promise<Played | null> {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const inside = `trim=start=${from.toFixed(3)}:end=${(from + seconds).toFixed(3)}`;
        const out = kind === 'picture'
            ? ['-map', '0:v:0', '-vf', `${inside},scale=${FRAME}:${FRAME}`, '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo']
            : ['-map', '0:a:0', '-af', `a${inside}`, '-ac', '1', '-ar', String(SOUND_HZ), '-f', 's16le'];
        let proc: ChildProcess;
        try {
            proc = spawn(media.tools.ffmpegPath, ['-nostdin', '-v', 'quiet', '-copyts', '-start_at_zero', '-ss', from.toFixed(3), '-i', file, ...out, 'pipe:1'],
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
        const timer = setTimeout(() => { kill(); finish(null); }, waitMs);
        signal?.addEventListener('abort', kill, { once: true });
        proc.stdout!.on('data', d => { chunks.push(d); });
        proc.on('error', () => finish(null));
        proc.on('close', () => {
            if (signal?.aborted) return finish(null);
            const data = Buffer.concat(chunks);
            if (kind === 'picture') return finish({ amount: Math.floor(data.length / (FRAME * FRAME)), level: data.reduce((most, b) => Math.max(most, b), 0) });
            const samples = Math.floor(data.length / 2);
            let squares = 0;
            for (let i = 0; i < samples; i++) squares += data.readInt16LE(i * 2) ** 2;
            finish({ amount: samples, level: samples ? Math.sqrt(squares / samples) : 0 });
        });
    });
}

// Brighter than this somewhere: not black.
const LIT = 40;
/** #558: what the first `seconds` of these pieces of a capture (MPEG-TS, one after the other) lack: its picture (none, or black) or its sound (none, or silence); null when nothing, undefined when that took too long to say. */
export async function lacks(pieces: string[], seconds: number, waitMs: number): Promise<string | null | undefined> {
    const file = `concat:${pieces.join('|')}`;
    const [picture, sound] = await Promise.all([play(file, 'picture', 0, seconds, null, waitMs), play(file, 'sound', 0, seconds, null, waitMs)]);
    if (!picture || !sound) return undefined;
    if (!picture.amount || picture.level < LIT) return 'no picture';
    return !sound.amount || sound.level < AUDIBLE ? 'no sound' : null;
}

/** Where in a part to listen and look: near its start, its middle and near its end; once for a short one. */
function placesIn(seconds: number): number[] {
    const last = Math.max(0, seconds - SAMPLE_SEC);
    return seconds <= SAMPLE_SEC * 3 ? [last / 2] : [seconds * 0.1, last / 2, Math.min(last, seconds * 0.9 - SAMPLE_SEC / 2)];
}

type Answer = 'plays' | 'lost' | 'unsure' | 'out of time';
/** Does the MP4 play this part's picture or sound? 'unsure' when its own pieces gave nothing to compare with. */
async function plays(part: Part, kind: Kind, mp4: string, signal: Signal, until: number): Promise<Answer> {
    const seconds = Math.min(SAMPLE_SEC, part.seconds);
    let compared = false;
    for (const at of placesIn(part.seconds)) {
        const waitMs = Math.min(limits.sampleMs, until - Date.now());
        if (waitMs <= 0) return 'out of time';
        const [own, made] = await Promise.all([play(part.list, kind, at, seconds, signal, waitMs), play(mp4, kind, part.startSec + at, seconds, signal, waitMs)]);
        if (!own || !made) return 'out of time';
        if (!own.amount) continue;
        if (made.amount < own.amount / 2) return 'lost';
        if (kind === 'sound' && own.level < AUDIBLE) continue;
        if (kind === 'sound' && made.level < own.level / 10) return 'lost';
        compared = true;
    }
    if (compared) return 'plays';
    // A part without the track has nothing to lose.
    return (part.video || part.audio) && !(kind === 'picture' ? part.video : part.audio) ? 'plays' : 'unsure';
}

const clock = (sec: number): string => {
    const s = Math.round(sec), two = (n: number): string => String(n).padStart(2, '0');
    return `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
};

/** What the MP4 of parts that differ in format was not seen to play, in words; null when all of it was. Stops at the first sample that takes too long. */
async function unplayed(parts: Part[], mp4: string, signal: Signal = null): Promise<string | null> {
    const found: string[] = [];
    const until = Date.now() + limits.allMs;
    for (const part of parts) {
        const where = `from ${clock(part.startSec)} to ${clock(part.startSec + part.seconds)}`;
        const lost: Kind[] = [], unsure: Kind[] = [];
        for (const kind of ['picture', 'sound'] as const) {
            const answer = await plays(part, kind, mp4, signal, until);
            if (answer === 'out of time') return [...found, `not checked from ${clock(part.startSec)} on`].join('; ');
            // ffmpeg plays AC-3 and E-AC-3 from one track; a player that goes by the track's description may not.
            const other = kind === 'sound' && media.isDolby(parts[0]!.audio) && media.isDolby(part.audio) && part.audio !== parts[0]!.audio;
            if (answer === 'lost') lost.push(kind);
            else if (answer === 'unsure' || other) unsure.push(kind);
        }
        if (lost.length) found.push(`no ${lost.join(' or ')} ${where}`);
        if (unsure.length) found.push(`perhaps no ${unsure.join(' or ')} ${where}`);
    }
    return found.length ? found.join('; ') : null;
}

export { partsOf, differ, formatsOf, unplayed, limits };
