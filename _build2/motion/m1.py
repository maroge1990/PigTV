from kit import *
import json
TAGS={"brand":"A","claude":"B"}
try: TAGS["fable"]=json.load(open("fable-m1.json"))["pick"]
except Exception: pass
def guide():
    pills=''.join(f'<span style="padding:12px 28px;border-radius:30px;background:{"rgba(194,24,91,0.15);color:#C2185B" if i==0 else "rgba(255,255,255,0.55)"}">{p}</span>' for i,p in enumerate(['All','Favourites','Sport','News','Entertainment','Movies','Documentary','Kids','Lifestyle']))
    days=''.join(f'<div style="width:212px;height:96px;border-radius:16px;background:{CARD};padding:14px 20px;box-sizing:border-box;font-size:26px;font-weight:800">{d}<br><span style="font-weight:600;color:{SUB};font-size:22px">{s}</span></div>' for d,s in [('Now','7:40 pm'),('Tonight','From 8 pm'),('Tomorrow','Sat 12 Dec'),('Sunday','Sun 13 Dec')])
    rows=''
    for i,(ch,progs) in enumerate([('ABC TV',[('ABC News',3),('Gardening Australia',3),('Death in Paradise',4)]),('SBS',[('World News',4),('Destination Flavour',3),('Inside the Factory',3)]),('7',[('Home and Away',3),('The Chase',3),('Better Homes',4)]),('9',[('A Current Affair',5),('Doctor Doctor',5)]),('10',[('The Project',4),('Ready Steady Cook',3),('Gogglebox',3)]),('Fox Cricket',[('Live Cricket: Australia v New Zealand',10)])]):
        cells=''.join(f'<div style="flex:{w};height:84px;border-radius:14px;background:{CARD};padding:12px 18px;box-sizing:border-box;font-size:25px;font-weight:800;white-space:nowrap;overflow:hidden">{p}</div>' for p,w in progs)
        rows+=f'<div style="display:flex;gap:10px;margin-bottom:10px"><div style="width:190px;height:84px;border-radius:14px;background:rgba(255,255,255,0.75);display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:800">{ch}</div>{cells}</div>'
    return f'<div style="position:absolute;left:80px;top:140px;display:flex;gap:16px;font-size:26px;font-weight:800;white-space:nowrap">{pills}</div><div style="position:absolute;left:80px;top:226px;display:flex;gap:16px">{days}</div><div style="position:absolute;left:1000px;top:226px;width:840px;height:96px;border-radius:16px;background:{CARD};padding:14px 22px;box-sizing:border-box;font-size:26px;font-weight:800">Live Cricket: Australia v New Zealand<br><span style="color:{RED}">●</span> <span style="font-weight:600;color:{SUB};font-size:22px">Live · Fox Cricket 501</span></div><div style="position:absolute;left:80px;top:350px;width:1760px">{rows}</div>'
def recs():
    hero=f'<div style="position:absolute;left:80px;top:140px;width:1760px;height:284px;border-radius:28px;background:linear-gradient(110deg,#0B3D91,#1D1F5E);color:#fff;padding:36px 50px;box-sizing:border-box"><div style="font-size:24px;font-weight:700">Continue watching</div><div style="font-size:56px;font-weight:800">Spurs v Arsenal</div><div style="font-size:26px;opacity:.85">Premier League · Sat 6 Dec · 2 min watched</div></div>'
    def r(x,y,t,s): return f'<div style="position:absolute;left:{x}px;top:{y}px;width:860px;height:116px;border-radius:18px;background:{CARD};padding:20px 26px;box-sizing:border-box;font-size:28px;font-weight:800">{t}<br><span style="font-weight:600;color:{SUB};font-size:23px">{s}</span></div>'
    items=[('Australia v New Zealand','Test · Day 1 · Thu'),('Cardinals v Eagles','NFL · Mon'),('Arsenal v Real Madrid','UCL · Wed'),('Death in Paradise','S13 E4 · Tue'),('Sydney FC v Victory','A-League · Sat'),('Gardening Australia','Fri')]
    out=hero+f'<div style="position:absolute;left:80px;top:452px;font-size:24px;color:{SUB};font-weight:800">Recorded</div>'
    for i,(t,s) in enumerate(items): out+=r(80+(i%2)*900,492+(i//2)*132,t,s)
    return out
sport=banner(140)+mixed(590,170)+chips(860,90)
pages=''.join(f'<div class="page" data-p="{i}" style="position:absolute;inset:0;{"" if i==0 else "opacity:0;"}">{c}</div>' for i,c in enumerate([sport,guide(),recs()]))
scr=tabs('Sport').replace('data-t="Sport"','data-t="Sport" class="tab on"').replace('class="tab" data-t="Sport" class="tab on"','class="tab on" data-t="Sport"')+pages+'<div class="cap">→</div>'
opts={'A':dict(name='Crossfade in place',scr=scr,why=['The page fades out and the next fades in where it stands (0.3 s); pig, tab bar and pink background never move.','Calmest; the standard feel of tvOS tabs.','Gives no sense of direction between tabs.']),
 'B':dict(name='Short slide with the tab order',scr=scr,why=['Content shifts 80 px in the direction you moved (right tab = from the right) while it fades (0.35 s).','Pig, tab bar and pink background stay still, so nothing plain shows through (fixes the moving background).','Subtle sense of place without a big sweep.']),
 'C':dict(name='Full-page push',scr=scr,why=['The whole page slides off and the next slides fully in (0.5 s), like turning pages.','Strongest sense of direction.','Most motion on a big TV; fast tab hopping feels busy.'])}
js='''
const T={A:{d:300,f:(el,dir,inn)=>{el.style.transition='opacity .3s';el.style.opacity=inn?1:0;el.style.transform='none'}},
B:{d:350,f:(el,dir,inn)=>{el.style.transition='none';if(inn){el.style.opacity=0;el.style.transform=`translateX(${dir*80}px)`;el.offsetWidth;el.style.transition='opacity .35s ease-out, transform .35s ease-out';el.style.opacity=1;el.style.transform='none'}else{el.style.transition='opacity .25s, transform .35s ease-in';el.style.opacity=0;el.style.transform=`translateX(${-dir*80}px)`}}},
C:{d:500,f:(el,dir,inn)=>{el.style.transition='none';if(inn){el.style.opacity=1;el.style.transform=`translateX(${dir*100}%)`;el.offsetWidth;el.style.transition='transform .5s cubic-bezier(.3,.7,.2,1)';el.style.transform='none'}else{el.style.transition='transform .5s cubic-bezier(.3,.7,.2,1)';el.style.transform=`translateX(${-dir*100}%)`}}}};
const names=['Sport','TV Guide','Recordings'];const seq=[1,2,1,0];let cur=0,k=0;
function step(){const nx=seq[k%seq.length];k++;const dir=nx>cur?1:-1;
 for(const L of ['A','B','C']){const s=document.getElementById('s'+L);
  s.querySelectorAll('.tab').forEach(t=>t.classList.toggle('on',t.dataset.t===names[nx]));
  s.querySelector('.cap').textContent=dir>0?'→':'←';
  T[L].f(s.querySelector(`.page[data-p="${cur}"]`),dir,false);T[L].f(s.querySelector(`.page[data-p="${nx}"]`),dir,true);}
 cur=nx;}
setTimeout(()=>{step();setInterval(step,1800)},900);
'''
open('M1Nav.html','w').write(board('Build 2 · M1 · Moving between the main pages (Apple TV)','Switching Sport → TV Guide → Recordings and back with the remote. In every option the pig, the tab bar and the pink background stay still (only page content moves), which also fixes the plain background showing during tab changes.',opts,TAGS,js))
