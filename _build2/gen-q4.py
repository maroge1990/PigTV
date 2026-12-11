import sys; sys.path.insert(0,'/tmp/b2'); from lib import *
OUT=sys.argv[1]
EYE='<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>'
def pill(x,y,w,h,fs=26,focus=False,label='Scores on'):
    bg='#C2185B' if focus else 'rgba(255,255,255,0.7)'; col='#fff' if focus else FG
    sc='transform:scale(1.06);box-shadow:0 10px 24px rgba(194,24,91,0.35);' if focus else ''
    return f'<div style="position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{h}px;border-radius:{h//2}px;background:{bg};color:{col};{sc}display:flex;align-items:center;justify-content:center;gap:12px;font-size:{fs}px;font-weight:800;border:2px solid rgba(0,0,0,0.06)">{EYE}{label}</div>'
def chipsw(y,w,h=70):
    return chips(y,h).replace('width:1840px;display:flex;gap:22px',f'width:{w}px;display:flex;gap:22px')
rows=banner(136)+mixed(590,170)
A=screen(rows+chipsw(860,1450,90)+'<div style="position:absolute;left:1490px;top:860px;width:350px;height:90px;background:linear-gradient(90deg,rgba(237,227,236,0),#E8E2EA 40%)"></div>'+pill(1560,860,270,90,focus=True))
B=screen(rows+chips(860,90)+pill(1600,36,240,76))
C=screen(rows+chips(860,70)+pill(1640,950,200,52,fs=21))
OPTS={
 'A':dict(name='End of the sport buttons row',scr=A,why=['Bottom-right corner, pinned at the end of the sport buttons: the sport list scrolls under it, the pill stays put.','Costs no height: banner at the top, the tall live-first row and 90-high sport buttons all keep their size.','Reached like a sport: down to the buttons, then right. Drawn focused (rose); translucent white at rest. The sport row ends with a gap the width of the pill, so the last sport (MLB) scrolls fully clear of it.'],std='Page-wide controls on Apple TV sit pinned at the right end of the bottom row, same height as that row.',upd='iPad landscape: same spot. iPhone/web keep their own control (Settings and the page menu).'),
 'B':dict(name='Top-right, opposite the pig',scr=B,why=['Mirrors the pig: pig top-left, tab bar centred, Scores top-right, all one height (fixes the size mismatch).','Closest to where it is today (top right of the old header row).','But on Apple TV the top row belongs to the system tab bar: focus up from the banner lands on the tabs, so reaching it is a long right-swipe along the tab bar, and it hides when the tab bar hides.'],std='The nav row may carry one page control on the right, same height as the tab bar.',upd='Every main page would need a rule for what sits top-right.'),
 'C':dict(name='Own corner pill under the buttons',scr=C,why=['Literally the very bottom-right corner, on its own, smaller than everything else.','Clearly separate from the sports, so nobody reads it as a sport.','With your Q3 pick (one taller row) it fits, but the sport buttons get shorter (70 not 90) and the bottom edge fills up again, close to the cramped feel you flagged.'],std='Apple TV pages keep a 48 pt corner band at the bottom for page controls.',upd='Every main page reserves that band.'),
}
TAGS={'brand':'B','claude':'A','fable':None}
try: TAGS['fable']=json.load(open(OUT+'/fable-q4.json'))['pick']
except Exception: pass
open(OUT+'/Q4Scores.html','w').write(board('Build 2 · Q4 · Where the Scores on/off control lives on Apple TV Sport home','No header row, pig top-left, Search as a tab, banner up to the top, the one taller live-first game row you picked in Q3. Pressing the pill flips scores on/off at once (the new toggle); it reads "Scores on" or "Scores hidden".','Closest to the approved brand: B (top right, where it is today).',OPTS,TAGS))
print('ok')
