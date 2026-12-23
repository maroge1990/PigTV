'use strict';
// #326: iOS fills a monogram disc with its league's colour (SportFrontText.leagueColorName: EPL purple, NFL navy, AFL
// blue, F1 red, cricket green…; others LeagueOther) and a square league badge likewise. The web drew one grey for all.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser } = require('./helpers/sportWeb');
const { css, rulesFor } = require('./helpers/sportCss');

test('a monogram disc and a league badge take the league\'s colour', () => {
    const { V } = browser();
    assert.match(V.badge('Collingwood', null, 26, 'AFL'), /^<span class="disc lg-afl" aria-hidden="true" style="width:26px;height:26px;font-size:10px">C<\/span>$/);
    assert.match(V.badge('Kansas City Chiefs', null, 22, 'NFL'), /class="disc lg-nfl"/);
    assert.match(V.badge('Somebody', null, 22, 'A-League'), /class="disc lg-other"/);
    assert.match(V.leagueBadge('F1'), /^<span class="lbadge lg-f1" aria-hidden="true">F1<\/span>$/);
    assert.match(V.leagueBadge('NASCAR'), /class="lbadge lg-other"[^>]*>NAS</);
    assert.match(V.badge('Arsenal', '/api/logo/ars', 26, 'EPL'), /<img class="badge" [^>]*data-tone="lg-epl"/, 'a logo that fails keeps the colour');
    for (const [k, hex] of [['nfl', '#013369'], ['f1', '#E10600'], ['afl', '#0B3D91'], ['cricket', '#1F7A3A'], ['epl', '#3D195B']]) {
        assert.match(rulesFor('.popup'), new RegExp(`--lg-${k}:\\s*${hex}`), k);
        assert.ok(css.includes(`.popup, .rec-art, .search-art) .lg-${k} { background: var(--lg-${k}); }`), k);
    }
});

