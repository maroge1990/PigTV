/** The Sport pages' cards, made from the score catalogue and the guide join: what each game shows an account, and what it hides. */
import * as classify from './sportsClassify.mts';
import * as fixtures from './sportsFixtures.mts';
import { overrunEnd } from './sportOverrun.mts';
import * as onAir from './sportOnAir.mts';
import { isCricket, CRICKET_GROUPS } from './sportCatalog.mts';
import { isTournament, playsFor } from './sportGroups.mts';
import * as individual from './sportIndividual.mts';
import type { DashboardSource, GameMeta, Observation, Progress, SourceGame } from './sportsDashboardStore.mts';
import { MOTOR, norm, matchForPages } from './gameJoin.mts';
import type { GuideChannel, GuideEvent, JoinCandidate } from './gameJoin.mts';
import { withCompetitions } from './fixtureListings.mts';

type Raw = any; // an untrusted feed's JSON (or what a module not yet typed returns), checked where it is read

const H = 3600000;
/** A channel as a card sends it. */
export interface CardChannel {
    sourceId: number | string; id: number | string; stableId: string | null; name: string; number: number | null; logo: string | null;
    quality: string | null; nameKey?: string; measured?: { label: string; fps: number | null };
    start?: number | null | undefined; end?: number | null | undefined; guideEnd?: number; overrun?: true;
}
export interface FollowMatch { name: string; competitor: number | null }
/** What following reads of a game. */
export type Followable = Pick<GameMeta, 'league' | 'competitors' | 'players' | 'safePlayers'>;
export type FollowedTeams = Record<string, string[]>;
export interface CardCompetitor {
    id: string | number | null | undefined; name: string; logo: string | null | undefined; color?: string; alternateColor?: string;
    abbreviation?: string; shortName?: string; record?: string;
}
export interface DashboardCard {
    id: string; dataSource?: 'guide'; league: string; title: string; start: number; end: number | null | undefined;
    session: string | null | undefined; circuit: GameMeta['circuit']; venue: { name: string; city: string | null } | null;
    format: string | null; stage?: string; competitionLogo?: string | null; competitors: CardCompetitor[];
    status: string; breakLabel?: string; freshness: string; observedAt: number | null; progress: Progress;
    availability: string; broadcastStatus: string; channels: CardChannel[]; slots?: CardChannel[];
    events: { id: string; start: number; end: number }[]; canWatch: boolean; nextRound?: boolean; onAir?: boolean;
    scores?: unknown; situation?: unknown; followed?: boolean; followedSides?: number[];
}
export interface Dashboard {
    now: number; timezone: string; leagues: string[]; scope: 'league' | 'today'; hours: number | null; preferences: ReturnType<DashboardSource['preferences']>;
    games: DashboardCard[]; followMatches?: Record<string, FollowMatch[]>;
}
export interface DashboardOptions {
    now?: number | undefined; userId?: unknown; league?: string | null | undefined; events?: GuideEvent[] | undefined;
    leagues?: Set<string> | null | undefined; follow?: string[] | null | undefined; broadLeagues?: Set<string> | undefined;
    timezone?: string | undefined; keepFinishedToday?: boolean | undefined; teams?: FollowedTeams | null | undefined;
    spoilerFree?: boolean | null | undefined; channelTimes?: boolean | undefined; upcomingHours?: number | undefined;
    endedEvents?: GuideEvent[] | undefined; guideCards?: boolean | undefined; nations?: string[] | undefined;
    rosterOf?: ((league: string) => Raw) | null | undefined;
    /** Every stored game (officialGames.games), read only if a listing names no competition: two of them may fit it. If that fails, no card takes such a listing. */
    stored?: (() => JoinCandidate[]) | null | undefined;
}
export const BREAK_POLL = 5 * 60000; // 0407: how often a tournament between matches or rounds is asked again
const dateFormats = new Map<string, Intl.DateTimeFormat>();
export function localDay(ms: number, timezone: string): string {
    if (!dateFormats.has(timezone)) {
        if (dateFormats.size >= 8) dateFormats.delete(dateFormats.keys().next().value!);
        dateFormats.set(timezone, new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }));
    }
    const parts = dateFormats.get(timezone)!.formatToParts(ms);
    const value: (type: string) => string = type => parts.find(p => p.type === type)!.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
}
export function timezone(): string {
    const zone=process.env.TZ || 'Australia/Melbourne';
    try { localDay(Date.now(),zone);return zone; } catch { return 'Australia/Melbourne'; }
}
/** #334: a team code as a score bug shows it ("ARI", "BRI-W"), or null. */
const teamCode: (v: unknown) => string | null = v => typeof v === 'string' && /^[A-Za-z0-9&.'-]{1,8}$/.test(v.trim()) ? v.trim() : null;
/** O4: a side across competitions: its ESPN sport and team id (Arsenal is one side in the EPL and the FA Cup), else league and id. */
export const teamKey = (g: { id?: string | null | undefined; league?: string | null | undefined } | null | undefined, id: unknown): string => `${/^espn:([a-z-]+)\//.exec(g?.id || '')?.[1] || g?.league}|${id}`;
/**
 * O4 (Codex round 2): the sides of every game whose final the collector has seen (its latest snapshot is final, `finals`
 * from the same store read; or a catalogue finishedAt) and the delayed view does not show.
 */
function heldTeamsOf(catalog: SourceGame[], selected: Map<string, Observation>, finals = new Set<string>()) {
    const out = new Set<string>();
    for (const g of catalog) if ((g.finishedAt != null || finals.has(g.id)) && selected.get(g.id)?.data.state !== 'finished')
        for (const c of g.competitors || []) if (c?.id != null) out.add(teamKey(g, c.id));
    return out;
}
/** O4: a stored game's ground as a card sends it, { name, city|null }, or null (a game stored before O4 has none). */
const venueOf: (v: Raw) => { name: string; city: string | null } | null = v => (v && typeof v.name === 'string' && v.name ? { name: v.name, city: typeof v.city === 'string' && v.city ? v.city : null } : null);
// #191 (0386): `ongoing` (the card's projected status is live, break or suspended) applies the overrun rule
// (sportOverrun.mts): a channel whose airing of the game has ended within OVERRUN_MAX is projected as still airing,
// `overrun: true` with its end rolled on. `ended` are the game's matched airings that have already ended.
function channelsFor(events: GuideEvent[], now: number, includeUpcoming=false, times=false, ongoing=false, ended: GuideEvent[]=[]): CardChannel[] {
    const seen=new Set<string>(),out: CardChannel[]=[];
    // C-I live is stamped when its per-minute cache is built; eligibility uses current airing bounds.
    const current=events.filter(e=>(e.start<=now && now<e.end) || (includeUpcoming && e.start>now));
    const over=new Map(ongoing ? [...events,...ended].filter(e=>e.end<=now).map(e=>[e.id,e]) : []);
    for(const event of [...current,...over.values()]) {
        const gone=event.end<=now;
        for(const c of event.channels || []) {
            const key=`${c.sourceId}:${c.stableId || c.id}`;
            if(seen.has(key)) continue;
            const extended=overrunEnd(Number.isFinite(c.end) ? c.end : event.end,ongoing,now);
            if(gone && extended===null) continue; // an ended airing counts only while the overrun rule extends it
            seen.add(key);
            out.push(projectChannel(c,times,extended));
        }
    }
    return out;
}
// Explicit projection: no upstream URL, alias prose, internal fields or credentials reach the client.
function projectChannel(c: GuideChannel,times: boolean,extended: number | null=null): CardChannel {
    return {sourceId:c.sourceId,id:c.id,stableId:c.stableId || null,name:c.name,number:c.number || null,logo:c.logo || null,quality:c.quality || null,
        ...(c.nameKey ? {nameKey:c.nameKey} : {}),
        ...(c.measured ? {measured:{label:c.measured.label,fps:c.measured.fps ?? null}} : {}), // #265 step 2 (D-65)
        // 0381: the channel's own airing bounds (C-I), only when asked for (the front page).
        ...(times ? {start:Number.isFinite(c.start) ? c.start : null,end:extended ?? (Number.isFinite(c.end) ? c.end : null)} : {}),
        // #353 (Codex round 1, high; C-R additive): an overrun channel's own guide end, for which recording is the game's
        // and for `slots` (the rolled `end` is for Watch only)
        ...(times && extended!==null && Number.isFinite(c.end) ? {guideEnd:c.end!} : {}),
        ...(extended!==null ? {overrun:true as const} : {})};
}
// #353 (C-R additive): `channels` holds each channel once (its first airing), so a Test's day two on day one's channel is
// not among them. A card's `slots` are `channels` and then every later airing, not yet ended, of one of those channels
// that overlaps none of its airings already listed (each channel's own C-I start/end; one without them adds nothing);
// present only when there is such an airing. Recording pickers choose among them.
function slotsFor(channels: CardChannel[], events: GuideEvent[], now: number): CardChannel[] | null {
    const keyOf: (c: GuideChannel | CardChannel) => string=c=>`${c.sourceId}:${c.stableId || c.id}`;
    const listed=new Map<string, { start: number; end: number }[] | null>();
    // each listed airing by its guide bounds, never an overrun's rolled end (#353, Codex round 1)
    for(const c of channels) listed.set(keyOf(c),Number.isFinite(c.start) && Number.isFinite(c.end) ? [{start:c.start!,end:c.guideEnd ?? c.end!}] : null);
    const extra: CardChannel[]=[];
    for(const event of events) for(const c of event.channels || []) {
        const own=listed.get(keyOf(c));
        if(!own || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end!<=now || c.end!<=c.start!) continue;
        if(own.some(o=>c.start!<o.end && c.end!>o.start)) continue;
        const slot=projectChannel(c,true);
        own.push({start:slot.start!,end:slot.end!});
        extra.push(slot);
    }
    return extra.length ? [...channels,...extra.sort((a,b)=>a.start!-b.start!)] : null;
}
// Football period 5 is the shoot-out: with spoilers hidden it reveals a draw, so penalties are never projected.
export function progressFor(game: { id: string },progress: Progress,hidden: unknown): Progress {
    if(!hidden || !game.id.startsWith('espn:soccer/') || !((progress.period as number)>=5)) return progress;
    const {period,...rest}=progress;
    return rest;
}
// 0381 (D-39): which followed names (teams[league]) a card's competitors are. F1: a followed driver races in every session.
// #197: a card that lists its players (a draw, field, fight card or entry list) is followed only for the names in it; a
// motorsport card without one (MotoGP, Supercars) for every name no other series lists (`listedBy`: name -> leagues),
// since the sport's names are one list under each of its leagues.
// #377 (Codex round 1 on 0997, H2): `withheld` (spoilers hidden or a score delay): a tennis card only by the names known
// before any result (its `safePlayers`, sportIndividual.knownBefore: the events page's rule), never by who is still in;
// a card stored before 0998 has none, so none (fail closed) until the collector reads it again. playersFor is that one
// choice, for the follows here, the front page's recording withholding (sportFront) and the names route (0999).
export function playersFor(g: Pick<GameMeta, 'league' | 'players' | 'safePlayers'> | null | undefined,withheld=false): string[] | undefined {
    const tennis=individual.LEAGUES[g?.league as keyof typeof individual.LEAGUES]?.kind==='tennis';
    return withheld && tennis ? (Array.isArray(g!.safePlayers) ? g!.safePlayers : []) : g?.players;
}
// #544: a page of a whole season asks this of the same few hundred names for each followed team, thousands of games over.
const sideNorms = new Map<string, string>(), SIDE_NORMS_MAX = 20000;
function sideNorm(name: string): string {
    let key = sideNorms.get(name);
    if (key === undefined) {
        if (sideNorms.size >= SIDE_NORMS_MAX) sideNorms.clear();
        sideNorms.set(name, key = norm(name));
    }
    return key;
}
export function followMatchesFor(g: Followable,teams: FollowedTeams | null | undefined,listedBy=new Map<string, Set<string>>(),withheld=false): FollowMatch[] {
    const names=(teams?.[g.league] || []).filter(n=>typeof n==='string' && n);
    if(!names.length) return [];
    const players=playersFor(g,withheld);
    if(Array.isArray(players)) {
        const listed=new Set(players.map(individual.personKey));
        return names.filter(name=>listed.has(individual.personKey(name))).map(name=>({name,competitor:null}));
    }
    if(MOTOR.has(g.league)) return names.filter(name=>![...(listedBy.get(individual.personKey(name)) || [])].some(l=>l!==g.league))
        .map(name=>({name,competitor:null}));
    const out: FollowMatch[]=[];
    for(const name of names) {
        const wanted=sideNorm(name);
        if(!wanted) continue;
        const competitor=g.competitors.findIndex(c=>[c.name,...(c.aliases || [])].some(a=>typeof a==='string' && sideNorm(a)===wanted));
        if(competitor>=0) out.push({name,competitor});
    }
    return out;
}
// #197: which motorsport series list each driver or rider (by personKey) in the catalogue's entry lists.
export function driversListed(catalog: Pick<GameMeta, 'league' | 'players'>[]) {
    const out=new Map<string, Set<string>>();
    for(const g of catalog) if(MOTOR.has(g.league) && Array.isArray(g.players)) for(const name of g.players) {
        const key=individual.personKey(name);
        if(!out.has(key)) out.set(key,new Set());
        out.get(key)!.add(g.league);
    }
    return out;
}
// #218: a weekly league (NFL, AFL, EPL...) with nothing on or due within the front page's `hours` shows its next round
// instead of nothing: the first game later than that (up to ROUND_AHEAD, what the collector looks ahead) and every game of
// the league within ROUND_SPAN of it. Whole-event leagues (tennis, golf, UFC, IndyCar, NASCAR) are not rounds.
const ROUND_AHEAD = 14 * 24 * H, ROUND_SPAN = 4 * 24 * H;
function nextRounds(catalog: SourceGame[], selected: Map<string, Observation>, now: number, hours: number) {
    const byLeague = new Map<string, SourceGame[]>(), out = new Set<string>();
    for (const g of catalog) {
        if (individual.has(g.league)) continue;
        if (!byLeague.has(g.league)) byLeague.set(g.league, []);
        byLeague.get(g.league)!.push(g);
    }
    for (const list of byLeague.values()) {
        const state: (g: SourceGame) => string = g => selected.get(g.id)?.data.state || 'unknown';
        const open: (g: SourceGame) => boolean = g => ['scheduled', 'unknown'].includes(state(g));
        if (list.some(g => ['live', 'break', 'suspended'].includes(state(g)) || (open(g) && g.start > now - 12 * H && g.start <= now + hours * H))) continue;
        const later = list.filter(g => open(g) && g.start > now + hours * H && g.start <= now + ROUND_AHEAD).sort((a, b) => a.start - b.start);
        for (const g of later) if (g.start <= later[0]!.start + ROUND_SPAN) out.add(g.id);
    }
    return out;
}
// #223: a followed team with nothing on or due within the front page's `hours` shows its own next game, however far ahead
// (the collector reads it from the team's schedule, teamsAhead), as a next-round card: a team on a bye, or whose league
// has games inside the window (so no next round, nextRounds) but not its own. Whole-event leagues and motorsport are not
// teams. `teams` as buildDashboard's (league -> names).
function followNext(catalog: SourceGame[], selected: Map<string, Observation>, now: number, hours: number, teams: FollowedTeams | null | undefined) {
    const out = new Set<string>();
    const state: (g: SourceGame) => string = g => selected.get(g.id)?.data.state || 'unknown';
    const open: (g: SourceGame) => boolean = g => ['scheduled', 'unknown'].includes(state(g));
    for (const [league, names] of Object.entries(teams || {})) {
        if (individual.has(league) || MOTOR.has(league) || !Array.isArray(names)) continue;
        const list = catalog.filter(g => g.league === league);
        for (const name of names) {
            const own = list.filter(g => followMatchesFor(g, { [league]: [name] }).length);
            if (own.some(g => ['live', 'break', 'suspended'].includes(state(g)) || (open(g) && g.start > now - 12 * H && g.start <= now + hours * H))) continue;
            const next = own.filter(g => open(g) && g.start > now + hours * H).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))[0];
            if (next) out.add(next.id);
        }
    }
    return out;
}
// Front-page options (0381), all off for /dashboard: keepFinishedToday keeps today's finals, `teams` marks followed
// cards, `spoilerFree` (the household switch) overrides the account's avoidSpoilers, channelTimes projects airing bounds,
// upcomingHours keeps what starts within that many hours whatever its local day (tomorrow's fixtures; 0382).
// guideCards (#194, D-41): false makes the fixture the only source of games, the guide only adding channels to them.
// nations (#195, D-41): the International groups in which the account follows a nation: there, a game that is not a
// tournament's shows only when a followed name plays in it (sportGroups.mts).
/** The ESPN cricket series a fixed league owns (BBL, WBBL, Sheffield Shield...): never an International group's (#195). */
export const fixedCricketSeries = () => new Set(Object.values(fixtures.ESPN_LEAGUE_PATHS).flat()
    .filter(p => typeof p === 'string' && p.startsWith('cricket/')).map(p => p.slice(8)));
/**
 * #212 (server 0451): an International group card from a fixed league's series, stored by a build before 0435. The group
 * never reads those series again, so nothing corrects it: never shown, and the collector forgets it.
 */
export function strayGroupCard(g: { id: string; league: string }, fixed = fixedCricketSeries()) {
    return CRICKET_GROUPS.includes(g.league) && fixed.has(/^espn:cricket\/(\d+):/.exec(g.id)?.[1]!);
}

/**
 * #425 (1.19.0): (game, side id) -> the side's ESPN dark-background badge from its league's kept roster (ESPN's /teams
 * gives `logos` with a "dark" variant; a scoreboard gives only the default crest, black for some clubs), else null. Only
 * an ESPN game's sides carry ESPN ids. `rosterOf(league)` (the worker passes sportsFixtures.teamsOf on its own read-only
 * database; none: no change) is read once per league per call of buildDashboard.
 */
/** #421 (1.19.0): a stored side colour, only six lower-case hex digits (what sportsScoresEspn keeps); else null. */
const teamColor: (v: unknown) => string | null = v => typeof v==='string' && /^[0-9a-f]{6}$/.test(v) ? v : null;

function darkLogos(rosterOf: DashboardOptions['rosterOf']) {
    const byLeague=new Map<string, { map: Map<string, string>; misnamed: (id: unknown, name: unknown) => unknown }>();
    const of=(g: GameMeta)=>{
        if(!byLeague.has(g.league)) {
            let map=new Map<string, string>(), misnamed: (id: unknown, name: unknown) => unknown=()=>false;
            try {
                // Codex R2 on 1.19.0: by id, as before (the misnamed entry's id is a real club's under its own name), but a side
                // under that entry's id and name (ESPN's GCFC "Sydney Swans") takes no badge at all (misnamed, below)
                const roster: Raw[]=rosterOf!(g.league) || [];
                map=new Map(roster.filter(t=>t?.id && t.logoDark && typeof t.logo==='string').map(t=>[String(t.id),t.logo]));
                misnamed=fixtures.misnamed(roster);
            }
            catch { map=new Map(); misnamed=()=>false; }
            byLeague.set(g.league,{map,misnamed});
        }
        return byLeague.get(g.league)!;
    };
    const espnSide=(g: GameMeta,id: unknown)=>typeof rosterOf==="function" && !!id && typeof g.id==='string' && g.id.startsWith('espn:');
    const dark=(g: GameMeta,id: unknown)=>espnSide(g,id) ? of(g).map.get(String(id)) || null : null;
    /** Codex R2 on 1.19.0: a side ESPN names with the misnamed entry's id and name: its game feed badge is that entry's too */
    dark.misnamed=(g: GameMeta,id: unknown,name: unknown)=>espnSide(g,id) && of(g).misnamed(id,name);
    return dark;
}

let saidUnread=false; // said once

function buildDashboard(store: DashboardSource,{now=Date.now(),userId,league=null,events=[],leagues=null,follow=null,broadLeagues=new Set(),timezone:zone=timezone(),
    keepFinishedToday=false,teams=null,spoilerFree,channelTimes=false,upcomingHours=0,endedEvents=[],guideCards=true,nations=[],rosterOf=null,stored=null}: DashboardOptions={}): Dashboard {
    const narrowed=new Set(nations);
    const prefs=store.preferences(userId),today=localDay(now,zone);
    const hidden=typeof spoilerFree==='boolean' ? spoilerFree : prefs.avoidSpoilers;
    // #377 (H2): results withheld from this account (spoilers hidden, or a score delay): follows only by names known before
    const withheld=hidden || prefs.scoreDelaySeconds>0;
    const followMatches: Record<string, FollowMatch[]> | null=teams ? {} : null;
    // All catalog entries participate in ambiguity checks, even when filtered out of the requested view.
    const view=store.view(now,prefs.scoreDelaySeconds);
    const endedAt=new Map([...view.selected].filter(([,s])=>s.data.state==='finished')
        .map(([id,s]): [string, number | null]=>[id,s.finishedAt===null ? null : s.finishedAt+prefs.scoreDelaySeconds*1000]));
    const catalog=view.catalog;
    // #590: against every game known, not the scores list alone: a women's game only the season store has may be the listing's
    let known: JoinCandidate[] | null=null;
    const allGames=()=>{
        if(known) return known;
        try {
            // a game both have: as stored, since the scores list may still have its old start
            const own=stored?.() ?? [],ids=new Set(own.map(g=>g.id));
            known=[...own,...catalog.filter(g=>!ids.has(g.id))];
        } catch(err) {
            if(!saidUnread) console.warn('[Sports] cards: the stored games cannot be read, so listings that name no competition are left out:',(err as Error).message);
            saidUnread=true;
            known=[];
        }
        return known;
    };
    events=withCompetitions(events,allGames);
    // #594: with the starts each had before, where the store knows them and has the same start now
    const starts=new Map(allGames().map(g=>[g.id,g])),timed=catalog.map(g=>{ const s=starts.get(g.id); return s?.was?.length && s.start===g.start ? {...g,was:s.was} : g; });
    const listedBy=driversListed(catalog),represented=new Set<string>(),unresolved=new Set<string>(),matches=matchForPages(timed,events,represented,unresolved,endedAt),games: DashboardCard[]=[];
    // #191: airings that have already ended (sportsEvents.endedEvents), joined exactly as the current ones but on their own,
    // so they never change a card's `events`, nor which guide listings count as represented or unresolved.
    const endedMatches=matchForPages(timed,withCompetitions(endedEvents.filter(e=>e.end<=now),allGames),new Set<string>(),new Set<string>(),endedAt);
    const rounds=upcomingHours>0 && !league ? new Set([...nextRounds(catalog,view.selected,now,upcomingHours),...followNext(catalog,view.selected,now,upcomingHours,teams)]) : new Set<string>();
    const fixedSeries=fixedCricketSeries();
    // O4 (Codex round 2 on 1.4.3, high): a side's record is ESPN's latest, cumulative over its games, so it is left out
    // on every card of a team with a result this account cannot see yet: a final the collector has seen (finishedAt)
    // that the delayed view does not show final (a score delay), wherever that game is (listed here or not)
    const heldTeams=heldTeamsOf(catalog,view.selected,view.finals || new Set());
    const darkLogo=darkLogos(rosterOf);
    for(const g of catalog) {
        if(league && league!==g.league || leagues && !leagues.has(g.league) || strayGroupCard(g,fixedSeries)) continue;
        if(narrowed.has(g.league) && !isTournament(g) && !followMatchesFor(g,teams,listedBy,withheld).length && !playsFor(g.league,teams?.[g.league],g.competitors.map(c=>[c.name,...(c.aliases || [])]))) continue;
        if(follow && !broadLeagues.has(g.league) && !follow.some(k=>classify.canonicalLeague(k)===g.league)) {
            const teams=follow.map(classify.teamFollow).filter(t=>t?.league===g.league) as { league: string; team: string }[];
            if(teams.length && !teams.some(t=>g.competitors.some(c=>c.aliases.some(a=>norm(a)===norm(t.team))))) continue;
        }
        const selected=view.selected.get(g.id);
        const at=selected?.observedAt ?? null;
        // 0407 (0406 Codex round 1, medium): a tournament between matches or rounds is polled every BREAK_POLL, not hot:
        // its break stays fresh that long (plus the usual two minutes).
        const allowance=individual.has(g.league) && selected?.data.state==='break' ? BREAK_POLL+120000 : 120000;
        const fresh=at!==null && now-at <= prefs.scoreDelaySeconds*1000+allowance;
        const state=selected?.data.state || 'unknown';
        const ongoing=['live','break','suspended'].includes(state);
        const airings=matches.get(g.id)!;
        const onGuide=airings.some(e=>e.start<=now && now<e.end);
        // A just-started cross-midnight game must not vanish while delayed history is unknown.
        // Keep neutral pending cards within conservative sport bounds; never inspect an undelayed final.
        const pendingHours=isCricket(g.league) ? ({t20:4.5,odi:9,'list-a':9,test:120,'first-class':120} as Record<string, number>)[g.format!] || 12 : 12;
        const pending=['unknown','scheduled'].includes(state) && g.start<=now && now-g.start<=pendingHours*H;
        const horizon=league ? now+72*H : Infinity;
        const recent=state==='finished' && selected!.finishedAt!==null && now<selected!.finishedAt+prefs.scoreDelaySeconds*1000+H;
        // A final from today stays on the front page with its (delayed) result, however long ago it ended; so does a recent
        // one that started on the household's yesterday (after local midnight it was drawn `unknown`, without its result).
        const finalToday=keepFinishedToday && state==='finished' && (recent || localDay(g.start,zone)===today);
        if(state==='finished' && !recent && !finalToday) continue;
        const upcoming=upcomingHours>0 && ['scheduled','unknown'].includes(state) && g.start>now && g.start<=now+upcomingHours*H;
        // #197: a tournament spans days: it is today's on every day it runs, whatever day it began.
        const running=individual.has(g.league) && Number.isFinite(g.end) && g.start<=now && now<g.end! && !['finished','cancelled','postponed'].includes(state);
        const nextRound=rounds.has(g.id);
        if(g.start>horizon || (!league && localDay(g.start,zone)!==today && !ongoing && !recent && !pending && !onGuide && !upcoming && !running && !nextRound)) continue;
        if(g.start<now-8*24*H && !running || (g.start<now-12*H && !ongoing && !recent && !finalToday && !pending && !onGuide && (!g.end || g.end<now))) continue;
        const terminal=['finished','cancelled','postponed'].includes(state);
        // #343: a final that is listed at all (today's, or recent: its result hour) shows its result however long ago it was last read.
        const kept=state==='finished';
        const shown=fresh || kept; // a final does not go stale
        const scheduled=g.start>now && (state==='scheduled' || !selected);
        const projectedState=scheduled ? 'scheduled' : kept ? 'finished' : !fresh ? 'unknown' : state;
        // #191: only the status this card reports (delayed, eligible, fresh) extends an overrunning airing.
        const extend=!terminal && ['live','break','suspended'].includes(projectedState);
        const liveChannels=terminal ? [] : channelsFor(airings,now,false,channelTimes,extend,endedMatches.get(g.id));
        const channels=liveChannels.length ? liveChannels : terminal ? [] : channelsFor(airings,now,true,channelTimes);
        const slots=channelTimes && channels.length ? slotsFor(channels,airings,now) : null;
        // O4 (C-O/C-R additive): a side's ESPN record, never for an account that avoids spoilers. The catalogue's record
        // is ESPN's latest, which counts this game once it ends: so not while the card (the delayed view) is behind a
        // final the collector has already seen (finishedAt), nor on a card whose state is not known.
        const recordShown=!hidden && projectedState!=='unknown' && (projectedState==='finished' || (g.finishedAt==null && !view.finals?.has(g.id)));
        const card: DashboardCard={id:g.id,league:g.league,title:g.title,start:g.start,end:g.end,session:g.session,circuit:g.circuit,
            venue:venueOf(g.venue),format:g.format || null,...(g.stage ? {stage:g.stage} : {}),
            // 1.14.0 (C-R additive): the competition's ESPN logo, raw here: C-R registers it through the logo cache
            // (sportFront.withRecordings), C-O leaves it out (routes/sports.mts); null when the catalogue has none
            competitionLogo:typeof g.competitionLogo==='string' && g.competitionLogo ? g.competitionLogo : null,
            // #334 (C-O additive): `abbreviation`, ESPN's team code, only when the catalogue has a plausible one.
            // L5 (C-O additive, 1.6.2): `shortName`, ESPN's short team name, only when the catalogue has one.
            // #425 (1.19.0): a side's badge is its league roster's dark-background variant when the roster has one
            // Codex R2 on 1.19.0: no badge for a side under ESPN's misnamed roster entry (its id and name; the Gold Coast crest)
            // #421 (C-O/C-R additive, 1.19.0): `color`, `alternateColor`, ESPN's team colours (six hex), only when known.
            competitors:g.competitors.map(({id,name,logo,abbreviation,shortName,record,color,alternateColor})=>({id,name,logo:darkLogo.misnamed(g,id,name) ? null : darkLogo(g,id) || logo,
                ...(teamColor(color) ? {color:teamColor(color)!} : {}),...(teamColor(alternateColor) ? {alternateColor:teamColor(alternateColor)!} : {}),...(teamCode(abbreviation) ? {abbreviation:teamCode(abbreviation)!} : {}),
                ...(typeof shortName==='string' && shortName.trim() ? {shortName:shortName.trim().slice(0,40)} : {}),
                ...(recordShown && typeof record==='string' && record && !heldTeams.has(teamKey(g,id)) ? {record} : {})})),
            status:projectedState, ...(fresh && selected!.data.breakLabel ? {breakLabel:selected!.data.breakLabel}:{}),
            // 0464 (#235): a final from today is fresh: its result does not change, and clients draw scores only when fresh.
            freshness:!selected ? 'buffering' : shown ? 'fresh' : 'stale',observedAt:at,
            progress:shown ? progressFor(g,selected!.data.progress,hidden) : {},
            availability:liveChannels.length || (g.start>now && channels.length) ? 'matched' : airings.length ? 'unavailable' : 'unmatched',
            broadcastStatus:liveChannels.length ? 'on-tv' : channels.length ? 'scheduled' : 'unavailable',channels,...(slots ? {slots} : {}),
            // Upcoming event references retain the existing details/record workflow without inventing channels.
            events:airings.map(e=>({id:e.id,start:e.start,end:e.end})),
            canWatch:liveChannels.length>0 && !['finished','cancelled','postponed'].includes(state),...(nextRound ? {nextRound:true} : {})};
        // #203 (D-42 point 5): coverage on air with play within 30 min; status stays scheduled (sportOnAir.mts).
        if(onAir.onAir({status:projectedState,start:g.start,now,airings:onAir.channelAirings(airings)})) card.onAir=true;
        if(!hidden && shown && selected!.data.scores!==null) card.scores=selected!.data.scores;
        if(!hidden && shown && selected!.data.situation) card.situation=selected!.data.situation;
        if(followMatches) {
            const found=followMatchesFor(g,teams,listedBy,withheld);
            card.followed=found.length>0;
            if(found.length) followMatches![g.id]=found;
            // #249 (0493, C-R additive): which sides are followed, as the server matched them (aliases and
            // abbreviations: a follow saved as "ARI" is the Arizona Cardinals), so a client never guesses from names.
            const sides=([...new Set(found.map(m=>m.competitor).filter(Number.isInteger))] as number[]).sort((a,b)=>a-b);
            if(sides.length) card.followedSides=sides;
        }
        games.push(card);
    }
    // C-I has already selected configured follows/categories. Preserve guide-only coverage,
    // including leagues without a score adapter. Never treat guide airtime as confirmed play.
    const seenGuide = new Set<string>();
    for (const e of guideCards ? events : []) {
        if ((e.kind && e.kind !== 'event') || represented.has(e.id) || seenGuide.has(e.id) ||
            (league && league !== e.league) || !Number.isFinite(e.start) || !Number.isFinite(e.end) ||
            e.end <= now || e.end <= e.start || e.start > now+72*H) continue;
        const onNow = e.start <= now && now < e.end;
        const upcoming = upcomingHours > 0 && e.start > now && e.start <= now + upcomingHours*H;
        if (!league && localDay(e.start,zone)!==today && !onNow && !upcoming) continue;
        seenGuide.add(e.id);
        const liveChannels=unresolved.has(e.id) ? [] : channelsFor([e],now,false,channelTimes),channels=unresolved.has(e.id) ? [] : liveChannels.length ? liveChannels : channelsFor([e],now,true,channelTimes);
        games.push({id:`guide:${e.id}`,dataSource:'guide',league:e.league,
            // Guide titles are not trusted neutral team metadata. Do not expose result prose in hidden mode.
            title:hidden ? `${e.league} · Guide event` : e.title,
            start:e.start,end:e.end,session:null,circuit:null,venue:null,format:null,competitors:[],
            status:e.start>now ? 'scheduled' : 'unknown',freshness:'unavailable',observedAt:null,progress:{},
            availability:unresolved.has(e.id) ? 'unmatched' : channels.length ? 'matched' : 'unavailable',
            broadcastStatus:liveChannels.length ? 'on-tv' : channels.length ? 'scheduled' : 'unavailable',
            channels,events:[{id:e.id,start:e.start,end:e.end}],canWatch:liveChannels.length>0,...(followMatches ? {followed:false} : {})});
    }
    const order: Record<string, number>={live:0,break:1,suspended:2,scheduled:3,unknown:4,postponed:5,cancelled:6,finished:7};
    games.sort((a,b)=>(order[a.status]!-order[b.status]!) || a.start-b.start || a.id.localeCompare(b.id));
    return {now,timezone:zone,leagues:[...new Set([...(leagues || []),...games.map(g=>classify.canonicalLeague(g.league)).filter(Boolean) as string[]])].sort(),scope:league ? 'league' : 'today',hours:league ? 72 : null,preferences:prefs,games,
        ...(followMatches ? {followMatches} : {})};
}

export const stubs = { buildDashboard };
const buildDashboardExport = (...args: Parameters<typeof buildDashboard>) => stubs.buildDashboard(...args);
export { buildDashboardExport as buildDashboard };
