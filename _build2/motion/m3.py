from kit import *
import json
TAGS={"brand":"B","claude":"A"}
try: TAGS["fable"]=json.load(open("fable-m3.json"))["pick"]
except Exception: pass
from lib import LIVE,SOON
CH=['Stan Sport 2','Stan Sport 3','Paramount+','Stan Sport 4','Optus Sport','Stan Sport 5']
def tile(i,g,live):
    if live:
        a,b,s,c,code=g; sa,sb=s.split('–'); top=f'<div style="display:flex;justify-content:space-between;line-height:1.4"><span>{a}<br>{b}</span><span style="font-weight:800">{sa}<br>{sb}</span></div>'; bot=f'<div style="font-size:21px;color:{RED}">● {c} <span style="color:{SUB};font-weight:600">{code}</span></div>'
    else:
        a,b,t,code=g; top=f'<div style="line-height:1.4">{a}<br>{b}</div>'; bot=f'<div style="font-size:21px">{t} <span style="color:{SUB};font-weight:600">{code}</span></div>'
    extra=f'<div class="ex" style="font-size:20px;color:{SUB};font-weight:600;white-space:nowrap">{CH[i%len(CH)]}</div>'
    side=f'<div class="side" style="position:absolute;left:250px;top:18px;width:120px;font-size:20px;line-height:1.5;color:{SUB};font-weight:700;white-space:nowrap">{"Live" if live else "Next"}<br>{(g[4] if live else g[3])}<br>{CH[i%len(CH)]}</div>'
    return f'<div class="gt" data-i="{i}" style="position:relative;flex:none;width:236px;height:170px;border-radius:18px;background:{CARD};border:2px solid rgba(0,0,0,0.06);box-sizing:border-box;font-size:24px;font-weight:700;transition:width .35s cubic-bezier(.25,.8,.25,1),transform .3s,box-shadow .3s,height .3s,margin .3s;overflow:hidden"><div style="position:absolute;inset:14px 18px;width:196px;display:flex;flex-direction:column;justify-content:space-between">{top}<div>{extra}{bot}</div></div>{side}</div>'
tiles=''.join(tile(i,g,True) for i,g in enumerate(LIVE[:4]))+'<div style="flex:none;width:4px;height:170px;background:#1B1520;border-radius:2px;margin:0 6px"></div>'+''.join(tile(i+4,g,False) for i,g in enumerate(SOON[:4]))
row=f'<div style="position:absolute;left:80px;top:590px;font-size:24px;color:{SUB};font-weight:800"><span style="color:{RED}">● 9 live</span> · then starting soon</div><div class="row" style="position:absolute;left:80px;top:626px;width:1840px;height:240px;display:flex;align-items:flex-start;gap:16px;overflow:visible;padding-left:12px">{tiles}</div>'
scr=tabs('Sport').replace('class="tab" data-t="Sport"','class="tab on" data-t="Sport"')+banner(140)+row+chips(900,90).replace('top:900px','top:900px;z-index:0')+'<div class="cap">→</div>'
css='.gt .ex{opacity:0;transition:opacity .25s} .gt .side{opacity:0;transition:opacity .2s}'
opts={'A':dict(name='Lift in place, no resize',scr=scr,why=['The focused tile lifts (grows 8 %, soft shadow) like any tvOS item; its channel line fades in inside the tile.','Neighbours never move and nothing can draw outside a tile (the spill bug cannot happen).','Shows a little less on focus than B (one extra line, not a side column).']),
 'B':dict(name='Widen and push neighbours',scr=scr,why=['Today\'s behaviour, done properly: the focused tile widens to 380, neighbours slide right, then the side column (Live, league, channel) fades in once the width has settled, clipped to the tile.','Most detail on focus.','The whole row shifts with every move, which is busy when you scroll quickly.']),
 'C':dict(name='Float a bigger card over the row',scr=scr,why=['The focused tile grows into a bigger card (380 × 220) that floats over half of each neighbour; nothing else moves.','Detail like B without the row shifting.','Covers parts of the neighbours; the biggest jump in size.'])}
js='''
let f=0,dir=1;const N=8;
function lay(){for(const L of ['A','B','C']){const s=document.getElementById('s'+L);s.querySelector('.cap').textContent=dir>0?'→':'←';
 s.querySelectorAll('.gt').forEach(t=>{const on=+t.dataset.i==f;const ex=t.querySelector('.ex'),sd=t.querySelector('.side');
  t.style.boxShadow=on?'0 18px 34px rgba(60,20,50,.28)':'none';t.style.zIndex=on?5:1;t.style.background=on?'#fff':'';
  if(L=='A'){t.style.transform=on?'scale(1.08)':'none';ex.style.opacity=on?1:0}
  if(L=='B'){t.style.width=on?'380px':'236px';sd.style.transition=on?'opacity .2s .3s':'opacity .1s';sd.style.opacity=on?1:0}
  if(L=='C'){t.style.overflow='visible';t.style.transform=on?'scale(1.0)':'none';t.style.width='236px';
    t.style.marginRight=on?'-144px':'0';t.style.width=on?'380px':'236px';t.style.height=on?'220px':'170px';t.style.marginTop=on?'-25px':'0';
    t.style.zIndex=on?5:1;sd.style.transition=on?'opacity .2s .2s':'opacity .1s';sd.style.opacity=on?1:0;t.style.overflow='hidden'}
 })}}
lay();setInterval(()=>{if(f+dir>=N||f+dir<0)dir=-dir;f+=dir;lay()},900);
'''
open('M3Tiles.html','w').write(board('Build 2 · M3 · Game tiles growing and shrinking with focus (Apple TV Sport home)','Focus moving along the live-first row. All three keep every part of a tile inside its own box (the spill bug you saw on 510 is fixed in each); they differ in what moves around the focused tile.',opts,TAGS,js,css))
