/**
 * #323: Sport's front page, on a computer and on a phone: sections, following, rows and More sports.
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
Object.assign(SportView, (() => {
    const {
        followKey, followTrailing, badge, e, ICON, headerLine, label, railGames, card, alsoInYourSports, alsoLine, game, hero, NO_HERO, sportOf,
        banner, backdrop, heroButtons, sections, allSports, showsLive, unique, terminal, dot, sportTitle, xrow, cardItem, nextStart, emptyLine,
        rowTime, twoSided, followedSides, scores, cardClock, isOnAir, channelLine, capitalized, statusWord, startLine, shortScore, star, leagueBadge,
        onAirLine, action, event, staleNote, scoresNote
    } = SportView;

    // ---------- markup: the front page (SportFrontTVPage) ----------

    function followItems(front, now) {
        return (front.follows || []).map(f => ({ key: followKey(f), title: f.name, trailing: followTrailing(f, front, now),
            live: f.state === 'live', badge: badge(f.name, f.logo, 22, f.league) }));
    }

    /**
     * #327: a single row of cards; on a wide window ‹ › buttons at its ends scroll it a page of cards at a time. They are
     * drawn hidden: the page shows each only while the row runs on past that end (SportsPage.updateRails). A phone keeps
     * its swipe rows, with no buttons.
     */
    function railHtml(key, name, cards, ctx = {}) {
        const rail = `<div class="rail" data-rail="${e(key)}">${cards}</div>`;
        if (ctx.phone) return rail;
        const arrow = (dir) => `<button type="button" class="rail-arrow ${dir}" data-act="rail-${dir}" data-key="rail-${dir}:${e(key)}" aria-label="${e(`${dir === 'prev' ? 'Earlier' : 'More'} games, ${name}`)}" hidden>${dir === 'prev' ? ICON.back : ICON.chev}</button>`;
        return `<div class="rail-wrap">${arrow('prev')}${rail}${arrow('next')}</div>`;
    }

    function section(sec, ctx, { link = false } = {}) {
        const { front, now, labels } = ctx;
        const note = headerLine(sec, front, now, labels);
        const head = link
            ? `<button type="button" class="sec-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="sec:${e(sec.sport)}"><span class="s">${e(sec.sport)}</span><span class="chev" aria-hidden="true">›</span><span class="note">${e(note)}</span></button>`
            : `<div class="sec-h"><span class="s">${e(sec.sport)}</span><span class="note">${e(note)}</span></div>`;
        const rails = sec.rails.map(r => `${sec.rails.length > 1 ? `<div class="rail-k">${e(label(r.league, labels))}</div>` : ''}${railHtml(r.league, label(r.league, labels), railGames(front, r).map(g => card(g, ctx)).join(''), ctx)}`).join('');
        return `<section class="sec" aria-label="${e(sec.sport)}"><h3 class="sec-title">${head}</h3>${rails}</section>`;
    }

    function also(front, now, { link = false } = {}) {
        const sports = alsoInYourSports(front);
        if (!sports.length) return '';
        const chip = (s) => {
            const line = alsoLine(s, front, now), inner = `${e(s)}${line ? ` <span>${e(line)}</span>` : ''}`;
            return link ? `<button type="button" class="b" data-act="open-sport" data-sport="${e(s)}" data-key="also:${e(s)}">${inner}</button>` : `<span class="b">${inner}</span>`;
        };
        return `<div class="also"><span class="also-t">Also in your sports</span>${sports.map(chip).join('')}</div>`;
    }

    /** The desktop front page's content (the header is drawn by `page`). */
    function frontDesktop(ctx) {
        const { front, hide, now, heroId, followIndex, labels, map, links = false } = ctx;
        const g = game(front, heroId);
        const words = g ? hero(g, front, hide, now, labels) : NO_HERO;
        const sport = g ? sportOf(g.league, null, front) : null;
        const html = banner({ hero: words, items: followItems(front, now),
            listTitle: '<span class="up">Following</span> · your order, playing now on top', selected: followIndex,
            art: backdrop(g, front, followIndex, map), actions: heroButtons(g, now, links ? sport : null, ctx) });
        // round 50 (rule 48): four sport sections side by side, three rows each; the rest are More sports tiles
        const secs = nothingOn(front, now) ? `<p class="xnote fquiet" role="status">${e(NOTHING_ON)}</p>`
            : `<div class="fsecs">${prioritySections(front).map(s => frontSection(s, ctx, { link: links })).join('')}</div>`;
        return html + secs + moreTiles(front, now, { link: links }, ctx);
    }

    // ---------- round 50: the front page's sections by priority (rule 48) and More sports (rule 40) ----------

    /**
     * Rule 48: four sport sections. The server's `sections` (C-X r50: the account's priority order, a sport qualifying with a
     * game live or starting in 12 hours, the rest filled by priority); without them, the first four sports in the order
     * their rails come.
     */
    function prioritySections(front) {
        const all = sections(front), by = new Map(all.map(s => [s.sport, s]));
        // Build 2 D1: a server that sends `sections` decides them, an empty list included (nothing live or soon)
        if (Array.isArray(front.sections)) {
            return front.sections.filter(s => s && typeof s.sport === 'string').slice(0, 4).map(s => by.get(s.sport) || { sport: s.sport, rails: [] });
        }
        return all.slice(0, 4);
    }
    const sportLive = (front, sport) => (front.sports || []).filter(s => (s.sport || s.league) === sport).reduce((n, s) => n + (s.live || 0), 0);
    /** Rule 40: every other sport as a tile, live first: the server's `more`, else the followed sports not in a section. */
    function moreSports(front) {
        const shown = prioritySections(front).map(s => s.sport);
        if (Array.isArray(front.more)) return front.more.filter(m => m && typeof m.sport === 'string' && !shown.includes(m.sport)).map(m => ({ sport: m.sport, live: m.live || 0, next: Number.isFinite(m.next) ? m.next : null }));
        const rest = allSports(front).filter(s => !shown.includes(s)).map(sport => ({ sport, live: sportLive(front, sport) }));
        return [...rest.filter(x => x.live > 0), ...rest.filter(x => !(x.live > 0))];
    }
    const NOTHING_ON = 'No games live or starting in the next 12 hours';
    /** Build 2 D1: `sections` from a 1017+ server (never a "fill" one) decide what shows; an older server's (filled) do not. */
    const serverDecides = (front) => Array.isArray(front.sections) && !front.sections.some(s => s && s.reason === 'fill');
    /** Nothing on: no game live, and none starting in the next 12 hours. Build 2 D1 (Codex high): a server that sends
     *  `sections` has decided it (a Test resuming within 12 h qualifies though its card's start is past). */
    const nothingOn = (front, now) => serverDecides(front) ? front.sections.length === 0 : !(front.games || []).some(g => showsLive(g) || (g.status === 'scheduled' && g.start >= now - 60000 && g.start - now <= 12 * 3600000));
    /** A section's games: live first, then the next to start, then the latest finished. */
    function sectionGames(sec, front) {
        const games = unique(sec.rails.flatMap(r => railGames(front, r)));
        const rank = (g) => (showsLive(g) ? 0 : !terminal(g) ? 1 : 2);
        return games.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? b.start - a.start : a.start - b.start));
    }
    const SPORT_TONE = { Football: 'epl', Cricket: 'cricket', Basketball: 'nba', 'American football': 'nfl', Motorsport: 'f1', 'Rugby league': 'nrl', 'Australian football': 'afl', Baseball: 'mlb' };
    function frontSection(sec, ctx, { link = false } = {}) {
        const { front, now } = ctx;
        const live = sportLive(front, sec.sport);
        const note = live > 0 ? `<span class="lv">${dot()}${e(`${live} live`)}</span>` : '';
        const head = link ? `<button type="button" class="fsec-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="sec:${e(sec.sport)}"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="chev" aria-hidden="true">›</span>${note}</button>`
            : `<span class="fsec-h"><span class="s">${e(sportTitle(sec.sport, ctx))}</span>${note}</span>`;
        const rows = sectionGames(sec, front).slice(0, ROWS_PER_SPORT).map(g => xrow(cardItem(g, ctx, { code: true })));
        const next = nextStart(sec.sport, front);
        return `<section class="fsec" aria-label="${e(sportTitle(sec.sport, ctx))}"><h3 class="sec-title">${head}</h3>`
            + (rows.length ? `<div class="xcard">${rows.join('')}</div>` : emptyLine(next != null ? `Next: ${rowTime(next, now)}` : 'Nothing in the next three days')) + '</section>';
    }
    /** More sports: a tile per sport in its brand colour (S3), "● N live" on a live one. */
    function moreTiles(front, now, { link = false } = {}, tileCtx = {}) {
        const list = moreSports(front);
        if (!list.length) return '';
        const tile = (m) => {
            const inner = `<span class="s">${e(sportTitle(m.sport, tileCtx))}</span>${m.live > 0 ? `<span class="lv">${dot()}${e(`${m.live} live`)}</span>` : m.next ? `<span class="nx">${e(rowTime(m.next, now))}</span>` : ''}`;
            const cls = `xtile lg-${SPORT_TONE[m.sport] || 'other'}`;
            return link ? `<button type="button" class="${cls}" data-act="open-sport" data-sport="${e(m.sport)}" data-key="tile:${e(m.sport)}">${inner}</button>` : `<span class="${cls}">${inner}</span>`;
        };
        return `<section class="xmore" aria-label="More sports"><h3 class="sec-title">More sports</h3><div class="xtiles">${list.map(tile).join('')}</div></section>`;
    }

    // ---------- markup: the phone front page (SportFrontPhonePage, SportPhoneModels) ----------

    /** A fixture row's parts: "★ Arsenal v Chelsea", the short score, the live clock, the line under it. */
    function row(g, ctx) {
        const { front, hide, now } = ctx;
        const names = (front.follows || []).map(f => f.name), two = twoSided(g);
        const stars = two && g.followed === true ? followedSides(g, names) : [];
        const sc = two ? scores(g, front, hide) : null;
        const ongoing = showsLive(g);
        const clock = ongoing ? cardClock(g, front, hide) : null;
        // S1: the red dot and the clock ("2nd half 67'"), or "Live": no LIVE badge; a result "Final"
        const live = isOnAir(g) ? clock : ongoing ? clock || 'Live' : null;
        const channel = channelLine(g);
        const sub = ongoing ? channel : terminal(g) ? capitalized(statusWord(g)) : [startLine(g, now), channel].filter(Boolean).join(' · ');
        const short = sc ? shortScore(sc) : null;
        return { two, stars, score: sc ? sc.join('–') : null, short: short ? short.main : null, detail: short ? short.detail : null, live, sub };
    }
    function rowHtml(g, ctx) {
        const r = row(g, ctx);
        let l1;
        if (r.two) {
            const title = g.competitors.map((c, i) => `${e(c.name)}${r.stars.includes(i) ? star() : ''}`).join(' v ');
            l1 = `${badge(g.competitors[0].name, g.competitors[0].logo, 22, g.league)}<span class="t">${title}</span>${badge(g.competitors[1].name, g.competitors[1].logo, 22, g.league)}`;
        } else {
            // iOS: a session's row is titled by the session ("Race"); its event is read after it
            l1 = `${leagueBadge(g.league)}<span class="t">${g.followed === true ? star() : ''}${e(g.session || g.title)}${g.session ? `<span class="visually-hidden">, ${e(g.title)}</span>` : ''}</span>`;
        }
        // iPhone: the short score; a screen reader hears the whole one
        if (r.score) l1 += r.short === r.score ? `<span class="sc pig-amount">${e(r.score)}</span>`
            : `<span class="sc pig-amount"><span aria-hidden="true">${e(r.short)}</span><span class="visually-hidden">${e(r.score)}</span></span>`;
        const l2 = [r.live ? `<span class="lv">${dot()}${e(r.live)}</span>` : '', r.sub ? `<span>${e(r.sub)}</span>` : ''].filter(Boolean).join('<span aria-hidden="true"> · </span>');
        // iOS draws no record mark on a row (the menu says it)
        return `<button type="button" class="row" data-act="game" data-id="${e(g.id)}" data-key="row:${e(g.id)}"><span class="l1">${l1}</span><span class="l2 pig-amount">${l2}</span></button>`;
    }

    /** A follow's carousel card (SportPhoneLayout.card): its game's card, or the follow with nothing in three days. */
    function phoneCard(index, ctx) {
        const { front, labels, links = false } = ctx;
        const f = front.follows[index], g = game(front, f.gameId), leagueWord = label(f.league, labels);
        if (!g) {
            const body = `${badge(f.name, f.logo, 48, f.league)}<span class="ft">${e(f.name)}</span>`;
            return `<div class="fcard" data-index="${index}"><div class="kicker k"><span>${e(leagueWord)}</span></div>`
                + (links ? `<button type="button" class="fbody fsolo" data-act="open-sport" data-sport="${e(f.sport || sportOf(f.league, null, front))}" data-key="fc:${index}">${body}</button>`
                    : `<div class="fbody fsolo">${body}</div>`)
                + `<div class="fline">Nothing in the next three days</div></div>`;
        }
        return gameCard(g, ctx, { key: `fc:${index}`, leagueWord, solo: f });
    }
    /** A game's carousel card: kicker, the two sides and the short score (or "v"), the line, Watch and Record (Remind me is in the menu, #345). */
    function gameCard(g, ctx, { key, leagueWord, solo = null }) {
        const { front, now } = ctx;
        const r = row(g, ctx), live = r.live != null;
        let kicker = live ? `${isOnAir(g) ? 'On air' : 'Live'} · ${leagueWord}` : terminal(g) ? `${statusWord(g)} · ${leagueWord}` : `${leagueWord} · ${startLine(g, now)}`;
        const line = [];
        if (isOnAir(g)) line.push(onAirLine(g));
        else if (live) { if (r.live !== 'Live') line.push(r.live); }
        else if (!terminal(g)) line.push(startLine(g, now));
        else line.push(capitalized(statusWord(g)));
        const ch = channelLine(g);
        if (ch && !terminal(g)) line.push(ch);
        let mid;
        if (r.two) {
            const side = (c, i) => `<span class="fside"><span class="bw">${badge(c.name, c.logo, 48, g.league)}${r.stars.includes(i) ? '<span class="st" aria-hidden="true">★</span>' : ''}</span><span class="fn">${r.stars.includes(i) ? '<span class="visually-hidden">Your team, </span>' : ''}${e(c.name)}</span></span>`;
            // the short score in the middle, as large as fits, the overs or goals.behinds small under it (iOS #254)
            const size = !r.short ? '' : r.short.length <= 5 ? '' : r.short.length <= 9 ? ' mid' : ' small';
            const score = !r.score ? '<span class="fscore v pig-amount">v</span>'
                : `<span class="fscore${size} pig-amount">${r.short === r.score ? e(r.score) : `<span aria-hidden="true">${e(r.short)}</span><span class="visually-hidden">${e(r.score)}</span>`}</span>`
                + (r.detail ? `<span class="fdetail pig-amount" aria-hidden="true">${e(r.detail)}</span>` : '');
            mid = `<span class="fsides">${side(g.competitors[0], 0)}<span class="fmid">${score}</span>${side(g.competitors[1], 1)}</span>`;
        } else {
            // iOS: the follow's badge, else the league's monogram disc in its colour
            const who = solo ? badge(solo.name, solo.logo, 48, g.league) : badge(g.league, null, 48, g.league);
            mid = `<span class="fsolo">${who}<span class="ft">${e(g.title)}${g.session ? `<small>${e(g.session)}</small>` : ''}</span></span>`;
        }
        const act = action(g, now), ev = !terminal(g) ? event(g) : null;
        let buttons = '';
        if (ev) {
            if (act === 'watch') buttons += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="${e(key)}:watch">${ICON.play}Watch</button>`;
            buttons += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="${e(key)}:record">${ICON.rec}Record</button>`;
        }
        return `<div class="fcard"><div class="kicker k${live ? ' live' : ''}">${live ? dot() : ''}<span>${e(kicker)}</span></div>`
            + `<button type="button" class="fbody" data-act="game" data-id="${e(g.id)}" data-key="${e(key)}">${mid}<span class="fline pig-amount">${e(line.join(' · '))}</span></button>`
            + (buttons ? `<div class="factions">${buttons}</div>` : '') + '</div>';
    }
    const position = (i, count) => `${Math.min(i + 1, count)} of ${count} ${count === 1 ? 'follow' : 'follows'}`;
    function dots(count, at = 0, word = position) {
        const n = Math.min(count, 12);
        return `<div class="dots" aria-hidden="true">${Array.from({ length: n }, (_, i) => `<i${i === at ? ' class="on"' : ''}></i>`).join('')}<span>${e(word(at, count))}</span></div>`;
    }

    /** iOS SportPhoneLayout.rowsPerSport: the rows a sport's card shows on the front page; its header opens the rest. */
    const ROWS_PER_SPORT = 3;
    function frontPhone(ctx) {
        const { front, now, labels, links = false } = ctx;
        let html = '';
        const follows = front.follows || [];
        if (follows.length) {
            html += `<div class="carousel" data-carousel="follows" aria-label="Your follows">${follows.map((_, i) => phoneCard(i, ctx)).join('')}</div>${dots(follows.length)}`;
        }
        if (nothingOn(front, now)) html += `<p class="xnote fquiet" role="status">${e(NOTHING_ON)}</p>`;
        else for (const sec of prioritySections(front)) {
            const games = sectionGames(sec, front).slice(0, ROWS_PER_SPORT);
            const note = headerLine(sec, front, now, labels);
            const head = links
                ? `<button type="button" class="grp-h" data-act="open-sport" data-sport="${e(sec.sport)}" data-key="grp:${e(sec.sport)}"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="chev" aria-hidden="true">›</span><span class="note">${e(note)}</span></button>`
                : `<div class="grp-h"><span class="s">${e(sportTitle(sec.sport, ctx))}</span><span class="note">${e(note)}</span></div>`;
            html += `<section class="grp" aria-label="${e(sportTitle(sec.sport, ctx))}"><h3 class="sec-title">${head}</h3><div class="rows">${games.map(g => rowHtml(g, ctx)).join('')}</div></section>`;
        }
        return html + moreTiles(front, now, { link: links }, ctx);
    }

    /** The front page's whole content below the header, for either layout; or the state block's place when empty. */
    function front(ctx) {
        const { front: f, stale, staleSince } = ctx;
        let html = '';
        if (stale) html += staleNote(staleSince);
        if (f.scores === 'unavailable') html += scoresNote();
        return html + (ctx.phone ? frontPhone(ctx) : frontDesktop(ctx));
    }
    const isEmpty = (f) => !(f.sports || []).length;

    return {
        followItems, railHtml, frontDesktop, prioritySections, moreSports, NOTHING_ON, nothingOn, frontSection, moreTiles, row, rowHtml, phoneCard,
        gameCard, position, dots, frontPhone, front, isEmpty
    };
})());
