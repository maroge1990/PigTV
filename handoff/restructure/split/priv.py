"""private top-level items whose users land in another piece"""
import sys,re; sys.path.insert(0,'/tmp/split'); sys.argv=['x']
import layout as L
s,t,why=L.solve()
for j,o in enumerate(L.items):
    if not o['priv']: continue
    us=[i for i in range(len(L.items)) if L.items[i]['file']==o['file'] and i!=j and t[i]!=t[j] and re.search(r'\b%s\b'%o['name'],L.items[i]['s'])]
    if us: print(L.lab(j),o['kind'],t[j],'<-',[(L.lab(i),t[i]) for i in us])
