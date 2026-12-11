import sys, json, html as H
sys.path.insert(0,'/tmp/mo'); from lib import BG,FG,SUB,CARD,RED,banner,mixed,chips,tag
S=0.42
def tabs(active):
    names=['Sport','TV Guide','Recordings','Search','Settings']
    sp=''.join(f'<span class="tab" data-t="{n}">{n}</span>' for n in names)
    return f'<div style="position:absolute;left:80px;top:36px;width:72px;height:72px;border-radius:18px;background:#EF7AAE;z-index:5"></div><div class="tabbar" style="position:absolute;left:520px;top:36px;width:880px;height:76px;border-radius:38px;background:rgba(255,255,255,0.55);display:flex;align-items:center;justify-content:space-around;font-size:30px;font-weight:700;z-index:5">{sp}</div>'
CSS=f'''body{{margin:0;background:#0E0B12;color:#F5F1F4;font-family:Inter,system-ui,sans-serif}}
.scr{{position:relative;width:1920px;height:1080px;overflow:hidden;background:{BG};color:{FG};transform:scale({S});transform-origin:0 0}}
.wrap{{width:{int(1920*S)}px;height:{int(1080*S)}px;border-radius:14px;overflow:hidden}}
.tab{{white-space:nowrap;padding:12px 30px;border-radius:30px;transition:background .3s,color .3s}} .tab.on{{background:rgba(194,24,91,0.15);color:#C2185B}}
.cap{{position:absolute;right:30px;bottom:24px;background:rgba(14,11,18,0.82);color:#fff;font-size:34px;font-weight:800;padding:12px 26px;border-radius:16px;z-index:9}}
'''
def board(title, sub, opts, tags, script, extra_css=''):
    cols=''
    for L,o in opts.items():
        t=(tag('Closest to approved brand','#60A5FA') if tags.get('brand')==L else '')+(tag('Designer (Fable) recommends','#FBBF24') if tags.get('fable')==L else '')+(tag('Claude recommends','#34D399') if tags.get('claude')==L else '')
        why=''.join(f'<li>{H.escape(w)}</li>' for w in o['why'])
        cols+=f'<div style="width:{int(1920*S)}px"><div style="font-size:30px;font-weight:800;margin-bottom:6px">{L} · {H.escape(o["name"])}</div><div style="height:40px;transform:scale(.8);transform-origin:0 0">{t}</div><div class="wrap"><div class="scr" id="s{L}">{o["scr"]}</div></div><ul style="font-size:21px;line-height:1.35;color:#DDD5E2;padding-left:24px;margin:14px 0 0">{why}</ul></div>'
    return f'<!doctype html><html><head><meta charset="utf-8"><style>{CSS}{extra_css}</style></head><body><div id="board" style="padding:30px 36px;width:max-content"><div style="font-size:42px;font-weight:800">{title}</div><div style="font-size:24px;color:#C9C1CF;margin:8px 0 22px;max-width:2500px">{sub}</div><div style="display:flex;gap:44px">{cols}</div></div><script>{script}</script></body></html>'
