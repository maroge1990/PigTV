/**
 * #195 (D-41, D-42): the International groups (football's Internationals, cricket's men's and women's internationals)
 * show tournaments in full, and tours, qualifiers and friendlies only for the nations an account follows; everything
 * when the account follows no nation of that group.
 *
 *   isGroup(league)                       one of the four groups
 *   isTournament({ league, id, competition })  football by its ESPN feed (the game id carries it), cricket by its series
 *                                         name (an ICC event: a World Cup, the Champions Trophy, the World Test
 *                                         Championship final)
 *   followsNation(league, names)          whether any of the account's followed names is a team of the group: of its stored
 *                                         roster (sportsFixtures.teamsOf) or of its stored games (#546: cricket's roster is
 *                                         only who plays in the next three days)
 *   playsFor(league, names, sides)        whether one of a game's sides (each of its names) is a followed nation's. In
 *                                         Women's Cricket "Australia" is "Australia Women"
 */
import * as sportsFixtures from './sportsFixtures.mts';
import * as officialGames from './officialGames.mts';
import * as sqlite from '../db/sqlite.mts';
const GROUPS = new Set(['Internationals', "Women's Internationals", 'Cricket', "Women's Cricket"]);
const ICC_EVENT = /\b(?:ICC|World Cup|Champions Trophy|World Test Championship)\b/i;

const isGroup = (league: string) => GROUPS.has(league);

function isTournament({ league, id, competition }: { league?: string | undefined; id?: string | null | undefined; competition?: string | null | undefined }) {
    if (league === 'Cricket' || league === "Women's Cricket") return typeof competition === 'string' && ICC_EVENT.test(competition);
    const path = /^espn:(soccer\/[^:]+):/.exec(String(id || ''))?.[1];
    return Boolean(path) && sportsFixtures.INTERNATIONAL_PATHS.tournaments.has(path!);
}

const norm = (s: unknown) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const nation = (league: string, s: unknown) => (league === "Women's Cricket" ? norm(s).replace(/ women$/, '') : norm(s));

/** The names of a roster's team that a followed nation may be. */
export type RosterTeam = { displayName?: string | null; shortDisplayName?: string | null; name?: string | null; abbreviation?: string | null } | null | undefined;

/** The group's teams: its stored roster and its stored games' sides, read only from an open database (a pure caller, such as a page's unit test, has none). */
function storedRoster(league: string): RosterTeam[] {
    try { return sqlite.isOpen() ? [...sportsFixtures.teamsOf(league), ...officialGames.sidesOf(league).map(name => ({ name }))] : []; } catch { return []; }
}

function followsNation(league: string, names: readonly string[] | null | undefined, roster: RosterTeam[] = storedRoster(league)) {
    const wanted = new Set((names || []).map(n => nation(league, n)).filter(Boolean));
    if (!wanted.size) return false;
    return roster.some(t => (['displayName', 'shortDisplayName', 'name', 'abbreviation'] as const).some(k => wanted.has(nation(league, t?.[k]))));
}

function playsFor(league: string, names: readonly string[] | null | undefined, sides: readonly (readonly unknown[])[]) {
    const wanted = new Set((names || []).map(n => nation(league, n)).filter(Boolean));
    return sides.some(side => side.some(name => wanted.has(nation(league, name))));
}

export {
    isGroup, isTournament, followsNation, playsFor, storedRoster, GROUPS
};
