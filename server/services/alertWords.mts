/**
 * How an app alert names a game or a programme (C-AD): never a score, and with scores hidden never who reached a finals
 * game, since that is another game's result.
 */
import * as sportPagePrefs from './sportPagePrefs.mts';

const KNOCKOUT = /\b(final|semi|quarter|round of \d+|play-?off|knockout|elimination|wild card|divisional|championship|super bowl)/i;
/** Something like "3-1" or "102 – 98" (not "9-1-1", a year or a time). */
const SCORE = /(?<![\d\-–:/.])\d{1,3}\s?[-–]\s?\d{1,3}(?![\d\-–:/.])/;

/** The account's Hide scores; on when it cannot be read. */
function hidesScores(userId: string): boolean {
    try { return sportPagePrefs.follows(Number(userId)).spoilerFree; } catch { return true; }
}
/** The stage alone, for a finals game of an account that hides scores; null: it may be named by its sides. */
function stageOnly(stage: string | null | undefined, hidden: boolean): string | null {
    if (!hidden || !stage || !KNOCKOUT.test(stage)) return null;
    return SCORE.test(stage) ? 'Your game' : stage;
}
/** A guide's or a feed's own title, or `instead` when there is none or it may carry a result. */
function safeTitle(title: unknown, instead: string): string {
    const text = String(title ?? '').replace(/\s+/g, ' ').trim(), letters = Array.from(text);
    if (!text || SCORE.test(text)) return instead;
    return letters.length > 80 ? `${letters.slice(0, 79).join('').trimEnd()}…` : text;
}
function several(names: string[]): string {
    const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
    return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

const plain = (text: string): string => text.replace(/[\u202f\u00a0]/g, ' ');
/** By the server's clock (TZ), as quiet hours are: "7:50 pm", and "Sat 26 Dec". */
const clock = (at: number): string => plain(new Date(at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase());
const day = (at: number, long = true): string => plain(new Date(at).toLocaleDateString('en-AU', { weekday: 'short', ...(long ? { day: 'numeric', month: 'short' } : {}) }).replace(',', ''));

export { hidesScores, stageOnly, safeTitle, several, clock, day };
