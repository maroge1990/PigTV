/**
 * How an app alert names a game or a programme (C-AD). It never gives away a result, whatever Hide scores says; with it on,
 * nor who reached a finals game, since that is another game's result. A feed's or a guide's own words are not trusted for
 * either: a stage becomes one of the fixed names here, and a title is used only when nothing in it could be a result.
 *
 * A name that starts with "your" is not one: `cap` it where it starts a sentence.
 */
import * as sqlite from '../db/sqlite.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';

/** Stages that say nothing of an earlier result: a game in one is named by its sides even with scores hidden. */
const REGULAR = /^(?:(?:round|week|matchday|match day|game ?week) \d{1,2}|\d{1,2}(?:st|nd|rd|th) (?:test|match|odi|t20i?|one-day international|twenty20 international)|group (?:[a-z]|\d{1,2}|stage))$/i;
/** Every other stage, in our words: the first of these in ESPN's own. */
const FINALS: [RegExp, string][] = [
    [/super bowl/i, 'your Super Bowl'], [/world series/i, 'your World Series game'], [/stanley cup/i, 'your Stanley Cup game'],
    [/grand final/i, 'your grand final'], [/preliminary final/i, 'your preliminary final'], [/qualifying final/i, 'your qualifying final'], [/elimination final/i, 'your elimination final'],
    [/semi/i, 'your semi-final'], [/quarter/i, 'your quarter-final'], [/round of \d/i, 'your knockout game'], [/play-?\s?in\b/i, 'your play-in game'], [/play-?\s?off/i, 'your play-off'],
    [/wild ?card/i, 'your wild card game'], [/divisional/i, 'your divisional game'], [/conference championship/i, 'your conference championship'],
    [/eliminator/i, 'your eliminator'], [/qualifier/i, 'your qualifier'], [/finals\b/i, 'your finals game'], [/final\b/i, 'your final']
];

/** The account's Hide scores; on when it cannot be read. */
function hidesScores(userId: string): boolean {
    try {
        const { spoilerFree } = sportPagePrefs.follows(Number(userId)); // (which takes what it cannot read for "off")
        const row = sqlite.getDb().prepare<[number], { value: string }>('SELECT value FROM sport_follows WHERE user_id = ?').get(Number(userId));
        return row ? (JSON.parse(row.value) as { spoilerFree?: unknown }).spoilerFree === true : spoilerFree;
    } catch { return true; }
}
/** Competitions with no finals: a game of theirs without a stage is an ordinary one. In any other it may be a final ESPN did not call one. */
const NO_FINALS = /^espn:(?:soccer\/(?:eng|esp|fra|ger|sco|eng\.w)\.1|rugby\/(?:180659|244293)|racing\/[a-z0-9-]+):/;
/** What to call a game when its sides may not be named; null: they may. No game: its fixture is not there to ask. */
function stageOnly(game: { id: string; stage?: string | null | undefined } | null, hidden: boolean): string | null {
    if (!hidden) return null;
    const stage = game?.stage?.trim();
    if (!game || !stage) return game && NO_FINALS.test(game.id) ? null : 'your game';
    if (REGULAR.test(stage)) return null;
    const found = FINALS.map(([re, name]) => ({ at: stage.search(re), name })).filter(f => f.at >= 0);
    return found.length ? found.reduce((a, b) => (b.at < a.at ? b : a)).name : 'your game';
}

/** Surely not a final, nor one of a series: what becomes of it says nothing of another game. */
const ordinary = (game: { id: string; stage?: string | null | undefined }): boolean => stageOnly(game, true) === null;

/** Two numbers with a score's mark between them, however it is written: "3-1", "3:1", "102 – 98", "15.12.102", "5/120", "3 to 1". */
const SCORE = /\d\s*(?:[-\u2010-\u2015\u2212:./]|to|all)\s*\d|\b\d+[- ](?:all|nil|love)\b|\bnil\b/i;
/** Words a result is told in. Some are in the names of programmes: those are not named either. */
const RESULT = new RegExp('\\b(?:' + ['win', 'wins', 'won', 'winners?', 'winning', 'beat', 'beats', 'beaten', 'beating', 'defeat\\w*', 'lose', 'loses', 'lost', 'losing', 'loss', 'losers?', 'draws?', 'drew', 'drawn', 'tie[sd]?',
    'victor\\w*', 'triumph\\w*', 'thrash\\w*', 'hammer(?:s|ed)', 'crush\\w*', 'rout(?:s|ed)?', 'edges?', 'edged', 'stun\\w*', 'upsets?', 'downs', 'downed', 'sinks?', 'sank', 'overcomes?', 'overcame', 'survives?', 'survived',
    'advanc\\w*', 'progress(?:es|ed)', 'qualif(?:y|ies|ied)', 'through to', 'reach(?:es|ed)?', 'eliminat\\w*', 'knocks?', 'knocked', 'relegat\\w*', 'promoted', 'clinch\\w*', 'crowned', 'premiers', 'champions?(?! (?:league|cup|trophy))',
    'penalt\\w*', 'shoot-?outs?', 'extra[- ]time', 'overtime', 'golden point', 'comebacks?', 'claim(?:s|ed)?', 'flag', 'premierships?', 'too (?:good|strong|classy|hot)', '(?:last|final) (?:four|eight|sixteen|\\d+)', 'books?', 'booked', 'cruis\\w*', 'storm(?:s|ed)', 'march(?:es|ed)? (?:on|into)', 'see(?:s)? off', 'saw off', 'h[eo]lds? off', 'into (?:the )?(?:final|semi|quarter|decider)\\w*', 'seals?', 'sealed', 'snatch\\w*', 'title', 'trophy', 'results?', 'scores?', 'scored', 'full[- ]time', 'highlights?', 'by \\d+'].join('|') + ')\\b', 'i');

const tidy = (text: unknown): string => {
    const letters = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
    return letters.length > 80 ? `${letters.slice(0, 79).join('').trimEnd()}…` : letters.join('');
};
/** Numbers that count something else; what is left of two may be "Cats 102 Blues 98". */
const COUNTED = /\b(?:season|series|episode|ep|part|round|week|day|formula|chapter)\.? ?\d+\b/gi;
const carriesResult = (text: string): boolean => {
    const plain = text.replace(/\b9-1-1\b/g, ''); // the programme
    return SCORE.test(plain) || RESULT.test(plain) || (plain.replace(COUNTED, '').match(/\b\d{1,3}\b/g) ?? []).length > 1;
};
/** A guide's or a feed's own title, or `instead` when there is none or it may carry a result: strict, so a few harmless ones go too. */
function safeTitle(title: unknown, instead: string): string {
    const text = String(title ?? '').normalize('NFKC');
    return !text.trim() || carriesResult(text) ? instead : tidy(text);
}
/** "A, B and 2 more"; '' when none of them has a name of its own. A name said twice, or none at all, is one of the "more". */
function several(names: string[]): string {
    const own = [...new Set(names)].filter(n => n !== 'your recording' && n !== 'your game');
    const shown = own.length === names.length && own.length <= 3 ? own : own.slice(0, 2), more = names.length - shown.length;
    if (!shown.length) return '';
    const all = more ? [...shown, `${more} more`] : shown;
    return all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`;
}
const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const plain = (text: string): string => text.replace(/[\u202f\u00a0]/g, ' ');
/** By the server's clock (TZ), as quiet hours are: "7:50 pm", and "Sat 26 Dec". */
const clock = (at: number): string => plain(new Date(at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase());
const day = (at: number, long = true): string => plain(new Date(at).toLocaleDateString('en-AU', { weekday: 'short', ...(long ? { day: 'numeric', month: 'short' } : {}) }).replace(',', ''));

export { hidesScores, stageOnly, ordinary, safeTitle, tidy, several, cap, clock, day };
