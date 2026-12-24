/**
 * App alerts about games (C-AD, release 2): a favourite's game is about to start, one with Remind me is, one moved or was
 * called off, and the favourites' weekend.
 *
 * When a game is and who plays comes from the stored fixtures alone (officialGames.mts); a time ESPN has not settled is
 * never gone by. Favourites are the teams and people an account follows: a followed competition by itself says nothing.
 * Whether a channel has the game and a recording is set is asked of the Sport page as the alert is sent, once.
 */
import * as sqlite from '../db/sqlite.mts';
import type { GameMeta } from './sportsDashboardStore.mts';
import * as officialGames from './officialGames.mts';
import * as seasonStore from './seasonStore.mts';
import type { OfficialGame } from './officialGames.mts';
import * as sportCards from './sportCards.mts';
import * as sportFront from './sportFront.mts';
import * as sportIndividual from './sportIndividual.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as sportsEvents from './sportsEvents.mts';
import * as transcodeSession from './transcodeSession.mts';
import { MOTOR } from './gameJoin.mts';
import { stableChannelId } from './stableIds.mts';
import { cap, clock, day, hidesScores, ordinary, safeTitle, several, stageOnly, tidy } from './alertWords.mts';
import type { Fact, Kind, Listeners, Words } from './alerts.mts';

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const BEFORE_MS = 10 * MIN;
/** Games that start this close together share an alert, sent for the first. */
const TOGETHER_MS = 15 * MIN;
/** A change is told when the game was due within this; a move by less than MOVED_MS is no news. */
const DUE_MS = 48 * HOUR, MOVED_MS = 15 * MIN;
/** A change is told once it has been so for this long: a delay creeps, a time is corrected. */
const SETTLE_MS = 10 * MIN;
/** A change is still news this long after the start it had. */
const PAST_MS = 3 * HOUR;
/** #565: how long after its start a reminder is kept: ESPN can put a game off hours after it was due. */
const LATE_MS = 12 * HOUR;
/** "Starting soon" is said again for a start at least this far from the one it was said for. */
const AGAIN_MS = 30 * MIN;
/** The weekend is told on Friday at 6 pm, or up to this long after (a server that was off). */
const WEEKEND_LATE_MS = 4 * HOUR;
/** A game that is off may get a new day for this long. */
const KEEP_OFF_MS = 120 * DAY;
const MAX_REMINDERS = 200;
/** The longest an alert waits for the Sport page to say what is on which channel. */
export const tuning = { cardMs: 20000 };

/** What a game was, or is: `state` as the fixtures have it. */
interface Shape { start: number; settled: boolean; state: string }
/** `from` and `to`: a change, from what was known before it. */
interface GameItem { game: string; start: number; from?: Shape; to?: Shape }
interface WeekendItem { from: number; to: number }
type Card = Pick<sportFront.Card, 'id' | 'channels' | 'recording'>;

const dbNow = () => sqlite.getDb();
const open = (g: OfficialGame): boolean => g.state === 'scheduled' || g.state === 'unknown';

// ---- Remind me
function remind(userId: number | string, gameId: string, on: boolean, now = Date.now()): 'ok' | 'unknown' | 'full' {
    const db = dbNow(), user = String(userId);
    if (!on) { db.prepare('DELETE FROM game_reminders WHERE user_id = ? AND game_id = ?').run(user, gameId); return 'ok'; }
    const game = officialGames.game(gameId);
    if (!game || !open(game) || game.start <= now) return 'unknown';
    reminders(user, now); // forgets those that are over
    if (db.prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM game_reminders WHERE user_id = ?').get(user)!.n >= MAX_REMINDERS) return 'full';
    db.prepare('INSERT OR IGNORE INTO game_reminders (user_id, game_id, created_at) VALUES (?, ?, ?)').run(user, gameId, now);
    return 'ok';
}
/** The games still to come it is set for (one that is off stays), soonest first; those over are forgotten. */
function reminders(userId: number | string, now = Date.now()): string[] {
    const db = dbNow(), user = String(userId);
    const games = db.prepare<[string], { game_id: string; created_at: number }>('SELECT game_id, created_at FROM game_reminders WHERE user_id = ?').all(user)
        .map(r => ({ id: r.game_id, at: r.created_at, game: officialGames.game(r.game_id) }));
    const over = games.filter(r => (r.game ? r.game.start < now - (officialGames.isOff(r.game.state) ? KEEP_OFF_MS : LATE_MS) : r.at < now - 60 * DAY));
    for (const r of over) db.prepare('DELETE FROM game_reminders WHERE user_id = ? AND game_id = ?').run(user, r.id);
    return games.filter(r => r.game && (r.game.start > now || officialGames.isOff(r.game.state)) && !over.includes(r)).sort((a, b) => a.game!.start - b.game!.start).map(r => r.id);
}

// ---- whose games
type Follower = (game: OfficialGame) => boolean;
/** A race or fight that has an hour, or a match; not a practice session, nor a tournament of days (golf, tennis). */
function hasStart(g: OfficialGame): boolean {
    const league = sportIndividual.LEAGUES[g.league as keyof typeof sportIndividual.LEAGUES];
    return (!league || league.dated === true) && !/practice|warm.?up|testing/i.test(g.session ?? '');
}
/** Does this account follow a side of a game, or someone in it? One reader for a look: the entry lists are read at most once. */
function followers(): (userId: string) => Follower {
    let lists: Map<string, Set<string>> | null = null;
    const listed = (): Map<string, Set<string>> => lists ??= sportCards.driversListed(dbNow().prepare<[string], { league: string; players: string }>(
        `SELECT league, json_extract(data, '$.players') AS players FROM sport_games WHERE league IN (SELECT value FROM json_each(?)) AND json_type(data, '$.players') = 'array'`)
        .all(JSON.stringify([...MOTOR])).map(r => ({ league: r.league, players: JSON.parse(r.players) as string[] })));
    const known = new Map<string, Follower>();
    return userId => {
        const held = known.get(userId);
        if (held) return held;
        const view = sportPagePrefs.get(Number(userId)), teams = view.teams as Record<string, string[]>;
        const one: Follower = g => Boolean(teams[g.league]?.length) && hasStart(g) && sportCards.followMatchesFor(g, teams, MOTOR.has(g.league) ? listed() : undefined, view.spoilerFree).length > 0;
        known.set(userId, one);
        return one;
    };
}

/** The stored games that start from `from` to `to`. */
function between(from: number, to: number): OfficialGame[] {
    return officialGames.getDb().prepare<[number, number], { id: string }>(`SELECT id FROM sport_games WHERE start >= ? AND start < ? AND data IS NOT NULL ORDER BY start, id`).all(from, to).map(r => officialGames.game(r.id)!);
}
interface ChangedRow { id: string; start: number; settled: number; state: string; was: string }
/** Those that are off, had another start, or changed before: a season's worth each look, so without what else is known of them. */
const changedSince = (from: number): ChangedRow[] => officialGames.getDb().prepare<[number], ChangedRow>(`SELECT id, start, settled, state, was FROM sport_games
    WHERE start >= ? AND data IS NOT NULL AND (was <> '[]' OR state IN ('postponed', 'cancelled') OR id IN (SELECT game_id FROM alert_games)) ORDER BY start, id`).all(from);
const timed = (g: OfficialGame): boolean => g.startKnown && open(g);
/** Those of `games` that will be played as far as ESPN says: it has not dropped them (an "if necessary" game no longer needed). */
function played(games: OfficialGame[]): OfficialGame[] {
    if (!games.length) return games;
    const starts = games.map(g => g.start), there = new Set(seasonStore.coming([...new Set(games.map(g => g.league))], Math.min(...starts), Math.max(...starts) + 1).map(g => g.id));
    return games.filter(g => there.has(g.id));
}

// ---- what a game is called
/** What to call it when who is in it may not be said. A race or an event of many names nobody. */
const unnamed = (g: OfficialGame, userId: string): string | null => (g.stage || g.competitors.length === 2 ? stageOnly(g, hidesScores(userId)) : null);
function nameOf(g: OfficialGame, userId: string): string {
    const only = unnamed(g, userId);
    if (only) return only;
    const sides = g.competitors.map(c => c.name);
    if (sides.length === 2 && sides.every(n => n && !officialGames.undecided(n))) return tidy(sides.join(' v '));
    return safeTitle([g.title, g.session].filter(Boolean).join(': '), 'your game');
}
/** Both sides' badges as ESPN serves them to anyone, for the app to draw beside the words; none when a side has none, or may not be named. */
function badgesOf(g: OfficialGame, userId: string): { badges?: string[] } {
    const logos = g.competitors.map((c: GameMeta['competitors'][number]) => c.logo).filter(l => typeof l === 'string' && /^https:\/\/a\.espncdn\.com\/[^\s"<>]{1,300}$/.test(l)) as string[];
    return g.competitors.length === 2 && logos.length === 2 && !unnamed(g, userId) ? { badges: logos } : {};
}

// ---- on which channel, set to record, or on screen already
async function cardsFor(userId: string, now: number): Promise<Card[] | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const id = Number(userId);
        const page = sportFront.front({ userId: id, now, events: () => sportsEvents.eventsResponse({ reach: true, userId: id, now }), ended: leagues => sportsEvents.endedEvents({ leagues, userId: id, now }) });
        return await Promise.race([page.then(p => p.games as Card[]), new Promise<null>(done => { timer = setTimeout(() => done(null), stubs.cardMs()); })]);
    } catch (err) {
        console.warn('[Alerts] The Sport page could not say which channel has a game:', (err as Error).message);
        return null;
    } finally { clearTimeout(timer); }
}
type Player = ReturnType<typeof transcodeSession.getAllSessions>[number];
/** Those of these players that are this account's, by itself or by a paired device, and playing. */
function playing<P extends Pick<Player, 'owner' | 'standby' | 'paused' | 'idleMs'>>(userId: string, players: P[]): P[] {
    const mine = new Set([`user:${userId}`, ...dbNow().prepare<[string], { id: string }>('SELECT id FROM devices WHERE user_id = ?').all(userId).map(d => `device:${d.id}`)]);
    return players.filter(s => s.owner && mine.has(s.owner) && !s.standby && !s.paused && s.idleMs < MIN);
}
/** The channels (stable ids) this account's devices are playing now. */
const onScreen = (userId: string): Set<string> => new Set(playing(userId, transcodeSession.getAllSessions()).map(s => stableChannelId(s.url)).filter(id => typeof id === 'string'));
/** Tests put their own Sport page and players here. */
export const stubs = { cardsFor, onScreen, cardMs: () => tuning.cardMs };

const pages = new Map<string, Promise<Card[] | null>>();
const fresh = (): void => pages.clear();
/** The same for "starting soon" and Remind me. */
async function startingWords(kind: string, items: GameItem[], userId: string, now: number): Promise<Words | null> {
    // once a look for an account: several devices, and Remind me beside "starting soon", ask the same
    if (!pages.has(userId)) pages.set(userId, stubs.cardsFor(userId, now));
    const cards = await pages.get(userId)!, screen = stubs.onScreen(userId);
    const games = items.map(i => ({ game: officialGames.game(i.game)!, card: cards?.find(c => c.id === i.game) }))
        .filter(({ card }) => !card?.channels?.some(c => c.stableId && screen.has(c.stableId)));
    if (!games.length) return null;
    if (games.length > 1) {
        return { title: `${games.length} games starting soon`, body: cap(`${several(games.map(({ game }) => `${nameOf(game, userId)} at ${clock(game.start)}`))}.`),
            about: { kind, count: games.length }, category: 'GAMES' };
    }
    const { game, card } = games[0]!, watch = Boolean(card?.channels?.length), records = Boolean(card?.recording && !card.recording.clashesWith?.length);
    // with no card (the page could not be read, or lacks the game) nothing is claimed, and there is no button
    const more = !card ? '' : records ? ' Set to record.' : watch ? '' : ' None of your channels lists it.';
    return { title: cap(nameOf(game, userId)), body: `Starts at ${clock(game.start)}.${more}`, about: { kind, gameId: game.id, ...badgesOf(game, userId) },
        category: !watch ? 'GAME' : records ? 'GAME_WATCH' : 'GAME_WATCH_RECORD' };
}

/** Still to come, at about the start the alert was made for. */
function stillStarts(i: GameItem, now: number): OfficialGame | null {
    const g = officialGames.game(i.game);
    return g && timed(g) && Math.abs(g.start - i.start) < MOVED_MS && g.start > now && played([g]).length ? g : null;
}
const reminded = (userId: string, gameId: string): boolean => Boolean(dbNow().prepare('SELECT 1 FROM game_reminders WHERE user_id = ? AND game_id = ?').get(userId, gameId));

// ---- the kinds
const starting: Kind<GameItem> = {
    id: 'gameStarting', group: 'games', adminOnly: false, mergeMs: 1 /* those of one look */, category: 'GAME',
    still(i, userId, now) { const g = stillStarts(i, now); return Boolean(g && followers()(userId)(g)); },
    words: (items, userId, now) => startingWords('gameStarting', items, userId, now)
};
const reminder: Kind<GameItem> = {
    id: 'gameReminder', group: 'games', adminOnly: false, asked: true, mergeMs: 1, category: 'GAME',
    still: (i, userId, now) => Boolean(stillStarts(i, now)) && reminded(userId, i.game),
    words: (items, userId, now) => startingWords('gameReminder', items, userId, now)
};
/** May it be said that this game is not played after all? Of a final, or one of a series, that can mean that it was not needed:
 * another game's result. One ESPN gives no stage may be one, so of that only who asked for it hears, with scores shown. */
const mayCallOff = (g: OfficialGame, userId?: string): boolean => ordinary(g) || Boolean(userId && !g.stage?.trim() && reminded(userId, g.id) && !hidesScores(userId));
/** What to say of a game that was as in `from`; null: nothing. With no account: what anyone may hear. */
function newsOf(from: Shape, g: OfficialGame, userId?: string): string | null {
    const wasOff = officialGames.isOff(from.state), when = `${day(g.start)}, ${clock(g.start)}`;
    if (officialGames.isOff(g.state)) {
        if (from.state === g.state) return null; // put off again: nothing new
        if (g.state === 'postponed') return 'postponed';
        return mayCallOff(g, userId) && (g.startKnown || g.was.length > 0) ? 'called off' : null;
    }
    if (!open(g) || !played([g]).length) return null;
    if (from.state === 'cancelled' && !mayCallOff(g, userId)) return null; // needed after all: as telling
    if (wasOff) return g.startKnown ? `on again: ${when}` : null;
    const moved = Math.abs(g.start - from.start) >= MOVED_MS;
    if (!g.startKnown) return moved && from.settled ? 'moved, with no new time yet' : null;
    return moved || !from.settled ? `now ${when}` : null;
}
/** What this account last heard of a game, before this alert: where the last change it was sent went to, or how it was before the first. */
function heard(userId: string, first: GameItem, alertId: number): Shape {
    const before = dbNow().prepare<[string, number, string], { item: string; sent: number }>(`SELECT i.value AS item, EXISTS (SELECT 1 FROM alert_sends s WHERE s.alert_id = a.id AND s.state = 'sent') AS sent
        FROM alerts a, json_each(a.items) i WHERE a.user_id = ? AND a.kind = 'gameChanged' AND a.id < ? AND json_extract(i.value, '$.game') = ? ORDER BY a.id, i.key`)
        .all(userId, alertId, first.game).map(r => ({ item: JSON.parse(r.item) as GameItem, sent: r.sent === 1 }));
    return before.findLast(b => b.sent)?.item.to ?? (before[0]?.item ?? first).from!;
}
const changed: Kind<GameItem> = {
    id: 'gameChanged', group: 'games', adminOnly: false, mergeMs: 1, category: 'GAME_CHANGED',
    still(i, userId) {
        const g = officialGames.game(i.game);
        return Boolean(g && (reminded(userId, g.id) || followers()(userId)(g)));
    },
    words(items, userId, _now, alertId) {
        // held through the night it may have changed twice: from what was heard last to how it is. Not while a later change
        // is still to be told by itself; one too small for that is said here
        const news = new Map<string, string>();
        for (const last of new Map(items.map(i => [i.game, i])).values()) {
            const g = officialGames.game(last.game)!, text = newsOf(last.to!, g, userId) ? null : newsOf(heard(userId, items.find(i => i.game === last.game)!, alertId), g, userId);
            if (text) news.set(g.id, text);
        }
        const games = [...news.keys()].map(g => officialGames.game(g)!), what = (g: OfficialGame): string => news.get(g.id)!;
        if (!games.length) return null;
        if (games.length > 1) return { title: `${games.length} games changed`, body: cap(`${several(games.map(g => `${nameOf(g, userId)}: ${what(g)}`))}.`), about: { kind: 'gameChanged', count: games.length } };
        const text = what(games[0]!);
        return { title: cap(nameOf(games[0]!, userId)), body: cap(`${text}.`), about: { kind: 'gameChanged', gameId: games[0]!.id, ...badgesOf(games[0]!, userId) } };
    }
};
const weekendGames = ({ from, to }: WeekendItem, follows: Follower, now: number): OfficialGame[] => played(between(Math.max(from, now), to).filter(g => timed(g) && follows(g)));
const weekend: Kind<WeekendItem> = {
    id: 'sportWeekend', group: 'games', adminOnly: false, mergeMs: 1, category: 'WEEKEND',
    still: (i, userId, now) => weekendGames(i, followers()(userId), now).length > 0,
    words(items, userId, now) {
        const games = weekendGames(items[0]!, followers()(userId), now);
        return { title: 'Your sports this weekend', body: cap(`${several(games.map(g => `${nameOf(g, userId)}, ${day(g.start, false)} ${clock(g.start)}`))}.`), about: { kind: 'sportWeekend', count: games.length } };
    }
};

/** Friday 6 pm to the end of Sunday, by the server's clock; null outside the hours it is told in. */
function weekendNow(now: number): { key: string; from: number; to: number } | null {
    const from = new Date(now);
    if (from.getDay() !== 5) return null;
    from.setHours(18, 0, 0, 0);
    if (now < from.getTime() || now >= from.getTime() + WEEKEND_LATE_MS) return null;
    const to = new Date(from);
    to.setDate(to.getDate() + 3); to.setHours(0, 0, 0, 0);
    return { key: `weekend:${from.getFullYear()}-${from.getMonth() + 1}-${from.getDate()}`, from: from.getTime(), to: to.getTime() };
}

let tidied = 0;
/** What changed, against what was last told of it. The first time: how things are is what is known. */
function changes(now: number, users: string[], follows: (userId: string) => Follower, seen: (key: string) => boolean): Fact<GameItem>[] {
    const out: Fact<GameItem>[] = [], db = dbNow(), first = !seen(`baseline:${id}`);
    if (Math.abs(now - tidied) > DAY) {
        tidied = now;
        for (const u of users) reminders(u, now);
        // one that is off is kept until it has a new day
        db.prepare(`DELETE FROM alert_games WHERE game_id NOT IN (SELECT id FROM sport_games WHERE start >= ?) AND NOT (at >= ? AND json_extract(known, '$.state') IN ('postponed', 'cancelled'))`).run(now - 7 * DAY, now - KEEP_OFF_MS);
    }
    const held = new Map(db.prepare<[], { game_id: string; known: string; at: number; seen: string; since: number }>('SELECT * FROM alert_games').all().map(h => [h.game_id, h]));
    const put = db.prepare('INSERT OR REPLACE INTO alert_games (game_id, known, at, seen, since) VALUES (?, ?, ?, ?, ?)');
    db.transaction(() => {
        for (const r of changedSince(now - DAY)) {
            const is: Shape = { start: r.start, settled: r.settled === 1, state: r.state === 'unknown' ? 'scheduled' : r.state }, text = JSON.stringify(is), h = held.get(r.id);
            if (first) { put.run(r.id, text, now, text, now); continue; }
            if (!h) { put.run(r.id, JSON.stringify({ start: (JSON.parse(r.was) as number[])[0] ?? r.start, settled: true, state: 'scheduled' }), now, text, now); continue; }
            // written down for whoever it is for: that is what is known, also when it has changed again since
            if (h.known !== h.seen && seen(`changed:${r.id}:${h.at}:${h.seen}`)) { h.known = h.seen; h.at = now; put.run(r.id, h.known, now, h.seen, h.since); }
            if (h.seen !== text) { put.run(r.id, h.known, h.at, text, now); continue; }
            if (h.known === text || now - h.since < SETTLE_MS || (is.state !== 'scheduled' && !officialGames.isOff(is.state))) continue;
            const from = JSON.parse(h.known) as Shape, g = officialGames.game(r.id)!, key = `changed:${r.id}:${h.at}:${text}`;
            const due = Math.min(from.start, r.start) <= now + DUE_MS && (officialGames.isOff(from.state) || from.start > now - PAST_MS) && (r.start > now || officialGames.isOff(is.state));
            const all = newsOf(from, g) !== null, some = all ? users : users.filter(u => newsOf(from, g, u) !== null);
            if (!all && !some.length) continue; // and what was told last stands: a delay that creeps adds up
            if (!due) { put.run(r.id, text, now, text, h.since); continue; }
            out.push({ key, kind: changed.id, item: { game: r.id, start: r.start, from, to: is }, users: some.filter(u => reminded(u, g.id) || follows(u)(g)),
                expiresAt: officialGames.isOff(r.state) ? Math.max(r.start, now + 12 * HOUR) : r.start });
        }
    })();
    return out;
}

/** Everything there is to tell now, told before or not (alerts.mts knows). */
function facts(now: number, { users }: Listeners): Fact[] {
    const out: Fact[] = [], follows = followers(), db = dbNow();
    const at = db.prepare<[string], { at: number }>('SELECT at FROM alert_facts WHERE key = ?'), seen = (key: string): boolean => Boolean(at.get(key));
    // told at about this start: one that slips by minutes is not starting anew each time
    const starts = db.prepare<[string, string], { key: string }>('SELECT key FROM alert_facts WHERE key >= ? AND key < ?');
    const told = (prefix: string, start: number): boolean => starts.all(`${prefix}:`, `${prefix};`).some(r => Math.abs(Number(r.key.slice(prefix.length + 1)) - start) < AGAIN_MS);

    // what starts soon
    const soon = played(between(now + 1, now + BEFORE_MS + TOGETHER_MS + 1).filter(timed)), due = (g: OfficialGame): boolean => g.start - BEFORE_MS <= now;
    for (const user of soon.length ? users : []) {
        const asked = soon.filter(g => reminded(user, g.id)), keyOf = (g: OfficialGame, kind = 'start'): string => `${kind}:${user}:${g.id}`;
        for (const g of asked.filter(g => due(g) && !told(keyOf(g, 'remind'), g.start))) out.push({ key: `${keyOf(g, 'remind')}:${g.start}`, kind: reminder.id, item: { game: g.id, start: g.start }, users: [user], expiresAt: g.start, urgent: true });
        const own = soon.filter(g => !asked.includes(g) && follows(user)(g) && !told(keyOf(g), g.start)), first = own.find(due);
        for (const g of first ? own.filter(g => g.start <= first.start + TOGETHER_MS) : []) out.push({ key: `${keyOf(g)}:${g.start}`, kind: starting.id, item: { game: g.id, start: g.start }, users: [user], expiresAt: g.start });
    }

    out.push(...changes(now, users, follows, seen));

    const w = weekendNow(now);
    if (w && !seen(w.key)) {
        const item = { from: w.from, to: w.to };
        out.push({ key: w.key, kind: weekend.id, item, users: users.filter(u => weekendGames(item, follows(u), now).length), expiresAt: w.to - DAY });
    }
    return out;
}

const id = 'games', kinds: Kind[] = [starting, reminder, changed, weekend];
export { id, kinds, facts, fresh, playing, remind, reminders, badgesOf, nameOf, played, timed };
