/**
 * The app alert for a game a recording rule wants and no channel lists (C-AD; Mark, 24 Dec 2026), the day before it starts.
 *
 * Which games those are is what the last pass of the rules found (recordingRules.unlistedGames), asked again as the alert is
 * sent: one listed or booked meanwhile is left out. With alerts off (no push key) nobody asks.
 */
import * as officialGames from './officialGames.mts';
import type { OfficialGame } from './officialGames.mts';
import * as recordingRules from './recordingRules.mts';
import { badgesOf, nameOf, played, timed } from './alertGames.mts';
import { cap, clock, day, several } from './alertWords.mts';
import type { Fact, Kind, Listeners } from './alerts.mts';

const HOUR = 3600e3;
const MERGE_MS = 30 * 60e3;
/** When it is told, by the server's clock: 24 hours before; for a game that starts at night (from `night` to `morning`), at `evening` the day before. */
const TOLD = { hoursBefore: 24, night: 22, morning: 8, evening: 18 };
function toldAt(start: number): number {
    const d = new Date(start), hour = d.getHours();
    if (hour >= TOLD.morning && hour < TOLD.night) return start - TOLD.hoursBefore * HOUR;
    d.setDate(d.getDate() - 1); d.setHours(TOLD.evening, 0, 0, 0);
    return d.getTime();
}

/** `game`: the game's own alerts ("starting soon") take the place of this one on the device. */
interface Item { game: string }
interface Wanted { game: OfficialGame; users: Set<string>; /** a rule nobody made: admins hear of it */ nobodys: boolean }

function wanted(now: number): Map<string, Wanted> {
    const out = new Map<string, Wanted>();
    for (const { gameId, createdBy } of recordingRules.unlistedGames()) {
        const game = out.get(gameId)?.game ?? officialGames.game(gameId);
        if (!game || !timed(game) || game.start <= now || now < toldAt(game.start)) continue;
        const one = out.get(gameId) ?? { game, users: new Set<string>(), nobodys: false };
        if (createdBy === null) one.nobodys = true; else one.users.add(String(createdBy));
        out.set(gameId, one);
    }
    const there = new Set(played([...out.values()].map(w => w.game)).map(g => g.id)); // not one ESPN has dropped
    for (const id of out.keys()) if (!there.has(id)) out.delete(id);
    return out;
}

/** "tomorrow 7:30 am", by the server's clock. */
function when(start: number, now: number): string {
    const days = [0, 1].map(n => { const d = new Date(now); d.setDate(d.getDate() + n); return d.toDateString(); }).indexOf(new Date(start).toDateString());
    return `${['today', 'tomorrow'][days] ?? day(start)} ${clock(start)}`;
}

const noChannel: Kind<Item> = {
    id: 'gameNoChannel', group: 'recordings', adminOnly: false, mergeMs: MERGE_MS, category: 'GAME',
    still({ game }, userId, now, admin) {
        const w = wanted(now).get(game);
        return Boolean(w && w.game.start > now && (w.users.has(userId) || (w.nobodys && admin)));
    },
    words(items, userId, now) {
        const games = [...new Set(items.map(i => i.game))].map(id => officialGames.game(id)!).sort((a, b) => a.start - b.start);
        const said = games.map(g => `${nameOf(g, userId)}, ${when(g.start, now)}`);
        if (games.length > 1) return { title: `${games.length} games with no channel`, body: cap(`${several(said)}. Your record rules will record any that a channel lists in time.`), about: { kind: 'gameNoChannel', count: games.length } };
        return { title: 'No channel found', body: cap(`${said[0]}. No channel lists it yet, so your record rule can’t record it. It will if one does in time.`),
            about: { kind: 'gameNoChannel', gameId: games[0]!.id, ...badgesOf(games[0]!, userId) } };
    }
};

/** Everything there is to tell now, told before or not (alerts.mts knows): once a game for each account, and again if it is put off to another day. */
function facts(now: number, { admins }: Listeners): Fact<Item>[] {
    return [...wanted(now)].flatMap(([id, w]) => [...new Set([...w.users, ...(w.nobodys ? admins : [])])]
        .map(user => ({ key: `nochannel:${id}:${new Date(w.game.start).toDateString()}:${user}`, kind: noChannel.id, item: { game: id }, users: [user], expiresAt: w.game.start })));
}

const id = 'noChannel', kinds = [noChannel];
export { id, kinds, facts };
