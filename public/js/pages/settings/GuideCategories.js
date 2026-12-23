/**
 * Settings › TV Guide: the categories this account's Guide shows, and their order (C-AB: per account, on every device).
 * A switch shows or hides one; its handle is dragged, or moved with the arrow keys. Each change is saved at once.
 * GET /api/library/categories?all=1, PUT /api/me/guide-categories (the whole list, last write wins).
 * A panel of its own, made by SettingsPage (pages/Settings.js) as `guideCategories`; `page` is that page (#64).
 */
class GuideCategorySettings {
    constructor(page) {
        this.page = page;
        this.rows = [];
        this.saving = Promise.resolve();
        this.changes = 0;
    }

    get root() { return document.getElementById('guide-categories'); }

    initGuideCategories() {
        const root = this.root;
        if (!root) return;
        root.addEventListener('change', (e) => {
            const row = this.rowOf(e.target);
            if (row) { row.hidden = !e.target.checked; this.save(); }
        });
        root.addEventListener('keydown', (e) => {
            const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
            if (!step || !e.target.closest?.('.guide-category-handle')) return;
            e.preventDefault();
            this.move(this.rowOf(e.target), step);
        });
        root.addEventListener('pointerdown', (e) => this.startDrag(e));
    }

    rowOf(el) {
        const key = el.closest?.('[data-category]')?.dataset.category;
        return this.rows.find(r => GuideCategorySettings.key(r) === key);
    }

    async loadGuideCategories() {
        const root = this.root;
        if (!root) return;
        const before = this.changes;
        // A change still on its way is in the list read next, or the read would bring back the one before it.
        for (let on; on !== this.saving;) { on = this.saving; await on; }
        if (before !== this.changes) return;
        await this.read();
    }

    async read() {
        const root = this.root, before = this.changes;
        try {
            const rows = await API.library.categories();
            if (before !== this.changes || this.dragging) return; // changed here meanwhile: that is the newer list
            this.rows = rows;
        } catch (err) {
            console.error('The Guide categories failed to load:', err);
            UI.setState(root, 'error', 'The categories could not be loaded.', { run: () => this.loadGuideCategories() });
            return;
        }
        this.render();
    }

    render() {
        const root = this.root, e = (v) => UI.escape(v);
        if (!root) return;
        this.page.menu?.set('guide', SettingsMenu.guide(this.rows));
        if (!this.rows.length) { UI.setState(root, 'empty', { title: 'No categories yet', detail: 'They arrive with the first provider.' }); return; }
        root.innerHTML = `<h3 class="settings-heading">Categories</h3>
            <p class="setting-hint">For the TV Guide in the app. The Guide in the browser does not follow them yet.</p><ul class="guide-category-list">${this.rows.map(r => `
            <li class="guide-category${r.hidden ? ' is-off' : ''}" data-category="${e(GuideCategorySettings.key(r))}">
                <button type="button" class="guide-category-handle" aria-label="Move ${e(r.name)}"><span aria-hidden="true">≡</span></button>
                <span class="guide-category-name">${e(r.name)}</span>
                <label class="setting-toggle"><input type="checkbox" aria-label="Show ${e(r.name)}" ${r.hidden ? '' : 'checked'}><span class="toggle-slider"></span></label>
            </li>`).join('')}</ul>`;
    }

    /** One place up or down; the handle keeps the focus. */
    move(row, step) {
        const at = this.rows.indexOf(row), to = at + step;
        if (at < 0 || to < 0 || to >= this.rows.length) return;
        this.rows.splice(to, 0, ...this.rows.splice(at, 1));
        this.save();
        this.item(row)?.querySelector('.guide-category-handle').focus();
    }

    item(row) { return this.root?.querySelector(`[data-category="${CSS.escape(GuideCategorySettings.key(row))}"]`); }

    /** The row follows the pointer from place to place; let go, and the new order is saved. Escape puts it back. */
    startDrag(e) {
        const handle = e.target.closest?.('.guide-category-handle'), row = handle && this.rowOf(handle);
        if (!row || e.button > 0) return;
        e.preventDefault();
        handle.focus();
        const el = this.item(row), list = el.parentElement, before = [...this.rows];
        this.dragging = true;
        el.classList.add('is-moving');
        const move = (ev) => {
            const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('[data-category]');
            if (!over || over === el || over.parentElement !== list) return;
            const items = [...list.children];
            list.insertBefore(el, items.indexOf(over) > items.indexOf(el) ? over.nextSibling : over);
        };
        const end = (keep) => {
            for (const [name, fn] of on) document.removeEventListener(name, fn, true);
            this.dragging = false;
            const order = [...list.children].map(li => before.find(r => GuideCategorySettings.key(r) === li.dataset.category));
            this.rows = keep ? order : before;
            if (keep && order.some((r, i) => r !== before[i])) this.save(); else this.render();
            this.item(row)?.querySelector('.guide-category-handle').focus();
        };
        const on = [['pointermove', move], ['pointerup', () => end(true)], ['pointercancel', () => end(false)],
            ['keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } }]];
        for (const [name, fn] of on) document.addEventListener(name, fn, true);
    }

    /** Who is signed in on this browser: another tab may have signed in as someone else. */
    signIn() { return localStorage.getItem('authToken'); }

    /** Saves go one at a time, each with the list as it was then, and none for an account that has signed in since; if the last one fails, the server's own list is shown again. */
    save() {
        const mine = ++this.changes, signIn = this.signIn();
        const at = r => ({ sourceId: r.sourceId, id: r.id });
        const body = { order: this.rows.map(at), hidden: this.rows.filter(r => r.hidden).map(at) };
        this.redraw();
        this.saving = this.saving.then(async () => {
            if (signIn !== this.signIn()) return;
            try { await API.library.saveCategories(body); } catch (err) {
                if (mine !== this.changes) return; // a newer list is on its way
                UI.toast(SettingsPage.notSavedText(err, 'It is back to how it was.'), { kind: 'error' });
                await this.read();
            }
        });
        return this.saving;
    }

    /** render(), with the focus kept where it was (a switch just pressed). */
    redraw() {
        const input = document.activeElement?.matches?.('#guide-categories input') ? this.rowOf(document.activeElement) : null;
        this.render();
        if (input) this.item(input)?.querySelector('input').focus();
    }
}
GuideCategorySettings.key = (r) => `${r.sourceId}:${r.id}`;
