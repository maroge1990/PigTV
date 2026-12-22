/**
 * The recording rules.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<RecordingsPage>} */
const RecordingsPageRules = {
    // ---- R5: recording rules -------------------------------------------------

    drawRules() {
        const el = this.rulesList;
        if (!el) return;
        if (this.rulesCount) this.rulesCount.innerHTML = '';
        if (this.failed.rules) {
            UI.setState(el, 'error', { title: 'The recording rules could not be loaded.', detail: 'Rules already made still record.' },
                { run: () => this.loadRules() });
            return;
        }
        if (this.data.rules === null) { el.innerHTML = this.skeleton('rows'); return; }
        const rules = this.visible(this.data.rules, 'rule');
        if (!rules.length) {
            el.innerHTML = '';
            return;
        }
        if (this.rulesCount) this.rulesCount.innerHTML = `<span class="pig-amount">${rules.length}</span> ${rules.length === 1 ? 'rule' : 'rules'}`;
        const e = UI.escape;
        el.innerHTML = `<ul class="rec-list">${rules.map(rule => {
            const what = rule.kind === 'series'
                ? `Series: ${e(rule.match)} on ${e(rule.channelName || 'its channel')}${rule.newOnly ? ' (new episodes only)' : ''}`
                : `Every game: ${e(rule.match)}`;
            const n = Number(rule.upcoming) || 0;
            const upcoming = n === 0 ? 'Nothing scheduled yet'
                : `<span class="pig-amount">${n}</span> ${n === 1 ? 'recording' : 'recordings'} scheduled`;
            return `
            <li class="rec-row" data-rule-id="${e(rule.id)}">
                <div class="rec-info">
                    <div class="rec-title">${what}</div>
                    <div class="rec-tags">${rule.enabled ? `<span class="rec-tag is-accent">On</span><span class="rec-meta">${upcoming}</span>` : '<span class="rec-tag">Off</span>'}</div>
                </div>
                <div class="rec-actions">
                    ${rule.kind === 'series' ? `<button type="button" class="btn btn-secondary" data-action="toggle-new-only" data-id="${e(rule.id)}" data-new-only="${rule.newOnly === true}"
                        aria-pressed="${rule.newOnly === true}">${rule.newOnly ? 'Record repeats too' : 'New episodes only'}</button>` : ''}
                    <button type="button" class="btn btn-secondary" data-action="toggle-rule" data-id="${e(rule.id)}" data-enabled="${rule.enabled}"
                        aria-pressed="${rule.enabled}">${rule.enabled ? 'Turn off' : 'Turn on'}</button>
                    <button type="button" class="btn btn-secondary" data-action="delete-rule" data-id="${e(rule.id)}">Delete</button>
                </div>
            </li>`;
        }).join('')}</ul>`;
        el.querySelectorAll('[data-action="toggle-rule"]').forEach(btn => {
            btn.addEventListener('click', () => this.toggleRule(btn.dataset.id, btn.dataset.enabled !== 'true'));
        });
        el.querySelectorAll('[data-action="toggle-new-only"]').forEach(btn => {
            btn.addEventListener('click', () => this.setNewOnly(btn.dataset.id, btn.dataset.newOnly !== 'true'));
        });
        el.querySelectorAll('[data-action="delete-rule"]').forEach(btn => {
            btn.addEventListener('click', () => this.deleteRule(btn.dataset.id));
        });
    },

    async addSportRule() {
        const input = document.getElementById('rule-add-match');
        const status = document.getElementById('rule-add-status');
        const match = (input?.value || '').trim();
        if (!match) return;
        if (status) status.textContent = 'Adding…';
        try {
            const rule = await API.recordings.addRule({ kind: 'sport', match });
            if (input) input.value = '';
            if (status) status.textContent = rule.scheduled === 1 ? 'Added: 1 game scheduled' : `Added: ${rule.scheduled || 0} games scheduled`;
            await this.refresh();
        } catch (err) {
            if (status) status.textContent = UI.errorText(err, 'The rule was not added.');
        }
    },

    async toggleRule(id, enabled) {
        try {
            await API.recordings.updateRule(id, { enabled });
            await this.refresh();
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not change the rule.'), { kind: 'error' });
        }
    },

    // #62: a series rule records only new episodes (as the Apple Record page's "Every new episode") or repeats too.
    async setNewOnly(id, newOnly) {
        try {
            await API.recordings.updateRule(id, { newOnly });
            await this.refresh();
        } catch (err) {
            UI.toast(UI.errorText(err, 'Could not change the rule.'), { kind: 'error' });
        }
    }
};
Object.assign(RecordingsPage.prototype, RecordingsPageRules);
