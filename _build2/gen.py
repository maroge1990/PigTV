import html, json, sys
OUT = sys.argv[1]
C = dict(bg='#15111A', card='#221C2A', fg='#F5F1F4', sub='#A79FAE', red='#F2545B', rose='#EF7AAE', border='#2E2638')
COL = {'Football':'#3B2470','Cricket':'#1E6B3A','Basketball':'#B3122E','NFL':'#13306E','AFL':'#1D3FA0','Motorsport':'#D10A0A','MLB':'#1A2550','Tennis':'#5B5566','Golf':'#2F6B4F'}
G = {
 'Football': [('Lyon','Union SG','1','1','60′','UEL',True),('Bournemouth','Viktoria Plzeň','2','2','62′','UEL',True),('Lech Poznań','Ferencváros','2','1','63′','UEL',True)],
 'NFL': [('Patriots','Vikings','','','12:15 pm','NFL',False)],
 'Basketball': [('Hornets','Knicks','','','11 am','NBA',False),('Magic','Bulls ★','','','11 am','NBA',False),('Wizards','Pacers','','','11 am','NBA',False)],
 'Cricket': [('Australia ★','New Zealand','','','1:20 pm','Test · Day 3',False)],
}
LIVE = {'Football':9}
def row(g):
    a,b,sa,sb,st,code,live = g
    stc = f'<span style="color:{C["red"]}">● {st}</span>' if live else st
    return f'''<div style="display:flex;align-items:center;padding:9px 12px;border-top:1px solid {C["border"]}">
      <div style="flex:1;font-size:14px;font-weight:700;line-height:1.55">{a}<br>{b}</div>
      <div style="width:26px;text-align:right;font-size:14px;font-weight:800;line-height:1.55;margin-right:10px">{sa}<br>{sb}</div>
      <div style="width:92px;border-left:1px solid {C["border"]};padding-left:9px;font-size:13px;font-weight:700;line-height:1.5">{stc}<br><span style="color:{C["sub"]};font-weight:500;font-size:11px">{code}</span></div></div>'''
def section(s):
    live = LIVE.get(s,0)
    lc = f'<span style="color:{C["red"]};font-size:13px;font-weight:700;margin-left:8px">● {live} live</span>' if live else ''
    rows = ''.join(row(g) for g in G[s]).replace(f'border-top:1px solid {C["border"]}','',1)
    return f'<div style="margin:18px 16px 0"><div style="font-size:20px;font-weight:800;margin-bottom:8px">{s} <span style="color:{C["sub"]}">›</span>{lc}</div><div style="background:{C["card"]};border-radius:14px;overflow:hidden">{rows}</div></div>'
def tile(s, note=''):
    c = COL.get(s,'#444')
    n = f'<div style="font-size:12px;font-weight:600;opacity:.85;margin-top:2px">{note}</div>' if note else ''
    return f'<div style="height:64px;border-radius:12px;padding:10px 12px;box-sizing:border-box;background:linear-gradient(135deg,{c},#221C2A 95%);display:flex;flex-direction:column;justify-content:flex-end"><div style="font-size:16px;font-weight:800">{s}</div>{n}</div>'
def phone(order, more, title):
    secs = ''.join(section(s) for s in order)
    tiles = ''.join(tile(*m) if isinstance(m, tuple) else tile(m) for m in more)
    return f'''<div style="width:393px;background:{C["bg"]};color:{C["fg"]};font-family:Inter,system-ui,sans-serif;border-radius:28px;overflow:hidden;padding-bottom:24px;box-shadow:0 0 0 3px #3a3344">
    <div style="padding:16px 16px 0;font-size:30px;font-weight:800">Sport</div>
    <div style="margin:12px 16px 0;height:120px;border-radius:18px;background:linear-gradient(135deg,#B3122E,#3a1020);padding:14px;box-sizing:border-box"><div style="font-size:12px;font-weight:600">Next · Chicago Bulls</div><div style="font-size:20px;font-weight:800;margin-top:4px">Bulls v Rockets</div><div style="font-size:12px;opacity:.8;margin-top:2px">United Center · Mon 10:00 am</div><div style="font-size:11px;opacity:.6;margin-top:14px">(follow banner unchanged)</div></div>
    {secs}
    <div style="margin:22px 16px 0;font-size:20px;font-weight:800">More sports</div>
    <div style="margin:10px 16px 0;display:grid;grid-template-columns:1fr 1fr;gap:10px">{tiles}</div></div>'''
OPTS = {
 'A': dict(name='Live, then soonest', order=['Football','Basketball','NFL','Cricket'], more=[('AFL','Next game 20 Mar'),'Motorsport','MLB','Tennis','Golf'],
   why=['What is on now is always at the top, then whatever starts next, like a TV guide.','A sport with nothing coming is never a section; it waits in More sports with its next date.','Your follow order still breaks ties (and decides More sports).'],
   std='Sport home sections: live sports first (most live first), then sports by their next start within 12 h; a sport with nothing live or within 12 h goes to More sports. Max 4.',
   upd='Rule 48 rewritten; TV chips follow the same order; iPad, web the same.'),
 'B': dict(name='Your order, no empty sections', order=['NFL','Basketball','Cricket','Football'], more=[('AFL','Next game 20 Mar'),'Motorsport','MLB','Tennis','Golf'],
   why=['Your sports always sit in the same place, so you know where to look.','Only the empty-section bug is fixed: a sport with nothing live or soon never fills a gap.','Live football is shown, but below the sports you ranked higher.'],
   std='Rule 48 as today (your priority order), but only sports with a game live or within 12 h get a section; fewer than 4 is fine.',
   upd='Rule 48 keeps its order, drops "fill with the next highest".'),
 'C': dict(name='Live jumps up, then your order', order=['Football','NFL','Basketball','Cricket'], more=[('AFL','Next game 20 Mar'),'Motorsport','MLB','Tennis','Golf'],
   why=['A sport with games on now moves to the top, as the banner and TV chips already do.','The rest keep your follow order, so the page only changes when something goes live.','No empty sections, as in A and B.'],
   std='Sections: sports with live games first, then the rest of the qualifying sports in your priority order; no fill.',
   upd='Rule 48 rewritten (live-first, then priority); D-43 already does this for follows and chips.'),
}
TAGS = {'brand':'B','claude':'C','fable':None}
try: TAGS['fable'] = json.load(open(OUT+'/fable.json'))['pick']
except Exception: pass
def tag(t,bg): return f'<span style="font-size:15px;font-weight:800;color:#0E0B12;background:{bg};border-radius:8px;padding:4px 10px;margin-right:8px;white-space:nowrap">{t}</span>'
cols=''
for L,o in OPTS.items():
    tags=(tag('Closest to approved brand','#60A5FA') if TAGS['brand']==L else '')+(tag('Designer (Fable) recommends','#FBBF24') if TAGS['fable']==L else '')+(tag('Claude recommends','#34D399') if TAGS['claude']==L else '')
    why=''.join(f'<li style="margin-bottom:8px">{html.escape(w)}</li>' for w in o['why'])
    cols+=f'''<div style="width:440px"><div style="font-size:26px;font-weight:800;margin-bottom:8px">{L} · {html.escape(o["name"])}</div><div style="min-height:64px;line-height:2">{tags}</div>
    {phone(o["order"],o["more"],o["name"])}
    <div style="margin-top:18px;background:#1E1925;border-radius:16px;padding:16px 20px;font-size:16px;line-height:1.4"><div style="font-size:19px;font-weight:800;margin-bottom:8px">Choose {L} if…</div><ul style="margin:0 0 10px;padding-left:20px">{why}</ul>
    <div style="color:#A79FAE;font-weight:700">Standard it sets</div><div style="margin:2px 0 10px">{html.escape(o["std"])}</div><div style="color:#A79FAE;font-weight:700">To match elsewhere</div><div>{html.escape(o["upd"])}</div></div></div>'''
page=f'''<!doctype html><html><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet"></head><body style="margin:0;background:#0E0B12;color:#F5F1F4;font-family:Inter,system-ui,sans-serif">
<div style="padding:30px 36px"><div style="font-size:34px;font-weight:800">Build 2 · Q1 · Which sports get a section on Sport home</div>
<div style="font-size:17px;color:#C9C1CF;margin:8px 0 6px;max-width:1380px">Your real Friday 8:22 am case: Football has 9 live (Europa League), NBA starts 11 am, NFL 12:15 pm, the Test resumes 1:20 pm, AFL has nothing until 20 Mar. Today's rule 48 gave NFL, an empty AFL, Basketball, Football, and no Cricket. All three options drop empty sections; they differ in order.</div>
<div style="font-size:17px;color:#93C5FD;margin-bottom:22px;max-width:1380px">Closest to the approved brand: B (rule 48 keeps your priority order; only the fill goes). Same order applies to the TV chips, iPad and web.</div>
<div style="display:flex;gap:40px">{cols}</div></div></body></html>'''
open(OUT+'/Q1Order.html','w').write(page)
for L,o in OPTS.items():
    open(OUT+f'/Q1Order_{L}.html','w').write(f'<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#0E0B12">{phone(o["order"],o["more"],o["name"])}</body></html>')
print('ok')
