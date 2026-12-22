import sys,re; sys.path.insert(0,'/tmp/split'); sys.argv=['x']
import layout as L
s,t,why=L.solve(); A=L.ALL.index
for w,js in L.mem.items():
    if L.declared[w]==len(js): continue
    for j in js:
        o=L.items[j]
        us=[i for i in range(len(L.items)) if A(t[i])<A(t[j]) and re.search(r'\.%s\b'%w,L.items[i]['s'])]
        us=[i for i in us if o['name'] in('View','Text','Color','String','Date','Double','Array') or re.search(r'\b%s\b'%o['name'],L.items[i]['s']) or o['name'][-9:].lower() in L.items[i]['s'].lower()]
        if us: print(w,'|',L.lab(j),t[j],'<-',[(L.lab(i),t[i]) for i in us][:6],len(us))
