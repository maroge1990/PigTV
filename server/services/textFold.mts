/**
 * One fold for people's and teams' names (D-5, #222): lower case, accents stripped, and the letters that carry no combining
 * mark folded by hand ("Højgaard" ~ "Hojgaard", "Bodø/Glimt" ~ "Bodo/Glimt").
 * NOT for stored keys: sportsClassify.normText and channelMatch.nameKey feed hashed or saved keys and must not change.
 *
 * The TypeScript pilot (restructure phase 0, docs/architecture/typescript.md): an ES module run by Node's type
 * stripping, which CommonJS callers load as require('./textFold.mts').
 */
const FOLD: Readonly<Record<string, string>> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

// The class holds only FOLD's keys, so `?? c` never applies: it is there for the type checker (noUncheckedIndexedAccess).
export const foldText = (s: unknown): string => String(s || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[øæœßłđðþı]/g, (c) => FOLD[c] ?? c);

/** A person's name as follows compare it: no accents, case or punctuation ("Jiří Lehečka" is "jiri lehecka"). */
export const personKey = (name: unknown): string => foldText(name).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
