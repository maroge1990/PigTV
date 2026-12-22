const { registerHooks } = require('node:module');
const { isModuleNamespaceObject } = require('node:util').types;

/**
 * A server TypeScript module's exports are a read-only namespace: `mod.fn = fake` is ignored (sloppy) or throws
 * (strict). `replaceExport(mod, 'fn', fake)` replaces the binding itself, so every caller sees the fake, those inside
 * the module too (a CommonJS module's own calls did not). Give the real one back the same way.
 *
 * Require this file before the module is first loaded: a load hook gives each server .mts loaded afterwards, in the
 * test process only, a setter for its own bindings. The server's files hold nothing for it. A plain object is assigned to.
 */
const SETTER = '__replaceExport';

registerHooks({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (!/\/server\/.*\.mts$/.test(url) || !loaded.source) return loaded;
        const source = String(loaded.source).replace(/^(export )?const /gm, '$1let '); // its top-level constants can be replaced too
        // On the last line, so no line number in a stack trace moves. eval sees the module's own scope.
        return { ...loaded, source: `${source.trimEnd()}\nexport const ${SETTER} = (name, value) => { eval(name + ' = value'); };\n` };
    }
});

function replaceExport(mod, name, value) {
    if (!isModuleNamespaceObject(mod)) { mod[name] = value; return; }
    if (typeof mod[SETTER] !== 'function') throw new Error('require test/helpers/replaceExport before the module is loaded');
    if (!/^\w+$/.test(name) || !(name in mod)) throw new Error(`the module exports no ${name}`);
    mod[SETTER](name, value);
    if (mod[name] !== value) throw new Error(`${name} was not replaced (is it exported under another name?)`);
}

module.exports = { replaceExport };
