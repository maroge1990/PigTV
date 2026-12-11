import sys; sys.path.insert(0,'/tmp/b2'); from lib import *
OUT=sys.argv[1]
def navS(): return nav().replace('<span>Search</span>','<span style="background:rgba(194,24,91,0.15);color:#C2185B;padding:12px 30px;border-radius:30px">Search</span>').replace('<span style="background:rgba(194,24,91,0.15);color:#C2185B;padding:12px 30px;border-radius:30px">Sport</span>','<span>Sport</span>')
def scr(p): return f'<div style="position:relative;width:1920px;height:1080px;overflow:hidden;background:{BG};color:{FG};font-family:Inter,system-ui,sans-serif">{navS()}{p}{safe()}</div>'
Q='arsenal'
def field(x,y,w): return f'<div style="position:absolute;left:{x}px;top:{y}px;width:{w}px;height:72px;border-radius:16px;background:rgba(255,255,255,0.75);display:flex;align-items:center;padding:0 26px;box-sizing:border-box;font-size:32px;font-weight:700">🔍&nbsp; {Q}<span style="width:3px;height:38px;background:#C2185B;margin-left:4px"></span></div>'
def kbrow(y):
    keys=list('abcdefghijklmnopqrstuvwxyz')+['space','⌫']
    k=''.join(f'<span style="flex:none;min-width:{110 if len(c)>1 else 46}px;text-align:center;padding:8px 0;border-radius:10px;{"background:#C2185B;color:#fff;" if c=="l" else ""}">{c}</span>' for c in keys)
    return f'<div style="position:absolute;left:80px;top:{y}px;width:1760px;height:70px;display:flex;gap:10px;align-items:center;justify-content:center;font-size:32px;font-weight:700;color:{FG};background:rgba(255,255,255,0.35);border-radius:16px">{k}</div>'
def card(w,h,t1,t2,t3='',star=False,live=False,img=None):
    tint='background:rgba(239,122,174,0.22);' if star else f'background:{CARD};'
    s=' <span style="color:#C2185B">★</span>' if star else ''
    l=f'<span style="color:{RED}">● </span>' if live else ''
    im=f'<div style="height:{h-96}px;border-radius:12px;background:{img};margin-bottom:10px"></div>' if img else ''
    return f'<div style="flex:none;width:{w}px;height:{h}px;border-radius:18px;{tint}border:2px solid rgba(0,0,0,0.06);padding:14px 18px;box-sizing:border-box;font-size:24px;font-weight:800;overflow:hidden">{im}<div>{l}{t1}{s}</div><div style="font-size:21px;font-weight:600;color:{SUB}">{t2}</div><div style="font-size:21px;font-weight:600;color:{SUB}">{t3}</div></div>'
TEAMS=[('Arsenal','EPL · Following',True),('Arsenal Women','WSL',False)]
GAMES=[('Arsenal v Everton','Sun 1:30 am · EPL','Optus Sport 1 · Record'),('Arsenal v Club Brugge','Thu 7 am · UCL','Stan Sport · Record'),('Arsenal Women v Chelsea','Sun 11 pm · WSL','DAZN 1')]
RECS=[('Spurs v Arsenal','Recorded Sat 6 Dec','2 min watched')]
def grow(y,label,cards):
    return f'<div style="position:absolute;left:80px;top:{y}px;font-size:24px;color:{SUB};font-weight:800">{label}</div><div style="position:absolute;left:80px;top:{y+36}px;width:1840px;display:flex;gap:18px">{cards}</div>'
A=scr(field(80,136,1760)+kbrow(226)+grow(330,'Teams',''.join(card(360,120,n,s,star=st) for n,s,st in TEAMS))
  +grow(496,'Games and programmes',''.join(card(420,140,a,b,c) for a,b,c in GAMES))
  +grow(682,'Recordings',''.join(card(420,140,a,b,c) for a,b,c in RECS))
  +grow(868,'Channels','<div style="font-size:24px;color:#6E6577;font-weight:600;padding:20px 0">No channels match “arsenal”</div>'))
g=[]
for i,r in enumerate('abcdef ghijkl mnopqr stuvwx yz1234 567890'.split()): g.append(''.join(f'<span style="width:58px;height:58px;display:inline-flex;align-items:center;justify-content:center;border-radius:12px;{"background:#C2185B;color:#fff;" if c=="l" else ""}">{c}</span>' for c in r))
kgrid=f'<div style="position:absolute;left:80px;top:230px;width:440px;padding:20px;box-sizing:border-box;border-radius:20px;background:rgba(255,255,255,0.35);font-size:30px;font-weight:700;line-height:66px">'+'<br>'.join(g)+'<div style="display:flex;gap:12px;margin-top:8px;font-size:24px"><span style="flex:1;text-align:center;background:rgba(255,255,255,0.6);border-radius:12px">space</span><span style="flex:1;text-align:center;background:rgba(255,255,255,0.6);border-radius:12px">delete</span></div></div>'
def lrow(y,t1,t2,act,star=False,live=False):
    tint='rgba(239,122,174,0.22)' if star else CARD
    s=' <span style="color:#C2185B">★</span>' if star else ''
    return f'<div style="position:absolute;left:580px;top:{y}px;width:1260px;height:84px;border-radius:16px;background:{tint};display:flex;align-items:center;padding:0 28px;box-sizing:border-box;font-size:26px;font-weight:800"><div style="flex:1">{t1}{s} <span style="font-weight:600;color:{SUB};font-size:22px">&nbsp;{t2}</span></div><div style="font-size:22px;font-weight:700;color:{SUB}">{act}</div></div>'
def lab(x,y,t): return f'<div style="position:absolute;left:{x}px;top:{y}px;font-size:24px;color:{SUB};font-weight:800">{t}</div>'
B=scr(field(80,136,440)+kgrid+lab(580,140,'Teams')+lrow(176,'Arsenal','EPL','Following',True)+lrow(272,'Arsenal Women','WSL','Follow')
  +lab(580,378,'Games and programmes')+lrow(414,'Arsenal v Everton','Sun 1:30 am · EPL · Optus Sport 1','Record')+lrow(510,'Arsenal v Club Brugge','Thu 7 am · UCL · Stan Sport','Record')+lrow(606,'Arsenal Women v Chelsea','Sun 11 pm · WSL · DAZN 1','Record')
  +lab(580,712,'Recordings')+lrow(748,'Spurs v Arsenal','Sat 6 Dec · 2 min watched','Play')+lab(580,854,'Channels')+f'<div style="position:absolute;left:580px;top:890px;font-size:24px;color:{SUB};font-weight:600">No channels match “arsenal”</div>')
def fp(x,t,on=False): return f'<span style="padding:10px 26px;border-radius:30px;{"background:rgba(194,24,91,0.15);color:#C2185B" if on else "background:rgba(255,255,255,0.55)"}">{t}</span>'
pills=f'<div style="position:absolute;left:80px;top:330px;display:flex;gap:16px;font-size:26px;font-weight:800">{fp(0,"All · 6",True)}{fp(0,"Teams · 2")}{fp(0,"Games · 3")}{fp(0,"Recordings · 1")}{fp(0,"Channels · 0")}</div>'
def crow(y,t1,t2,act,star=False): return lrow(y,t1,t2,act,star).replace('left:580px','left:80px').replace('width:1260px','width:1760px')
C=scr(field(80,136,1760)+kbrow(226)+pills+crow(410,'Arsenal','Team · EPL','Following',True)+crow(506,'Arsenal v Everton','Sun 1:30 am · EPL · Optus Sport 1','Record')+crow(602,'Arsenal v Club Brugge','Thu 7 am · UCL · Stan Sport','Record')+crow(698,'Spurs v Arsenal','Recording · Sat 6 Dec · 2 min watched','Play')+crow(794,'Arsenal Women','Team · WSL','Follow')+crow(890,'Arsenal Women v Chelsea','Sun 11 pm · WSL · DAZN 1','Record'))
OPTS={
 'A':dict(name='Keyboard on top, a row per kind',scr=A,why=['The standard Apple TV search: one-line keyboard (and Siri dictation) across the top, results below.','Results come in rows by kind (Teams, Games and programmes, Recordings, Channels), like the Sport rows.','Biggest tiles, easiest to read from the sofa; a kind with no match says so in one line.'],std='Apple TV Search tab: system one-line keyboard, then one row per result kind in a fixed order.',upd='iPad follows. Web keeps the top-bar search (D-66) but uses the same kinds and order.'),
 'B':dict(name='Keyboard grid left, list right',scr=B,why=['A letter grid on the left (like many streaming apps), results as a list on the right.','You see more results at once and can move between keys and results sideways.','Not the tvOS standard keyboard: we build and maintain our own, and dictation needs extra work.'],std='Search uses a custom letter grid with a results list beside it.',upd='iPad would need its own layout; web differs.'),
 'C':dict(name='Keyboard on top, one list with filters',scr=C,why=['Same standard keyboard as A, then filter pills (All, Teams, Games, Recordings, Channels) with counts.','One list of 84-high rows, best match first, matching the web search list.','Fewer results per kind on screen than A until you pick a filter.'],std='Search results are one ranked list of 84 rows with kind filters.',upd='Web search list gains the same filter pills.'),
}
TAGS={'brand':'A','claude':'A','fable':None}
try: TAGS['fable']=json.load(open(OUT+'/fable-q5.json'))['pick']
except Exception: pass
open(OUT+'/Q5Search.html','w').write(board('Build 2 · Q5 · The new Search tab on Apple TV','Search moves out of the header into its own tab. Shown mid-search for “arsenal”: teams (Follow), games and programmes (Watch / Record), recordings (Play), channels (Watch). Before typing, the same space shows recent searches.','Closest to the approved brand: A (the system tvOS search, same rows as Sport).',OPTS,TAGS))
print('ok')
