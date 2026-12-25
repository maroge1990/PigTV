const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// #64: every signed-in request the web app makes goes through API.authFetch (public/js/api.js). A test that runs a page
// script in a vm context gives it the real one, compiled in that context so it uses the context's fetch and
// localStorage. A context with no API gets the whole real api.js; a test's own API stub keeps its other members and
// gains the real authFetch.
const SOURCE = fs.readFileSync(path.join(__dirname, '../../public/js/api.js'), 'utf8');

const realApi = (context) => {
    context.TextEncoder ??= TextEncoder; // every browser has it
    return vm.runInContext(`(() => { const window = {};\n${SOURCE}\nreturn API; })()`, context);
};
function loadApi(context) {
    const real = realApi(context);
    if (context.API) context.API.authFetch = real.authFetch;
    else context.API = real;
    return context;
}

/**
 * A stub that only answers `request(method, path, body, options)` gains every named call (API.sports.front() and the like),
 * each making the request the real one makes. What the stub has itself stays its own.
 */
function nameCalls(context) {
    const real = realApi(context), stub = context.API;
    real.request = (...args) => stub.request(...args);
    for (const [name, value] of Object.entries(real)) {
        if (!(name in stub)) { if (name !== 'request') stub[name] = value; continue; }
        if (typeof value === 'object') for (const [call, fn] of Object.entries(value)) if (!(call in stub[name])) stub[name][call] = fn;
    }
    return context;
}

module.exports = { loadApi, nameCalls };
