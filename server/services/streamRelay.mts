/**
 * In-stream recovery and the hot standby (0189; blueprint.md §3; history in docs/archive/STANDBY-BRIEF-2026-10-02.md). Experimental, off
 * unless the admin Settings switch `relayEnabled` is on (and `standbyEnabled` for the standby,
 * which only counts while recovery is on). R12: a switch applies to plays that START after
 * it is changed; a relay keeps the mode it began with, so turning recovery off never breaks
 * a stream that is already being followed.
 *
 * A relay keeps one HLS stream going across more than one ffmpeg. It is created for a channel
 * play that produced an HLS session, under that session's id - the id the client holds - and
 * has LEGS: one TranscodeSession each (its own ffmpeg, folder and provider connection), every
 * one an ordinary session in the registry, so the connection pools count it.
 *
 *   - Until the first switch the playlist is ffmpeg's own file, served as it always was; the
 *     relay only reads it, to keep its own list of segments.
 *   - When the playing leg is lost (ffmpeg exited, the stall watchdog), the relay frees its
 *     connection, plans the channel's providers again and starts the next one (cold switch) -
 *     or, with a standby ready, joins the standby on at once.
 *   - From then on the relay renders the playlist: leg 0's segments under their own names,
 *     later legs' as L<n>-seg0001.m4s, an EXT-X-DISCONTINUITY at each join.
 *   - If nothing can take over the relay ends, the playlist answers 404 and the client
 *     re-resolves: exactly what happens today without a relay.
 *
 * A standby is a second copy of the channel on another provider with a FREE connection,
 * owned by `standby:<relay id>`. The coordinator treats it as abandoned from the start, so a
 * viewer or a recording takes its connection without a prompt; the relay notices and goes on
 * without one.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { stripUrls } from '../redact.mts'; // #315: logged error texts carry no host or port
import { parseFrameRate } from './streamProbe.mts';
import { parseMediaPlaylist, renderMediaPlaylist } from './hlsPlaylist.mts';
import { startOnFirstFree, admittedSource, SKIP, STOP } from './playbackStart.mts';
import * as sessionsModule from './transcodeSession.mts';
import * as coordinator from './streamCoordinator.mts';
import * as routing from './providerRouting.mts';
import * as strategy from './playbackStrategy.mts';
import * as interruptions from './playbackInterruptions.mts';
import * as playbackEvents from './playbackEvents.mts';
import * as ingest from './ingest.mts';
import type { Settings } from '../db.mts';

import type { ParsedPlaylist, ParsedSegment } from './hlsPlaylist.mts';
import type { Ingest, Subscription } from './ingest.mts';
import type { Candidate, ChannelId, ChannelKey } from './providerRouting.mts';
import type { Lease, Verdict, ViewerRequest } from './streamCoordinator.mts';
import type { Capabilities, VideoRange } from './streamProbe.mts';
import type { ReconnectInfo, SessionOptions, TranscodeSession } from './transcodeSession.mts';

/** The play a relay follows, as the resolve route started it. */
export interface RelayContext {
    sourceId: number | string; channelId: ChannelId; capabilities?: Capabilities; settings: Settings & { ffmpegPath?: string }; ffprobePath: string;
    upscale?: boolean; audioEncode?: boolean; owner: string | null; channelName: string | null; primaryKey: ChannelKey; candidate: Candidate;
}
/** How a leg's session was lost. */
interface Lost { how: string; providerReason: boolean }
/** One ffmpeg that has carried (or may carry) the stream. */
export interface Leg {
    n: number; session: TranscodeSession; candidate: Candidate; dir: string; lastSeq: number; lost: Lost | null; joined: boolean; removed: boolean;
    startedAt: number; tail: ParsedSegment[]; lastSegAt: number; targetDuration?: number; removing?: Promise<void>;
}
interface Entry { leg: number; name: string; duration: number; abs: number; discontinuity: boolean }
/** An owner's plays, and its viewer leases not yet bound, as a renewal begins (#371). */
interface KnownPlays { plays: Set<string>; leases: Set<string> }
interface RenewalOf { ingest: Ingest; known: KnownPlays | null; gone: boolean }
type RelaySettings = Partial<Settings>;

// `settings` is the settings object the resolve already holds (db.settings.get()).
const enabled = (settings: RelaySettings | null | undefined): settings is RelaySettings => !!settings && settings.relayEnabled === true;
const standbyEnabled = (settings: RelaySettings | null | undefined): boolean => enabled(settings) && settings.standbyEnabled === true;

const msFromEnv = (name: string, fallback: number, min: number): number => {
    const n = Number.parseInt(process.env[name]!, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
};

const TICK_MS = 1000;
// FR-22: six live seconds after the LAST reconnect covers the observed six-in-30 s
// flap cadence. Three seconds restarted once per 3.5 s flap in the HTTP regression.
// Keep it below the Apple 30 s buffer, leaving room for the new ffmpeg to start.
const tuning = { reconnectSettleMs: 6000, reconnectWaitMaxMs: 8000, reconnectTotalMaxMs: 20000 };
const RENEWAL_WINDOW_MS = 60000;
const MAX_RENEWALS = 3;
// #586: from the third loss that is not the provider's fault within the window, each of a leg that wrote for less than a
// minute, the providers go round: the same one again and again is what keeps going wrong. (A stall takes most of a minute to
// be seen, so three of them take a few.)
const OWN_LOSS_WINDOW_MS = 5 * 60 * 1000;
const OWN_LOSS_PLAYED_MS = 60 * 1000;
const OWN_LOSSES = 3;
// With a standby ready: how long the playing leg may write nothing before the standby takes
// over. Segments are written at keyframes, so a 10 s GOP is quiet for 10 s when healthy.
const switchAfterMs = (): number => msFromEnv('PIGTV_RELAY_SWITCH_MS', 10000, 3000);
const STANDBY_DELAY_MS = 20000;    // into a play, before a standby is started
const STANDBY_RETRY_MS = 60000;    // between attempts while there is none
const STANDBY_TAIL = 2;            // segments of the standby joined on at a switch
const START_DEADLINE_MS = 20000;   // a leg's probe and first segment
const FLASH_MS = 60000;            // how long "promoted" / "reclaimed" / a failed standby stay the shown state
const ENDED_KEEP_MS = 10 * 60 * 1000; // a relay that failed stays on the Status page this long
const SEGMENT_NAME = /^(seg\d{4,}\.(ts|m4s)|init\.mp4)$/;

/** #324: "36 s" when the session's shared feed ended for repeating the same clip, else null. */
function repeatingClip(session: TranscodeSession | null | undefined): string | null {
    if (!session || !session.feedLost || session.feedLost.reason !== 'repeating') return null;
    const sec = session.feedLost.periodSec;
    return Number.isFinite(sec) ? `${Math.round(sec!)} s` : 'short';
}

const relays = new Map<string, Relay>();          // relay id -> Relay
const failedRelays: { snapshot: ReturnType<Relay['describe']>; at: number }[] = [];           // { snapshot, at }: relays that ended because nothing could take over
const aliases = new Map<string, { legId: string; at: number }>();         // relay id -> { legId, at }: the last playing leg, kept after the relay ends
const ALIAS_TTL_MS = 15 * 60 * 1000;


class Relay {
    declare kind: 'relay';
    declare id: string;
    declare ctx: RelayContext;
    declare segmentType: string | undefined;
    declare videoRange: VideoRange | 'SDR';
    declare fingerprint: Pick<SessionOptions, 'videoCodec' | 'width' | 'height' | 'fps' | 'audioCodec' | 'audioChannels'>;
    declare master: string | null;
    declare legs: Leg[];
    declare entries: Entry[];
    declare nextAbs: number | null;
    declare discontinuitySequence: number;
    declare version: number | null;
    declare targetDuration: number;
    declare switched: boolean;
    declare switching: boolean;
    declare closed: boolean;
    declare standby: Leg | null;
    declare startingStandby: boolean;
    declare unusable: Set<number>;
    declare standbyOn: boolean;
    declare switches: number;
    declare switchedAt: number | null;
    declare renewalTimes: number[];
    declare ownLosses: { at: number; providerId: Candidate['providerId'] }[];
    declare renewalBlocked: boolean;
    declare reclaimedPins: Set<string | undefined>;
    declare failed: boolean;
    declare lastReason: { code: string; detail: string | null; at: number } | null;
    declare flash: { state: string; until: number } | null;
    declare warnedUnknown: Set<string>;
    declare lastProgressAt: number;
    declare standbyAt: number;
    declare active: Leg;
    declare timer: NodeJS.Timeout;

    /**
     * @param {object} front  the session the resolve started (leg 0)
     * @param {object} ctx    { sourceId, channelId, capabilities, settings, ffprobePath, upscale,
     *                          audioEncode, owner, channelName, primaryKey, candidate }
     */
    constructor(front: TranscodeSession, ctx: RelayContext) {
        this.kind = 'relay';
        this.id = front.id;
        this.ctx = ctx;
        this.segmentType = front.options.segmentType;
        this.videoRange = front.options.videoRange || null;
        this.fingerprint = { videoCodec: front.options.videoCodec, width: front.options.width, height: front.options.height,
            fps: front.options.fps, audioCodec: front.options.audioCodec, audioChannels: front.options.audioChannels } as Relay['fingerprint'];
        this.master = this.videoRange ? sessionsModule.buildMasterPlaylist(front.options) : null;
        this.legs = [];
        this.entries = [];             // { leg, name, duration, abs, discontinuity }
        this.nextAbs = null;           // absolute media sequence number of the next entry
        this.discontinuitySequence = 0;
        this.version = null;
        this.targetDuration = 1;
        this.switched = false;         // true once the relay renders the playlist itself
        this.switching = false;
        this.closed = false;
        this.standby = null;
        this.startingStandby = false;
        this.unusable = new Set();     // providers whose feed cannot join this stream
        // R12: decided when the play began and kept for its life (a Settings change is for the next play).
        this.standbyOn = standbyEnabled(ctx.settings);
        this.switches = 0;
        this.switchedAt = null;        // #268: when the last switch landed, for the av-desync log line
        this.renewalTimes = [];
        this.ownLosses = [];           // #586: when legs were lost soon after they began, not by the provider's fault
        this.renewalBlocked = false;
        this.reclaimedPins = new Set();
        this.failed = false;
        this.lastReason = null;        // { code, detail, at }
        this.flash = null;             // { state, until }: a short-lived "promoted" / "reclaimed" / "failed"
        this.warnedUnknown = new Set();
        const now = Date.now();
        this.lastProgressAt = now;
        this.standbyAt = now + STANDBY_DELAY_MS;
        this.active = this.addLeg(front, ctx.candidate);
        this.timer = setInterval(() => {
            this.tick().catch(err => console.warn(`[Relay ${this.id}] tick failed: ${stripUrls(err && err.message)}`));
        }, TICK_MS);
        if (typeof this.timer.unref === 'function') this.timer.unref();
        this.log(`following "${ctx.channelName || 'channel'}" on ${this.providerOf(this.active)}${this.standbyOn ? ' (standby on)' : ''}`);
    }

    describe() {
        return {
            id: this.id,
            channel: this.ctx.channelName || null,
            provider: this.providerOf(this.active),
            state: this.state,
            switches: this.switches,
            standbyMode: this.standbyOn,
            standby: this.standby ? this.providerOf(this.standby) : null,
            standbyReady: this.standbyReady(),
            lastReason: this.lastReason
        };
    }

    /**
     * #268: the relay in brief for the player's "Sound out of step" mark: its id, the playing leg's number, that leg's
     * provider name, the switches so far, seconds since the last one (null: none yet), and the standby's state
     * (off | none | starting | ready). Names and numbers only, never an address.
     */
    brief(now = Date.now()) {
        const standby = !this.standbyOn ? 'off'
            : this.standby ? (this.standbyReady() ? 'ready' : 'starting') : this.startingStandby ? 'starting' : 'none';
        return { id: this.id, leg: this.active.n, provider: this.providerOf(this.active), switches: this.switches,
            sinceLastSwitchSec: this.switchedAt ? Math.max(0, Math.round((now - this.switchedAt) / 1000)) : null, standby };
    }

    log(text: string): void { console.log(`[Relay ${this.id}] ${text}`); }
    providerOf(leg: Leg | null | undefined): string { return (leg && leg.candidate && leg.candidate.providerName) || 'the provider'; }
    get status() { return this.active.session.status; }

    /** R12: the shown state, one word. A switch or a failure outranks the standby's own progress. */
    get state() {
        if (this.failed) return 'failed';
        if (this.switching) return 'switching';
        if (!this.active.joined && !this.switches) return 'starting';
        if (this.flash && Date.now() < this.flash.until) return this.flash.state;
        if (this.standbyOn && this.standby) return this.standbyReady() ? 'standby-ready' : 'standby-starting';
        if (this.standbyOn && this.startingStandby) return 'standby-starting';
        return 'playing';
    }

    /**
     * R12: remember why the relay did something (a short code the Status page shows) and add it
     * to the recent plays. Observation only: it never throws.
     */
    note(code: string, detail: string | null, { state = null, provider = null }: { state?: string | null; provider?: string | null } = {}): void {
        const now = Date.now();
        this.lastReason = { code, detail: detail || null, at: now };
        if (state) this.flash = { state, until: now + FLASH_MS };
        try {
            playbackEvents.record({ type: 'relay', owner: this.ctx.owner, channel: this.ctx.channelName,
                provider: provider || this.providerOf(this.active), reason: detail ? `${code}: ${detail}` : code });
        } catch (e) { /* observation only */ }
    }

    addLeg(session: TranscodeSession, candidate: Candidate | null | undefined): Leg {
        const leg: Leg = { n: this.legs.length, session, candidate: candidate || {} as Candidate, dir: session.dir, lastSeq: -1,
            lost: null, joined: false, removed: false, startedAt: Date.now(), tail: [], lastSegAt: 0 };
        // Its segments stay listed after its ffmpeg has gone: the relay removes the folder.
        session.retainDir = true;
        if (!session.options.standby && !session.options.warm) session.options.relayTimeline = this.renewalEnabled();
        session.once('timeline-restart', ({ feed }: ReconnectInfo & { feed: Subscription }) => {
            if (leg !== this.active || this.closed || this.switching) return;
            // Keep the same ingest alive through retirement AND the next probe/start, including
            // linger=0. This reader costs no connection; drain it to avoid slow-consumer eviction.
            const pin = feed.ingest.subscribe({ purpose: 'renewal-pin', owner: this.ctx.owner });
            pin.resume();
            this.switchOver('reconnected; renewing its timeline', 'reconnected', pin)
                .catch(err => { this.log(`timeline restart failed: ${stripUrls(err.message)}`); this.close('timeline restart failed', true); });
        });
        session.once('lost', (info: Lost) => { leg.lost = info || { how: 'exit', providerReason: false }; });
        // #324 (Codex high): a looping feed is ended only for a provider this relay would switch to (startCold and the
        // standby skip the ones whose feed could not join this stream).
        if (session.feed) session.feed.loopFilter = (candidate) => !this.closed && !this.unusable.has(candidate.providerId);
        // A blank picture is the provider's problem the stall watchdog does not see: say so (it is
        // quarantined by providerRouting.watchSession), without acting on it here.
        session.once('blank', () => { if (leg === this.active) this.note('blank', 'the picture went blank', { provider: this.providerOf(leg) }); });
        this.legs.push(leg);
        return leg;
    }

    touch(): void { this.active.session.touch(); }

    async readPlaylist(leg: Leg): Promise<ParsedPlaylist | null> {
        try {
            return parseMediaPlaylist(await fs.readFile(leg.session.playlistPath, 'utf8'));
        } catch (err) {
            return null;
        }
    }

    /** Take the playing leg's new segments into the relay's list. Returns how many were new. */
    async ingest(): Promise<number> {
        const leg = this.active;
        const parsed = await this.readPlaylist(leg);
        if (!parsed || !parsed.segments.length) return 0;
        if (parsed.version) this.version = Math.max(this.version || 0, parsed.version);
        if (parsed.targetDuration) this.targetDuration = Math.max(this.targetDuration, parsed.targetDuration);
        let added = 0;
        for (const seg of parsed.segments) {
            if (seg.seq <= leg.lastSeq) continue;
            // Leg 0 keeps ffmpeg's own numbering, so the file ffmpeg wrote and the playlist
            // the relay renders later number the same segments the same way.
            if (this.nextAbs === null) this.nextAbs = seg.seq;
            this.entries.push({ leg: leg.n, name: seg.name, duration: seg.duration, abs: this.nextAbs++,
                discontinuity: leg.n > 0 && !leg.joined });
            leg.joined = true;
            leg.lastSeq = seg.seq;
            added++;
        }
        if (added) {
            this.lastProgressAt = Date.now();
            this.trim();
        }
        return added;
    }

    /** Keep ffmpeg's own window; count a join that slides out; delete a leg's folder once unlisted. */
    trim(): void {
        const window = sessionsModule.HLS_LIST_SIZE;
        while (this.entries.length > window) {
            this.entries.shift();
            if (this.entries[0]!.discontinuity) {
                this.discontinuitySequence++;
                this.entries[0]!.discontinuity = false;
            }
        }
        const listed = new Set(this.entries.map(e => e.leg));
        for (const leg of this.legs) {
            if (leg === this.active || leg === this.standby || leg.removed || listed.has(leg.n)) continue;
            this.removeLegFiles(leg);
        }
    }

    removeLegFiles(leg: Leg): void {
        if (leg.removed) return;
        leg.removed = true;
        leg.removing = fs.rm(leg.dir, { recursive: true, force: true }).catch(() => { /* swept at the next start */ });
    }

    /** Settles once every leg folder this relay has begun removing is gone (in the background otherwise). */
    filesRemoved() { return Promise.all(this.legs.map(leg => leg.removing)); }

    nameFor(entry: Entry): string { return entry.leg === 0 ? entry.name : `L${entry.leg}-${entry.name}`; }

    render(): string | null {
        if (!this.entries.length) return null;
        const fmp4 = this.segmentType === 'fmp4';
        return renderMediaPlaylist({
            segments: this.entries.map(e => ({
                name: this.nameFor(e),
                duration: e.duration,
                discontinuity: e.discontinuity,
                map: fmp4 ? (e.leg === 0 ? 'init.mp4' : `L${e.leg}-init.mp4`) : null
            })),
            mediaSequence: this.entries[0]!.abs,
            discontinuitySequence: this.discontinuitySequence,
            version: this.version || (fmp4 ? 7 : 3),
            targetDuration: this.targetDuration
        }).text;
    }

    // ---- what the routes ask for (the same shape as a session) ------------------------

    async getPlaylist(): Promise<string | null> {
        this.touch();
        // Before anything has gone wrong: leg 0's own file, as it always was - less an
        // #EXT-X-ENDLIST. ffmpeg writes one when the provider closes the connection cleanly,
        // and a player that reads it stops for good; for a relay the stream is not over.
        if (!this.switched && !this.switching && !this.active.lost) {
            const text = await this.legs[0]!.session.getPlaylist();
            return text ? text.replace(/^#EXT-X-ENDLIST\r?\n?/m, '') : text;
        }
        // From the moment a leg is lost: the relay's own list, which never ends.
        if (!this.switching) await this.ingest();
        return this.render();
    }

    getMasterPlaylist(): string | null {
        if (!this.master) return null;
        this.touch();
        return this.master;
    }

    async getSegment(name: string): Promise<string | null> {
        this.touch();
        const m = /^L(\d+)-(.+)$/.exec(name);
        const leg = this.legs[m ? Number(m[1]) : 0];
        const file = m ? m[2]! : name;
        if (!leg || leg.removed || !SEGMENT_NAME.test(file)) return null;
        const full = path.join(leg.dir, file);
        try {
            await fs.access(full);
            return full;
        } catch (err) {
            return null;
        }
    }

    // ---- the clock -----------------------------------------------------------------------

    async tick(): Promise<void> {
        if (this.closed || this.switching) return;
        const leg = this.active;
        // Stopped on request (the viewer changed channel, a DELETE, a takeover, the idle
        // sweep): the play is over. A lost leg is checked first: the stall watchdog also
        // stops its session, after saying it was lost.
        if (!leg.lost && leg.session.stopRequested) return this.close('its stream was stopped');

        if (!leg.lost) await this.ingest();
        if (this.closed || this.switching) return;

        await this.tendStandby();
        if (this.closed || this.switching) return;

        // R7 (FR-8): on the shared ingest, a pause in the feed is the ingest's to judge (how far behind
        // real time); it is not the leg's silence while the leg has been handed less than the switch
        // time's worth of media since its last output (0283), and once it has, the switch time counts
        // from then, not from before a pause (0284). Reconnecting or unmeasured, nothing is excused.
        const now = Date.now();
        const excuse = typeof leg.session.feedExcusedUntil === 'function' ? leg.session.feedExcusedUntil(now, switchAfterMs()) : null;
        const quietMs = now - Math.max(this.lastProgressAt, excuse || 0);
        if (leg.lost) {
            // #324: the shared ingest ended the feed for repeating the same clip (ffmpeg then exited).
            const repeating = repeatingClip(leg.session);
            if (repeating) return this.switchOver(`kept repeating the same ${repeating} clip`, 'repeating');
            // #332: the shared ingest ended the feed as the provider's placeholder. Before any switch the stream the
            // player holds (its master playlist, this relay's fingerprint) was described from the placeholder, never
            // the channel: nothing can join it, so the relay ends and the player asks again (a fresh probe).
            if (leg.session.feedLost && leg.session.feedLost.reason === 'placeholder') {
                if (!this.switches) {
                    this.note('placeholder', `${this.providerOf(leg)} sent its placeholder, not the channel`, { provider: this.providerOf(leg) });
                    return this.close('its first feed was the provider\'s placeholder; the player asks again', true);
                }
                return this.switchOver('sent its placeholder, not the channel', 'placeholder');
            }
            return leg.lost.how === 'stall' ? this.switchOver('stopped sending', 'stalled')
                : leg.lost.how === 'timestamps' ? this.switchOver('broke its timestamps after a reconnect', 'timestamps')
                    : this.switchOver('ended', 'lost');
        }
        if (this.standbyReady() && leg.joined && quietMs > switchAfterMs()) {
            return this.switchOver(`wrote nothing for ${Math.round(quietMs / 1000)} s`, 'stalled');
        }
    }

    // ---- switching -----------------------------------------------------------------------

    renewalEnabled(): boolean { return this.ctx.settings.ingestReconnectRenewal === true && !this.renewalBlocked; }

    async switchOver(why: string, code = 'lost', pin: Subscription | null = null, renewalStartedAt = Date.now()): Promise<void> {
        if (this.switching || this.closed) { if (pin) pin.leave(); return; }
        this.switching = true;
        const old = this.active;
        const { ctx } = this;
        const lostAt = Date.now();
        let planned = code === 'reconnected';
        if (planned && !this.renewalBlocked) {
            this.renewalTimes = this.renewalTimes.filter(at => lostAt - at < RENEWAL_WINDOW_MS);
            if (this.renewalTimes.length >= MAX_RENEWALS) {
                // Stop the epoch/start loop for this play and use ordinary
                // provider failover instead of restarting the flapping source.
                this.renewalBlocked = true;
                planned = false;
                code = 'renewal-budget';
                why = 'three renewals within a minute; trying normal failover';
            } else this.renewalTimes.push(lostAt);
        }
        // #371: the plays of this owner already running as the renewal begins (one play: a relay and its legs). Only a
        // play not among them is a newer one that supersedes this renewal: another tab of the same login is not.
        const knownPlays = planned ? ownPlays(ctx.owner, this.id) : null;
        let followPin: Subscription | null = null;
        // #586: ours, not the provider's: it is up, so nothing is quarantined for it.
        const wroteUntil = code === 'stalled' ? this.lastProgressAt : lostAt; // before the last, flushed segment is read
        const own = code === 'lost' || code === 'stalled' ? (old.lost ? !old.lost.providerReason : old.session.ownFault?.() === true) : false;
        try {
            this.log(`${this.providerOf(old)} ${why}; switching`);
            this.note(code, `${this.providerOf(old)} ${why}`, { provider: this.providerOf(old) });
            // What it wrote last (a short final segment) belongs to the stream too.
            await this.ingest();
            // Leg 0's loss is recorded by the resolve route, which listens to its session; a
            // later leg's, and a switch the relay decided itself, are recorded here.
            if (!planned && (!old.lost || old.n > 0)) {
                interruptions.noteLost({ owner: ctx.owner, channel: ctx.channelName, provider: this.providerOf(old),
                    how: old.lost ? old.lost.how : 'stall', providerReason: own || code === 'renewal-budget' ? false : (old.lost ? old.lost.providerReason === true : true),
                    playedSec: (lostAt - old.startedAt) / 1000,
                    reason: own || (code === 'lost' && old.lost) ? interruptions.reasonOf(old.lost?.how, old.session) : code });
            }
            // A lost session is quarantined by providerRouting.watchSession; a leg the relay
            // gave up on itself is quarantined here, the same way.
            if (!planned && !old.lost && !own) {
                try {
                    // Mark's N2 decision: exhausting a renewal budget affects
                    // this channel only, never the provider-wide breaker.
                    if (code === 'renewal-budget') routing.quarantine(old.candidate.providerId, old.candidate.channelKey);
                    else routing.noteFailure(old.candidate, ctx.primaryKey);
                } catch (e) { /* observation only */ }
            }
            this.ownLosses = this.ownLosses.filter(l => lostAt - l.at < OWN_LOSS_WINDOW_MS);
            if (own && wroteUntil - old.startedAt < OWN_LOSS_PLAYED_MS) {
                this.ownLosses.push({ at: lostAt, providerId: old.candidate.providerId });
            }
            const goRound = own && this.ownLosses.length >= OWN_LOSSES;
            if (goRound) this.log(`lost ${this.ownLosses.length} times in a short while; the other providers are tried before ${this.providerOf(old)}`);
            let next: Leg | null = null, renewalFailed: string | null = null;
            if (!planned && this.standbyReady()) {
                // The standby is already running: join it on first, then let the old leg go.
                next = this.promoteStandby();
                this.note('promoted', `standby on ${this.providerOf(next)} took over`, { state: 'promoted', provider: this.providerOf(next) });
                this.retire(old).catch(() => { /* logged in retire */ });
            } else {
                // Free the lost leg's connection first: the next start may need that very one.
                // Its folder stays for the segments still listed.
                if (planned) await old.session.stop(); // registered until replacement: still owns its slot
                else await this.retire(old);
                if (planned) await this.ingest(); // include ffmpeg's flushed final pre-reconnect segment
                if (this.closed) return;
                if (planned) {
                    // Never re-plan/promote a backup for an ingest that already recovered. A
                    // reconnect during resolve is absorbed: discard that attempt, settle again.
                    while (!this.closed && !pin!.endReason) {
                        if (!sessionsModule.peekSession(old.session.id)) {
                            await this.close('its stream was replaced');
                            return;
                        }
                        const source = pin!.ingest;
                        if (Date.now() - renewalStartedAt >= tuning.reconnectTotalMaxMs) {
                            renewalFailed = 'timeout';
                            break;
                        }
                        const forced = Date.now() - renewalStartedAt >= tuning.reconnectWaitMaxMs;
                        if (source.state !== 'live' || (!forced && Date.now() - source.reconnectedAt! < tuning.reconnectSettleMs)) {
                            await new Promise(r => setTimeout(r, 100));
                            continue;
                        }
                        const generation = source.reconnectedAt;
                        const renewalOf = { ingest: source, known: knownPlays, gone: false };
                        next = await this.startCold([old.candidate], old.session.id, renewalStartedAt + tuning.reconnectTotalMaxMs, true, { renewalOf });
                        if (this.closed || pin!.endReason) break;
                        // #371: the feed the pin holds is no longer the one the channel's key leads to (or it went): no
                        // other connection is opened for a renewal, which falls back to the ordinary recovery.
                        if (renewalOf.gone && !next) { renewalFailed = 'feed-gone'; break; }
                        // #371 (Codex): a newer play may have arrived while the new leg started (its first playlist). The
                        // same rule as before admission; the new leg is this play's own (playOf), so never counted.
                        if (next && newerPlay(ctx.owner, old.session.id, knownPlays)) {
                            await this.retire(next, true);
                            next = null;
                            await this.close('the viewer is watching something else');
                            return;
                        }
                        if (generation === source.reconnectedAt && source.state === 'live' || next && forced) break;
                        if (next) await this.retire(next, true);
                        next = null;
                    }
                    // #371 (Codex): the pin's feed ended for the provider's reason (its reconnects ran out): a lost feed, so
                    // the ordinary recovery, as with renewal off. A release (a reclaim, a takeover, shutdown) still ends it quietly.
                    if (!renewalFailed && !this.closed && pin!.endReason && pin!.endReason.providerReason === true) {
                        if (next) { await this.retire(next, true); next = null; }
                        renewalFailed = 'feed-lost';
                    }
                    if (!renewalFailed && !next && !this.closed && !pin!.endReason) renewalFailed = 'no-playlist';
                    if (renewalFailed) {
                        // #4 (29 Oct): a renewal is opportunistic and must never make a healthy play worse. The old leg
                        // stopped at the reconnect, so the play recovers as from a stall of it (standby, re-plan, then
                        // the same provider without renewal), and renewal is off for the rest of this play.
                        planned = false;
                        code = 'renewal-failed';
                        this.renewalBlocked = true;
                        const detail = renewalFailed === 'timeout' ? 'its feed did not settle within the renewal deadline'
                            : renewalFailed === 'feed-gone' ? 'the feed it holds is no longer there to join'
                                : renewalFailed === 'feed-lost' ? 'its feed was lost' : 'its new leg produced no playlist';
                        this.log(`renewal on ${this.providerOf(old)} failed (${detail}); recovering as from a stall, renewal off for this play`);
                        this.note('renewal-failed', `${this.providerOf(old)}: ${detail}`, { provider: this.providerOf(old) });
                        interruptions.noteLost({ owner: ctx.owner, channel: ctx.channelName, provider: this.providerOf(old), how: 'stall',
                            providerReason: renewalFailed === 'feed-lost', playedSec: (lostAt - old.startedAt) / 1000, reason: code });
                        // As the renewal budget: this channel only, never the provider-wide breaker.
                        try { routing.quarantine(old.candidate.providerId, old.candidate.channelKey); } catch (e) { /* observation only */ }
                        await this.retire(old);
                        if (this.closed) return;
                    }
                }
                if (!planned) {
                    // 0907: no supersession check here beyond the cold start's own (0903's), whose predicate cannot tell a
                    // newer play from another tab of the same login: docs/architecture/playback.md › known limitation.
                    // The clock did not tick while the renewal waited (up to 20 s): see where the standby stands now.
                    if (renewalFailed && this.standby) await this.tendStandby();
                    if (this.closed) return;
                    if (renewalFailed && this.standbyReady()) {
                        next = this.promoteStandby();
                        this.note('promoted', `standby on ${this.providerOf(next)} took over`, { state: 'promoted', provider: this.providerOf(next) });
                    } else {
                        if (this.standby) await this.dropStandby('not ready when it was needed', 'stalled');
                        // #371 (Codex, 0911): a failed renewal's recovery keeps the renewal's snapshot of the owner's plays, so
                        // another tab of the same login already playing is not read as a newer play (a play started since is).
                        const known = renewalFailed ? knownPlays : null;
                        next = await this.startCold(null, null, null, false, code === 'renewal-failed' ? { exclude: old.candidate, known } : { goRound });
                        // The primary is still delivering: unavailable backups must
                        // not turn a renewal limit (or a failed renewal, #4) into the end of an
                        // otherwise live play. Try it once with renewal disabled, retaining normal
                        // admission/takeover and resolve-deadline checks.
                        // A pin ended by anything else (a viewer replacement, shutdown) still ends the play.
                        // #371: a pin whose feed the provider lost (its reconnects ran out) is a lost feed, not a release: one
                        // fresh try at the same provider, as renewal off would make (a plain start, not bound to that feed).
                        const pinUsable = pin && (!pin.endReason || pin.endReason.providerReason === true
                            || (pin.ingest && this.reclaimedPins.has(pin.ingest.key)));
                        if (!next && (code === 'renewal-budget' || code === 'renewal-failed') && !this.closed && pinUsable) {
                            next = await this.startCold([old.candidate], null, null, false, { known });
                            if (next) this.note('renewal-primary-fallback', `no backup available; continuing on ${this.providerOf(next)} with renewal disabled`);
                        }
                    }
                }
            }
            if (this.closed || (planned && pin!.endReason)) {
                if (next) await this.retire(next, true);
                if (!this.closed) await this.close('shared ingest ended during timeline restart', pin!.endReason!.providerReason === true);
                return;
            }
            // #371 (Codex, 0911): a newer play may have arrived while the recovery's leg started: it is not published.
            if (next && !planned && renewalFailed && newerPlay(ctx.owner, null, knownPlays)) {
                await this.retire(next, true);
                await this.close('the viewer is watching something else');
                return;
            }
            if (!next) {
                this.note('no-candidate', 'no provider could take over', { provider: this.providerOf(old) });
                return this.close('nothing could take over', true);
            }

            if (planned) this.retire(old).catch(() => { /* logged in retire */ });
            // #37 (0468 Codex round 1, high): a pause carries over to the new leg with its original deadline.
            if (old?.session?.pausedUntil > Date.now() && next?.session) next.session.pausedUntil = old.session.pausedUntil;
            this.active = next;
            // Under sustained flapping, a startup epoch may have been closed cleanly at EOF.
            // Publish its valid segment, then follow the live ingest again without a new wait.
            if (planned && next.session.plannedRestart) {
                followPin = pin!.ingest.subscribe({ purpose: 'renewal-pin', owner: ctx.owner });
                followPin.resume();
            }
            this.switches++;
            this.switchedAt = Date.now();
            this.switched = true;
            this.lastProgressAt = Date.now();
            this.standbyAt = Date.now() + STANDBY_DELAY_MS;
            aliases.set(this.id, { legId: next.session.id, at: Date.now() });
            if (!planned) interruptions.noteResolved({ owner: ctx.owner, channel: ctx.channelName, provider: this.providerOf(next) });
            this.log(`now on ${this.providerOf(next)} after ${((Date.now() - lostAt) / 1000).toFixed(1)} s`);
        } finally {
            if (pin) pin.leave();
            this.switching = false;
            if (followPin) {
                const keep = followPin;
                setImmediate(() => {
                    if (this.closed) { keep.leave(); return; }
                    this.switchOver('continuing after a short reconnect epoch', 'reconnected', keep,
                        Date.now() - tuning.reconnectWaitMaxMs).catch(err => { keep.leave(); this.close('renewal failed', false); });
                });
            }
        }
    }

    /** Stop a leg's ffmpeg and take it out of the registry. Its folder is kept unless `files`. */
    async retire(leg: Leg, files = false): Promise<void> {
        try {
            await sessionsModule.removeSession(leg.session.id);
            await leg.session.cleanup(); // when the registry no longer had it (a stall): idempotent
        } catch (err: any) {
            console.warn(`[Relay ${this.id}] could not stop a leg: ${stripUrls(err && err.message)}`);
        }
        if (files) this.removeLegFiles(leg);
    }

    /**
     * Can this session's output join the stream the player already has? Returns '' when it can,
     * else what differs. Beyond the segment type and the video range (what the player was
     * told in the master playlist), a player carrying on after an EXT-X-DISCONTINUITY still
     * needs the same codec, frame size, frame rate and audio layout: a different one stalls
     * or garbles it. The values are the resolve probe's, kept in session.options; one that is
     * unknown on either side counts as the same (logged once per field).
     */
    incompatibility(session: Pick<TranscodeSession, 'options'>): string {
        const o = session.options;
        const f = this.fingerprint;
        const differs: string[] = [];
        if (o.segmentType !== this.segmentType) differs.push(`segments ${o.segmentType}`);
        if ((o.videoRange || null) !== this.videoRange) differs.push(`range ${o.videoRange || 'SDR'}`);
        const known = (field: string, a: unknown, b: unknown): boolean => {
            if (a === null || a === undefined || a === '' || b === null || b === undefined || b === '') {
                if (!this.warnedUnknown.has(field)) {
                    this.warnedUnknown.add(field);
                    this.log(`${field} unknown on one side; treated as compatible`);
                }
                return false;
            }
            return true;
        };
        const norm = (v: unknown): string => String(v).toLowerCase();
        const alias = (v: unknown): string => ({ avc: 'h264', hevc: 'h265' } as Record<string, string>)[norm(v)] || norm(v);
        if (known('video codec', f.videoCodec, o.videoCodec) && alias(f.videoCodec) !== alias(o.videoCodec)) differs.push(`video ${o.videoCodec}`);
        // 0 is "not recorded" (an encode may scale): only a stream-copy states its size.
        const size = (w: number | undefined, h: number | undefined): string | null => (w! > 0 && h! > 0 ? `${w}x${h}` : null);
        const mine = size(f.width, f.height);
        const theirs = size(o.width, o.height);
        if (known('resolution', mine, theirs) && mine !== theirs) differs.push(`size ${theirs}`);
        const rateA = parseFrameRate(f.fps);
        const rateB = parseFrameRate(o.fps);
        if (known('frame rate', rateA, rateB) && Math.abs(rateA! - rateB!) / Math.max(rateA!, rateB!) > 0.01) differs.push(`${rateB} fps`);
        if (known('audio codec', f.audioCodec, o.audioCodec) && norm(f.audioCodec) !== norm(o.audioCodec)) differs.push(`audio ${o.audioCodec}`);
        if (known('audio channels', f.audioChannels, o.audioChannels) && Number(f.audioChannels) !== Number(o.audioChannels)) differs.push(`${o.audioChannels} audio channels`);
        return differs.join(', ');
    }

    joinable(session: Pick<TranscodeSession, 'options'>): boolean {
        return this.incompatibility(session) === '';
    }

    /** Start one candidate as a leg: probe, session, first segment. Null when it cannot be used. */
    async startLeg(candidate: Candidate, { owner, standby = false, lease = null, deadlineAt = null, renewal = false, renewalOf = null, verdict = null }: {
        owner?: string | null; standby?: boolean; lease?: Lease | null | undefined; deadlineAt?: number | null; renewal?: boolean; renewalOf?: RenewalOf | null; verdict?: Verdict | null;
    } = {}): Promise<Leg | null> {
        const { ctx } = this;
        let decision: strategy.Decision;
        // #371: a planned renewal's probe and start read the feed its pin holds, that very one, or nothing.
        const source = ingest.sourceFor(candidate, ctx.settings, { sourceId: ctx.sourceId, channelId: ctx.channelId });
        try {
            decision = await strategy.resolve({
                url: candidate.url,
                capabilities: ctx.capabilities || {},
                settings: ctx.settings,
                ffprobePath: ctx.ffprobePath,
                upscale: ctx.upscale === true,
                audioEncode: ctx.audioEncode === true,
                owner,
                live: true,
                providerId: candidate.providerId,
                // #348: a placeholder file is refused. Not a planned renewal: it reads the feed already playing.
                liveChannel: renewalOf ? null : candidate,
                lease, // R11: bound to the leg's session when it exists
                // R7: with the shared connection on, a later leg and the standby read through it too, so
                // their feeds are judged by how far behind real time they are, as the first leg's is.
                ingestSource: renewalOf && source ? { ...source, joinOnly: renewalOf.ingest.id } : admittedSource(source, verdict),
                refusedRetryDelaysMs: [1000],
                deadlineAt: Math.min(deadlineAt ?? Infinity, Date.now() + START_DEADLINE_MS),
                timingNote: `, relay ${this.id} ${standby ? 'standby' : 'takeover'} on ${candidate.providerName}`,
                // #371: `relay` ties the session to this play from its birth, before it is a leg (its first playlist pending).
                sessionOptions: { relayTimeline: renewal && !standby && this.renewalEnabled(), channelName: ctx.channelName || null, relay: this.id, ...(standby ? { standby: true } : {}) }
            });
        } catch (err: any) {
            if (renewalOf && err && err.ingestJoinGone) renewalOf.gone = true;
            // Admitted without a lease, to join a feed that has gone: the walk asks for this candidate again.
            else if (err && err.ingestJoinGone) throw err;
            // #4 (0905, Codex high): a planned renewal's attempt is not a start the provider failed. The relay quarantines
            // the channel itself if the renewal cannot land; the provider-wide breaker never hears of it.
            if (routing.isProviderFailure(err) && !renewal) {
                try { routing.noteStartFailure(candidate, ctx.primaryKey); } catch (e) { /* observation only */ }
            }
            this.log(`${candidate.providerName} could not start: ${String(stripUrls(err && err.message, [candidate.url])).split('. ')[0]}`);
            return null;
        }
        const session = decision && decision.sessionId ? sessionsModule.getSession(decision.sessionId) : null;
        if (!session) return null; // a direct play has no segments to join
        const mismatch = this.incompatibility(session);
        if (mismatch) {
            this.unusable.add(candidate.providerId);
            this.log(`${candidate.providerName}'s feed cannot join this stream (${mismatch}); not used`);
            this.note(standby ? 'standby-incompatible' : 'incompatible', `${candidate.providerName}: ${mismatch}`,
                standby ? { state: 'failed', provider: candidate.providerName } : { provider: candidate.providerName });
            await sessionsModule.removeSession(session.id);
            return null;
        }
        try { routing.watchSession(session, candidate, ctx.primaryKey, ctx.channelName); } catch (e) { /* observation only */ }
        return this.addLeg(session, candidate);
    }

    /** Cold start: re-plan providers, or renew only the supplied candidate using the retained slot. */
    async startCold(sameCandidate: Candidate[] | null = null, adopt: string | null = null, deadlineAt: number | null = null, renewal = false,
        { exclude = null, goRound = false, renewalOf = null, known = null }: {
            exclude?: Candidate | null; goRound?: boolean; renewalOf?: RenewalOf | null; known?: KnownPlays | null;
        } = {}): Promise<Leg | null> {
        const { ctx } = this;
        let candidates: Candidate[];
        try {
            candidates = sameCandidate || (await routing.plan(ctx.sourceId as number, ctx.channelId)).candidates;
        } catch (err) {
            return null;
        }
        // #4 (0905): the feed a failed renewal was on is tried once, last, by the caller; the plan puts a quarantined
        // primary back when nothing else is left, so it is left out of the walk here.
        if (exclude) candidates = candidates.filter(c => !(c.providerId === exclude.providerId && c.url === exclude.url));
        // #586: a provider not lost on lately first, in the plan's order; then the one lost on the longest ago.
        const lostOn = (c: Candidate): number => this.ownLosses.findLastIndex(l => l.providerId === c.providerId);
        if (goRound) candidates = [...candidates].sort((a, b) => lostOn(a) - lostOn(b));
        // D-7: the walk (admit without disturbing, admit, start on the lease, give back an unbound
        // lease) is services/playbackStart.mts; what is the relay's own is here.
        return startOnFirstFree(candidates, {
            before: (candidate) => {
                if (this.closed) return STOP;
                if (this.unusable.has(candidate.providerId)) return SKIP;
                if (renewalOf) return this.renewalMayStart(candidate, adopt, renewalOf);
                // The viewer has started something else since: this play is over, and admitting
                // it again would stop what they are watching now.
                // A newer request still probing holds only an unbound viewer lease (Codex review of 0320):
                // it counts too, so a fallback never takes the connection reserved for it.
                // #371 (Codex, 0911): after a failed renewal, `known` (the renewal's snapshot) tells another tab apart.
                if (known ? newerPlay(ctx.owner, adopt, known)
                    : (coordinator.activeStreams().some(s => s.owner && s.owner === ctx.owner && s.id !== adopt && !s.warm)
                    || (ctx.owner && coordinator.listLeases().some(l => l.purpose === 'viewer' && l.owner === ctx.owner && !l.sessionId)))) {
                    this.close('the viewer is watching something else');
                    return STOP;
                }
                // #332: sending the provider's placeholder a moment ago: never joined on, and nobody is disturbed for it.
                if (routing.isPlaceholder(candidate.providerId, candidate.channelKey)) return SKIP;
                return undefined;
            },
            ask: (candidate): ViewerRequest => (renewalOf
                // #371: join-only: the pin's own feed, admitted only as a join (no lease, nothing released) or not at all.
                ? { force: false, adopt, settings: ctx.settings, owner: ctx.owner, providerId: candidate.providerId, joinIngest: renewalOf.ingest.key, joinOnly: true }
                : { force: false, adopt, settings: ctx.settings, owner: ctx.owner, providerId: candidate.providerId,
                    joinIngest: ingest.sourceFor(candidate, ctx.settings)?.key || null,
                    // #371 (0913): a failed renewal's recovery never replaces the owner's other tabs it knew of, and its
                    // lease names this play, so another tab's recovery does not read it as a newer play.
                    ...(known ? { relay: this.id, spare: knownStreams(ctx.owner, this.id, known) } : {}) }),
            // C-2: the running recordings could not be read (a database error): nobody is admitted
            // on this attempt, as a recording may hold the connection. Not a crash; logged once.
            admissionFailed: (err) => {
                this.log(`could not count the provider's connections (${stripUrls(err && err.message)}); not started`);
            },
            // A renewal pin's connection this relay gave up to its own next leg (0318): if that leg
            // fails, the primary may still be started again (Codex review of 0318).
            admitted: (verdict) => {
                for (const { stream } of verdict.release || []) if (stream.pinned) this.reclaimedPins.add(stream.ingestKey);
            },
            // R11: the lease taken with the admission is bound to the leg's session, or given back.
            // A leg that cannot be used (null) goes on to the next candidate.
            start: (candidate, i, lease, verdict) => this.startLeg(candidate, { owner: ctx.owner, lease, verdict, deadlineAt, renewal, ...(renewalOf ? { renewalOf } : {}) })
        });
    }

    /**
     * #371: the start walk's check for a planned renewal (renewal on only), in the tick of its admission. A play of this
     * owner that was not running when the renewal began (or a viewer lease taken since, still probing) supersedes it:
     * the relay ends, as for any cold start. The feed the pin holds must still be the live one the candidate's key leads
     * to; when it is not, the renewal is abandoned before admission (`renewalOf.gone`), and nothing else is opened.
     */
    renewalMayStart(candidate: Candidate, adopt: string | null, renewalOf: RenewalOf): unknown {
        const { ctx } = this;
        if (newerPlay(ctx.owner, adopt, renewalOf.known)) {
            this.close('the viewer is watching something else');
            return STOP;
        }
        const feed = renewalOf.ingest;
        const source = ingest.sourceFor(candidate, ctx.settings);
        if (!feed || !source || source.key !== feed.key || feed.closed || ingest.liveFor(feed.pool, feed.url) !== feed) {
            renewalOf.gone = true;
            this.log(`renewal on ${candidate.providerName || 'the provider'} not started: the feed it holds is no longer there to join`);
            return STOP;
        }
        return undefined;
    }

    // ---- the standby -----------------------------------------------------------------------

    standbyReady(): boolean {
        const s = this.standby;
        return !!s && !s.lost && !s.session.stopRequested && s.tail.length >= STANDBY_TAIL
            && Date.now() - s.lastSegAt < switchAfterMs();
    }

    /** Keep the standby's newest segments known; drop it when it is lost or taken; start one when due. */
    async tendStandby(): Promise<void> {
        const s = this.standby;
        if (s) {
            if (s.lost) return this.dropStandby(s.lost.how === 'stall' ? 'it stopped sending' : 'it ended', s.lost.how === 'stall' ? 'stalled' : 'lost');
            if (s.session.stopRequested) return this.dropStandby('its connection was needed', 'standby-reclaimed');
            const parsed = await this.readPlaylist(s);
            if (parsed && parsed.segments.length) {
                const newest = parsed.segments[parsed.segments.length - 1]!.seq;
                if (!s.tail.length || s.tail[s.tail.length - 1]!.seq !== newest) s.lastSegAt = Date.now();
                s.tail = parsed.segments.slice(-STANDBY_TAIL);
                if (parsed.targetDuration) s.targetDuration = parsed.targetDuration;
            }
            return;
        }
        if (!this.standbyOn || this.startingStandby || Date.now() < this.standbyAt) return;
        this.startingStandby = true;
        // In the background: the playing leg is still followed while this probes and starts.
        this.startStandby()
            .catch(err => console.warn(`[Relay ${this.id}] standby failed: ${stripUrls(err && err.message)}`))
            .finally(() => { this.startingStandby = false; this.standbyAt = Date.now() + STANDBY_RETRY_MS; });
    }

    async startStandby(): Promise<void> {
        const { ctx } = this;
        let candidates: Candidate[];
        try {
            candidates = (await routing.plan(ctx.sourceId as number, ctx.channelId)).candidates;
        } catch (err) {
            return;
        }
        // R11: the connection is leased in the same step it is found free, so a viewer or recording
        // arriving while the standby probes counts it (and, as it is only a standby, takes it).
        // A free connection anywhere first; failing that, one a warm channel holds (continuity of the
        // channel being watched comes before a guess at the next one: coordinator.reserveTakingWarm).
        const opts = { owner: `standby:${this.id}` };
        let candidate: Candidate | undefined, leg: Leg | null;
        // #497: one that turns out to be the placeholder as it starts is given back, and the next is tried at once.
        for (const asked = new Set<Candidate>(); ; asked.add(candidate)) {
            let lease: Lease | null = null;
            const playingOn = this.active.candidate.providerId; // it may have switched while one was tried
            const usable = candidates.filter(c => c.providerId !== null && c.providerId !== undefined
                && !asked.has(c) && !this.unusable.has(c.providerId)
                && !routing.isPlaceholder(c.providerId, c.channelKey) // #332: a still slate is no standby
                && !coordinator.samePool(c.providerId, playingOn));
            // C-2: when the running recordings cannot be read these throw before any lease is taken;
            // tendStandby logs it and tries again after STANDBY_RETRY_MS.
            candidate = usable.find(c => (lease = coordinator.tryReserveFree(c.providerId, 'standby', ctx.settings, opts)));
            for (const c of candidate ? [] : usable) {
                if (this.closed || this.standby) return;
                if ((lease = await coordinator.reserveTakingWarm(c.providerId, 'standby', ctx.settings, opts))) { candidate = c; break; }
            }
            if (!candidate) return;
            try { leg = await this.startLeg(candidate, { owner: `standby:${this.id}`, standby: true, lease }); } finally { coordinator.releaseUnbound(lease); }
            if (leg) break;
            if (this.closed || this.standby || !routing.isPlaceholder(candidate.providerId, candidate.channelKey)) return;
        }
        if (this.closed || this.standby) {
            await this.retire(leg, true);
            return;
        }
        this.standby = leg;
        this.log(`standby running on ${candidate.providerName}`);
    }

    async dropStandby(why: string, code = 'lost'): Promise<void> {
        const s = this.standby;
        if (!s) return;
        this.standby = null;
        this.note(code, `standby on ${this.providerOf(s)} gone: ${why}`,
            { state: code === 'standby-reclaimed' ? 'reclaimed' : 'failed', provider: this.providerOf(s) });
        // #497: found to be the placeholder: another provider may have the channel now, and this one is passed over.
        this.standbyAt = Date.now() + (routing.isPlaceholder(s.candidate.providerId, s.candidate.channelKey) ? 0 : STANDBY_RETRY_MS);
        this.log(`standby on ${this.providerOf(s)} gone: ${why}`);
        await this.retire(s, true);
    }

    /** The standby becomes the playing leg: the viewer's stream now, joined on at its newest segments. */
    promoteStandby(): Leg {
        const s = this.standby!;
        this.standby = null;
        s.session.options.standby = false;
        s.session.options.relayTimeline = this.renewalEnabled();
        s.session.options.owner = this.ctx.owner;
        // #485: the shared feed judges a repeating clip for its viewers, so it is told this reader is one now.
        if (s.session.feed) s.session.feed.info = { purpose: 'viewer', owner: this.ctx.owner };
        s.session.touch();
        s.lastSeq = s.tail[0]!.seq - 1;
        if (s.targetDuration) this.targetDuration = Math.max(this.targetDuration, s.targetDuration);
        return s;
    }

    // ---- ending ----------------------------------------------------------------------------

    async close(why: string, failed = false): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        if (failed) {
            this.failed = true;
            failedRelays.push({ snapshot: this.describe(), at: Date.now() });
            if (failedRelays.length > 10) failedRelays.shift();
        }
        clearInterval(this.timer);
        relays.delete(this.id);
        aliases.set(this.id, { legId: this.active.session.id, at: Date.now() });
        this.log(`ended: ${why}`);
        for (const leg of this.legs) await this.retire(leg, true);
    }
}

// ---- the module -------------------------------------------------------------------------

/**
 * #371: the play a session belongs to: the relay that has it as a leg, or that started it (a leg not yet added, its first
 * playlist pending: another tab's renewal of the same login), else the session itself.
 */
function playOf(sessionId: string): string {
    for (const r of relays.values()) if (r.id === sessionId || r.legs.some(l => l.session.id === sessionId)) return r.id;
    const startedBy = sessionsModule.peekSession(sessionId)?.options?.relay;
    return startedBy ? String(startedBy) : sessionId;
}

/**
 * #371: the plays of `owner` running now (by play, see playOf) and its viewer leases not yet bound to a session (a start
 * still probing), as a planned renewal of play `self` begins. A paired device watches one thing (as the coordinator's
 * FR-11 rule): any other play of it is newer, so none is known but this one. A plain login is one owner across every
 * browser and tab it is open in: the plays its other tabs had going are known.
 */
function ownPlays(owner: string | null, self: string): KnownPlays {
    const plays = new Set([self]);
    const leases = new Set<string>();
    if (owner && !String(owner).startsWith('device:')) {
        for (const s of coordinator.activeStreams()) if (s.owner === owner) plays.add(playOf(s.id));
        for (const l of coordinator.listLeases()) if (l.purpose === 'viewer' && l.owner === owner && !l.sessionId) leases.add(l.id);
    }
    return { plays, leases };
}

/**
 * #371: has `owner` started a play since `known` was taken? A stream of a play not known then (a session whose lease was
 * known, still probing then, counts as known), or a viewer lease taken since and not yet bound. Not `adopt`, nor a
 * warm session. A plain login is one owner across its tabs: a tab already playing is known, so never "newer".
 */
/**
 * #371 (0913, 0914): what a failed renewal's recovery of play `self` must never replace: the owner's streams of a play in
 * `known` (or bound to a lease known then, the same test as newerPlay), and its unbound viewer leases known then or naming
 * a known play (another tab's recovery, still probing). Session and lease ids, as the coordinator lists streams in a pool.
 */
function knownStreams(owner: string | null, self: string, known: KnownPlays): Set<string> {
    const leases = coordinator.listLeases();
    const knownLeaseSession = new Set(leases.filter(l => known.leases.has(l.id) && l.sessionId).map(l => l.sessionId));
    const ids = new Set<string>();
    for (const s of coordinator.activeStreams()) {
        if (s.owner !== owner) continue;
        const play = playOf(s.id);
        if (play !== self && (known.plays.has(play) || knownLeaseSession.has(s.id))) ids.add(s.id);
    }
    for (const l of leases) {
        if (l.purpose !== 'viewer' || l.owner !== owner || l.sessionId) continue;
        if (l.relay && String(l.relay) === self) continue; // its own
        // 0915: known by id at the snapshot (another tab's recovery already probing then) or naming a known play.
        if (known.leases.has(l.id) || (l.relay && known.plays.has(String(l.relay)))) ids.add(l.id);
    }
    return ids;
}

function newerPlay(owner: string | null, adopt: string | null, known: KnownPlays | null): boolean {
    if (!owner || !known) return false;
    const leases = coordinator.listLeases();
    const knownLeaseSession = new Set(leases.filter(l => known.leases.has(l.id) && l.sessionId).map(l => l.sessionId));
    return coordinator.activeStreams().some(s => s.owner === owner && s.id !== adopt && !s.warm
            && !known.plays.has(playOf(s.id)) && !knownLeaseSession.has(s.id))
        || leases.some(l => l.purpose === 'viewer' && l.owner === owner && !l.sessionId && !known.leases.has(l.id)
            && !(l.relay && known.plays.has(String(l.relay)))); // #371 (0913): a known play's recovery, still probing
}

function pruneAliases(now = Date.now()): void {
    for (const [id, a] of aliases) if (now - a.at > ALIAS_TTL_MS) aliases.delete(id);
}

/** Follow a session the resolve just started. Null (and nothing changes) when the relay is off in ctx.settings. */
function adopt(session: TranscodeSession | null, ctx: RelayContext): Relay | null {
    if (!ctx || !enabled(ctx.settings) || !session || !ctx || ctx.sourceId === undefined || ctx.channelId === undefined) return null;
    if (relays.has(session.id)) return relays.get(session.id)!;
    const relay = new Relay(session, ctx);
    relays.set(relay.id, relay);
    return relay;
}

function get(id: unknown): Relay | null {
    return relays.get(String(id)) || null;
}

/** End the relay with this id (a DELETE). True when there was one. */
async function close(id: unknown, why = 'stopped by the client'): Promise<boolean> {
    const relay = relays.get(String(id));
    if (!relay) return false;
    await relay.close(why);
    return true;
}

async function closeAll(why = 'stopped by an admin'): Promise<void> {
    for (const relay of [...relays.values()]) await relay.close(why);
}

/** The session id the coordinator knows a relay's stream by now (its playing leg), else the id given. */
function playingSessionId(id: unknown): string {
    const relay = relays.get(String(id));
    if (relay) return relay.active.session.id;
    pruneAliases();
    const alias = aliases.get(String(id));
    return alias ? alias.legId : String(id);
}

/**
 * For the Status page and GET /api/status: one entry per followed stream, plus (for ten
 * minutes) the ones that ended because nothing could take over. `state` is one of starting |
 * playing | switching | standby-starting | standby-ready | promoted | reclaimed | failed;
 * `lastReason` is { code, detail, at } with code lost | stalled | timestamps | repeating | placeholder | blank |
 * incompatible | standby-incompatible | standby-reclaimed | promoted | no-candidate | renewal-failed (#4). Names only.
 */
function list() {
    const now = Date.now();
    while (failedRelays.length && now - failedRelays[0]!.at > ENDED_KEEP_MS) failedRelays.shift();
    return [...relays.values()].map(r => r.describe()).concat(failedRelays.map(f => f.snapshot));
}

/** #268: this owner's open relay (the newest, should there be more than one), else null. */
function forOwner(owner: string | null | undefined): Relay | null {
    if (!owner) return null;
    let found: Relay | null = null;
    for (const r of relays.values()) {
        if (!r.closed && r.ctx && r.ctx.owner === owner && (!found || r.legs[0]!.startedAt >= found.legs[0]!.startedAt)) found = r;
    }
    return found;
}

/** The switches as they stand: { enabled, standby } for a settings object. */
function modeOf(settings: RelaySettings): { enabled: boolean; standby: boolean } {
    return { enabled: enabled(settings), standby: standbyEnabled(settings) };
}

export { enabled, standbyEnabled, modeOf, adopt, get, forOwner, close, closeAll, playingSessionId, list, Relay, STANDBY_TAIL, tuning };
