/**
 * Golf, tennis, UFC, IndyCar and NASCAR (C-V).
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewEventsView = (() => {
    const {
        evHiddenNote, e, star, when, surname, sameDay, game, railHtml, ICON, dayClock, label, sportLeagues, hero, banner, leagueItems, heroButtons,
        card, lower, shapeOf, serverChips, rowTime, hiddenCard, tableHtml, dot, NO_SCORES, recOf, weekday, strongestRec, windowOf, pickRows, xrow,
        allRow, countsLine, countOf, rowCols, emptyLine
    } = SportView;

    // ---------- events: golf, tennis, UFC, IndyCar and NASCAR (C-V; SportEventsViews, SportEventsModels) ----------

    const EV_ONGOING = ['live', 'break', 'suspended'];
    const EV_DONE = ['finished', 'done', 'final'];
    /** A name is followed when the event's `followed` has it (a doubles pair when either of its names is). */
    function evFollowed(name, ev) {
        if (!name || !(ev.followed || []).length) return false;
        return ev.followed.includes(name) || String(name).split(' / ').some(n => ev.followed.includes(n));
    }
    /** The event the page leads with: one under way, else the next to start, else the latest. */
    function evFocus(events) {
        return events.find(x => EV_ONGOING.includes(x.status)) || events.filter(x => x.status === 'scheduled').sort((a, b) => a.start - b.start)[0]
            || [...events].sort((a, b) => b.start - a.start)[0] || null;
    }

    /** Golf: the leaderboard (top 11; hidden: none), your players beside it, the week's other events. */
    function golfHtml(evs, focus, ctx) {
        const { hide, phone, now } = ctx;
        const parOf = (t) => { if (t == null) return null; const s = String(t).trim().replace('−', '-').replace('+', ''); return s.toUpperCase() === 'E' ? 0 : Number.isFinite(Number(s)) && s !== '' ? Number(s) : null; };
        const lb = focus.leaderboard || [], leader = lb.find(r => r.pos != null);
        const board = hide ? `<div class="lcard"><div class="lh"><b>Leaderboard</b></div>${evHiddenNote('Scores hidden')}</div>`
            : `<div class="lcard"><div class="lh"><b>Leaderboard</b><span>Top ${Math.min(11, lb.length)}</span></div><table class="lb"><thead><tr><th scope="col" class="tl">Pos</th><th scope="col" class="tl">Player</th><th scope="col">To par</th>${phone ? '' : '<th scope="col">R1</th><th scope="col">R2</th><th scope="col">R3</th>'}</tr></thead><tbody>`
                + lb.slice(0, 11).map(r => `<tr${evFollowed(r.name, focus) ? ' class="me"' : ''}><td class="pos">${e(r.pos ?? (r.status ? r.status.toUpperCase() : '–'))}</td><td class="nm">${evFollowed(r.name, focus) ? star('Your player') : ''}${e(r.name)}</td><td class="tp pig-amount">${e(r.toPar ?? '–')}</td>${phone ? '' : [0, 1, 2].map(i => `<td class="r pig-amount">${e((r.rounds || [])[i] ?? '–')}</td>`).join('')}</tr>`).join('')
                + '</tbody></table></div>';
        let mine = lb.filter(r => evFollowed(r.name, focus));
        // #323 review: hidden, the leaderboard's order would rank your players: they go in the follow order, else by name
        if (hide) {
            const order = (n) => { const i = (focus.followed || []).findIndex(f => f === n || String(n).split(' / ').includes(f)); return i < 0 ? Infinity : i; };
            mine = [...mine].sort((a, b) => order(a.name) - order(b.name) || String(a.name).localeCompare(String(b.name)));
        }
        const players = mine.length ? `<div><h4>Your players</h4>${mine.map(r => {
            if (hide) return `<div class="pcard"><div class="t">${star('Your player')}${e(r.name)}</div><div class="rd">${e(['In the field', focus.round ? `round ${focus.round} in play` : null].filter(Boolean).join(' · '))}</div></div>`;
            const mineP = parOf(r.toPar), lead = parOf(leader && leader.toPar);
            const gap = mineP != null && lead != null ? (mineP - lead <= 0 ? 'Leader' : `${mineP - lead} behind`) : null;
            return `<div class="pcard"><div class="t">${star('Your player')}${e(r.name)}<span class="ps">${e(r.pos ?? (r.status || '').toUpperCase())}</span><span class="tp pig-amount">${e(r.toPar ?? '')}</span></div>`
                + `<div class="rd pig-amount">${[0, 1, 2].map(i => `<span>R${i + 1} ${e((r.rounds || [])[i] ?? '–')}</span>`).join('')}${gap ? `<span class="gk">To the lead</span><span class="gap">${e(gap)}</span>` : ''}</div></div>`;
        }).join('')}</div>` : '';
        const also = evs.filter(x => x !== focus);
        const alsoLine = (x) => {
            if (x.status === 'scheduled') return when(x.start, now);
            const lead2 = (x.leaderboard || []).find(r => r.pos != null);
            if (!hide && lead2) return [surname(lead2.name), lead2.toPar].filter(Boolean).join(' ');
            if (x.breakLabel) return x.breakLabel;
            if (EV_ONGOING.includes(x.status)) return x.round ? `Round ${x.round} in play` : 'In play';
            return hide ? 'Finished' : 'Final';
        };
        const alsoHtml = also.length ? `<div><h4>Also this week</h4>${also.map(x => `<div class="slim"><b>${e(x.name)}</b><span class="w">${e(alsoLine(x))}</span></div>`).join('')}</div>` : '';
        return `<div class="golf${players || alsoHtml ? '' : ' solo'}">${board}${players || alsoHtml ? `<div class="sidecol">${players}${alsoHtml}</div>` : ''}</div>`;
    }

    /** Tennis: Your players, Live now, Tonight, Results today; with scores hidden no sets and no winner. */
    function tennisHtml(evs, ctx) {
        const { hide, now } = ctx;
        const all = evs.flatMap(ev => (ev.matches || []).map(m => ({ ev, m })));
        const rank = (m) => (EV_ONGOING.includes(m.status) ? 0 : m.status === 'scheduled' ? 1 : 2);
        const yours = all.filter(x => (x.m.players || []).some(p => evFollowed(p.name, x.ev)))
            .sort((a, b) => rank(a.m) - rank(b.m) || (rank(a.m) === 2 ? b.m.start - a.m.start : a.m.start - b.m.start));
        const live = all.filter(x => EV_ONGOING.includes(x.m.status));
        const tonight = all.filter(x => x.m.status === 'scheduled' && sameDay(x.m.start, now) && x.m.start >= now - 3600000).sort((a, b) => a.m.start - b.m.start);
        const results = all.filter(x => EV_DONE.includes(x.m.status) && sameDay(x.m.start, now)).sort((a, b) => b.m.start - a.m.start);
        const matchCard = ({ ev, m }) => {
            const ongoing = EV_ONGOING.includes(m.status);
            const state = ongoing ? 'Live' : m.status === 'scheduled' ? when(m.start, now) : hide ? 'Finished' : 'Final';
            const followed = (m.players || []).some(p => evFollowed(p.name, ev));
            const card = ctx.front ? game(ctx.front, ev.id) : null;
            const rows = (m.players || []).map((p, i) => {
                const name = p.name ? (p.seed ? `${p.name} [${p.seed}]` : p.name) : 'TBD';
                const sets = hide || !m.sets ? [] : m.sets.map(s => s[i]).filter(v => v != null);
                const won = !hide && p.winner === true;
                return `<span class="trow${won ? ' won' : ''}">${evFollowed(p.name, ev) ? star('Your player') : ''}<span class="n">${e(name)}</span>${sets.length ? `<span class="sets pig-amount">${sets.map(v => `<span>${e(v)}</span>`).join('')}</span>` : ''}</span>`;
            }).join('');
            // iOS: the state beside the kicker (red "LIVE", no dot, no live outline); a followed match the pink outline
            const inner = `<span class="tk"><span class="sk">${e([m.draw, m.round].filter(Boolean).join(' · '))}</span><span class="tst${ongoing ? ' live' : ''} pig-amount">${e(state)}</span></span>${rows}${m.court ? `<span class="court">${e(m.court)}</span>` : ''}`;
            const cls = `gcard tcard${followed ? ' fol' : ''}`;
            return `<div class="gitem titem">${card ? `<button type="button" class="${cls}" data-act="game" data-id="${e(card.id)}" data-key="tm:${e(m.id)}">${inner}</button>` : `<div class="${cls}">${inner}</div>`}</div>`;
        };
        const rail = (title, list, empty = null, note = null) => (list.length || empty
            ? `<section class="sec" aria-label="${e(title)}"><h3 class="sec-title"><span class="sec-h"><span class="s">${e(title)}</span>${note ? `<span class="note">${e(note)}</span>` : ''}</span></h3>`
                + (list.length ? railHtml(`tennis:${title}`, title, list.slice(0, 20).map(matchCard).join(''), ctx) : `<p class="sp-muted rail-empty">${e(empty)}</p>`) + '</section>'
            : '');
        return rail('Your players', yours) + rail('Live now', live, 'No match in play right now.') + rail('Tonight', tonight, 'Nothing more today.')
            + rail('Results today', results, 'No results yet today.');
    }

    /** UFC: the main card and the prelims, the main event last; with scores hidden "Finished", no winner. */
    function fightHtml(focus, ctx) {
        const { hide } = ctx;
        const bouts = focus.bouts || [], main = bouts.filter(b => b.card !== 'prelims'), prelims = bouts.filter(b => b.card === 'prelims');
        const mainEvent = main[main.length - 1];
        const line = (b) => {
            if (EV_DONE.includes(b.status)) {
                if (hide) return 'Finished';
                const w = (b.fighters || []).find(f => f.winner === true);
                const r = b.result ? [b.result.round ? `R${b.result.round}` : null, b.result.clock].filter(Boolean).join(' ') : '';
                return [w ? surname(w.name) : null, r].filter(Boolean).join(' · ') || 'Finished';
            }
            if (EV_ONGOING.includes(b.status)) return 'Live';
            return b === mainEvent ? 'Main event' : 'Up next';
        };
        const row = (b) => `<div class="bout${b === mainEvent ? ' main' : ''}${(b.fighters || []).some(f => evFollowed(f.name, focus)) ? ' me' : ''}${EV_ONGOING.includes(b.status) ? ' live' : ''}"><span class="wc">${e(b.weightClass || '')}</span><span class="f">${(b.fighters || []).map(f => `<span class="${!hide && f.winner === true ? 'won' : ''}">${evFollowed(f.name, focus) ? star('Your fighter') : ''}${e(f.name)}</span>`).join('<span class="vs" aria-hidden="true"> v </span>')}</span><span class="bl">${e(line(b))}</span></div>`;
        const list = (title, items) => (items.length ? `<div class="lcard"><div class="lh"><b>${e(title)}</b></div>${items.map(row).join('')}</div>` : '');
        return `<div class="fights">${list('Main card', main)}${list('Prelims', prelims)}</div>`;
    }

    /** IndyCar and NASCAR: the entry list (alphabetical), the last winner (hidden: none) and the next race. */
    function raceHtml(page, focus, ctx) {
        const entries = ((focus && focus.entryList) || []).map(x => x.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
        const last = !page.lastWinner || !page.lastWinner.name ? ''
            : ctx.hide ? `<div class="slim"><b>Last winner</b><span class="w">${ICON.eyeOff}Winner hidden</span></div>`
            : `<div class="slim"><b>Last winner</b><span class="w">${e(page.lastWinner.name)}${page.lastWinner.race ? ` · ${e(page.lastWinner.race)}` : ''}</span></div>`;
        const next = page.next && page.next.start != null ? `<div class="slim"><b>Next race</b><span class="w">${e(page.next.name || '')} · ${e(dayClock(page.next.start))}</span></div>` : '';
        return `<div class="golf"><div class="lcard"><div class="lh"><b>Entry list</b>${entries.length ? `<span>${e(entries.length)} drivers · alphabetical, not a running order</span>` : ''}</div><ul class="entries">${entries.map(n => `<li${focus && evFollowed(n, focus) ? ' class="me"' : ''}>${focus && evFollowed(n, focus) ? star('Your driver') : ''}${e(n)}</li>`).join('')}</ul></div><div class="sidecol">${last}${next}</div></div>`;
    }

    /**
     * An events league's page (C-V) below its header: on a computer the sport's banner (its leagues the list), then the
     * event's card and name, then the leaderboard, the matches, the fight card or the entry list.
     */
    function eventsPage(page, sport, league, ctx) {
        const { front: f, hide, now, labels, phone } = ctx;
        const evs = page.events || [];
        const word = label(league, labels);
        if (!evs.length) return `<div class="sp-league-empty">${UI.stateBlock('empty', { title: `Nothing in ${word} this week`, detail: 'Its next events show here once the scores feed lists them.' }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;
        const focus = evFocus(evs);
        const g = f ? game(f, focus.id) : null;
        let html = '';
        if (!phone && !ctx.embedded) {
            const leagues = f ? sportLeagues(sport, f) : [];
            const words = g ? hero(g, f, hide, now, labels) : { kicker: `${sport} · ${word}`, live: EV_ONGOING.includes(focus.status), title: focus.name, line: focus.venue && focus.venue.name ? focus.venue.name : '' };
            html += banner({ hero: words, items: f ? leagueItems(sport, f, now, labels) : [], listTitle: `<span class="up">${e(sport)} · Your leagues</span>`,
                selected: leagues.findIndex(x => x.league === league), back: `Back to ${sport}`, actions: heroButtons(g, now), listAct: 'league-page' });
        }
        const sub = [page.kind === 'golf' && focus.round ? `Round ${focus.round}` : null, focus.breakLabel || null, focus.venue && focus.venue.name ? [focus.venue.name, focus.venue.city].filter(Boolean).join(', ') : null].filter(Boolean).join(' · ');
        html += `<div class="evhead">${g ? card(g, ctx) : ''}<div><h3>${e(focus.name)}</h3>${sub ? `<div class="sub">${e(sub)}</div>` : ''}</div></div>`;
        if (page.kind === 'golf') html += golfHtml(evs, focus, ctx);
        else if (page.kind === 'tennis') html += tennisHtml(evs, ctx);
        else if (page.kind === 'fight') html += fightHtml(focus, ctx);
        else if (page.kind === 'race') html += raceHtml(page, focus, ctx);
        return html;
    }

    // ---------- round 50: golf, tennis, UFC, IndyCar and NASCAR (C-V) ----------

    const ROUND_SHORT = { quarterfinals: 'Quarters', 'quarter-finals': 'Quarters', quarterfinal: 'Quarters', semifinals: 'Semis', 'semi-finals': 'Semis', semifinal: 'Semis' };
    const shortRound = (r) => ROUND_SHORT[lower(r)] || r;
    /** An event's state as a chip's. */
    const evState = (s) => (EV_ONGOING.includes(s) ? 'live' : EV_DONE.includes(s) ? 'finished' : 'upcoming');

    function golfModel(evs, focus, ctx, sp) {
        const { hide, now } = ctx, shape = shapeOf(ctx);
        const lb = focus.leaderboard || [];
        const doneEv = EV_DONE.includes(focus.status);
        // C-AA keys "r1"…"r4"; the server's selected round unless one was chosen
        const spSel = sp && sp.find(p => p.selected);
        const sel = String((ctx.round != null ? String(ctx.round) : spSel ? String(spSel.key) : '') .replace(/^r/i, '') || focus.round || (doneEv ? 4 : 1));
        const chips = sp ? serverChips(sp, `r${sel}`) : [1, 2, 3, 4].map(n => {
            const cur = Number(focus.round) || 0;
            const state = doneEv || n < cur ? 'finished' : n === cur && EV_ONGOING.includes(focus.status) ? 'live' : 'upcoming';
            return { key: `r${n}`, label: `Round ${n}`, state, sub: state === 'upcoming' ? (n === cur + 1 && focus.nextStart ? rowTime(focus.nextStart, now) : '') : null, selected: String(n) === sel };
        });
        const venue = focus.venue && focus.venue.name ? focus.venue.name : '';
        const strip = { title: focus.name, sub: [venue, doneEv ? `finished ${UI.date(focus.end || focus.start)}` : null].filter(Boolean).join(' · '), chips };
        const phone = shape === 'phone';
        const rows = lb.map(r => ({ pos: r.pos ?? (r.status ? String(r.status).toUpperCase() : ''), name: r.name, followed: evFollowed(r.name, focus), word: 'Your player',
            values: [r.toPar ?? '', ...(phone ? [] : [0, 1, 2, 3].map(i => (r.rounds || [])[i] ?? ''))] }));
        const count = Number.isFinite(focus.fieldCount) ? focus.fieldCount : rows.length;
        const hidden = hide || (focus.hidden === true) || ctx.scoresOff;
        const cols = ['To par', ...(phone ? [] : ['R1', 'R2', 'R3', 'R4'])];
        const board = hidden ? (ctx.scoresOff ? '' : hiddenCard()) : tableHtml({ head: "Player", cols, bold: 0, rows: rows.slice(0, 9), more: rows.length > 9 ? { list: 'players', text: `All ${count} players` } : null });
        const main = board ? [{ title: 'Leaderboard', sub: doneEv ? 'final' : focus.round ? `round ${focus.round}` : '', body: `<div class="xgolf">${board}</div>`, cls: 'xwide' }] : [];
        const others = evs.filter(x => x !== focus);
        const evLine = (x) => {
            if (EV_ONGOING.includes(x.status)) return x.round ? `Round ${x.round} in play` : 'In play';
            if (x.status === 'scheduled') return rowTime(x.start, now);
            return 'Finished';
        };
        const side = others.length ? [{ title: 'This week', body: `<div class="xcard xslist">${others.map(x => `<div class="xev"><b>${e(x.name)}</b><span class="${EV_ONGOING.includes(x.status) ? 'live' : ''}">${EV_ONGOING.includes(x.status) ? dot() : ''}${e([x.tour || null, evLine(x)].filter(Boolean).join(' · '))}</span></div>`).join('')}</div>` }] : [];
        const lists = { players: { title: "Leaderboard", sub: `${doneEv ? "final · " : ""}all ${count} players`, table: { head: "Player", cols, bold: 0, rows: hidden ? [] : rows } } };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Events' };
    }

    /** A tennis round's place in a draw: qualifying first, then Round 1, 2…, the last 16, quarters, semis, the final; "Other" last. */
    function roundRank(r) {
        const s = lower(r), n = Number((/(\d+)/.exec(s) || [])[1]) || 0;
        if (/qualif/.test(s)) return n;
        if (/^round\b|^r\d/.test(s) && !/16|32|64|128/.test(s)) return 100 + n;
        if (/(16|fourth)/.test(s)) return 200;
        if (/quarter/.test(s)) return 300;
        if (/semi/.test(s)) return 400;
        if (/final/.test(s)) return 500;
        return 900;
    }
    function tennisModel(evs, focus, ctx, sp) {
        const { now } = ctx, shape = shapeOf(ctx);
        const hide = ctx.hide || focus.hidden === true;
        const matches = (focus.matches || []).slice().sort((a, b) => (a.start || 0) - (b.start || 0));
        // C-AA: a match with no round is on the "Other" chip
        const roundKey = (m) => m.round || 'Other';
        const rounds = [];
        for (const m of matches) if (!rounds.includes(roundKey(m))) rounds.push(roundKey(m));
        rounds.sort((x, y) => roundRank(x) - roundRank(y));
        const of = (r) => matches.filter(m => roundKey(m) === r);
        const front = ctx.front;
        const item = (m) => {
            const live = EV_ONGOING.includes(m.status), done = EV_DONE.includes(m.status);
            const card = front ? game(front, m.card || focus.id) : null;
            return { id: card ? card.id : null, key: m.id, start: m.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec: recOf(m, null),
                followed: (m.players || []).some(p => evFollowed(p.name, focus)), word: 'Your player',
                sides: (m.players || []).map((p, i) => {
                    const sets = hide && (live || done) ? ['–'] : ctx.scoresOff || !m.sets ? [] : m.sets.map(s => s[i]).filter(v => v != null);
                    return { name: p.name ? (p.seed ? `${p.name} [${p.seed}]` : p.name) : 'TBD', followed: evFollowed(p.name, focus), score: sets, dim: done && !hide && p.winner === false };
                }),
                s1: live ? (!hide && m.detail ? m.detail : 'Live') : done ? 'Finished' : rowTime(m.start, now), s2: done ? weekday(m.start) : m.court || '', more: false };
        };
        const spSel = sp && sp.find(p => p.selected);
        const selRound = rounds.find(r => r === ctx.round) || (spSel && rounds.find(r => r === String(spSel.key))) || rounds.find(r => of(r).some(m => EV_ONGOING.includes(m.status))) || rounds.find(r => of(r).some(m => m.status === 'scheduled')) || rounds[rounds.length - 1];
        const chipOf = (r) => {
            const list = of(r).map(item);
            const live = list.filter(x => x.state === 'live').length;
            const left = list.filter(x => x.state === 'upcoming').map(x => x.start).filter(Number.isFinite);
            return { key: r, label: shortRound(r), state: live ? 'live' : list.every(x => x.state === 'finished') ? 'finished' : 'upcoming', live, start: left.length ? Math.min(...left) : null,
                rec: strongestRec(list.map(x => x.rec)), selected: r === selRound };
        };
        // the server's strip when every round it shows is one the event holds; else the rounds' own (every match reachable)
        const chips = sp && sp.every(p => rounds.includes(String(p.key))) ? serverChips(sp, selRound || null) : windowOf(rounds, selRound).map(chipOf);
        const strip = { title: focus.name, sub: [focus.venue && focus.venue.name, focus.surface].filter(Boolean).join(' · '), chips };
        const block = (r, list) => {
            const items = list.map(item);
            const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, 5);
            const rows = pick.shown.map(xrow).concat(pick.all ? [allRow(`round:${r}`, `All ${pick.all} ${shortRound(r)} matches`)] : []);
            return { title: shortRound(r), sub: countsLine(countOf(items)), body: rowCols(rows, 1) };
        };
        const i = rounds.indexOf(selRound);
        const main = [];
        if (selRound) {
            const pair = [block(selRound, of(selRound))];
            if (i > 0) pair.push(block(rounds[i - 1], of(rounds[i - 1])));
            main.push(shape === 'phone' ? pair[0] : pair);
            if (shape === 'phone' && pair[1]) main.push(pair[1]);
        } else main.push({ title: '', body: emptyLine('No matches listed yet.') });
        // the draw from the selected round on: one column per round, a box per match (names only: the draw never spoils)
        const drawRounds = rounds.slice(Math.max(0, i));
        const side = focus.hidden === true || ctx.hide ? [{ title: 'Draw', body: hiddenCard() }] : drawRounds.length && drawRounds[0] !== 'Other' && of(drawRounds[0]).length <= 8 ? [{ title: 'Draw', sub: `from the ${lower(drawRounds[0])}`, body: `<div class="xcard xdraw" style="--r:${drawRounds.length}">${drawRounds.map(r => `<div class="xdc">${of(r).map(m => `<div class="xdm${(m.players || []).some(p => evFollowed(p.name, focus)) ? ' fol' : ''}">${(m.players || []).map(p => `<span>${e(p.name || "")}${evFollowed(p.name, focus) ? star('Your player') : ''}</span>`).join('')}</div>`).join('')}</div>`).join('')}</div>` }] : [];
        const lists = {};
        for (const r of rounds) lists[`round:${r}`] = { title: shortRound(r), sub: [countsLine(countOf(of(r).map(item))), `all ${of(r).length} matches`].filter(Boolean).join(' · '), rows: of(r).map(item).map(xrow) };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Draw' };
    }

    const CARD_PART = (c) => (/early/i.test(String(c || '')) ? 'early' : c === 'prelims' ? 'prelims' : 'main');
    const PART_WORD = { early: 'Early prelims', prelims: 'Prelims', main: 'Main card' };
    function fightModel(focus, ctx, sp) {
        const { now } = ctx, shape = shapeOf(ctx);
        const hide = ctx.hide || focus.hidden === true;
        const bouts = focus.bouts || [];
        // C-AA: each bout's `part` (early | prelims | main), else worked out from its card's words
        const partOf = (b) => (PART_WORD[b.part] ? b.part : CARD_PART(b.card));
        const parts = ['early', 'prelims', 'main'].filter(p => bouts.some(b => partOf(b) === p));
        const of = (p) => bouts.filter(b => partOf(b) === p);
        const mainList = of('main'), mainEvent = mainList[mainList.length - 1];
        const item = (b) => {
            const live = EV_ONGOING.includes(b.status), done = EV_DONE.includes(b.status);
            const rec = recOf(b, null);
            const hiddenResult = done && (hide || ((rec === 'unwatched' || rec === 'partial') && !(b.fighters || []).some(f => f.winner === true)));
            const result = b.result ? [b.result.round ? `R${b.result.round}` : null, b.result.clock].filter(Boolean).join(' ') : '';
            return { id: null, key: b.id, start: b.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec, kicker: b === mainEvent ? 'Main event' : b.weightClass || '',
                followed: (b.fighters || []).some(f => evFollowed(f.name, focus)), word: 'Your fighter',
                sides: (b.fighters || []).map(f => ({ name: f.name, followed: evFollowed(f.name, focus), won: done && !hiddenResult && f.winner === true })),
                s1: live ? (b.detail || 'Live') : hiddenResult ? '–' : done ? 'Finished' : b.start ? rowTime(b.start, now) : '', s2: done && !hiddenResult ? result : '' };
        };
        const partState = (p) => { const l = of(p).map(item); const live = l.filter(x => x.state === 'live').length; return { live, state: live ? 'live' : l.every(x => x.state === 'finished') ? 'finished' : 'upcoming', start: Math.min(...l.map(x => x.start).filter(Number.isFinite)) }; };
        const spSel = sp && sp.find(p => p.selected);
        const sel = parts.find(p => p === ctx.round) || (spSel && parts.find(p => p === String(spSel.key))) || parts.find(p => partState(p).state === 'live') || parts.find(p => partState(p).state === 'upcoming') || parts[parts.length - 1];
        const chips = sp && sp.every(p => parts.includes(String(p.key))) ? serverChips(sp, sel || null) : parts.map(p => { const s = partState(p); return { key: p, label: PART_WORD[p], state: s.state, live: s.live, start: Number.isFinite(s.start) ? s.start : null, rec: strongestRec(of(p).map(b => recOf(b, null))), selected: p === sel }; });
        const strip = { title: focus.name, sub: [focus.venue && focus.venue.name, `${bouts.length} bouts`].filter(Boolean).join(' · '), chips };
        const block = (p) => { const items = of(p).map(item); return { title: PART_WORD[p], sub: countsLine(countOf(items)), body: rowCols(items.map(xrow), 1) }; };
        const ordered = ['main', 'prelims', 'early'].filter(p => parts.includes(p));
        const main = [];
        const pair = ordered.slice(0, 2).map(block);
        if (pair.length) { main.push(shape === 'phone' ? pair[0] : pair); if (shape === 'phone' && pair[1]) main.push(pair[1]); }
        const facts = [['Bouts', bouts.length], ['Main event', mainEvent && mainEvent.rounds ? `${mainEvent.rounds} rounds` : null], [focus.status === 'scheduled' ? 'Starts' : 'Started', Number.isFinite(focus.start) ? rowTime(focus.start, now) : null]].filter(x => x[1] != null);
        const side = [{ title: 'Event', body: `<div class="xcard xfacts">${facts.map(([k, v]) => `<span class="xf"><small>${e(k)}</small><b class="pig-amount">${e(v)}</b></span>`).join('')}</div>` }];
        if (ordered[2]) side.push(block(ordered[2]));
        return { strip, main, side, lists: {}, note: '', sideLabel: 'Event' };
    }

    function raceModel(page, focus, ctx) {
        const entries = ((focus && focus.entryList) || []).map(x => x.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
        const rows = entries.map(n => ({ pos: '', name: n, values: [], followed: focus && evFollowed(n, focus), word: 'Your driver' }));
        const side = [];
        if (page.lastWinner && page.lastWinner.name) side.push({ title: 'Last winner', body: `<div class="xcard xslist"><div class="xev"><b>${e(ctx.hide ? 'Hidden until you’ve watched' : page.lastWinner.name)}</b><span>${e(page.lastWinner.race || '')}</span></div></div>` });
        if (page.next && page.next.start != null) side.push({ title: 'Next race', body: `<div class="xcard xslist"><div class="xev"><b>${e(page.next.name || '')}</b><span>${e(rowTime(page.next.start, ctx.now))}</span></div></div>` });
        return { strip: { title: focus ? focus.name : 'Next race', sub: focus && focus.venue && focus.venue.name ? focus.venue.name : '', chips: [] },
            main: [{ title: 'Entry list', sub: entries.length ? `${entries.length} drivers · alphabetical` : '', body: entries.length ? tableHtml({ head: 'Driver', cols: [], rows }) : emptyLine('The entry list shows here once it is published.') }],
            side, lists: {}, note: '', sideLabel: 'Races' };
    }

    function eventsModel(page, ctx) {
        const evs = page.events || [];
        if (!evs.length) return { strip: null, main: [{ title: '', body: emptyLine('Nothing this week. Its next events show here once the scores feed lists them.') }], side: [], lists: {} };
        // rule 45: between events, the last finished event stays until the next one's first session starts
        // C-AA: the strip's event (`periodEvent`) when the server names one
        const focus = (page.periodEvent && evs.find(x => x.id === page.periodEvent))
            || evs.find(x => EV_ONGOING.includes(x.status)) || evs.filter(x => EV_DONE.includes(x.status)).sort((a, b) => b.start - a.start)[0] || evFocus(evs);
        const sp = page.periodEvent && focus.id === page.periodEvent && Array.isArray(page.periods) && page.periods.length ? page.periods : null;
        if (page.kind === 'golf') return golfModel(evs, focus, ctx, sp);
        if (page.kind === 'tennis') return tennisModel(evs, focus, ctx, sp);
        if (page.kind === 'fight') return fightModel(focus, ctx, sp);
        return raceModel(page, focus, ctx);
    }

    return {
        evFollowed, evFocus, golfHtml, tennisHtml, fightHtml, raceHtml, eventsPage, eventsModel
    };
})();
Object.assign(SportView, SportViewEventsView);
