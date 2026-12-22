import sys,re; sys.path.insert(0,'/tmp/split'); sys.argv=['x']
import layout as L
s,t,why=L.solve(); n=len(L.items)
for j,o in enumerate(L.items):
    names=[]
    if o['kind']=='extension' or not o['priv']:
        for m in re.finditer(r'(?m)^    ((?:@[\w.]+(?:\([^)]*\))? |\w+(?:\(\w+\))? )*)(?:func|var|let|struct|enum|class) (\w+)',o['s']):
            if o['priv'] or re.search(r'\bfileprivate\b(?!\()',m[1]) or (re.search(r'\bprivate\b(?!\()',m[1])): names.append(m[2])
    else: names=[o['name']]
    for w in names:
        us=[i for i in range(n) if L.items[i]['file']==o['file'] and i!=j and t[i]!=t[j] and re.search((r'\.%s\b' if o['kind']=='extension' or not o['priv'] else r'\b%s\b')%w,L.items[i]['s'])]
        if us: print(L.lab(j),w,t[j],'<-',[(L.lab(i),t[i]) for i in us])
