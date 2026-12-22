/**
 * Cricket's page (C-S).
 * One part of SportView (pages/SportView.js), added to it; index.html loads it after that file.
 */
const SportViewCricketView = (() => {
    const {
        lower, label, countdown, when, cardOf, e, action, event, followsTeam, badge, star, ICON, surname, leagueGames, gamesGrid, shapeOf,
        serverChips, REC_RANK, dot, rowTime, recDot, recOf, game, pickRows, xrow, allRow, rowCols, emptyLine, NO_SCORES
    } = SportView;

    // ---------- cricket (C-S; CricketPageView, CricketPageModels) ----------

    const INTERNATIONAL = ['Cricket', "Women's Cricket"];
    /** The followed league a match belongs to (C-S `league`, else its competition's name, else the one International group). */
    function cricketLeagueOf(id, named, competition, scope) {
        if (named && String(named).trim()) return String(named).trim();
        const c = lower(String(competition || '').trim());
        if (c) {
            const hit = scope.leagues.find(l => lower(l) === c || lower(label(l, scope.labels)) === c);
            if (hit) return hit;
        }
        const groups = scope.leagues.filter(l => INTERNATIONAL.includes(l));
        return groups.length === 1 ? groups[0] : null;
    }
    const cricketTitle = (teams) => (teams || []).map(t => t.name).join(' v ');
    /** One team's innings: "329 & 200/5", "406/5d"; nothing when it has not batted. */
    function innings(list) {
        const parts = (list || []).filter(i => i.runs != null).map(i => `${i.runs}${i.wickets != null && i.wickets < 10 ? `/${i.wickets}` : ''}${i.declared ? 'd' : ''}`);
        return parts.length ? parts.join(' & ') : null;
    }
    function scoreboard(lead) {
        const cols = Math.max(1, ...(lead.innings || []).map(l => l.length));
        const names = ['1st inns', '2nd inns', '3rd inns', '4th inns'];
        const headers = [...Array.from({ length: cols }, (_, i) => names[i] || `Inns ${i + 1}`), 'Overs'];
        const rows = (lead.teams || []).map((t, ti) => {
            const list = (lead.innings || [])[ti] || [];
            const open = [...list].reverse().find(i => i.current);
            return [...Array.from({ length: cols }, (_, i) => (i < list.length ? innings([list[i]]) : null)), open ? open.overs : null];
        });
        return { headers, rows };
    }
    const dayNumber = (lead) => { const n = parseInt(String(lead.day || '').replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : ((lead.days || []).find(d => d.state === 'live') || {}).number ?? null; };
    const nextDay = (lead) => ((lead.days || []).find(d => d.state === 'next') || {}).number ?? null;
    /** The pill: "Live"; "Day 5 in 21 h" before the next day; "Starts in 3 h"; "Finished". */
    function cricketPill(lead, now) {
        if (lead.status === 'live') return 'Live';
        if (lead.status === 'done') return 'Finished';
        const next = lead.nextStart ?? (lead.status === 'scheduled' ? lead.start : null);
        if (next == null) return lead.breakLabel || 'Break';
        const word = lead.status === 'break' ? (nextDay(lead) ? `Day ${nextDay(lead)}` : 'Play') : (lead.days || []).length > 1 && nextDay(lead) > 1 ? `Day ${nextDay(lead)}` : 'Starts';
        return next > now ? `${word} ${countdown(next, now)}` : (lead.breakLabel || 'Soon');
    }
    function daySub(day, lead, now) {
        if (day.state === 'live') return 'Live now';
        if (day.state === 'next' && lead.nextStart != null) return when(lead.nextStart, now);
        if (day.state === 'done' && lead.status === 'break' && day.number === dayNumber(lead) && lead.breakLabel) return lead.breakLabel;
        return day.date != null ? UI.date(day.date) : '';
    }
    /** A series match's right-hand words: the lead's state on its own match, the result ("Finished" hidden), else its start. */
    function seriesResult(m, lead, hide, now) {
        if (lead && (m.current || m.id === lead.id)) {
            const day = lead.day ? lead.day.toLowerCase() : null;
            if (lead.status === 'live') return ['Live', day].filter(Boolean).join(' · ');
            if (lead.status === 'break') return [lead.breakLabel || 'Break', day].filter(Boolean).join(' · ');
        }
        if (m.status === 'done') return hide ? 'Finished' : (m.result || 'Finished');
        if (m.status === 'live') return 'Live';
        if (m.status === 'break') return 'Break';
        return m.start != null ? when(m.start, now) : '';
    }
    /** A cricket match as a game on its channels (Watch, Remind me, Record). */
    function cricketGame(m) {
        const starts = (m.channels || []).map(c => c.start).filter(Number.isFinite), ends = (m.channels || []).map(c => c.end).filter(Number.isFinite);
        const start = starts.length ? Math.min(...starts) : m.nextStart ?? m.start ?? 0, end = ends.length ? Math.max(...ends) : start + 8 * 3600000;
        return { id: `ck:${m.id}`, synthetic: true, card: cardOf(m), league: 'Cricket', title: cricketTitle(m.teams), start, end: Math.max(end, start + 60000),
            status: m.status === 'done' ? 'finished' : m.status === 'scheduled' ? 'scheduled' : 'live', competitors: (m.teams || []).map(t => ({ name: t.name, logo: t.logo })),
            channels: m.channels || [], events: [], freshness: 'unavailable', progress: {} };
    }
    function otherStatus(o, now) {
        if (o.status === 'live') return 'Live';
        if (o.status === 'break') return o.nextStart != null ? `Resumes ${when(o.nextStart, now)}` : 'Break';
        if (o.status === 'scheduled') { const t = o.nextStart ?? o.start; return t != null ? when(t, now) : 'Upcoming'; }
        return 'Finished';
    }
    /** #326: iOS's other-match card: the competition, the teams without badges, the line, the state (red when live, no
     *  dot; accent before; grey after) and the channel; a live card's red outline at 35 %. */
    function otherCard(o, ctx) {
        const live = o.status === 'live';
        const sc = ctx.hide ? [] : (o.scores || []);
        const rows = (o.teams || []).map((t, i) => `<span class="trow"><span class="n">${e(t.name)}</span>${sc[i] ? `<span class="sc pig-amount">${e(sc[i])}</span>` : ''}</span>`).join('');
        const ch = (o.channels || [])[0];
        const state = live ? 'clk' : o.status === 'done' ? 'res' : o.status === 'scheduled' ? 'soon' : 'when';
        return `<div class="gitem ock"><button type="button" class="gcard ocard${live ? ' live' : ''}" data-act="game" data-id="${e(`ck:${o.id}`)}" data-key="ck:${e(o.id)}"><span class="sk">${e(o.competition || 'Cricket')}</span>${rows}${!ctx.hide && o.line ? `<span class="sline">${e(o.line)}</span>` : ''}<span class="cbot"><span class="${state} pig-amount">${e(otherStatus(o, ctx.now))}</span>${o.status !== 'done' ? `<span class="ch">${e(ch ? ch.name : 'Not in guide yet')}</span>` : ''}</span></button></div>`;
    }
    function leadBlock(lead, ctx, leagueLabel) {
        const { hide, now } = ctx;
        const g = cricketGame(lead), act = action(g, now), ev = lead.status !== 'done' ? event(g) : null;
        const pill = cricketPill(lead, now);
        const kicker = [lead.label || lead.competition || leagueLabel, lead.venue, hide ? null : lead.seriesLine].filter(Boolean).join(' · ');
        let board;
        const mine = (t) => followsTeam(ctx.following || [], t && t.name);
        const who = (t, i) => {
            // iOS: heavy while batting, only with scores shown (a batting side says who is ahead in the match)
            const bat = !hide && lead.status === 'live' && ((lead.innings || [])[i] || []).some(x => x.current);
            return `<span class="nm${bat ? ' bat' : ''}">${badge(t.name, t.logo, ctx.phone ? 28 : 34, 'Cricket')}${mine(t) ? star() : ''}${e(t.name)}</span>`;
        };
        if (hide) {
            board = `<div class="board"><div class="tms">${(lead.teams || []).map((t, i) => `<div class="tm${mine(t) ? ' me' : ''}">${who(t, i)}</div>`).join('')}</div>`
                + `<div class="bhidden">${ICON.eyeOff}<span>Scores hidden</span></div></div>`;
        } else {
            const b = scoreboard(lead), cols = `grid-template-columns: minmax(0, 1fr) repeat(${b.headers.length}, minmax(64px, auto))`;
            board = `<div class="board"><div class="hdr" style="${cols}"><span></span>${b.headers.map(h => `<span>${e(h)}</span>`).join('')}</div>`
                + (lead.teams || []).map((t, i) => `<div class="tm${mine(t) ? ' me' : ''}" style="${cols}">${who(t, i)}${b.rows[i].map((v, j) => `<span class="${j === b.rows[i].length - 1 ? 'o' : 'r'} pig-amount">${e(v ?? '')}</span>`).join('')}</div>`).join('')
                + (lead.summary || (lead.crease && lead.crease.length) ? `<div class="sum">${lead.summary ? `<b>${e(lead.summary)}</b>` : ''}${lead.crease && lead.crease.length ? `<span>${e(lead.crease.map(c => (c.runs != null ? `${surname(c.name)} ${c.runs}*` : surname(c.name))).join(' · '))}</span>` : ''}</div>` : '')
                + '</div>';
        }
        const days = (lead.days || []).length > 1 ? `<div class="days">${lead.days.map(d => `<div class="day ${e(d.state)}"><b>Day ${e(d.number)}</b><small>${e(daySub(d, lead, now))}</small></div>`).join('')}</div>` : '';
        let actions = '';
        // #347 (Codex): a finished lead plays its recording (found by its `card`), as a finished card's press does
        if (lead.status === 'done' && cardOf(lead)) actions += `<button type="button" class="pill primary" data-act="game" data-id="${e(g.id)}" data-key="lead:recording">${ICON.play}Play recording</button>`;
        if (ev) {
            if (act === 'watch') actions += `<button type="button" class="pill primary" data-act="watch" data-id="${e(g.id)}" data-key="lead:watch">${ICON.play}Watch live</button>`;
            if (act !== 'none' && act !== 'details') actions += `<button type="button" class="pill" data-act="record-menu" aria-haspopup="menu" data-id="${e(g.id)}" data-key="lead:record">${ICON.rec}Record</button>`;
        }
        const chn = ev ? (act === 'remind' ? `${when(ev.start, now)} on ${ev.channel.name}` : `on ${ev.channel.name}`) : lead.status === 'done' ? '' : 'Not in guide yet';
        return `<div class="lead"><div class="lead-k"><span>${e(kicker)}</span><span class="lpill${lead.status === 'live' ? ' live' : lead.status === 'done' ? ' done' : ''}">${e(pill)}</span></div>`
            + `<h3 class="ltitle">${e(cricketTitle(lead.teams))}</h3>${board}${days}<div class="cact">${actions}${chn ? `<span class="chn">${e(chn)}</span>` : ''}</div></div>`;
    }
    function seriesPanel(series, lead, ctx) {
        const pill = (m) => (lead && (m.current || m.id === lead.id) ? (lead.status === 'live' ? ' lpill live' : ' lpill') : '');
        return `<section class="series" aria-label="${e(series.name || 'Series')}"><div class="sh"><b>${e(series.name || '')}</b>${series.season ? `<span>${e(String(series.season).replace('/', '–'))}</span>` : ''}</div>`
            + (series.matches || []).map(m => {
                const inner = `<div class="a"><b>${e(m.label || '')}</b>${m.start != null ? `<span>${e(UI.date(m.start))}</span>` : ''}</div><span class="res${pill(m)}">${e(seriesResult(m, lead, ctx.hide, ctx.now))}</span>`;
                const cls = `sm${m.current || (lead && m.id === lead.id) ? ' cur' : ''}`;
                // #347 (Codex): a finished match of the tour plays its recording (found by its `card`) when pressed
                return m.status === 'done' && cardOf(m) ? `<button type="button" class="${cls} smbtn" data-act="game" data-id="${e(`ck:${m.id}`)}" data-key="sm:${e(m.id)}" aria-label="${e(`${m.label || 'Match'}: play its recording`)}">${inner}</button>`
                    : `<div class="${cls}">${inner}</div>`;
            }).join('')
            + '</section>';
    }
    /** The cricket page for one followed league: its lead match (scoreboard, days, actions) beside its tour, then its other matches. */
    function cricketPage(page, league, ctx) {
        const scope = { leagues: ctx.leagues || [league], labels: ctx.labels || {} };
        const mine = (m) => cricketLeagueOf(m.id, m.league, m.competition, scope) === league;
        const word = label(league, ctx.labels);
        const lead = page.lead && mine(page.lead) ? page.lead : null;
        const others = (page.others || []).filter(mine);
        if (!lead && !others.length) return ctx.front && leagueGames(league, ctx.front).length ? gamesGrid(league, ctx)
            : `<div class="sp-league-empty">${UI.stateBlock('empty', { title: 'No cricket today or tomorrow', detail: 'Matches show here once the scores feed lists them.' }, { label: 'Open the TV Guide', href: '#guide' })}</div>`;
        let html = '';
        if (lead) {
            const series = page.series && (page.series.matches || []).length ? seriesPanel(page.series, lead, ctx) : '';
            html += `<div class="cric${series ? '' : ' solo'}">${leadBlock(lead, ctx, word)}${series}</div>`;
        }
        if (others.length) html += `<section class="others" aria-label="${e(lead ? `More ${word}` : word)}"><div class="oh"><h3>${e(lead ? `More ${word}` : word)}</h3></div><div class="ogrid">${others.map(o => otherCard(o, ctx)).join('')}</div></section>`;
        return html;
    }

    // ---------- round 50: cricket (C-S) ----------

    function cricketModel(page, league, ctx) {
        const { hide, now } = ctx, shape = shapeOf(ctx);
        const scope = { leagues: ctx.leagues || [league], labels: ctx.labels || {} };
        const mine = (m) => cricketLeagueOf(m.id, m.league, m.competition, scope) === league;
        const lead = page.lead && mine(page.lead) ? page.lead : null;
        const others = (page.others || []).filter(mine);
        const fol = (t) => followsTeam(ctx.following || [], t && t.name);
        const front = ctx.front;
        let strip = { title: label(league, ctx.labels), sub: '', chips: [] };
        const main = [];
        if (lead) {
            const days = (lead.days || []).slice(0, 5);
            const selDay = days.find(d => String(d.number) === ctx.round) || days.find(d => d.state === 'live') || days.find(d => d.state === 'next') || days[days.length - 1];
            strip = { title: [lead.label, cricketTitle(lead.teams)].filter(Boolean).join(' · '), sub: lead.venue || '',
                chips: Array.isArray(page.periods) && page.periods.length ? serverChips(page.periods, selDay ? String(selDay.number) : null)
                    : days.map(d => ({ key: String(d.number), label: `Day ${d.number}`, state: d.state === 'live' ? 'live' : d.state === 'done' ? 'finished' : 'upcoming',
                        start: d.state === 'next' && lead.nextStart != null ? lead.nextStart : d.date, rec: REC_RANK[d.rec] ? d.rec : null, selected: d === selDay })) };
            const teams = lead.teams || [];
            const box = (t, ti, inn, ii) => {
                const runs = innings([inn]);
                const current = !!inn.current && lead.status === 'live';
                return `<div class="xinn"><span class="xin">${badge(t.name, t.logo, 20, 'Cricket')}<b>${e(t.name)}</b>${fol(t) ? star() : ''}</span><span class="xir"><b class="pig-amount">${e(hide || ctx.scoresOff ? '' : runs || '')}</b><small class="${current ? 'live' : ''}">${current ? dot() : ''}${e(['1st', '2nd', '3rd', '4th'][ii] || '')} inns</small></span></div>`;
            };
            let boxes = [];
            const order = [];
            teams.forEach((t, ti) => ((lead.innings || [])[ti] || []).forEach((inn, ii) => order.push({ t, ti, inn, ii, at: inn.order ?? ii * 2 + ti })));
            order.sort((x, y) => x.at - y.at);
            boxes = order.map(o => box(o.t, o.ti, o.inn, o.ii));
            if (!boxes.length) boxes = teams.map(t => `<div class="xinn"><span class="xin">${badge(t.name, t.logo, 20, 'Cricket')}<b>${e(t.name)}</b>${fol(t) ? star() : ''}</span><span class="xir"><small>${e(lead.status === 'scheduled' ? rowTime(lead.start, now) : '')}</small></span></div>`);
            const crease = !hide && lead.crease && lead.crease.length ? `<div class="xcrease">${lead.crease.map(c => `<span><b>${e(surname(c.name))}</b> ${e(c.runs != null ? `${c.runs}*${c.balls != null ? ` (${c.balls})` : ''}` : '')}</span>`).join('')}</div>` : '';
            const g = cricketGame(lead);
            const dayWord = selDay ? `Day ${selDay.number}` : (lead.label || 'Match');
            main.push({ title: dayWord, sub: hide ? '' : lead.summary || '', body: `<div class="xcard xboard"><button type="button" class="xbb" data-act="game" data-id="${e(g.id)}" data-key="lead:${e(lead.id)}"><span class="xinns">${boxes.join('')}</span>${crease}</button>${recDot(recOf(lead, front && cardOf(lead) ? game(front, cardOf(lead)) : null))}</div>` });
        }
        const items = others.map(o => {
            const live = o.status === 'live' || o.status === 'break', done = o.status === 'done';
            const sc = hide && (live || done) ? ['–', '–'] : ctx.scoresOff ? [] : (o.scores || []);
            return { id: `ck:${o.id}`, key: o.id, start: o.nextStart ?? o.start, state: live ? 'live' : done ? 'finished' : 'upcoming', rec: recOf(o, front && cardOf(o) ? game(front, cardOf(o)) : null),
                followed: (o.teams || []).some(fol), sides: (o.teams || []).map((t, i) => ({ name: t.name, badge: badge(t.name, t.logo, 24, 'Cricket'), followed: fol(t), score: sc[i] ?? null })),
                s1: live ? (!hide && o.line ? o.line : o.status === 'break' ? 'Break' : 'Live') : done ? 'Finished' : rowTime(o.nextStart ?? o.start, now), s2: o.competition || '', more: !done, title: cricketTitle(o.teams) };
        }).sort((x, y) => (x.start || 0) - (y.start || 0));
        if (items.length) {
            const pick = shape === 'phone' ? { shown: items, all: 0 } : pickRows(items, 6);
            const rows = pick.shown.map(xrow).concat(pick.all ? [allRow('matches', `All ${pick.all} matches`)] : []);
            const comps = [...new Set(others.map(o => o.competition).filter(Boolean))].join(' · ');
            main.push({ title: lead ? 'Also today' : label(league, ctx.labels), sub: comps, body: rowCols(rows, shape === 'phone' ? 1 : 2) });
        }
        if (!lead && !items.length) main.push({ title: '', body: emptyLine('No cricket today or tomorrow.') });
        const side = [];
        const series = page.series;
        if (series && (series.matches || []).length) {
            const rows = series.matches.map(m => {
                const cur = lead && (m.current || m.id === lead.id);
                const live = cur && lead.status === 'live';
                const right = live ? 'Live' : m.status === 'done' ? (hide ? 'Finished' : m.result || 'Finished') : m.start != null ? UI.date(m.start) : '';
                const inner = `<b>${e(m.label || '')}</b><span class="xv1">${e(m.venue || '')}</span><span class="xv2${live ? ' live' : ''}">${live ? dot() : ''}${e(right)}</span>`;
                // a match of the tour that has played (or is playing) opens it: its recording once finished
                return m.id != null && (cur || m.status === 'done')
                    ? `<button type="button" class="xsl${cur ? ' cur' : ''}" data-act="game" data-id="${e(cur ? cricketGame(lead).id : `ck:${m.id}`)}" data-key="sm:${e(m.id)}">${inner}</button>`
                    : `<div class="xsl${cur ? ' cur' : ''}">${inner}</div>`;
            }).join('');
            side.push({ title: series.name || 'Series', sub: series.summary || (series.season ? String(series.season).replace('/', '–') : ''), body: `<div class="xcard xslist">${rows}</div>` });
        }
        const lists = { matches: { title: 'Also today', sub: `all ${items.length} matches`, rows: items.map(xrow) } };
        return { strip, main, side, lists, note: ctx.scoresOff ? NO_SCORES : '', sideLabel: 'Series' };
    }

    return {
        cricketLeagueOf, innings, scoreboard, cricketPill, seriesResult, cricketGame, cricketPage, cricketModel
    };
})();
Object.assign(SportView, SportViewCricketView);
