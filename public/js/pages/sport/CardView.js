/**
 * #323: the game card, the banner and its hero, and the placeholders shaped like them.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewCardView = (() => {
    const {
        underWay, game, terminal, e, showsLive, twoSided, scores, cardStars, badge, star, startLine, isNextRound, kickerWord, dot, cardClock,
        statusWord, channelHtml, channelLine, actionLabel, logo, ICON, action, event, sportTitle
    } = SportView;

    // ---------- the hero (SportFrontHero) ----------

    const followKey = (f) => `${f.league}|${f.name}`;
    function followsGoneLive(previous, front) {
        if (!previous) return [];
        const before = new Map((previous.follows || []).map(f => [followKey(f), f.state]));
        return (front.follows || []).map((f, i) => (f.state === 'live' && before.get(followKey(f)) !== 'live' ? i : -1)).filter(i => i >= 0);
    }
    // Server 1085 (Codex R1): a Test or first-class match at stumps is not playing now, so it holds neither the hero nor a
    // follow chosen in the list (SportsPage.apply); its LIVE badge is unchanged
    const atStumps = g => g.status === 'break' && g.breakLabel === 'Stumps' && ['test', 'first-class'].includes(g.format);
    const holdsHero = g => underWay(g.status) && !atStumps(g);
    function resolveHero({ current, front, wentLive = [], selectedFollow = null, pinned = null }) {
        const follows = front.follows || [];
        if (pinned && game(front, pinned)) return pinned;
        if (selectedFollow != null && follows[selectedFollow] && game(front, follows[selectedFollow].gameId)) return follows[selectedFollow].gameId;
        if (wentLive.length) {
            const i = front.hero && front.hero.followIndex;
            if (wentLive.includes(i) && follows[i] && game(front, follows[i].gameId)) return follows[i].gameId;
            for (const j of wentLive) if (game(front, follows[j].gameId)) return follows[j].gameId;
        }
        const cur = game(front, current);
        if (cur && holdsHero(cur)) return current;
        const h = game(front, front.hero && front.hero.gameId);
        return h ? h.id : null;
    }
    /** The follow the hero belongs to, for the list's highlight. */
    function heroFollowIndex(front, heroId, selected) {
        if (!heroId) return null;
        const follows = front.follows || [];
        if (selected != null && follows[selected] && follows[selected].gameId === heroId) return selected;
        const i = front.hero && front.hero.followIndex;
        if (Number.isInteger(i) && follows[i] && follows[i].gameId === heroId) return i;
        const j = follows.findIndex(f => f.gameId === heroId);
        return j >= 0 ? j : null;
    }
    /** #261: a game under way, or not over and within an hour of its start: refresh every 20 s, else 60 s. */
    function fastRefresh(front, now) {
        return (front.games || []).some(g => underWay(g.status) || (!terminal(g) && Math.abs(g.start - now) <= 3600000));
    }

    // ---------- loading: placeholders shaped like what comes (SportPlaceholders, PageStateViews) ----------

    const bar = (w, cls = '') => `<i class="ph-bar${cls ? ` ${cls}` : ''}" style="width:${w}"></i>`;
    const phCard = (cls = 'ph-card') => `<div class="ph-block ${cls}">${bar('42%', 'sm')}${bar('90%', 'lg')}${bar('62%')}</div>`;
    const phRail = (n) => `<div class="ph-sec">${bar('260px', 'lg')}<div class="ph-rail">${Array.from({ length: n }, () => phCard()).join('')}</div></div>`;
    const phBanner = (list) => `<div class="ph-block ph-banner"><div class="ph-hero">${bar('34%', 'sm')}${bar('46%', 'xl')}${bar('16%')}<div class="ph-btns"><i class="ph-pill"></i><i class="ph-pill wide"></i></div></div>`
        + (list ? `<div class="ph-list">${bar('100%', 'sm')}${[0, 1, 2].map(() => `<div class="ph-lrow"><i class="ph-disc"></i>${bar('48%')}${bar('24%')}</div>`).join('')}</div>` : '') + '</div>';
    const phRows = (n) => `<div class="ph-sec">${bar('180px', 'lg')}<div class="ph-block ph-rows">${Array.from({ length: n }, () => `<div class="ph-row"><i class="ph-disc"></i><span>${bar('70%')}${bar('40%', 'sm')}</span></div>`).join('')}</div></div>`;
    const phCarousel = () => `<div class="ph-block ph-fcard"><div>${bar('40%', 'sm')}</div><div class="ph-sides"><i class="ph-disc big"></i>${bar('20px', 'lg')}<i class="ph-disc big"></i></div>${bar('50%')}<div class="ph-btns"><i class="ph-pill"></i><i class="ph-pill"></i></div></div>`;
    const phFixture = () => `<div class="league ph-league"><div>${`<div class="ph-chips">${[0, 1, 2].map(() => '<i class="ph-pill sm"></i>').join('')}</div>`}<div class="fxgrid">${Array.from({ length: 6 }, () => phCard('ph-fx')).join('')}</div></div>`
        + `<div class="ph-block ph-table">${bar('40%', 'lg')}${Array.from({ length: 8 }, () => `<div class="ph-lrow"><i class="ph-disc"></i>${bar('52%')}${bar('18%')}</div>`).join('')}</div></div>`;
    /**
     * #326: what loads is drawn as neutral blocks the shape and size of the real cards (iOS SportPlaceholders), pulsing,
     * with "Loading…" for screen readers; never a spinner. `kind`: front, sport, league (fixture), f1, cricket, events.
     */
    function placeholder(kind, phone = false) {
        let body;
        if (kind === 'front') body = phone ? phCarousel() + phRows(3) + phRows(3) : phBanner(true) + phRail(3) + phRail(4);
        else if (kind === 'sport') body = phone ? phCarousel() + phRows(3) : phBanner(false) + phFixture();
        else if (kind === 'f1') body = `<div class="tiles">${Array.from({ length: 5 }, () => phCard('ph-tile')).join('')}</div>`
            + `<div class="lists3">${[0, 1, 2].map(() => `<div class="ph-block ph-table">${bar('50%', 'lg')}${Array.from({ length: 6 }, () => `<div class="ph-lrow">${bar('10%')}${bar('60%')}</div>`).join('')}</div>`).join('')}</div>`;
        else if (kind === 'cricket' || kind === 'events') body = `<div class="ph-block ph-board">${bar('30%', 'sm')}${bar('50%', 'xl')}${bar('80%')}${bar('80%')}</div>${phRail(3)}`;
        else body = phFixture();
        return `<div class="sp-ph" role="status" aria-busy="true" data-ph="${e(kind)}"><span class="visually-hidden">Loading…</span><div class="ph-in" aria-hidden="true">${body}</div></div>`;
    }

    // ---------- markup: the game card (SportGameCard, the iPad's 260 x 112) ----------

    /** #310: the record mark in the card's top corner; its words for screen readers. */
    function recordMark(g) {
        const r = g.recording;
        if (r && r.scheduleId != null && r.status) {
            const clash = Array.isArray(r.clashesWith) && r.clashesWith.length ? `, Clashes with ${r.clashesWith.join(', ')}` : '';
            const words = (r.status === 'recording' ? 'Recording' : 'Set to record') + clash;
            return `<span class="rmark${r.status === 'recording' ? ' rec' : ''}${clash ? ' clash' : ''}" role="img" aria-label="${e(words)}"></span>`;
        }
        if (g.recordWhenListed) return '<span class="rmark wait" role="img" aria-label="Records when it’s listed"></span>';
        return '';
    }

    /** The card's "⋯": its menu (a sibling of the card's button, after it in keyboard order; right-click opens it too). */
    const moreButton = (id, title) => `<button type="button" class="more-btn" data-act="more" data-id="${e(id)}" data-key="more:${e(id)}" aria-haspopup="menu" aria-expanded="false" aria-label="${e(`More options for ${title}`)}"><span aria-hidden="true">⋯</span></button>`;

    /** A card in a rail: a button (Watch, or the game's menu) with the team rows or a session's lines, then the state. */
    function card(g, ctx) {
        const { front, hide, now } = ctx;
        const names = (front.follows || []).map(f => f.name);
        const followed = g.followed === true, live = showsLive(g), mark = recordMark(g);
        const cls = `gcard${followed ? ' fol' : live ? ' live' : ''}`;
        let body;
        if (twoSided(g)) {
            const sc = scores(g, front, hide), stars = cardStars(g, names);
            body = g.competitors.map((c, i) => `<span class="trow${mark ? ' reserve' : ''}">${badge(c.name, c.logo, 26, g.league)}<span class="n">${e(c.name)}${stars.includes(i) ? star() : ''}</span>${sc ? `<span class="sc pig-amount">${e(sc[i])}</span>` : ''}</span>`).join('');
        } else {
            const line = [g.status === 'scheduled' ? startLine(g, now) : '', isNextRound(g) ? '' : (g.channels && g.channels[0] ? g.channels[0].name : '')].filter(Boolean).join(' · ');
            body = `<span class="sk${mark ? ' reserve' : ''}">${e(g.session || kickerWord(g))}</span>`
                + `<span class="stitle">${followed ? star() : ''}<span class="t">${e(g.title)}</span></span>`
                + `<span class="sline">${e(line)}</span>`;
        }
        let bot = '';
        if (live) bot += `${dot()}<span class="clk pig-amount">${e(cardClock(g, front, hide, !twoSided(g)))}</span>`;
        else if (terminal(g)) bot += `<span class="res">${e(statusWord(g))}</span>`;
        else if (twoSided(g)) bot += `<span class="when pig-amount">${e(startLine(g, now))}</span>`;
        if (twoSided(g)) bot += `<span class="ch">${channelHtml(channelLine(g))}</span>`;
        else bot += `<span class="act">${e(actionLabel(g, now))}</span>`;
        const more = terminal(g) ? '' : moreButton(g.id, g.title);
        return `<div class="gitem${more ? ' has-more' : ''}" data-game="${e(g.id)}"><button type="button" class="${cls}" data-act="game" data-id="${e(g.id)}" data-key="card:${e(g.id)}">${body}<span class="cbot">${bot}</span>${mark}</button>${more}</div>`;
    }

    // ---------- markup: the banner (SportBanner) ----------

    /**
     * The banner: the hero on the left (kicker, title, line, its buttons, over a faded badge or a circuit map) and a list
     * on the right (follows on the front page, leagues on a sport page); with one item or none it runs full width.
     */
    function banner({ hero: h, items = [], listTitle = '', listNote = '', selected = null, art = null, back = null, actions = '', listAct = 'follow' }) {
        const full = items.length <= 1;
        let artHtml = '';
        if (art && art.map) artHtml = `<img class="art map" src="${e(art.map)}" alt="" aria-hidden="true">`;
        else if (art && logo(art.badge)) artHtml = `<img class="art" src="${e(logo(art.badge))}" alt="" aria-hidden="true">`;
        const backBtn = back ? `<button type="button" class="backbtn" data-act="back" aria-label="${e(back)}">${ICON.back}</button>` : '';
        let list = '';
        if (!full) {
            const VISIBLE = 4, below = Math.max(0, items.length - VISIBLE);
            const rest = items.slice(VISIBLE).map(i => i.title);
            const more = below ? `${below} more${rest.length ? ` · ${rest.slice(0, 3).join(', ')}` : ''}${rest.length > 3 ? ' …' : ''}` : '';
            list = `<div class="blist"><div class="blist-title">${listTitle}${listNote ? ` <span class="blist-note">${e(listNote)}</span>` : ''}</div>`
                + `<div class="brows">${items.map((it, i) => `<button type="button" class="brow${i === selected ? ' sel' : ''}" data-act="${e(listAct)}" data-index="${i}" data-key="${e(listAct)}:${e(it.key || i)}"${i === selected ? ' aria-current="true"' : ''}>${it.badge || ''}<span class="t">${e(it.title)}</span><span class="tr${it.live ? ' live' : ''}">${e(it.trailing)}</span></button>`).join('')}</div>`
                + `<div class="bmore">${e(more)}</div></div>`;
        }
        return `<section class="banner${full ? ' full' : ''}" aria-label="${e(h.title)}">${artHtml}${backBtn}`
            + `<div class="hero"><div class="kicker${h.live ? ' live' : ''}">${h.live ? dot() : ''}<span>${e(h.kicker)}</span></div>`
            + `<h3 class="htitle">${e(h.title)}</h3>${h.line ? `<div class="line pig-amount">${e(h.line)}</div>` : ''}`
            + `<div class="actions">${actions}</div></div>${list}</section>`;
    }

    /** The hero's buttons: Watch (on now, the one rose button); Record; "Open Football". Remind me is in the game's menu (#345). */
    function heroButtons(g, now, open = null, heroCtx = {}) {
        let out = '';
        const act = g ? action(g, now) : 'none';
        const ev = g && !terminal(g) ? event(g) : null;
        if (g && ev) {
            if (act === 'watch') out += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="hero:watch">${ICON.play}Watch</button>`;
            out += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="hero:record">${ICON.rec}Record</button>`;
        }
        if (open) out += `<button type="button" class="pill" data-act="open-sport" data-sport="${e(open)}" data-key="hero:open">Open ${e(sportTitle(open, heroCtx))}${ICON.chev}</button>`;
        return out;
    }

    /** The banner's backdrop: the F1 circuit map for a race, else the hero follow's badge, else a competitor's. */
    function backdrop(g, front, followIndex, map) {
        if (!g) return null;
        if (g.league === 'F1') return map ? { map } : null;
        const f = followIndex != null ? (front.follows || [])[followIndex] : null;
        if (f && logo(f.logo)) return { badge: f.logo };
        const c = (g.competitors || []).find(x => logo(x.logo));
        return c ? { badge: c.logo } : null;
    }

    return {
        followKey, followsGoneLive, holdsHero, resolveHero, heroFollowIndex, fastRefresh, bar, placeholder, recordMark, moreButton, card, banner,
        heroButtons, backdrop
    };
})();
Object.assign(SportView, SportViewCardView);
