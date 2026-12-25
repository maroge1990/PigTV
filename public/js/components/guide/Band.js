/**
 * Above the grid: the category list and the day buttons (Now, Tonight, Tomorrow and the next weekday).
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(EpgGuide.prototype, {
    initBand() {
        if (this.categoryButton) UI.menu.attach(this.categoryButton, () => this.categoryItems(), { label: 'Channels to show', under: true });
        this.dayButtons?.addEventListener('click', (e) => {
            const button = e.target.closest?.('[data-day]');
            if (button) this.goTo(Number(button.dataset.day) || null);
        });
    },

    /** The categories this account shows that have channels, in its order; any the category list lacks follow. */
    shownGroups() {
        const hidden = new Set(this.categories.filter(c => c.hidden).map(c => `${c.sourceId}:${c.id}`));
        const here = new Set(this.rows.filter(ch => !hidden.has(ch.category)).map(ch => ch.groupTitle || 'Uncategorized'));
        const placed = this.categories.map(c => c.name).filter(name => here.has(name));
        return [...new Set([...placed, ...here])];
    },

    /** A choice that is no longer there (no favourites left, a category hidden meanwhile) becomes All channels. */
    settleGroup() {
        if (!this.rows.length) return;
        const group = this.selectedGroup;
        if (group === EpgGuide.FAVOURITES ? !this.favorites.size : group && !this.shownGroups().includes(group)) this.selectedGroup = '';
    },

    groupName(group) {
        return group === EpgGuide.FAVOURITES ? 'Favourites' : group || 'All channels';
    },

    categoryItems() {
        const groups = ['', ...(this.favorites.size ? [EpgGuide.FAVOURITES] : []), ...this.shownGroups()];
        return [
            ...groups.map(group => ({
                label: this.groupName(group), checked: group === this.selectedGroup,
                run: () => { this.selectedGroup = group; if (this.loaded) this.render({ keepScroll: true }); }
            })),
            { label: 'Edit categories…', run: () => this.editCategories() }
        ];
    },

    editCategories() {
        window.app?.navigateTo('settings', 'push', 'guide');
    },

    /** The days on offer: Tonight until it begins, then one more weekday, so there are always three after Now. */
    days(now = Date.now()) {
        const at = (days, hour) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d.getTime(); };
        const list = [{ label: 'Now', start: null }];
        const tonight = at(0, EpgGuide.TONIGHT);
        if (tonight > now) list.push({ label: 'Tonight', start: tonight });
        for (let day = 1; list.length < 4; day++) {
            const start = at(day, EpgGuide.MORNING);
            list.push({ label: day === 1 ? 'Tomorrow' : UI.weekday(start), start });
        }
        return list;
    },

    drawBand() {
        if (this.categoryButton) {
            this.categoryButton.textContent = this.groupName(this.selectedGroup);
            this.categoryButton.setAttribute('aria-label', `Channels to show: ${this.groupName(this.selectedGroup)}`);
        }
        const root = this.dayButtons;
        if (!root) return;
        const days = this.days(), drawn = days.map(d => d.start).join();
        if (this._daysDrawn !== drawn) { // the buttons stay while the days do, so the focus does too
            this._daysDrawn = drawn;
            root.innerHTML = days.map(d => `<button type="button" class="guide-day" data-day="${d.start || ''}">${UI.escape(d.label)}</button>`).join('');
        }
        for (const button of root.querySelectorAll('.guide-day')) button.setAttribute('aria-pressed', String((Number(button.dataset.day) || null) === this.jump));
    }
});

EpgGuide.TONIGHT = 18; // the hour each button starts at
EpgGuide.MORNING = 6;
