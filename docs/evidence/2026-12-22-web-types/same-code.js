const acorn = require('acorn'), cp = require('child_process'), fs = require('fs');
const repo = process.argv[2], base = '1e8bb32a';
const git = (...a) => cp.execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
const strip = (n) => Array.isArray(n) ? n.map(strip) : n && typeof n === 'object'
    ? Object.fromEntries(Object.entries(n).filter(([k]) => !['start', 'end', 'raw'].includes(k)).map(([k, v]) => [k, strip(v)])) : n;
const parse = (s) => strip(acorn.parse(s, { ecmaVersion: 'latest', sourceType: 'script' }));
// The one allowed change: `const X = <value>; Object.assign(T, X);` for `Object.assign(T, <value>);`
let named = 0;
function inline(ast) {
    const b = ast.body;
    for (let i = 0; i + 1 < b.length; i++) {
        const d = b[i], c = b[i + 1].expression;
        if (d.type !== 'VariableDeclaration' || d.declarations.length !== 1 || !c || c.type !== 'CallExpression') continue;
        const { id, init } = d.declarations[0];
        if (c.callee.object?.name === 'Object' && c.callee.property?.name === 'assign' && c.arguments[1]?.name === id.name) {
            c.arguments[1] = init; b.splice(i, 1); named++;
        }
    }
    return ast;
}
const files = git('diff', '--name-only', base, '--', 'public').split('\n').filter((f) => f.endsWith('.js'));
let bad = 0;
for (const f of files) {
    const before = JSON.stringify(inline(parse(git('show', `${base}:${f}`))));
    const n = named;
    const after = JSON.stringify(inline(parse(fs.readFileSync(`${repo}/${f}`, 'utf8'))));
    if (before !== after) { bad++; console.log('DIFFERS', f); }
}
console.log(files.length, 'files compared,', bad, 'differ');
