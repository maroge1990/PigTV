/**
 * Programmes found by the search field.
 * One part of EpgGuide (components/EpgGuide.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<EpgGuide>} */
const EpgGuideSearch = {
    /** #321 (5): programmes whose title holds `term`, on air or starting in the next 24 h, soonest first. */
    findProgrammes(term, { limit = 30 } = {}) {
        const needle = String(term || '').toLowerCase().trim();
        if (needle.length < 2) return { list: [], total: 0 };
        const now = Date.now(), horizon = now + 24 * 3600000;
        const found = [];
        for (const channel of this.rows || []) {
            for (const prog of channel.programmes || []) {
                if (prog.stopMs <= now || prog.startMs >= horizon) continue;
                if (String(prog.title || '').toLowerCase().includes(needle)) found.push({ channel, programme: prog });
            }
        }
        found.sort((a, b) => a.programme.startMs - b.programme.startMs);
        return { list: found.slice(0, limit), total: found.length };
    },

    /** The markup of the matching programmes for the search box, or none. */
    programmeHitsHtml() {
        const hits = this._hits;
        if (!hits || !hits.list.length) return '';
        const items = hits.list.map(({ channel, programme }, i) => `
        <li><button type="button" class="epg-hit" data-hit="${i}">
          <span class="epg-hit-title">${UI.escape(programme.title || 'Unknown')}</span>
          <span class="epg-hit-where pig-amount">${UI.escape(channel.name || '')} \u00b7 ${UI.escape(UI.dateRange(new Date(programme.startMs), new Date(programme.stopMs)))}</span>
        </button></li>`).join('');
        const more = hits.total > hits.list.length ? `<p class="epg-hits-more">${hits.total - hits.list.length} more: keep typing to narrow them.</p>` : '';
        return `<section class="epg-hits" id="epg-hits" aria-label="Programmes matching your search"><h3 class="epg-hits-title">Programmes</h3><ul>${items}</ul>${more}</section>`;
    },

    /**
     * Search the programme titles a short pause after the last keystroke (the channel filter above is instant): on a
     * large guide each keystroke does no scan of its own. The panel is drawn in place, without rebuilding the grid.
     */
    searchProgrammesSoon() {
        if (!this._searchProgrammes) this._searchProgrammes = UI.debounce(() => this.searchProgrammes(), EpgGuide.SEARCH_PAUSE_MS);
        const term = this.searchInput ? this.searchInput.value.trim() : '';
        if (!term) this._hits = null; // cleared: the panel goes now
        this._searchProgrammes();
    },

    searchProgrammes() {
        const term = this.searchInput ? this.searchInput.value.trim() : '';
        this._hits = term ? this.findProgrammes(term) : null;
        const panel = this.container?.querySelector?.('#epg-hits');
        const html = this.programmeHitsHtml();
        if (panel) {
            if (html) panel.outerHTML = html; else panel.remove();
        } else if (html) {
            this.container.insertAdjacentHTML?.('afterbegin', html);
        }
    }
};
Object.assign(EpgGuide.prototype, EpgGuideSearch);
