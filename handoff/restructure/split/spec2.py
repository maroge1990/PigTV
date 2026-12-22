"""after move.py: which pieces are exported whole (cores, PigState, PigBase) or by type, and which structs need a written init. spec2.py <moved root> <unmoved root>"""
import sys,os,re,json,glob,collections; root=sys.argv[1]; os.environ['SRC']=sys.argv[2]; sys.argv=['x']; sys.path.insert(0,'/tmp/split')
import layout as L, graph as G
s,t,why=L.solve(); LOW=set(L.CO); man={}
for tg in L.ALL:
    for p in glob.glob(root+'/PigKit/Sources/%s/*.swift'%tg): man[(os.path.basename(p)[:-6].split('+')[0],tg)]=os.path.relpath(p,root)
need=collections.defaultdict(set)
for i,o in enumerate(L.items):
    for j in L.refs[i]:
        if t[i]!=t[j]: need[(L.items[j]['file'],t[j])].add(L.items[j]['name'])
spec={'PigKit/Sources/PigShared/TopShelfSnapshot.swift':None}
for k,p in man.items():
    if k[1] in LOW: spec[p]=None
    elif k in need: spec[p]=sorted(need[k])
code=collections.defaultdict(str)
for i,o in enumerate(L.items): code[t[i]]+=o['s']+'\n'
inits=set()
for i,o in enumerate(L.items):
    for m in re.finditer(r'(?m)^ *((?:\w+(?:\(\w+\))? |@[\w.]+(?:\([^)]*\))? )*)(?:struct|class) (\w+)',o['s']):
        if 'private' in m[1]: continue
        if any(x!=t[i] and re.search(r'\b'+m[2]+r'(?:<[^()\n]*>)?(?:\(| \{)',c) for x,c in code.items()): inits.add(m[2])
calls=[(t[i],set(re.findall(r'(?:^|,)\s*(\w+):',m[1]))) for i,o in enumerate(L.items) for m in re.finditer(r'(?<![\w)\]])\.init\(((?:[^()]|\([^()]*\))*)\)?',o['s'])]
for i,o in enumerate(L.items):
    for m in re.finditer(r'(?m)^( *)((?:\w+(?:\(\w+\))? |@[\w.]+(?:\([^)]*\))? )*)struct (\w+)[^{\n]*\{',o['s']):
        if 'private' in m[2]: continue
        q=o['s'].find('\n'+m[1]+'}',m.end()); line=o['s'][m.end():o['s'].find('\n',m.end())]
        body=line if '}' in line else o['s'][m.end():q]
        fs=set(re.findall(r'\b(?:let|var) (\w+)',body))
        if any(x!=t[i] and ls and ls<=fs for x,ls in calls): inits.add(m[3])
# the Top Shelf file is not one of layout's items
ts=G.strip(open(root+'/PigKit/Sources/PigShared/TopShelfSnapshot.swift').read())
for m in re.finditer(r'struct (\w+)',ts):
    if any(re.search(r'\b'+m[1]+r'\(',c) for c in code.values()): inits.add(m[1])
json.dump(spec,open('/tmp/split/spec.json','w')); json.dump(sorted(inits),open('/tmp/split/inits.json','w'))
print(len(spec),'files',sum(v is None for v in spec.values()),'whole',len(inits),'inits')
