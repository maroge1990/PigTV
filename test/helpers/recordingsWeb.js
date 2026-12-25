// The Recordings page in a vm for its tests: the real api.js, ui.js, GameCard and RecordingsPage, over stub elements
// that keep the markup drawn into them. A pop-up is recorded instead of opened: `popups` holds each one's spec (its
// rows with their `run`), `asked` each question, answered with `answer`. The real PopUp is in web-popup.test.js.
const vm = require('node:vm');
const { loadUi } = require('./webUi');
const { webSource } = require('./webSource');

const IDS = ['recordings-page-state', 'recordings-actions', 'recorded-section', 'recordings-list', 'scheduled-section', 'scheduled-count',
    'scheduled-recordings-list', 'recurring-section', 'recurring-count', 'recording-rules-list', 'recorded-tab', 'scheduled-tab', 'recurring-tab'];

/** A DOM-free stand-in for an element: escape() round-trips through .textContent -> .innerHTML. */
function fakeElement() {
    const el = { className: '', style: {}, addEventListener() {}, querySelector: () => null, remove() {} };
    let html = '';
    const CODES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    Object.defineProperty(el, 'textContent', { set(v) { html = String(v ?? '').replace(/[&<>"']/g, (c) => CODES[c]); }, get: () => html });
    Object.defineProperty(el, 'innerHTML', { get: () => html, set(v) { html = v; } });
    return el;
}

function makeElements() {
    return Object.fromEntries(IDS.map((id) => {
        const attrs = {};
        return [id, { innerHTML: '', textContent: '', hidden: false, attrs, addEventListener() {}, setAttribute: (k, v) => { attrs[k] = v; }, querySelector: () => null, querySelectorAll: () => [] }];
    }));
}

const jsonResponse = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body });
const failResponse = (message, status = 500) => jsonResponse({ error: message }, status);

/** `respond(url, method, body)` answers each request; `calls` are [method, url, keepalive]. */
function makeContext(elements, respond = () => jsonResponse([]), { answer = true } = {}) {
    const requests = [], calls = [], bodies = [], popups = [], asked = [], winListeners = {}, docListeners = {};
    const document = {
        getElementById: (id) => elements[id] || null, createElement: fakeElement, hidden: false, activeElement: null, body: null,
        addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); }
    };
    const context = vm.createContext({
        TextEncoder,
        console: { ...console, error() {} }, localStorage: { getItem: () => 'tok' }, document,
        addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn); },
        confirm: () => { throw new Error('the page asks through PopUp, never confirm()'); },
        setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
        fetch: async (url, opts = {}) => {
            const method = opts.method || 'GET', body = opts.body ? JSON.parse(opts.body) : undefined;
            requests.push(String(url));
            calls.push([method, String(url), opts.keepalive === true]);
            if (method !== 'GET') bodies.push([method, String(url).replace(/^\/api/, ''), body]);
            return respond(String(url), method, body);
        }
    });
    context.window = context;
    loadUi(context);
    for (const f of ['js/api.js', 'js/components/ChannelList.js', 'js/pages/SportView.js', 'js/components/GameCard.js', 'js/components/PopUp.js']) vm.runInContext(webSource(f), context);
    context.PopUp.open = (spec) => {
        const popup = { spec, open: true, rows: () => [...popup.spec.rows].filter(Boolean), labels: () => popup.rows().map((r) => r.label),
            /** Press a row by its words, as a click on it does. */
            press(label) {
                const row = popup.rows().find((r) => r.label === label);
                if (!row) throw new Error(`no row "${label}" in: ${popup.labels().join(', ')}`);
                if (!row.stay) popup.close();
                return row.run && row.run();
            },
            close() { popup.open = popup.el.open = false; if (spec.onClose) spec.onClose(); },
            el: { open: true, addEventListener() {} }, update: (next) => { popup.spec = next; } };
        popups.push(popup);
        return popup;
    };
    context.PopUp.ask = async (question) => { asked.push(question); return answer; };
    context.PopUp.askStop = async (title) => { asked.push({ stop: title }); return answer; };
    vm.runInContext(webSource('js/pages/RecordingsPage.js'), context);
    const fire = (where, type) => (where === 'window' ? winListeners : docListeners)[type]?.forEach((fn) => fn());
    return { context, requests, calls, bodies, popups, asked, fire, document };
}

/** The page with everything about it in one object. */
function recordingsPage(respond, { app = {}, ...options } = {}) {
    const elements = makeElements(), made = makeContext(elements, respond, options);
    return { ...made, elements, page: new made.context.RecordingsPage(app), html: (id) => elements[id].innerHTML, toasts: made.context.toasts };
}

/** The cards in some markup, by key, each its own piece. */
const cardsIn = (html) => Object.fromEntries(html.split(/(?=<(?:article|div|section) class="gcard)/).slice(1).map((c) => [(c.match(/data-id="([^"]*)"/) || [, c.length])[1].replace(/&amp;/g, '&'), c]));
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };

module.exports = { makeElements, makeContext, recordingsPage, jsonResponse, failResponse, cardsIn, settle };
