/**
 * #193 (D-41): the sports an account can follow and the leagues inside each, in the order Settings offers them. Only
 * leagues with a fixture source are listed (D-41 point 8: games come only from fixtures); #195 widens the list to the
 * curated catalogue (PRODUCT.md › Sport › Following) and #196/#197 add the leagues whose feeds are still to come.
 * #197 adds tennis, golf, UFC, IndyCar and NASCAR Cup.
 * Leagues are sportsClassify's canonical names, as everywhere else; #195 groups them under headings, and a few show a
 * label of their own (the two "International (men)" are cricket's 'Cricket' and football's 'Internationals').
 */
export interface CatalogSport { sport: string; groups: { heading: string | null; leagues: string[] }[] }
export interface PublicSport { sport: string; leagues: { league: string; label: string; heading: string | null }[] }
const CATALOG: CatalogSport[] = [
    { sport: 'Australian football', groups: [{ heading: null, leagues: ['AFL', 'AFLW'] }] },
    { sport: 'Football', groups: [
        { heading: 'Domestic leagues', leagues: ['EPL', 'Championship', 'Scottish Premiership', 'La Liga', 'Bundesliga', 'Serie A', 'Ligue 1',
            'Eredivisie', 'MLS', 'A-League'] },
        { heading: 'Domestic cups', leagues: ['FA Cup', 'League Cup'] },
        { heading: 'European club competitions', leagues: ['Champions League', 'Europa League', 'Conference League'] },
        { heading: "Women's", leagues: ['WSL', 'A-League Women'] },
        { heading: 'International', leagues: ['Internationals', "Women's Internationals"] }] },
    // 'Cricket' is the men's internationals (tours and ICC events), "Women's Cricket" the women's (#195, D-41).
    { sport: 'Cricket', groups: [
        { heading: 'International', leagues: ['Cricket', "Women's Cricket"] },
        { heading: 'Franchise', leagues: ['IPL', 'BBL', 'WBBL', 'SA20', 'The Hundred'] },
        { heading: 'Domestic', leagues: ['Sheffield Shield', 'One-Day Cup', 'WNCL'] },
        // #230 (Mark, 4 Nov): everything else (other tours' warm-ups, other countries' domestic cricket, youth), chosen alone.
        { heading: 'Other', leagues: ['Other cricket'] }] },
    { sport: 'Rugby league', groups: [{ heading: null, leagues: ['NRL', 'NRLW'] }] },
    { sport: 'Rugby union', groups: [
        { heading: 'Club', leagues: ['Super Rugby', 'Premiership Rugby', 'Top 14', 'Champions Cup'] },
        { heading: 'International', leagues: ['Rugby Championship', 'Six Nations', 'Rugby World Cup'] }] },
    { sport: 'Basketball', groups: [{ heading: null, leagues: ['NBA', 'NBL', 'WNBA'] }] },
    { sport: 'American football', groups: [{ heading: null, leagues: ['NFL'] }] },
    { sport: 'Ice hockey', groups: [{ heading: null, leagues: ['NHL'] }] },
    { sport: 'Baseball', groups: [{ heading: null, leagues: ['MLB'] }] },
    { sport: 'Motorsport', groups: [{ heading: null, leagues: ['F1', 'IndyCar', 'NASCAR', 'MotoGP', 'Supercars'] }] },
    // #197 (D-41 point 6): a major appears only under Grand Slams or Majors (sportIndividual.mts).
    { sport: 'Tennis', groups: [{ heading: null, leagues: ['Grand Slams', 'ATP Tour', 'WTA Tour'] }] },
    { sport: 'Golf', groups: [{ heading: null, leagues: ['Majors', 'PGA Tour', 'DP World Tour', 'LIV', 'LPGA'] }] },
    { sport: 'Combat', groups: [{ heading: null, leagues: ['UFC'] }] },
    { sport: 'Netball', groups: [{ heading: null, leagues: ['Super Netball'] }] }
];
const LABELS: Record<string, string> = { Cricket: 'International (men)', "Women's Cricket": 'International (women)',
    Internationals: 'International (men)', "Women's Internationals": 'International (women)', NASCAR: 'NASCAR Cup',
    'Other cricket': 'All other cricket' };

/** Every sport with its leagues in order (the headings dropped): what the rest of the server reads. */
const SPORTS = CATALOG.map(s => ({ sport: s.sport, leagues: s.groups.flatMap(g => g.leagues) }));
const SPORT_OF = new Map(SPORTS.flatMap(s => s.leagues.map(l => [l, s.sport] as [string, string])));
const byName = new Map(SPORTS.map(s => [s.sport.toLowerCase(), s]));

/** The catalogue entry for a sport's name (any case), or null. */
function sport(name: unknown): { sport: string; leagues: string[] } | null { return typeof name === 'string' ? byName.get(name.trim().toLowerCase()) || null : null; }
/** The sport a canonical league belongs to, or null when the catalogue does not offer that league. */
function sportOf(league: string): string | null { return SPORT_OF.get(league) || null; }
/** #195: a cricket league (its formats, innings and multi-day windows), not only international cricket. */
function isCricket(league: string): boolean { return SPORT_OF.get(league) === 'Cricket'; }
/** The most hours after its start a cricket match of each format can still be on (its days, for one of several days). */
const MATCH_HOURS: Record<string, number> = { t20: 4.5, odi: 9, 'list-a': 9, test: 120, 'first-class': 120 };
const USUAL_HOURS: Record<string, number> = { F1: 2, MotoGP: 1, NFL: 3.25, NBA: 2.5, AFL: 3, AFLW: 2.5, NRLW: 2, 'Super Netball': 1.5, MLB: 3.25 };
/** The hours a game usually takes (0382); for cricket the most it can. */
const usualHours = (league: string, format?: string | null): number => (isCricket(league) ? MATCH_HOURS[format!] || 12 : SPORT_OF.get(league) === 'Football' ? 2 : USUAL_HOURS[league] || 3);
/** #195: the two International cricket groups, filled from ESPN's series list by its international class. */
const CRICKET_GROUPS = ['Cricket', "Women's Cricket"];
/** Cricket whose matches may run over several days; every other competition plays one-day matches only. */
const isLongCricket = (league: string): boolean => CRICKET_GROUPS.includes(league) || league === 'Sheffield Shield';
/** #230: every cricket match of a series no listed league owns whose own class is not international. */
const OTHER_CRICKET = 'Other cricket';
/** The name Settings shows for a league. */
function labelOf(league: string): string { return LABELS[league] || league; }
/** C-U's catalogue: `[{ sport, leagues: [{ league, label, heading }] }]` (`heading` null where a sport has none). */
function publicCatalog(): PublicSport[] {
    return CATALOG.map(s => ({ sport: s.sport, leagues: s.groups.flatMap(g => g.leagues.map(league => ({ league, label: labelOf(league), heading: g.heading }))) }));
}

// #199: the sports whose followed names are people (D-41 point 5: players, fighters, drivers and riders), not teams.
const PERSON_SPORTS = new Set(['Tennis', 'Golf', 'Combat', 'Motorsport']);
/** 'person' or 'team': what a sport's followed names are. */
function followsOf(sportName: string): 'person' | 'team' { return PERSON_SPORTS.has(sportName) ? 'person' : 'team'; }

export {
    SPORTS, sport, sportOf, isCricket, isLongCricket, MATCH_HOURS, usualHours, labelOf, publicCatalog, followsOf, CRICKET_GROUPS, OTHER_CRICKET
};
