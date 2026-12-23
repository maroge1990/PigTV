/**
 * Extra time in the record pop-ups, a game's and a programme's (#358): Start early and Finish late, − and + a minute a
 * press, held it repeats. What nobody changed is the usual, and the server applies that by itself.
 *
 * `pad` is what is shown: { pre, post, usual: { pre, post } }, whole minutes, null while the usual is not known.
 */
'use strict';

const ExtraTime = {
    /** The server's ranges (C-M). */
    MAX: { pre: 60, post: 180 },
    /** Touch and hold, then the pace of its repeats. */
    HOLD_MS: 500,
    REPEAT_MS: 90,

    /** The row's value: "Usual" while both are the usual, else "2 min early, 8 min late". */
    words(pad) {
        if (pad.pre === pad.usual.pre && pad.post === pad.usual.post) return 'Usual';
        // a usual not known yet (Settings unread) is left untouched: only the other is named
        if (pad.pre == null) return `${pad.post} min late`;
        if (pad.post == null) return `${pad.pre} min early`;
        return `${pad.pre} min early, ${pad.post} min late`;
    },

    /** `field` after a step of `delta`, within its range; null when it can't move (nothing to count from until Settings has answered). */
    step(pad, field, delta) {
        if (pad[field] == null) return null;
        const next = Math.min(ExtraTime.MAX[field], Math.max(0, pad[field] + delta));
        return next === pad[field] ? null : next;
    },

    /** The two steppers. `locks` a field that can't change; `started`: it records, so its Start early is "Started". */
    html(pad, { locks = {}, started = false } = {}) {
        const row = (field, name) => {
            const unknown = pad[field] == null, id = `extra-${field}`;
            const value = field === 'pre' && started ? 'Started' : unknown ? '—' : `${pad[field]} min`;
            const button = (delta, label, sign, off) => locks[field] ? '' : `<button type="button" class="popup-step" data-act="r-step" data-field="${field}" data-delta="${delta}" data-key="r:${field}:${delta}" aria-label="${name}: one minute ${label}" aria-controls="${id}"${off ? ' disabled' : ''}>${sign}</button>`;
            return `<div class="popup-row${locks[field] ? ' is-off' : ''}"><span class="popup-words"><span class="popup-label">${name}</span></span>`
                + button(-1, 'less', '−', unknown || pad[field] <= 0)
                + `<span class="popup-minutes pig-amount" id="${id}" aria-live="polite">${value}</span>`
                + button(1, 'more', '+', unknown || pad[field] >= ExtraTime.MAX[field]) + '</div>';
        };
        return row('pre', 'Start early') + row('post', 'Finish late');
    },

    /**
     * Focus back on the control `key` names in `el`, once redrawn; a stepper that has reached its limit is off and cannot
     * have it, so its other one does (#576: focus never drops to the page).
     */
    refocus(el, key) {
        const all = [...(el.querySelectorAll?.('[data-key]') || [])], by = (k) => all.find(n => n.getAttribute('data-key') === k);
        let to = by(key);
        const step = /^(r:(?:pre|post):)(-?1)$/.exec(key);
        if (step && (!to || to.disabled || to.hasAttribute?.('disabled'))) to = by(`${step[1]}${-step[2]}`);
        to?.focus?.({ preventScroll: true });
    },

    /**
     * Presses of − and + in `el`: `step(field, delta)` once a press, and again and again while it is held, until it is let
     * go, the pointer leaves the button, or it answers false. The click that ends a hold steps no more; a single press is the click, so a keyboard works the same.
     */
    listen(el, step) {
        let timer = null, held = false, box = null;
        const at = (e) => { const b = e.target?.closest?.('[data-act="r-step"]'); return b && !b.disabled ? [b.getAttribute('data-field'), Number(b.getAttribute('data-delta')) || 0] : null; };
        // let go anywhere (the pressed button is redrawn as it repeats, so the release may land elsewhere); the click
        // that follows a hold, if any, comes in the same turn: after it, a press (or a key) steps again
        const stop = () => {
            const was = timer !== null || held;
            clearTimeout(timer); timer = null;
            for (const type of ['pointerup', 'pointercancel']) document.removeEventListener(type, stop);
            document.removeEventListener('pointermove', moved);
            window.removeEventListener?.('blur', stop);
            if (was) setTimeout(() => { held = false; }, 0);
        };
        // by its place, as the button itself is redrawn while it repeats
        const moved = (e) => { if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) stop(); };
        el.addEventListener('pointerdown', (e) => {
            stop();
            held = false;
            const press = at(e);
            if (!press || e.button) return; // the main button only
            box = e.target.closest('[data-act="r-step"]').getBoundingClientRect?.() || null;
            for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, stop);
            if (box) document.addEventListener('pointermove', moved);
            window.addEventListener?.('blur', stop);
            const tick = (ms) => {
                timer = setTimeout(() => {
                    held = true;
                    if (!step(...press)) return stop();
                    tick(ExtraTime.REPEAT_MS);
                }, ms);
            };
            tick(ExtraTime.HOLD_MS);
        });
        el.addEventListener('pointerleave', stop);
        el.addEventListener('close', stop);
        el.addEventListener('click', (e) => {
            const press = at(e);
            if (!press) return;
            if (held) { held = false; return; }
            step(...press);
        });
    }
};

window.ExtraTime = ExtraTime;
