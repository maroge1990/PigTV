const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PUBLIC } = require('./helpers/webSource');

// A class or id a stylesheet names must be one a page or script can draw: a rule for anything else is never used, and
// nobody can tell. The brand kit's own sheets (pig-*.css) are copies of PigBrand's and are left as they come.
const walk = (dir) => fs.readdirSync(path.join(PUBLIC, dir), { withFileTypes: true })
    .flatMap(d => (d.isDirectory() ? walk(`${dir}/${d.name}`) : [`${dir}/${d.name}`]));
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const drawn = ['index.html', 'login.html', ...walk('js').filter(f => f.endsWith('.js') && !f.startsWith('js/vendor/'))].map(read).join('\n');
const words = new Set(drawn.match(/[A-Za-z_][\w-]*/g));
const starts = [...new Set([...drawn.matchAll(/([A-Za-z][\w-]*-)\$\{/g)].map(m => m[1]))]; // `state-${kind}`
const BUILT = new Set(['c3']); // `c${cols}`, one letter and a number

function unused(css, isDrawn) {
    const out = [];
    for (const [, selector] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g)) {
        if (selector.trim().startsWith('@')) continue;
        for (const [, name] of selector.replace(/\[[^\]]*\]/g, '').matchAll(/[.#]([A-Za-z_][\w-]*)/g)) if (!isDrawn(name)) out.push(`${name} (${selector.trim().replace(/\s+/g, ' ')})`);
    }
    return out;
}
const isDrawn = (name) => words.has(name) || BUILT.has(name) || starts.some(s => name.startsWith(s));

test('the check finds a rule nothing draws, and lets a built-up name be', () => {
    const css = '.nobody-draws-this { top: 0 } @media (min-width: 1px) { .nav-link, .gone-too::before { top: 0 } }';
    assert.deepEqual(unused(css, isDrawn).map(x => x.split(' ')[0]), ['nobody-draws-this', 'gone-too']);
    assert.ok(isDrawn('state-anything') === starts.includes('state-'));
});

for (const sheet of walk('css').filter(f => f.endsWith('.css') && !/\/pig-/.test(f))) {
    test(`${sheet}: every class and id in it is one the web app draws`, () => assert.deepEqual(unused(read(sheet), isDrawn), []));
}
