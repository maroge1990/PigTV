from kit import *
import json
TAGS={"brand":"A","claude":"B"}
try: TAGS["fable"]=json.load(open("fable-m2.json"))["pick"]
except Exception: pass
CARDS=[('Next','Chicago Bulls v Houston Rockets','United Center · Mon 10:00 am','#C8102E,#7a1030 70%,#4a1024'),('Live · 63′','Arsenal 2 – 1 Club Brugge','Champions League · Stan Sport','#B3122E,#6b0f1f'),('Tomorrow','Arizona Cardinals v Eagles','NFL · Mon 8:25 am','#7a0f22,#2a0b14'),('Day 2 · Stumps','Australia v New Zealand','Test · The Gabba · Sat 10:30 am','#1E6B3A,#0d3320')]
def card(i,k,t,s,g):
    tiles=''.join(f'<div style="width:96px;height:96px;border-radius:14px;background:rgba(255,255,255,0.7)"></div>' for _ in range(5))
    return f'<div class="bc" data-i="{i}" style="position:absolute;left:80px;top:140px;width:1712px;border-radius:28px;overflow:hidden;background:rgba(255,255,255,0.65);transition:transform .6s cubic-bezier(.25,.8,.25,1),opacity .6s,filter .6s;will-change:transform"><div style="height:290px;background:linear-gradient(110deg,{g});color:#fff;padding:36px 50px;box-sizing:border-box"><div style="font-size:24px;font-weight:700">{k}</div><div style="font-size:56px;font-weight:800">{t}</div><div style="font-size:26px;opacity:.85">{s}</div></div><div style="height:124px;display:flex;align-items:center;gap:16px;padding:0 40px;font-size:24px"><div style="width:170px;line-height:1.45;color:{FG}">Ladder<br><b>Team</b><br>…</div>{tiles}<div style="width:380px;height:96px;border-radius:16px;background:#fff;border:3px solid #E6A7C2"></div></div></div>'
cards=''.join(card(i,*c) for i,c in enumerate(CARDS))
scr=tabs('Sport').replace('class="tab" data-t="Sport"','class="tab on" data-t="Sport"')+f'<div class="stage" style="position:absolute;inset:0;perspective:2400px">{cards}</div>'+mixed(590,170)+chips(860,90)+'<div class="cap">→</div>'
opts={'A':dict(name='One strip of solid cards',scr=scr,why=['All cards sit on one strip that slides as a single piece; nothing inside a card moves on its own.','Neighbours peek at the edges, dimmed (S2), and arrive whole.','Simplest and closest to today, minus the parts moving at different speeds.']),
 'B':dict(name='Card deck (Rolodex)',scr=scr,why=['The focused card steps back (shrinks, dims) and slides out to the left; the next card slides in over it at full size.','Reads as solid cards being swapped, which is what you described: neighbours move into place, the focused one moves out.','A touch more motion than A, still flat and fast (0.6 s).']),
 'C':dict(name='Turning drum (3D)',scr=scr,why=['Cards sit on a turning drum: the focused one rotates away and the next rotates to face you.','The most literal Rolodex; strong depth.','3D tilt blurs text mid-turn and is the furthest from the flat app style.'])}
js='''
const W=1740;
const F={A:(d)=>({t:`translateX(${d*W}px)`,o:d==0?1:.55,z:1}),
B:(d)=>d==0?{t:'none',o:1,z:3}:d>0?{t:`translateX(${d*W}px)`,o:.55,z:4}:{t:`translateX(${-380+(d+1)*200}px) scale(.86)`,o:d==-1?.35:0,z:1},
C:(d)=>({t:`translateX(${d*1150}px) translateZ(${-Math.abs(d)*700}px) rotateY(${-d*48}deg)`,o:d==0?1:Math.abs(d)==1?.5:0,z:3-Math.abs(d)})};
let cur=0,dir=1;
function lay(){for(const L of ['A','B','C']){const s=document.getElementById('s'+L);s.querySelectorAll('.bc').forEach(c=>{const d=+c.dataset.i-cur;const v=F[L](d);c.style.transform=v.t;c.style.opacity=v.o>0?1:0;c.style.filter=v.o<1&&v.o>0?`brightness(${0.45+v.o*0.6}) saturate(.7)`:'none';c.style.zIndex=v.z});s.querySelector('.cap').textContent=dir>0?'→':'←'}}
lay();
setInterval(()=>{if(cur+dir>3||cur+dir<0)dir=-dir;cur+=dir;lay()},1500);
'''
open('M2Banner.html','w').write(board('Build 2 · M2 · Banner transition (Apple TV Sport home)','Moving right through four banners, then back. Every option moves each card as one solid object (the fix you asked for); they differ in how the outgoing and incoming cards move.',opts,TAGS,js))
