/**
 * #323, D-65: the channel pickers' words and markup: one row per channel name, one chip per quality.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
Object.assign(SportView, (() => {
    // ---------- D-65: channel pickers, one row per channel name, one chip per quality ----------

    // best first: measured 4K, 1080, 720, SD; a name's HD (unmeasured, 720 or 1080) between 1080 and 720; unknown last
    const QUALITY_RANK = { '4K': 0, '1080': 1, HD: 1.5, '720': 2, SD: 3 };
    const NAME_LABEL = { UHD: '4K', FHD: '1080', HD: 'HD', SD: 'SD' };
    /**
     * A channel's quality as the picker shows it: the server's measurement (`measured` { label, fps }, #265 step 2) or,
     * never measured, the label its name gives (`quality`, C-X), marked as a guess (a dashed badge). label null: neither.
     */
    function qualityOf(c) {
        const m = c && c.measured;
        if (m && typeof m.label === 'string' && m.label) return { label: m.label, fps: Number.isFinite(m.fps) ? m.fps : null, measured: true };
        return { label: (c && NAME_LABEL[c.quality]) || null, fps: null, measured: false };
    }
    const qualityRank = (q) => (q.label in QUALITY_RANK ? QUALITY_RANK[q.label] : 9) + (q.measured ? 0 : 0.25) - (q.fps || 0) / 1000;
    // quality words in a channel's name (UHD, FHD, HD, SD, 4K, 1080p50, 720p, 50fps, HDR, superscript ᵁᴴᴰ …), so the
    // copies of one channel ("Sky Sports F1 UHD", "Sky Sports F1 HD", "Sky Sports F1") share one row
    // ("UHD/4K": a slash before a quality word goes with it)
    const QUALITY_WORDS = /[\s\-_|/]*[([]?\b(?:u?hd|fhd|sd|hdr(?:10)?|[48]k|\d{3,4}[pi](?:\s?\d{2})?|\d{2}\s?fps)\b[)\]]?/gi;
    function baseName(name) {
        const folded = String(name || '').replace(/[ᵁ][ᴴ][ᴰ]|[ᶠ][ᴴ][ᴰ]|[ᴴ][ᴰ]|[ˢ][ᴰ]/g, ' ').replace(QUALITY_WORDS, ' ').replace(/\s+/g, ' ').trim();
        return folded || String(name || '').trim();
    }
    /**
     * The picker's rows: one per channel name (quality words aside: the server's `nameKey`, else the same rule here), in the order the server ranked the channels (best
     * first), each with its chips best first; copies with the same quality, frame rate and airing fold into one chip, whose
     * `channels` keep the server's order (the first is the one a chip plays or records).
     * @returns {{ key, name, chips: { key, q, channels }[] }[]}
     */
    function channelGroups(channels) {
        const rows = new Map();
        for (const c of channels || []) {
            const name = baseName(c.name), key = typeof c.nameKey === 'string' && c.nameKey ? c.nameKey : name.toLowerCase(); // the server's key when sent
            let row = rows.get(key);
            if (!row) rows.set(key, row = { key, name, chips: [] });
            // copies fold only when their own airing (C-I start/end) is the same too: one airing more is a chip of its own
            const start = Number.isFinite(c.start) ? c.start : null, end = Number.isFinite(c.end) ? c.end : null;
            const q = qualityOf(c), chipKey = `${q.measured ? 'm' : 'n'}:${q.label || ''}:${q.fps || ''}:${start ?? ''}:${end ?? ''}`;
            let chip = row.chips.find(x => x.key === chipKey);
            if (!chip) row.chips.push(chip = { key: chipKey, q, start, end, channels: [] });
            chip.channels.push(c);
        }
        for (const row of rows.values()) row.chips.sort((a, b) => qualityRank(a.q) - qualityRank(b.q));
        return [...rows.values()];
    }
    /** A quality in words, as every list of feeds says it: "HD 1080 · 50 fps". */
    function qualityWords(q) {
        const name = { '1080': 'HD 1080', '720': 'HD 720' }[q && q.label] || (q && q.label);
        return name ? `${name}${q.fps ? ` · ${q.fps} fps` : ''}` : 'Quality unknown';
    }
    /** Every feed among `channels`, best first within each channel name: [{ c, q }], the rows of a Quality list. */
    const feeds = (channels) => channelGroups(channels).flatMap(r => r.chips.flatMap(chip => chip.channels.map(c => ({ c, q: chip.q }))));

    return {
        qualityOf, baseName, channelGroups, qualityWords, feeds
    };
})());
