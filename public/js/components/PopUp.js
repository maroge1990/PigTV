/**
 * The pop-up of rows (the Apple app's): a coloured heading with a title, what it is and its badges, then what can be
 * done with it, one row each. In the middle of the page, or as a panel at its right (`side`); Escape, or a click
 * outside, leaves it with nothing done. `main` { label, run } is its one rose button, at the foot.
 *
 *   PopUp.open({ title: 'Arsenal v Chelsea', meta: 'Premier League', rows: [{ label: 'Resume', value: '38:00', run }] })
 *   await PopUp.ask({ title: 'Stop recording Arsenal v Chelsea?', yes: 'Stop recording', no: 'Keep recording' })
 */
'use strict';

const PopUp = (() => {
    /** A row: `label`, then `value` at its right; `sub` and `percent` under it; `dim` for one already watched; `checked` ticks it;
     *  `mark` is GameCard's: 'set' to record, or 'recording'; `more`, what its own ⋯ menu offers (a function giving UI.menu's items).
     *  Or a `heading` between the rows. */
    function rowHtml(row, i) {
        const e = UI.escape;
        if (row.heading) return `<h3 class="popup-day">${e(row.heading)}</h3>`;
        const role = row.on !== undefined ? ` role="switch" aria-checked="${row.on}"` : row.checked !== undefined ? ` aria-pressed="${row.checked}"` : '';
        const end = row.on !== undefined ? '<span class="popup-switch" aria-hidden="true"></span>'
            : row.checked ? '<span class="popup-tick" aria-hidden="true">✓</span>'
                : row.value ? `<span class="popup-value${row.fresh ? ' is-fresh' : ''} pig-amount">${e(row.value)}</span>` : '';
        const mark = row.mark === undefined ? '' : `<span class="popup-mark" aria-hidden="true">${row.mark ? `<span class="rec-ring${row.mark === 'recording' ? ' is-on' : ''}"></span>` : ''}</span>`;
        const words = `<span class="popup-words"><span class="popup-label">${e(row.label)}</span>`
            + (row.sub ? `<span class="popup-sub pig-amount">${e(row.sub)}</span>` : '')
            + (row.mark ? `<span class="visually-hidden">, ${row.mark === 'recording' ? 'recording' : 'set to record'}</span>` : '')
            + (row.percent ? `<span class="popup-bar" aria-hidden="true"><span style="width:${row.percent}%"></span></span>` : '') + '</span>';
        const button = `<button type="button" class="popup-row${row.danger ? ' is-danger' : ''}${row.dim ? ' is-dim' : ''}" data-row="${i}"${role}>${words}${end}${mark}</button>`;
        return row.more ? `<div class="popup-line">${button}<button type="button" class="popup-more" aria-label="${e(`More for ${row.label}`)}">⋯</button></div>` : button;
    }

    /** Gives a dialog the coloured heading; answers the function that draws it: { title, meta, badges, background }. */
    function heading(dialog) {
        const head = dialog.titleEl.parentNode, meta = document.createElement('div');
        meta.className = 'popup-meta';
        head.appendChild(meta);
        const isBadge = (img) => img && img.matches && img.matches('img.badge');
        meta.addEventListener('load', (ev) => { if (isBadge(ev.target)) GameCard.checkInk(ev.target); }, true);
        meta.addEventListener('error', (ev) => { if (isBadge(ev.target)) ChannelList.badgeAsDisc(ev.target); else if (ev.target && ev.target.remove) ev.target.remove(); }, true);
        return (next) => {
            dialog.setTitle(next.title);
            const html = [].concat(next.meta || []).filter(Boolean).map(line => `<p class="pig-amount">${UI.escape(line)}</p>`).join('')
                + (next.badges ? `<span class="popup-badges">${next.badges}</span>` : '');
            if (meta.innerHTML !== html) meta.innerHTML = html; // the badges are not fetched again
            if (next.background) head.style.background = next.background;
        };
    }

    /**
     * For a dialog about to open: a press in it is one of its own, never the end of the double-click or the held key that opened it.
     * Answers whether a press came too soon to be that.
     */
    function careful(dialog) {
        const opened = typeof performance === 'undefined' ? 0 : performance.now();
        dialog.el.addEventListener('keydown', (ev) => {
            if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ') && !ev.target?.closest?.('[data-act="r-step"]')) ev.preventDefault();
        });
        return (ev) => ev.timeStamp - opened < 400;
    }

    /**
     * Opens it; answers { close, update(spec) }. `careful`: no press in its first moments; `single`: a double click is one press.
     * A row's `run` happens once it has closed, or in it with `stay: true`.
     */
    function open(spec) {
        let rows = [];
        const dialog = UI.dialog.create({ title: spec.title, className: `popup${spec.side ? ' popup-side' : ''}`, onClose: () => { if (spec.onClose) spec.onClose(); } });
        const drawHeading = heading(dialog);
        let main = null;
        const draw = (next, { focus = 0 } = {}) => {
            rows = next.rows.filter(Boolean);
            drawHeading(next);
            dialog.body.innerHTML = rows.map(rowHtml).join('');
            const menus = rows.filter(row => row.more);
            menus.length && dialog.body.querySelectorAll('.popup-more').forEach((button, i) => UI.menu.attach(button, () => menus[i].more().map(item => (
                item.run ? { ...item, run: () => { dialog.close(); item.run(); } } : item)), { label: button.getAttribute('aria-label') }));
            if (next.main && !main) {
                const button = document.createElement('button');
                button.type = 'button'; button.className = 'btn btn-primary';
                button.addEventListener('click', () => { dialog.close(); main.run(); });
                dialog.footer.appendChild(button);
            }
            main = next.main || null;
            if (main) dialog.footer.querySelector('button').textContent = main.label;
            if (!dialog.isOpen()) return;
            const again = dialog.body.querySelector(`[data-row="${focus}"]`);
            if (again) again.focus();
        };
        dialog.body.addEventListener('click', (ev) => {
            const hit = ev.target && ev.target.closest && ev.target.closest('[data-row]');
            const row = hit && rows[Number(hit.dataset ? hit.dataset.row : hit.getAttribute('data-row'))];
            if (!row || tooSoon?.(ev) || (spec.single && ev.detail > 1)) return;
            if (!row.stay) dialog.close();
            if (row.run) row.run();
        });
        // a right-click on a row opens its ⋯, as on a card
        dialog.body.addEventListener('contextmenu', (ev) => {
            const button = ev.target?.closest?.('.popup-line')?.querySelector('.popup-more');
            if (button) { ev.preventDefault(); button.click(); }
        });
        const tooSoon = spec.careful ? careful(dialog) : null;
        draw(spec);
        dialog.open();
        return { close: () => dialog.close(), update: draw, el: dialog.el };
    }

    /** One question with two answers; true only for `yes`. */
    function ask({ yes, no, ...spec }) {
        return new Promise((resolve) => {
            let answer = false;
            open({ ...spec, careful: true, rows: [{ label: yes, danger: true, run: () => { answer = true; resolve(true); } }, { label: no }],
                // a row's own answer comes after the close: wait for it
                onClose: () => setTimeout(() => { if (!answer) resolve(false); }, 0) });
        });
    }

    /** The one question before a recording in progress is stopped, the same on every page. */
    function askStop(title) {
        return ask({ title: `Stop recording ${title}?`, meta: 'What it has recorded so far is kept.', yes: 'Stop recording', no: 'Keep recording' });
    }

    /** The › of a row that opens a page of its pop-up, and that page's own heading: back, by the name of the page. */
    const icon = (d) => `<svg class="popup-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="${d}"/></svg>`;
    const CHEVRON = icon('M9 6l6 6-6 6');
    const backHtml = (title) => `<button type="button" class="popup-back" data-act="r-screen" data-to="main" data-key="r:back" aria-label="${UI.escape(title)}, back">${icon('M15 6l-6 6 6 6')}<span>${UI.escape(title)}</span></button>`;

    return { open, ask, askStop, heading, careful, CHEVRON, backHtml };
})();

window.PopUp = PopUp;
