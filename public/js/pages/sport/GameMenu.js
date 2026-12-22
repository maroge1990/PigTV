/**
 * A game's menu: the ⋯, right-click and touch and hold.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<SportsPage>} */
const SportsPageGameMenu = {
    // ---------- the game's menu: Apple's record menu (SportRecordMenu / ProgrammeMenu) ----------

    /**
     * The items: Remind me before a game; "Watch on… (n channels)" when several channels show it now; RECORD: Record this
     * game (or Change recording when it is set), Record every <team> game, More options…; for a game the TV Guide does not
     * list yet, Record when it's listed (or Don't record it); on the front page, Make this the hero.
     */
    menuItems(g, { front = false } = {}) {
        const V = SportView, ev = V.event(g), now = this.now(), items = [], act = V.action(g, now), red = V.ICON.rec.replace('<svg', '<svg class="red"');
        if (act === 'watch') {
            // #345: Watch another channel, only when another channel shows it now (D-65: one row per channel name; one name
            // in several qualities still opens the list, its chips); the card's own press is Watch
            const rows = V.channelGroups(this.channelsOnAir(g)), qualities = rows.length === 1 ? rows[0].chips.length : 0;
            if (rows.length > 1 || qualities > 1) items.push({ act: 'watch-on', icon: V.ICON.channels, title: 'Watch another channel', detail: rows.map(SportsPage.rowName).join(', '), expands: true });
        }
        if (ev && !V.terminal(g) && ev.end > now) {
            const r = g.recording;
            if (r && r.scheduleId != null && r.status) items.push({ act: 'change-recording', icon: red, title: 'Change recording', detail: '', section: 'Record' });
            // #353 (D-72): a recording of this airing being cancelled (here or elsewhere): Record waits until it has finished
            else if (SportsPage.cancellingFor(g, ev)) items.push({ act: 'record', icon: red, title: 'Cancelling…', detail: '', section: 'Record', disabled: true });
            else items.push({ act: 'record', icon: red, title: 'Record this game', detail: '', section: 'Record' });
            const team = this.teamFor(g);
            if (team) items.push({ act: 'record-every', icon: V.ICON.repeat, title: `Record every ${team.name} game`, detail: '', section: 'Record' });
            items.push({ act: 'record-options', icon: V.ICON.sliders, title: 'More options…', detail: '', section: 'Record' });
        } else if (!ev && !g.synthetic && g.status === 'scheduled' && (g.competitors || []).length === 2 && !g.recording && g.start > now) {
            // #234: a game the TV Guide does not list yet is recorded once it is
            if (g.recordWhenListed && g.recordWhenListed.ruleId != null) items.push({ act: 'unlisted-cancel', icon: red, title: 'Don’t record it', detail: 'It records when the TV Guide lists it', section: 'Record' });
            else items.push({ act: 'record-listed', icon: red, title: 'Record when it’s listed', detail: '', section: 'Record' });
        }
        // #345: Remind me is only here, and only before the game starts (a live one plays at once)
        if (act === 'remind') items.push({ act: 'remind', icon: V.ICON.bell, title: 'Remind me', detail: '', section: '' });
        if (front && !g.synthetic && this.heroId !== g.id) items.push({ act: 'pin', icon: V.ICON.star, title: 'Make this the hero', detail: 'Show it in the banner', section: '' });
        return items;
    },

    menuMarkup(g, opts = {}) {
        const V = SportView, e = V.e, ev = V.event(g), items = this.menuItems(g, opts);
        const sub = ev ? `${ev.channel.name} · ${UI.clock(ev.start)} – ${UI.clock(ev.end)}` : V.channelLine(g) || 'No TV listing found';
        let html = `<div class="mh"><b>${e(g.title)}</b><span>${e(sub)}</span></div>`;
        let section = null;
        for (const it of items) {
            if (it.section != null && it.section !== section) {
                section = it.section;
                html += `<div class="mdiv" role="separator"></div>${section ? `<div class="ms" aria-hidden="true">${e(section)}</div>` : ''}`;
            }
            html += `<button type="button" class="mi" role="menuitem" tabindex="-1" data-act="${e(it.act)}" data-id="${e(g.id)}"${it.expands ? ' aria-expanded="false"' : ''}${it.disabled ? ' disabled aria-disabled="true"' : ''}>${it.icon}<span><b>${e(it.title)}</b>${it.detail ? `<span>${e(it.detail)}</span>` : ''}</span></button>`;
            if (it.expands) html += `<div class="msub" hidden>${V.channelGroups(this.channelsOnAir(g)).map(row => {
                const copies = row.chips.flatMap(x => x.channels), c = copies[0], single = copies.length === 1;
                // a row whose chips show has no best badge of its own (its first chip is it): only a closed row (phone) has it
                const badge = single ? V.copyBadge(c) : row.chips.length > 1 ? this.bestBadge(row, row.chips[0].q) : V.qualityBadge(row.chips[0].q);
                const main = `<button type="button" class="mi" role="menuitem" tabindex="-1" data-act="watch-channel" data-id="${e(g.id)}" data-channel="${e(SportsPage.channelKey(c))}">${V.ICON.play}<span><b>${e(single ? c.name : row.name)}</b>${badge ? `<span>${badge}</span>` : ''}</span></button>`;
                if (row.chips.length < 2) return main;
                const chips = this.chipsHtml(row, (chip) => ` type="button" role="menuitem" tabindex="-1" data-act="watch-channel" data-id="${e(g.id)}" data-channel="${e(SportsPage.channelKey(chip.channels[0]))}" aria-label="${e(`Watch ${row.name} in ${SportsPage.chipWords(row, chip)}`)}"`);
                return `<div class="mgrp"${this.phone ? ` data-hold="${e(row.key)}"` : ''}>${main}${chips}</div>`;
            }).join('')}</div>`;
        }
        if (!items.length) html += '<p class="mempty">Not on your channels yet.</p>';
        return html;
    },

    /** The menu for a game: under its card or button on a computer, on its card on a phone too. */
    openMenu(g, anchor, opts = {}) {
        this.closeMenu();
        const menu = document.createElement('div');
        menu.className = 'rmenu sp-menu'; // #345: on its card on a phone too (no bottom sheet), kept on screen by placeMenu
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', g.title);
        menu.innerHTML = this.menuMarkup(g, { front: opts.front ?? !this.route.sport });
        document.body.appendChild(menu);
        this.held = null;
        this.holdRows(menu);
        this.watchChips(menu);
        const rows = () => [...menu.querySelectorAll('[role=menuitem]')].filter(r => !r.closest?.('[hidden]'));
        const close = (focus = true) => this.closeMenu(focus);
        menu.addEventListener('click', (e) => {
            const el = e.target?.closest?.('[data-act]');
            if (!el) return;
            const name = el.getAttribute('data-act');
            if (name === 'watch-on') {
                const list = el.nextElementSibling, open = list && list.hidden;
                if (list) { list.hidden = !open; el.setAttribute('aria-expanded', String(!!open)); if (open) list.querySelector('[role=menuitem]')?.focus?.(); }
                return;
            }
            this.act(name, el, e);
        });
        menu.addEventListener('keydown', (e) => {
            const list = rows(), i = list.indexOf(document.activeElement);
            if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
            else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
            else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
            else if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'Tab') close(true); // focus back on the card, so Tab goes on from there
        });
        const outside = (e) => { if (!menu.contains(e.target) && !anchor?.contains?.(e.target)) close(false); };
        document.addEventListener('pointerdown', outside, true);
        this.menu = { el: menu, anchor, key: anchor?.getAttribute?.('data-key') || null, gameId: g.id, outside };
        anchor?.setAttribute?.('aria-expanded', 'true');
        this.placeMenu(opts.point);
        (rows()[0] || menu).focus?.();
    },

    placeMenu(point = null) {
        const m = this.menu;
        if (!m) return;
        const b = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : m.anchor?.getBoundingClientRect ? m.anchor.getBoundingClientRect() : null;
        if (!b) return;
        const r = m.el.getBoundingClientRect ? m.el.getBoundingClientRect() : { width: 360, height: 0 };
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024, vh = (typeof window !== 'undefined' && window.innerHeight) || 768;
        const w = r.width || 360, h = r.height || 0;
        const left = Math.max(8, Math.min(point ? b.left : b.right - w, vw - w - 8));
        let top = b.bottom + 4;
        if (top + h > vh - 8 && b.top - h - 4 >= 8) top = b.top - h - 4;
        m.el.style.left = `${Math.round(left)}px`;
        top = Math.min(top, vh - h - 8); // never off the bottom (a menu taller than the window scrolls: CSS max-height)
        m.el.style.top = `${Math.round(Math.max(8, top))}px`;
    },

    closeMenu(focus = false) {
        const m = this.menu;
        if (!m) return;
        this.menu = null;
        document.removeEventListener('pointerdown', m.outside, true);
        m.el.remove();
        // #323 review: a poll may have redrawn the page under the menu: its card is found again by its data-key
        const anchor = this.anchorFor(m);
        anchor?.setAttribute?.('aria-expanded', 'false');
        if (focus) anchor?.focus?.();
    },

    /** The menu's card as the page now draws it: the same element, else the one with its data-key. */
    anchorFor(m) {
        if (m.anchor && m.anchor.isConnected !== false) return m.anchor;
        if (!m.key || !this.root?.querySelectorAll) return null;
        return [...this.root.querySelectorAll('[data-key]')].find(n => n.getAttribute('data-key') === m.key) || null;
    },

    /** Make this the hero (the front page's banner), while its game is on the page. */
    pin(id) {
        this.closeMenu(true);
        if (!this.game(id)) return;
        this.selectedFollowKey = null; this.pinned = id; this.heroId = id;
        this.loadMap(); this.render();
    },

    /**
     * D-65 (iPhone): touch and hold a picker row (`data-hold`) opens its chips in place (another hold closes them); the
     * click that ends a hold does nothing. A right-click (a long press in most phone browsers) does the same.
     */
    holdRows(root) {
        if (!root || root.dataset?.holdRows) return;
        if (root.dataset) root.dataset.holdRows = '1';
        let timer = null, at = null, heldAt = 0;
        const toggle = (row) => {
            const k = row.getAttribute('data-hold');
            this.held = this.held === k ? null : k;
            heldAt = Date.now();
            for (const r of root.querySelectorAll('[data-hold]')) {
                const open = r.getAttribute('data-hold') === this.held, chips = r.querySelector('.qchips');
                if (chips) { chips.hidden = !open; if (open) SportsPage.fadeEdges(chips); }
                for (const b of r.querySelectorAll('.qbest')) b.hidden = open; // the open row's chips show its best
            }
        };
        const cancel = () => { clearTimeout(timer); timer = null; };
        root.addEventListener('pointerdown', (e) => {
            const row = e.target?.closest?.('[data-hold]');
            cancel();
            if (!row || e.target?.closest?.('.qchip')) return;
            at = { x: e.clientX || 0, y: e.clientY || 0 };
            timer = setTimeout(() => { timer = null; toggle(row); }, SportsPage.HOLD_MS);
        });
        root.addEventListener('pointermove', (e) => { if (timer && at && Math.hypot((e.clientX || 0) - at.x, (e.clientY || 0) - at.y) > 10) cancel(); });
        root.addEventListener('pointerup', cancel);
        root.addEventListener('scroll', (e) => { if (e.target?.classList?.contains?.('qchips')) SportsPage.fadeEdges(e.target); }, true);
        root.addEventListener('pointercancel', cancel);
        root.addEventListener('contextmenu', (e) => {
            const row = e.target?.closest?.('[data-hold]');
            if (!row) return;
            e.preventDefault();
            cancel();
            if (Date.now() - heldAt > SportsPage.HOLD_MS) toggle(row);
        });
        root.addEventListener('click', (e) => {
            if (Date.now() - heldAt < SportsPage.HOLD_MS && e.target?.closest?.('[data-hold]') && !e.target?.closest?.('.qchip')) { e.stopImmediatePropagation?.(); e.preventDefault?.(); }
        }, true);
    }
};
Object.assign(SportsPage.prototype, SportsPageGameMenu);

SportsPage.HOLD_MS = 500; // D-65: touch and hold, as iOS's long press
