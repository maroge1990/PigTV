from kit import *
import json
TAGS={"brand":"A","claude":"A"}
try: TAGS["fable"]=json.load(open("fable-m4.json"))["pick"]
except Exception: pass
SP=[('Football','A-League Men · Premier League'),('Cricket','Test cricket · Big Bash'),('NFL','Arizona Cardinals ★'),('Tennis','ATP · WTA'),('AFL','Off season')]
menu=''.join(f'<div style="height:84px;border-radius:18px;background:{"rgba(194,24,91,0.12)" if i==0 else CARD};margin-bottom:12px;padding:12px 24px;box-sizing:border-box;font-size:28px;font-weight:800">{t}<br><span style="font-size:22px;color:{SUB};font-weight:600">{s}</span></div>' for i,(t,s) in enumerate([('Sport','5 sports · 4 follows'),('Account','mark'),('Appearance','System'),('About','App 1.1.0')]))
rows=''.join(f'<div class="sr" data-k="{i}" style="position:absolute;left:0;top:{i*96}px;width:1236px;height:84px;border-radius:18px;background:{CARD};display:flex;align-items:center;padding:0 26px;box-sizing:border-box;font-size:28px;font-weight:800;transition:top .3s cubic-bezier(.25,.8,.25,1),transform .25s,box-shadow .25s,background .2s"><span class="num" style="width:50px;color:{SUB}">{i+1}</span><span style="flex:1">{t} <span style="font-size:22px;color:{SUB};font-weight:600">&nbsp;{s}</span></span><span class="arr" style="opacity:0;display:flex;gap:10px"><span class="up" style="padding:6px 18px;border-radius:12px;background:rgba(255,255,255,0.8)">▲</span><span class="dn" style="padding:6px 18px;border-radius:12px;background:rgba(255,255,255,0.8)">▼</span></span><span class="hint" style="font-size:22px;color:#C2185B;font-weight:800"></span></div>' for i,(t,s) in enumerate(SP))
page=f'<div style="position:absolute;left:80px;top:140px;width:480px">{menu}</div><div style="position:absolute;left:604px;top:140px;font-size:32px;font-weight:800">Your sport</div><div class="list" style="position:absolute;left:604px;top:196px;width:1236px;height:600px">{rows}</div><div class="foot" style="position:absolute;left:604px;top:700px;width:1236px;height:84px;border-radius:18px;background:{CARD};display:flex;align-items:center;padding:0 26px;box-sizing:border-box;font-size:28px;font-weight:800">＋ Add a sport</div><div class="hintA" style="position:absolute;left:604px;top:800px;font-size:23px;color:#6E6577;font-weight:600">Hold Select to move a sport · Menu cancels</div>'
scr=tabs('Settings').replace('class="tab" data-t="Settings"','class="tab on" data-t="Settings"')+page+'<div class="cap">↓</div>'
opts={'A':dict(name='Hold, then move',scr=scr,why=['Press and hold a sport: it lifts (rose ring, shadow). Up/Down moves it; the others slide and renumber. Select drops it.','The standard tvOS way to reorder; no extra buttons on screen.','Hidden until you know to hold, so a hint line sits under the list. Menu cancels a move and puts the sport back.']),
 'B':dict(name='Up/down buttons on the row',scr=scr,why=['The focused row shows ▲ ▼ on its right; move right onto one and press to shift the sport.','Visible, nothing to discover.','Adds a focus stop on every row and more clicks per move.']),
 'C':dict(name='Pick, then place',scr=scr,why=['Select a sport (it turns rose and says "Moving"), move focus to its new spot, Select again to place it.','No hold needed; works like tvOS app rearranging without the wiggle.','Easy to forget you are mid-move; focus and the moving row can be far apart.'])}
js='''
const L3=['A','B','C'];
function state(L){const s=document.getElementById('s'+L);return {s,rows:[...s.querySelectorAll('.sr')]};}
let order=[0,1,2,3,4];
function place(L,ord,focus,moving,mode){const {s,rows}=state(L);rows.forEach(r=>{const k=+r.dataset.k;const pos=ord.indexOf(k);r.style.top=(pos*96)+'px';r.querySelector('.num').textContent=pos+1;
 const f=(k==focus),m=(k==moving);r.style.background=f||m?'#fff':'';r.style.boxShadow=m?'0 0 0 4px #C2185B, 0 18px 34px rgba(60,20,50,.28)':f?'0 12px 26px rgba(60,20,50,.2)':'none';
 r.style.transform=(m&&L!='C')?'scale(1.03)':f?'scale(1.02)':'none';r.style.zIndex=m?5:f?4:1;
 r.querySelector('.arr').style.opacity=(L=='B'&&f)?1:0;r.querySelector('.hint').textContent=(L=='C'&&m)?'Moving':'';
 const up=r.querySelector('.up');up.style.background=(L=='B'&&f&&mode=='up')?'#C2185B':'rgba(255,255,255,0.8)';up.style.color=(L=='B'&&f&&mode=='up')?'#fff':''})}
function hideHints(){for(const L of ['B','C']){const h=document.getElementById('s'+L).querySelector('.hintA');if(h)h.remove()}}hideHints();
function cap(L,t){document.getElementById('s'+L).querySelector('.cap').textContent=t}
// scripts: [delay, fn]
const NL='NFL'; // move NFL (k=2) to the top
const S={
A:[['↓',()=>place('A',[0,1,2,3,4],1)],['↓',()=>place('A',[0,1,2,3,4],2)],['Hold Select',()=>place('A',[0,1,2,3,4],-1,2)],['↑',()=>place('A',[0,2,1,3,4],-1,2)],['↑',()=>place('A',[2,0,1,3,4],-1,2)],['Select',()=>place('A',[2,0,1,3,4],2)],['',()=>place('A',[2,0,1,3,4],2)]],
B:[['↓',()=>place('B',[0,1,2,3,4],1)],['↓',()=>place('B',[0,1,2,3,4],2)],['→',()=>place('B',[0,1,2,3,4],2,-1,'up')],['Select ▲',()=>place('B',[0,2,1,3,4],2,-1,'up')],['Select ▲',()=>place('B',[2,0,1,3,4],2,-1,'up')],['←',()=>place('B',[2,0,1,3,4],2)],['',()=>place('B',[2,0,1,3,4],2)]],
C:[['↓',()=>place('C',[0,1,2,3,4],1)],['↓',()=>place('C',[0,1,2,3,4],2)],['Select',()=>place('C',[0,1,2,3,4],2,2)],['↑',()=>place('C',[0,1,2,3,4],1,2)],['↑',()=>place('C',[0,1,2,3,4],0,2)],['Select',()=>place('C',[2,0,1,3,4],2)],['',()=>place('C',[2,0,1,3,4],2)]]};
let i=0;function tick(){for(const L of L3){const st=S[L][i%S[L].length];cap(L,st[0]||'✓');st[1]()}i++; if(i%7==0)setTimeout(()=>{for(const L of L3)place(L,[0,1,2,3,4],0)},800)}
for(const L of L3)place(L,[0,1,2,3,4],0);setTimeout(()=>{tick();setInterval(tick,1100)},700);
'''
open('M4Reorder.html','w').write(board('Build 2 · M4 · Reordering sports in Apple TV Settings','Moving NFL from third to first in Settings › Sport › Your sport. The order drives Sport home (after live sports, Q1). The remote press is shown bottom right.',opts,TAGS,js))
