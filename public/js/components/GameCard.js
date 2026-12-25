/**
 * The picture card of a game, an event or a programme (Sport, Recordings): the two sides with their badges over
 * their own colours, or a picture and a title; the competition or channel at the top left, a word at the top right,
 * the sport's line drawing behind, and how far it was watched along the foot. The same card as the Apple app's.
 *
 * The colours are drawn dark in both themes: a side's colour is mixed into plum and kept inside a band of brightness,
 * so white text always reads on it.
 */
'use strict';

const GameCard = (() => {
    const PLUM = [42, 34, 54];
    const CHARCOAL = [58, 56, 64], BONE = [71, 68, 78]; // what black and white become
    const SHARE = 0.36, RED_SHARE = 0.28; // of the team's colour; red takes less, so it never looks like "live"
    const BRIGHTEST = 0.045, DARKEST = 0.016; // relative luminance
    /** Two colours for a card without two sides, by sport. */
    const EVENT = { Motorsport: ['#43222d', '#2c2232'], Combat: ['#3a2530', '#2a2230'], Tennis: ['#33284a', '#2a2236'], Golf: ['#1f3a2c', '#252b40'],
        Cricket: ['#1f3a34', '#252b40'], Football: ['#4a2232', '#262a46'], 'American football': ['#1d3a36', '#1f2a48'],
        'Australian football': ['#2c2c34', '#3a2228'], Basketball: ['#4a2228', '#2a2230'] };
    const PLAIN = ['#33293f', '#2a2236'];
    const ART = new Set(['american-football', 'australian-football', 'baseball', 'basketball', 'combat', 'cricket', 'football', 'golf', 'ice-hockey',
        'motorsport', 'netball', 'rugby-league', 'rugby-union', 'tennis']);

    const rgb = (hex) => {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
        return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null;
    };
    const css = (c) => `rgb(${c.map(v => Math.max(0, Math.min(255, Math.round(v)))).join(',')})`;
    const mix = (a, b, share) => a.map((v, i) => v * share + b[i] * (1 - share));
    const luminance = (c) => c.map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; })
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
    const isGrey = (c) => Math.max(...c) - Math.min(...c) < 32;
    const isDark = (c) => (Math.max(...c) + Math.min(...c)) / 2 < 127.5;
    function hue(c) {
        const [r, g, b] = c, top = Math.max(...c), range = top - Math.min(...c);
        if (!range) return 0;
        const h = top === r ? ((g - b) / range) % 6 : top === g ? (b - r) / range + 2 : (r - g) / range + 4;
        return (h * 60 + 360) % 360;
    }
    const isRed = (c) => hue(c) >= 340 || hue(c) <= 20;

    /** A team's colour as the card shows it. */
    function mute(c) {
        if (isGrey(c)) return isDark(c) ? CHARCOAL : BONE;
        const share = isRed(c) ? RED_SHARE : SHARE;
        let dim = 1, out = mix(c, PLUM, share);
        while (luminance(out) > BRIGHTEST && dim > 0.2) { dim -= 0.02; out = mix(c.map(v => v * dim), PLUM, share); }
        while (luminance(out) < DARKEST) out = mix([255, 255, 255], out, 0.03);
        return out;
    }
    /** The one colour a side brings: its own, or its second when its own is black, white or grey and the second is not. */
    function sideColour(team) {
        const own = rgb(team && team.color), second = rgb(team && team.alternateColor);
        return own && isGrey(own) && second && !isGrey(second) ? second : own || second;
    }
    function alike(a, b) {
        if (isGrey(a) || isGrey(b)) return isGrey(a) && isGrey(b) && isDark(a) === isDark(b);
        const gap = Math.abs(hue(a) - hue(b));
        return Math.min(gap, 360 - gap) < 30;
    }
    /** Both sides' colours; when they look alike, the side not followed (else the second) takes its other colour. */
    function pair(teams, followed = []) {
        const colours = teams.map(sideColour);
        const [a, b] = colours;
        if (a && b && alike(a, b)) {
            const mover = followed.includes(1) && !followed.includes(0) ? 0 : 1, other = colours[1 - mover];
            const second = rgb(teams[mover].alternateColor);
            colours[mover] = second && !alike(second, other) ? second : isGrey(other) && isDark(other) ? [255, 255, 255] : [0, 0, 0];
        }
        return colours.map(c => c ? mute(c) : PLUM);
    }

    /** The background of a card (and of its pop-up's heading): the two sides' colours, else the sport's. */
    function background({ teams, followed, sport } = {}) {
        if (Array.isArray(teams) && teams.length === 2) {
            const [a, b] = pair(teams, followed).map(css);
            return `linear-gradient(180deg,rgba(33,27,43,0) 0%,rgba(33,27,43,.38) 100%),linear-gradient(107.6deg,${a} 0%,${a} 40%,${b} 60%,${b} 100%)`;
        }
        const [from, to] = EVENT[sport] || PLAIN;
        return `linear-gradient(160deg,${from},${to})`;
    }

    /** The sport's line drawing, or '' for a sport without one. */
    function art(sport) {
        const name = String(sport || '').toLowerCase().replace(/ /g, '-');
        return ART.has(name) ? `<img class="gcard-art" src="/img/sport/${name}.svg" alt="" draggable="false">` : '';
    }

    const STAR = '<span class="star" aria-hidden="true">★</span><span class="visually-hidden">, followed</span>';

    const DOT = { live: '<span class="live-dot" aria-hidden="true"></span>', recording: '<span class="rec-dot" aria-hidden="true"></span>' };

    /** A badge drawn in dark ink gets a light disc behind it, or it is lost on the card (its own pixels say which). */
    function checkInk(img) {
        img.classList.remove('is-dark-ink');
        if (img.getAttribute('src')?.endsWith('?on=light')) return; // on a light page dark ink reads
        try {
            const canvas = document.createElement('canvas'), size = canvas.width = canvas.height = 24;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0, size, size);
            const { data } = ctx.getImageData(0, 0, size, size);
            let ink = 0, light = 0;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] < 128) continue;
                ink++;
                if (luminance([data[i], data[i + 1], data[i + 2]]) > 0.06) light++;
            }
            if (ink && light / ink < 0.25) img.classList.add('is-dark-ink');
        } catch { /* cannot be read: as it is */ }
    }

    /** What is set to record it: a ring; recording now: the ring filled. The card's label says it in words. */
    const MARK = { set: '<span class="rec-ring" aria-hidden="true"></span>', recording: '<span class="rec-ring is-on" aria-hidden="true"></span>' };

    /** A side's score at the right of its row, its small part (overs, goals and behinds) before it; a cricket innings is set smaller, so the name keeps its room. */
    const scoreHtml = (s) => (!s ? '' : `<span class="gcard-score${s.main.length > 3 ? ' is-long' : ''} pig-amount">${s.detail ? `<small>${UI.escape(s.detail)}</small>` : ''}<b>${UI.escape(s.main)}</b></span>`);

    /** The two sides under each other, each with its score when there is one, or the picture with the title and a line under it. */
    function body({ teams, followed = [], league, title, sub, subStar, image, scores }) {
        const e = UI.escape;
        if (Array.isArray(teams) && teams.length === 2) {
            return `<span class="gcard-sides">${teams.map((t, i) => `<span class="gcard-side">${SportView.badge(t.name, t.logo, 54, league)}`
                + `<span class="gcard-name">${e(t.name)}${followed.includes(i) ? STAR : ''}</span>${scores ? scoreHtml(scores[i]) : ''}</span>`).join('')}</span>`;
        }
        return `<span class="gcard-event">${image ? `<img class="gcard-image" src="${e(image)}" alt="" loading="lazy" draggable="false" data-hide-broken>` : ''}`
            + `<span class="gcard-words"><span class="gcard-name">${e(title)}</span>${sub ? `<span class="gcard-sub">${e(sub)}${subStar ? STAR : ''}</span>` : ''}</span></span>`;
    }

    /**
     * A card. `key` names it (data-id); `action` is its button's data-action; `label` what a screen reader calls it.
     * `corner`: { text, tone, lead, mark } at the top right, tone 'live' (red dot), 'recording' (rose dot) or 'warn' (amber),
     * `lead` a quieter word before it, `mark` 'set' or 'recording'. `scores`: [{ main, detail }, …], one a side. `percent`: how far watched
     * (null: no bar). `more`: the ⋯ button's name. `picked`: true or false while choosing several, else undefined.
     */
    function html(card) {
        const e = UI.escape, { key, action = 'open', label, corner, percent = null, more, picked } = card;
        const warn = corner && corner.tone === 'warn';
        const word = !corner || !corner.text ? '' : `<span class="gcard-corner${corner.tone ? ` is-${corner.tone}` : ''} pig-amount">`
            + `${MARK[corner.mark] || ''}${DOT[corner.tone] || ''}${corner.lead ? `<span class="gcard-lead">${e(corner.lead)}</span>` : ''}${e(corner.text)}</span>`;
        const pressed = picked === undefined ? '' : ` aria-pressed="${picked}"`;
        return `<article class="gcard${warn ? ' is-warn' : ''}${picked ? ' is-picked' : ''}"${warn ? '' : ` style="background:${background(card)}"`}>`
            + (warn ? '' : art(card.sport))
            + `<button type="button" class="gcard-hit" data-action="${e(action)}" data-id="${e(key)}" data-key="${e(`${action}:${key}`)}" aria-label="${e(label)}"${pressed}></button>`
            + `<span class="gcard-top"><span class="gcard-from">${e(card.from || '')}</span>${word}</span>${body(card)}`
            + (percent === null ? '' : `<span class="gcard-bar" aria-hidden="true"><span style="width:${percent}%"></span></span>`)
            + (picked ? '<span class="gcard-tick" aria-hidden="true">✓</span>' : '')
            + (more ? `<button type="button" class="gcard-more" data-action="more" data-id="${e(key)}" data-key="${e(`more:${key}`)}" aria-haspopup="menu" aria-expanded="false" aria-label="${e(more)}">⋯</button>` : '')
            + '</article>';
    }

    return { html, background, pair, checkInk };
})();

window.GameCard = GameCard;
