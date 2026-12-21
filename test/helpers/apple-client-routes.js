'use strict';
// Every route a shipped Apple build calls, legacy ones included (kept by hand, never derived from the spec).
// test/api-404.test.js asks each one of the real server and fails if it falls through to the generic 404;
// test/openapi-contract.test.js requires each one to be an operation of api/openapi.yaml.
//
// #291 (17 Nov 2026): builds in use in the last 30 days are 101, 149 and 246 (production's devices). No build calls
// `/api/version` or `/api/library/channels` (the web app still does), so they left this list; `/api/sources`,
// `/api/library/recent` and `/api/sports/dashboard` stay while 101 or 149 is in use (Apple 193 stopped calling them).
module.exports = [
    ['GET', '/api/info'], ['GET', '/api/sports/pages/f1'], ['GET', '/api/sports/pages/nfl'], ['GET', '/api/sports/pages/cricket'], ['GET', '/api/sports/pages/league/AFL'], ['GET', '/api/sports/pages/events?league=UFC'], ['GET', '/api/sports/pages/preferences'], ['PUT', '/api/sports/pages/preferences'], ['GET', '/api/sports/follows'], ['PUT', '/api/sports/follows'], ['GET', '/api/sports/catalog'], ['GET', '/api/sports/names/search?q=sydney'],
    ['POST', '/api/auth/login'], ['GET', '/api/auth/me'],
    ['POST', '/api/devices/pair/start'], ['GET', '/api/devices/pair/poll'],
    ['GET', '/api/sources'],
    ['GET', '/api/library/categories'], ['GET', '/api/library/categories?all=1'], ['PUT', '/api/me/guide-categories'],
    ['GET', '/api/library/favourites'], ['GET', '/api/library/guide'], ['GET', '/api/library/guide/version'],
    ['GET', '/api/logo/0123456789abcdef0123456789abcdef'],
    ['POST', '/api/favorites'], ['DELETE', '/api/favorites'],
    ['POST', '/api/playback/resolve'], ['GET', '/api/playback/conflict'], ['POST', '/api/playback/conflict/decline'],
    ['POST', '/api/playback/client-event'],
    ['GET', '/api/playback/some-session-id/terminal-status'],
    ['GET', '/api/recordings'], ['GET', '/api/recordings/scheduled'], ['POST', '/api/recordings/schedule'],
    // #358 (Apple 366): Record's Extra time reads the usual padding.
    ['GET', '/api/settings'],
    ['GET', '/api/recordings/1/playback'], ['GET', '/api/recordings/1/media.mp4'], ['GET', '/api/recordings/1/markers'],
    // #48: what Apple 149 calls that the list had missed (resume position, ad detection, removals, warming, recents).
    ['GET', '/api/library/recent'], ['GET', '/api/recordings/1/position'], ['PUT', '/api/recordings/1/position'],
    ['POST', '/api/recordings/1/detect-ads'], ['DELETE', '/api/recordings/scheduled/1'], ['POST', '/api/recordings/scheduled/1/cancel'], ['POST', '/api/recordings/scheduled/1/choose/checked'], ['DELETE', '/api/recordings/1'],
    ['POST', '/api/playback/warm'],
    // #37 (0468): the player says a live play is paused or resumed.
    ['POST', '/api/playback/abc/pause'],
    ['GET', '/api/proxy/stream'],
    ['GET', '/api/transcode/abc/stream.m3u8'], ['GET', '/api/transcode/abc/master.m3u8'], ['GET', '/api/transcode/abc/seg_0.ts'],
    ['DELETE', '/api/playback/abc'],
    // 0148 (C-I): the Sport tab and the Home screen's "Sport now & next" row.
    ['GET', '/api/sports/events'],
    ['GET', '/api/sports/dashboard'], ['GET', '/api/sports/preferences'], ['PUT', '/api/sports/preferences'], ['GET', '/api/sports/front'],
    // #21 (C-Z): the new Sport front page's banners.
    ['GET', '/api/sports/front/banners'],
    // #437 (C-AC): Upcoming to the end of each followed season, paged.
    ['GET', '/api/sports/upcoming'],
    // 0168 (C-K): licence reminders.
    ['GET', '/api/providers/reminders'],
    // 0218 (C-L, R3): watch a recording from the start while it records.
    ['GET', '/api/recordings/1/watch'], ['GET', '/api/recordings/1/live/master.m3u8'],
    ['GET', '/api/recordings/1/live/stream.m3u8'], ['GET', '/api/recordings/1/live/e1/init.mp4'],
    // 0219 (C-M, R5): recording rules.
    ['GET', '/api/recordings/rules'], ['POST', '/api/recordings/rules'],
    ['PUT', '/api/recordings/rules/1'], ['DELETE', '/api/recordings/rules/1'],
    // Apple 91–92 (#200): Settings › Sport (C-U names, suggestions) and "Record this one instead" (C-M, 0410).
    ['GET', '/api/sports/names'], ['GET', '/api/sports/suggestions'], ['POST', '/api/sports/suggestions/decline'],
    ['POST', '/api/recordings/scheduled/1/choose'],
    // 0444 (C-M, #49): "Change recording": a schedule's start-early / finish-late minutes.
    ['PUT', '/api/recordings/scheduled/1'],
    // #57 (C-Y): search from the top bar of every page (D-66).
    ['GET', '/api/library/search?q=news'],
    // #378: the scrubbing preview's thumbnail sheets of a finished recording.
    ['GET', '/api/recordings/1/thumbnails'], ['GET', '/api/recordings/1/thumbnails/0123abcd/0.jpg'],
    // 1.6.2 (#329, C-M): "Record on B instead": the Record pop-up moves a game's schedule to another channel or quality.
    ['POST', '/api/recordings/scheduled/1/move']
];
