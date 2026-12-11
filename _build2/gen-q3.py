import html, json, sys
OUT=sys.argv[1]
BG='linear-gradient(160deg,#F6E4EE 0%,#EDE3EC 45%,#E6E2EA 100%)'; FG='#1B1520'; SUB='#6E6577'; CARD='rgba(255,255,255,0.6)'; RED='#D62839'
def nav(): return f'<div style="position:absolute;left:80px;top:36px;width:72px;height:72px;border-radius:18px;background:#EF7AAE"></div><div style="position:absolute;left:520px;top:36px;width:880px;height:76px;border-radius:38px;background:rgba(255,255,255,0.55);display:flex;align-items:center;justify-content:space-around;font-size:30px;font-weight:700"><span style="background:rgba(194,24,91,0.15);color:#C2185B;padding:12px 30px;border-radius:30px">Sport</span><span>TV Guide</span><span>Recordings</span><span>Search</span><span>Settings</span></div>'
def banner(y, hero=290):
    tiles=''.join(f'<div style="width:96px;height:96px;border-radius:14px;background:rgba(255,255,255,0.7);display:flex;align-items:flex-end;padding:6px;box-sizing:border-box"><span style="background:#1E8E3E;color:#fff;font-weight:800;font-size:20px;padding:0 8px;border-radius:6px">{r}</span></div>' for r in 'WWWLL')
    return f'''<div style="position:absolute;left:80px;top:{y}px;width:1760px;border-radius:28px;overflow:hidden;background:rgba(255,255,255,0.5)"><div style="height:{hero}px;background:linear-gradient(110deg,#C8102E,#7a1030 70%,#4a1024);color:#fff;padding:36px 50px;box-sizing:border-box"><div style="font-size:24px;font-weight:700">Next</div><div style="font-size:56px;font-weight:800">Chicago Bulls v Houston Rockets</div><div style="font-size:26px;opacity:.85">United Center · Mon 10:00 am</div></div>
      <div style="height:124px;display:flex;align-items:center;gap:16px;padding:0 40px;font-size:24px"><div style="width:170px;line-height:1.45">10 Pacers<br><b>11 Bulls</b><br>12 Wizards</div>{tiles}<div style="width:4px;height:80px;background:{FG}"></div><div style="width:380px;height:96px;border-radius:16px;background:#fff;border:3px solid #E6A7C2;padding:16px;box-sizing:border-box;font-weight:800">Bulls v Rockets<br><span style="font-weight:500;color:{SUB}">Mon 10:00 am</span></div></div></div>'''
LIVE=[('LYO','USG','1–1',"60′",'UEL'),('BOU','PLZ','2–2',"62′",'UEL'),('LPO','FTC','2–1',"63′",'UEL'),('MIL','SUN','0–1',"58′",'UEL'),('BHA','MON','1–0',"55′",'UECL'),('B04','BJK','0–0',"61′",'UEL'),('SLB','OFI','3–0',"64′",'UEL')]
SOON=[('CHA','NYK','11 am','NBA'),('ORL','CHI ★','11 am','NBA'),('WAS','IND','11 am','NBA'),('NE','MIN','12:15 pm','NFL'),('AUS ★','NZ','1:20 pm','Test'),('DAL','POR','12 pm','NBA'),('PHX','OKC','1 pm','NBA')]
def tile(g, h, live):
    if live:
        a,b,s,c,code=g; sa,sb=s.split('–')
        return f'<div style="flex:none;width:236px;height:{h}px;border-radius:18px;background:{CARD};border:2px solid rgba(0,0,0,0.06);padding:14px 18px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;font-size:24px;font-weight:700"><div style="display:flex;justify-content:space-between;line-height:1.4"><span>{a}<br>{b}</span><span style="font-weight:800">{sa}<br>{sb}</span></div><div style="font-size:21px;color:{RED}">● {c} <span style="color:{SUB};font-weight:600">{code}</span></div></div>'
    a,b,t,code=g
    return f'<div style="flex:none;width:236px;height:{h}px;border-radius:18px;background:{CARD};border:2px solid rgba(0,0,0,0.06);padding:14px 18px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;font-size:24px;font-weight:700"><div style="line-height:1.4">{a}<br>{b}</div><div style="font-size:21px">{t} <span style="color:{SUB};font-weight:600">{code}</span></div></div>'
def row(y, label, items, h=124, live=False, extra=''):
    lab=f'<span style="color:{RED}">● </span>' if live else ''
    return f'<div style="position:absolute;left:80px;top:{y}px;font-size:24px;color:{SUB};font-weight:800">{lab}{label}</div><div style="position:absolute;left:80px;top:{y+36}px;width:1840px;display:flex;gap:16px;overflow:hidden">{extra}{"".join(tile(g,h,live) for g in items)}</div>'
def mixed(y, h=150):
    cells=''.join(tile(g,h,True) for g in LIVE[:4])+f'<div style="flex:none;width:4px;height:{h}px;background:{FG};border-radius:2px;margin:0 6px"></div>'+''.join(tile(g,h,False) for g in SOON[:3])
    return f'<div style="position:absolute;left:80px;top:{y}px;font-size:24px;color:{SUB};font-weight:800"><span style="color:{RED}">● 9 live</span> · then starting soon</div><div style="position:absolute;left:80px;top:{y+36}px;width:1840px;display:flex;gap:16px;overflow:hidden">{cells}</div>'
def chips(y, h=70):
    cs=[('Football ● 9','#3B2470'),('NFL','#13306E'),('Basketball','#B3122E'),('Cricket','#1E6B3A'),('AFL','#1D3FA0'),('Motorsport','#D10A0A'),('MLB','#1A2550')]
    return f'<div style="position:absolute;left:80px;top:{y}px;width:1840px;display:flex;gap:22px;overflow:hidden">'+''.join(f'<div style="flex:none;width:236px;height:{h}px;border-radius:16px;background:linear-gradient(135deg,{c},#221C2A);color:#fff;font-weight:800;font-size:27px;display:flex;align-items:center;padding:0 22px;box-sizing:border-box">{s}</div>' for s,c in cs)+'</div>'
def safe(): return '<div style="position:absolute;left:0;top:1020px;width:1920px;height:60px;background:repeating-linear-gradient(45deg,rgba(242,84,91,0.18) 0 10px,transparent 10px 20px)"></div>'
def screen(p): return f'<div style="position:relative;width:1920px;height:1080px;overflow:hidden;background:{BG};color:{FG};font-family:Inter,system-ui,sans-serif">{nav()}{p}{safe()}</div>'
A=screen(banner(136)+row(578,'Live now · 9',LIVE,120,True)+row(754,'Starting soon',SOON,120)+chips(930))
B=screen(banner(136)+mixed(590,170)+chips(860,90))
def sect(y,name,items,live,h=120):
    lc=f' <span style="color:{RED}">● {sum(1 for _ in items)} live</span>' if live else ''
    return f'<div style="position:absolute;left:80px;top:{y}px;font-size:24px;font-weight:800">{name} ›{lc}</div><div style="position:absolute;left:80px;top:{y+36}px;width:1840px;display:flex;gap:16px;overflow:hidden">{"".join(tile(g,h,live) for g in items)}<div style="flex:none;width:236px;height:{h}px;border-radius:18px;border:2px dashed rgba(0,0,0,0.2);display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700;color:{SUB}">All {name} ›</div></div>'
C=screen(banner(136)+sect(578,'Football',LIVE[:6],True)+sect(754,'Basketball',[s for s in SOON if s[3]=='NBA'][:6],False)+chips(930))
OPTS={
 'A':dict(name='Live row, then soon row',scr=A,why=['Every live game, of any sport, sits in its own row right under the banner: nothing upcoming can push one off screen.','Starting-soon games get the row below, so one glance answers "what is on" and "what is next".','Uses the room the header gave back for a second row; the sport buttons stay.'],std='Apple TV Sport home: two game rows, "Live now" (all live, most recent kick-off first) and "Starting soon" (next 12 h, by start).',upd='iPad landscape follows; iPhone sections (Q1 C) unchanged.'),
 'B':dict(name='One taller row, live first',scr=B,why=['Still one row, but live games always come first, with a divider before the upcoming ones.','Taller tiles with the score and clock big enough to read from the sofa.','Simplest focus path: banner, games, sports.'],std='One game row: every live game first, then starting soon after a divider; tiles 170 pt.',upd='iPad landscape follows.'),
 'C':dict(name='A row per sport',scr=C,why=['Same idea as the iPhone sections (Q1 C): sports with live games first, each its own row.','You see a whole sport at a glance and its row ends with "All Football ›".','Two sports fit on screen; the sport buttons reach the rest.'],std='Apple TV Sport home shows the top two sections (Q1 order) as rows, each ending "All <sport> ›".',upd='One section model across iPhone, iPad and TV.'),
}
TAGS={'brand':'C','claude':'A','fable':None}
try: TAGS['fable']=json.load(open(OUT+'/fable.json'))['pick']
except Exception: pass
def tag(t,bg): return f'<span style="font-size:24px;font-weight:800;color:#0E0B12;background:{bg};border-radius:8px;padding:5px 14px;margin-right:10px">{t}</span>'
cols=''
for L,o in OPTS.items():
    tags=(tag('Closest to approved brand','#60A5FA') if TAGS['brand']==L else '')+(tag('Designer (Fable) recommends','#FBBF24') if TAGS['fable']==L else '')+(tag('Claude recommends','#34D399') if TAGS['claude']==L else '')
    why=''.join(f'<li style="margin-bottom:10px">{html.escape(w)}</li>' for w in o['why'])
    cols+=f'<div style="width:1920px"><div style="font-size:40px;font-weight:800;margin-bottom:10px">{L} · {html.escape(o["name"])}</div><div style="height:50px">{tags}</div>{o["scr"]}<div style="margin-top:24px;background:#1E1925;border-radius:20px;padding:24px 34px;font-size:27px;line-height:1.4"><div style="font-size:32px;font-weight:800;margin-bottom:10px">Choose {L} if…</div><ul style="margin:0 0 14px;padding-left:30px">{why}</ul><div style="color:#A79FAE;font-weight:700">Standard it sets</div><div style="margin:4px 0 12px">{html.escape(o["std"])}</div><div style="color:#A79FAE;font-weight:700">To match elsewhere</div><div>{html.escape(o["upd"])}</div></div></div>'
page=f'<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#0E0B12;color:#F5F1F4;font-family:Inter,system-ui,sans-serif"><div style="padding:40px"><div style="font-size:56px;font-weight:800">Build 2 · Q3 · Live and upcoming games on Apple TV Sport home</div><div style="font-size:30px;color:#C9C1CF;margin:10px 0">With your direction applied: no header row, pig in the top corner, Search as a tab, banner up to the top. Your Friday case: 9 live Europa League games, NBA from 11 am, NFL 12:15 pm, the Test 1:20 pm. Simplified drawings.</div><div style="font-size:30px;color:#93C5FD;margin-bottom:26px">Closest to the approved brand: C (the same sections and order as iPhone, Q1).</div><div style="display:flex;gap:70px">{cols}</div></div></body></html>'
open(OUT+'/Q3Rows.html','w').write(page)
for L,o in OPTS.items(): open(OUT+f'/Q3Rows_{L}.html','w').write(f'<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">{o["scr"]}</body></html>')
print('ok')
