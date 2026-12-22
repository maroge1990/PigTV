/**
 * The bookings, the clash choice, and the ones that failed or were missed.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<RecordingsPage>} */
const RecordingsPageComingUp = {
    drawComingUp() {
        const el = this.scheduledList;
        if (!el) return;
        this.drawnWinners = new Map(); // what this draw shows; replaced below when it shows a "Record this one instead"
        const section = this.scheduledSection;
        const count = this.scheduledCount;
        const show = (on) => { if (section) section.hidden = !on; };
        if (count) count.innerHTML = '';
        if (this.failed.scheduled) {
            show(true);
            UI.setState(el, 'error', { title: 'What is coming up could not be loaded.', detail: 'Scheduled recordings still record.' },
                { run: () => this.loadScheduled() });
            return;
        }
        if (this.data.upcoming === null) { show(true); el.innerHTML = this.skeleton('chips'); return; }
        const items = this.visible(this.data.upcoming, 'schedule');
        if (!items.length) { show(false); el.innerHTML = ''; return; }
        show(true);
        if (count) count.innerHTML = `<span class="pig-amount">${items.length}</span> scheduled`;

        const e = UI.escape;
        // #12: a clash is shown on each schedule involved, never silent (D-28). D-42: the one scheduled first records
        // (`beatenBy` names who wins); the other waits until someone chooses it instead or cancels the winner.
        const titles = new Map((this.data.upcoming || []).map(i => [i.id, `${i.title} (${i.channel_name || 'unknown channel'})`]));
        const names = (ids) => e(ids.map(id => titles.get(id) || `schedule #${id}`).join(', '));
        const beaten = (item) => Array.isArray(item.beatenBy) && item.beatenBy.length > 0;
        const clash = (item) => {
            if (!Array.isArray(item.conflictsWith) || !item.conflictsWith.length) return '';
            if (beaten(item)) {
                return `<div class="rec-clash" data-clash>Clashes with ${names(item.beatenBy)}, which records instead: this one waits and is not recorded unless you choose it.</div>`;
            }
            return `<div class="rec-clash" data-clash>Clashes with ${names(item.conflictsWith)}: this one records${item.status === 'recording' ? '' : ' (scheduled first)'}; the other waits.</div>`;
        };
        const tag = (item) => {
            const t = (text, tone) => `<span class="rec-tag is-${tone}">${e(text)}</span>`;
            if (item.status === 'recording') return t('Recording', 'recording');
            if (item.status === 'cancelling') return t(this.statusLabel('cancelling'), 'muted'); // #347: its cancel is under way
            if (item.status === 'waiting') return t(item.error ? 'Waiting' : this.statusLabel('waiting'), 'warn');
            if (beaten(item)) return t('Clash: will not record', 'warn');
            return t(this.statusLabel(item.status), 'accent');
        };
        const when = (item) => item.status === 'recording'
            ? `Now, until ${UI.clock(item.program_end)}`
            : UI.dateTime(item.program_start);
        const sep = '\u00a0<span class="rec-sep" aria-hidden="true">·</span> '; // a line may break after the dot

        el.innerHTML = `<div class="rec-strip">${items.map(item => `
            <div class="rec-chip" data-id="${e(item.id)}">
                <div class="rec-when"><span class="pig-amount">${e(when(item))}</span>${item.channel_name ? `${sep}<span class="rec-nw">${e(item.channel_name)}</span>` : ''}</div>
                <div class="rec-title" title="${e(item.title)}">${e(item.title)}</div>
                ${item.status === 'waiting' && item.error ? `<p class="rec-note"><b>Waiting:</b> ${e(item.error)}</p>` : ''}
                ${clash(item)}
                <div class="rec-chip-foot">${tag(item)}<div class="rec-actions">${item.status === 'cancelling' ? '' : `${beaten(item) && item.status !== 'recording'
                    ? `<button type="button" class="btn btn-secondary" data-action="choose" data-id="${e(item.id)}">Record this one instead</button>` : ''}<button type="button" class="btn btn-secondary" data-action="cancel" data-id="${e(item.id)}">${item.status === 'recording' ? 'Stop' : 'Cancel'}</button>`}</div></div>
            </div>`).join('')}</div>`;

        el.querySelectorAll('[data-action="cancel"]').forEach(btn => {
            btn.addEventListener('click', () => this.cancelScheduled(btn.dataset.id));
        });
        // #417 (Codex R2): each button keeps a copy of the winners it was drawn with. A refresh replaces
        // `this.data.upcoming` before it redraws, so reading it at click time could send winners never shown.
        const shown = new Map(items.filter(beaten).map(item => [String(item.id), this.winnerIds(item)]));
        this.drawnWinners = shown;
        el.querySelectorAll('[data-action="choose"]').forEach(btn => {
            const winners = (shown.get(String(btn.dataset.id)) || []).slice();
            btn.addEventListener('click', () => this.chooseScheduled(btn.dataset.id, winners));
        });
    },

    // 0156: schedules that ended up missed or failed in the last 7 days. Only shown
    // at all when there is something to show - most of the time there is nothing.
    drawProblems() {
        const section = this.recentProblemsSection, list = this.recentProblemsList;
        if (!section || !list) return;
        const items = this.failed.scheduled ? [] : this.visible(this.data.recent, 'schedule');
        if (!items.length) {
            section.hidden = true;
            list.innerHTML = '';
            return;
        }
        section.hidden = false;
        const e = UI.escape;
        const sep = '\u00a0<span class="rec-sep" aria-hidden="true">·</span> '; // a line may break after the dot
        list.innerHTML = `<ul class="rec-list">${items.map(item => `
            <li class="rec-row" data-id="${e(item.id)}">
                <div class="rec-info">
                    <div class="rec-title">${e(item.title)}</div>
                    <div class="rec-meta">${item.channel_name ? `<span class="rec-nw">${e(item.channel_name)}</span>${sep}` : ''}<span class="pig-amount">${e(UI.dateRange(item.program_start, item.program_end))}</span></div>
                    <div class="rec-tags"><span class="rec-tag is-bad">${e(this.statusLabel(item.status))}</span></div>
                    ${item.error ? `<p class="rec-err">${e(item.error)}</p>` : ''}
                </div>
                <div class="rec-actions">
                    <button type="button" class="btn btn-secondary" data-action="delete-scheduled" data-id="${e(item.id)}">Delete</button>
                </div>
            </li>`).join('')}</ul>`;

        list.querySelectorAll('[data-action="delete-scheduled"]').forEach(btn => {
            btn.addEventListener('click', () => this.deleteProblem(btn.dataset.id));
        });
    },

    // #12 (D-42): this schedule wins its clashes; the one it beats waits instead. #417 (C-M "Checked choice"): only over
    // the winners the page shows; if they have changed (409 `clashChanged`) nothing is chosen and the page shows the
    // clash as it is now, to be chosen again. Codex R2: `shownWinners` is the copy bound to the button when it was drawn;
    // without one, the winners last drawn for it, never the live list a refresh may have replaced before redrawing.
    winnerIds(item) {
        return item && Array.isArray(item.beatenBy) ? item.beatenBy.filter(Number.isInteger) : [];
    },

    async chooseScheduled(id, shownWinners) {
        const item = (this.data.upcoming || []).find(x => String(x.id) === String(id));
        const drawn = this.drawnWinners && this.drawnWinners.get(String(id));
        const beatenBy = (Array.isArray(shownWinners) ? shownWinners : drawn || []).slice();
        try {
            await API.recordings.chooseScheduled(Number(id), beatenBy);
            await this.refresh();
        } catch (err) {
            if (err && (err.code === 'clashChanged' || err.status === 410)) {
                await this.refresh();
                UI.toast(err.code === 'clashChanged' ? 'That clash has changed. Look at it again, then choose.'
                    : `${item && item.title ? `${item.title} is` : 'It is'} no longer waiting to record.`);
                return;
            }
            UI.toast(UI.errorText(err, 'Could not record this one instead.'), { kind: 'error' });
        }
    }
};
Object.assign(RecordingsPage.prototype, RecordingsPageComingUp);
