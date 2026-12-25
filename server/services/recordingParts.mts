/**
 * #554: a recording that went on from another provider can hold parts in different formats (H.264 then HEVC, Dolby then
 * AAC, another picture size). Its MP4 has one track of each kind, set up for the first part, so a later part can be in the
 * file, with the right length, and have no picture or no sound; checkPrepared compares whole files and cannot see that.
 * `differ` alone decides that the pieces are kept: what plays here says nothing certain about another player. `unplayed`
 * only finds the words for the recording's note: a few seconds of each part, played from its own pieces and from the MP4.
 */
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { spawn } from './childSpawn.mts';
import * as media from './recordingMedia.mts';
import { epochs, epochSeconds } from './recordingEpochs.mts';
import path from 'node:path';
import * as shareFs from './shareFs.mts';
import { renderMediaPlaylist } from './hlsPlaylist.mts';
import type { ChildProcess } from 'node:child_process';
import type { Codecs, Join } from './recordingMedia.mts';

/** One part: where it starts in the recording, how long it is, its first tracks' codecs (null: none, or not readable) and `format`, all that is compared (`look` and `sound`: its two halves). */
export interface Part { list: string; startSec: number; seconds: number; video: string | null; audio: string | null; channels: number; rate: number; look: string; sound: string; format: string }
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
        parts.push({ list: path.join(e.dir, 'archive.m3u8'), startSec, seconds, video: null, audio: null, channels: 2, rate: 48000, look: '', sound: '', format: '' });
        startSec += seconds;
    }
    if (parts.length < 2) return parts;
    for (const part of parts) {
        const c = await media.nativeTools.codecs(part.list, { signal });
        part.video = c.video ?? null;
        part.audio = c.audio ?? null;
        part.channels = c.audioChannels ?? 2;
        part.rate = c.audioRate ?? 48000;
        part.look = part.video ? `${part.video} ${c.picture ?? ''}`.trim() : '';
        part.sound = !part.audio ? '' : media.isDolby(part.audio) ? `${part.audio} ${c.audioChannels ?? '?'} channels ${c.audioRate ?? '?'} Hz`
            : part.audio; // decoded and encoded again as one format, whatever its channels and rate (buildNativeRemuxArgs)
        part.format = [part.look, part.sound].filter(Boolean).join(', ');
    }
    return parts;
}

/** Do the parts differ in format? True also when one cannot be read: it is then not known that they don't. */
function differ(parts: Part[]): boolean {
    return parts.length > 1 && parts.some(p => !p.format || p.format !== parts[0]!.format);
}

/** Sound encoded to go on from `codec` with the same number of channels, at the same rate. */
function encodeAs(codec: string, channels: number, hz: number): string[] {
    const many = channels > 2;
    const rate = codec === 'aac' ? (many ? '384k' : '192k') : many ? '448k' : '192k';
    return ['-af', 'aresample=async=1', '-c:a', codec, '-ar', String(hz), '-ac', String(channels), '-b:a', rate];
}

/**
 * The sound of parts whose sound differs, in one format: the one most of the recording has. Parts that have it are copied as they
 * are, the others are encoded to it, each into a file with sound alone in `<work folder>/sound`, on the recording's own clock.
 * -> their playlist and its format, for the remux to take the sound from (also when only the first part has none: the remux looks for
 * the sound there; and when a part has sound alone); null when the parts' sound is alike, is in a format
 * that is not encoded here, or could not be made (the MP4 is then made as before, and `unplayed` finds what it lacks).
 */
async function oneSound(workDir: string, parts: Part[], signal: Signal = null): Promise<{ file: string; codecs: Codecs } | null> {
    const heard = parts.filter(p => p.audio);
    // A part without a picture has its sound where the others have their picture (a file's first track): read as one list, it would be lost.
    const mislaid = soundAlone(parts);
    if (!heard.length || (parts[0]!.audio && !mislaid && new Set(heard.map(p => p.sound)).size < 2)) return null;
    const secondsOf = (sound: string): number => heard.filter(p => p.sound === sound).reduce((t, p) => t + p.seconds, 0);
    const main = heard.reduce((best, p) => (secondsOf(p.sound) > secondsOf(best.sound) ? p : best));
    const codec = main.audio!;
    if (!['aac', 'ac3', 'eac3'].includes(codec)) return null;
    const channels = Math.min(main.channels, 6); // the most ffmpeg encodes: with more, no part is copied
    const hz = codec === 'aac' ? 48000 : main.rate;
    const dir = path.join(workDir, 'sound');
    try {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir);
        const segments: { name: string; duration: number; discontinuity: boolean }[] = [];
        for (const [i, part] of heard.entries()) {
            const name = `s${i}.ts`, out = path.join(dir, name);
            const made = await media.nativeTools.ffmpeg(['-y', '-nostdin', '-copyts', '-i', part.list, '-map', '0:a:0',
                ...(part.sound === main.sound && channels === main.channels ? ['-c', 'copy'] : encodeAs(codec, channels, hz)),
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

/** Does a part have sound alone, while others have a picture? */
const soundAlone = (parts: Part[]): boolean => parts.some(p => !p.video && p.audio) && parts.some(p => p.video);

/** The parts' pictures, for an MP4 with a description for each (recordingMedia.makeMp4); null when one description does for all.
 * Also when a part has sound alone: ffmpeg, making one track of all, writes that sound into the picture's. */
function pictures(parts: Part[]): Join['pictures'] | null {
    const seen = parts.filter(p => p.video);
    return new Set(seen.map(p => p.look)).size > 1 || soundAlone(parts) ? seen.map(p => ({ list: p.list, codec: p.video! })) : null;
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
/** #558: what the first `seconds` of these pieces of a capture (MPEG-TS, one after the other) lack: its picture (none, or black) or its sound (none, or silence); null when nothing, undefined when that took too long to say (or `signal` cut it short).
 * `seen` false: a channel without a picture (radio), whose sound alone is looked at. */
export async function lacks(pieces: string[], seconds: number, waitMs: number, { seen = true, signal = null }: { seen?: boolean; signal?: Signal } = {}): Promise<string | null | undefined> {
    const file = `concat:${pieces.join('|')}`;
    const [picture, sound] = await Promise.all([seen ? play(file, 'picture', 0, seconds, signal, waitMs) : null, play(file, 'sound', 0, seconds, signal, waitMs)]);
    if ((seen && !picture) || !sound) return undefined;
    if (picture && (!picture.amount || picture.level < LIT)) return 'no picture';
    return !sound.amount || sound.level < AUDIBLE ? 'no sound' : null;
}

/** Where in a part to listen and look: near its start, its middle and near its end; once for a short one. */
function placesIn(seconds: number): number[] {
    const last = Math.max(0, seconds - SAMPLE_SEC);
    return seconds <= SAMPLE_SEC * 3 ? [last / 2] : [seconds * 0.1, last / 2, Math.min(last, seconds * 0.9 - SAMPLE_SEC / 2)];
}

/** The picture or sound of `mp4` around `from`, alone in a file ffmpeg can play (mp4Join.cut), and where that begins; null when it could not be made, or in time. */
function cutOut(mp4: string, kind: Kind, out: string, from: number, seconds: number, signal: Signal, waitMs: number): Promise<number | null | 'out of time'> {
    return new Promise((resolve) => {
        const options = { killSignal: 'SIGKILL' as const, ...(signal ? { signal } : {}) };
        // As in `play`: a read the share never answers can leave it past killing, and the answer does not wait for it.
        const timer = setTimeout(() => { proc.kill('SIGKILL'); resolve('out of time'); }, waitMs);
        const proc = execFile(process.execPath, [media.JOIN_CHILD, JSON.stringify({ cut: mp4, out, from, seconds, kind: kind === 'picture' ? 'vide' : 'soun' })], options, (err, stdout) => {
            clearTimeout(timer);
            resolve(err ? null : JSON.parse(String(stdout)) as number | null);
        });
    });
}

type Answer = 'plays' | 'lost' | 'unsure' | 'out of time';
/** Does the MP4 play this part's picture or sound? 'unsure' when its own pieces gave nothing to compare with. */
async function plays(part: Part, kind: Kind, mp4: string, signal: Signal, until: number, apart: boolean): Promise<Answer> {
    const seconds = Math.min(SAMPLE_SEC, part.seconds);
    let compared = false;
    for (const at of placesIn(part.seconds)) {
        const waitMs = Math.min(limits.sampleMs, until - Date.now());
        if (waitMs <= 0) return 'out of time';
        // A part whose picture is in another codec than the track's first: ffmpeg skips it in the whole file, so it is played cut out.
        const file = path.join(path.dirname(part.list), 'cut.mp4'), from = part.startSec + at;
        const begins = apart ? await cutOut(mp4, kind, file, from, seconds, signal, waitMs) : null;
        if (begins === 'out of time') return begins;
        const [own, made] = await Promise.all([play(part.list, kind, at, seconds, signal, waitMs),
            begins === null ? play(mp4, kind, from, seconds, signal, waitMs) : play(file, kind, Math.max(0, from - begins), seconds, signal, waitMs)]);
        if (apart) fs.rmSync(file, { force: true });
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

/**
 * What the MP4 of parts that differ in format was not seen to play, in words; null when all of it was. Stops at the first
 * sample that takes too long. `alike`: its sound was put in one format (oneSound).
 */
async function unplayed(parts: Part[], mp4: string, signal: Signal = null, { alike = false }: { alike?: boolean } = {}): Promise<string | null> {
    const found: string[] = [];
    const first = parts.find(p => p.video)?.video;
    const until = Date.now() + limits.allMs;
    // ffmpeg plays AC-3 and E-AC-3, or other channels, from one track; a player that goes by the track's description may not.
    // The description is that of the first sound there is, which need not be the first part's.
    const described = parts.find(p => p.audio);
    const other = (part: Part): boolean => !alike && media.isDolby(described?.audio ?? null) && media.isDolby(part.audio) && part.sound !== described!.sound;
    const span = (part: Part): string => `from ${clock(part.startSec)} to ${clock(part.startSec + part.seconds)}`;
    for (const [i, part] of parts.entries()) {
        const lost: Kind[] = [], unsure: Kind[] = [];
        for (const kind of ['picture', 'sound'] as const) {
            const answer = await plays(part, kind, mp4, signal, until, part.video !== first);
            // What the formats alone say is said of the parts not checked too.
            if (answer === 'out of time') return [...found, ...parts.slice(i).filter(other).map(p => `perhaps no sound ${span(p)}`), `not checked from ${clock(part.startSec)} on`].join('; ');
            if (answer === 'lost') lost.push(kind);
            else if (answer === 'unsure' || (kind === 'sound' && other(part))) unsure.push(kind);
        }
        if (lost.length) found.push(`no ${lost.join(' or ')} ${span(part)}`);
        if (unsure.length) found.push(`perhaps no ${unsure.join(' or ')} ${span(part)}`);
    }
    return found.length ? found.join('; ') : null;
}

/** Where the recording itself has no picture: its parts with sound alone, in words. No check is needed for it. */
function unsent(parts: Part[]): string[] {
    return soundAlone(parts) ? parts.filter(p => !p.video).map(p => `no picture was sent from ${clock(p.startSec)} to ${clock(p.startSec + p.seconds)}`) : [];
}

/**
 * When a browser stops showing the picture of the MP4 joined from `parts`, as "0:20:00"; null when it shows all of it. Its player
 * goes by the first description of a track: another size plays, another codec doesn't, and nothing says so (Chromium, 23 Dec 2026).
 */
function browserStops(parts: Part[]): string | null {
    const seen = parts.filter(p => p.video), other = seen.find(p => p.video !== seen[0]!.video);
    return other ? clock(other.startSec) : null;
}

export { partsOf, differ, oneSound, pictures, browserStops, unsent, soundAlone, formatsOf, unplayed, limits };
