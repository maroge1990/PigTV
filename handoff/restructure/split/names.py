# which structs are built outside their own file's future target -> needs written inits; run from repo root
import sys,json,re; sys.path.insert(0,'/tmp/split')
import cores as C, tgraph as T
def tgt(f):
  c=C.cat[f]
  return 'Base' if c in('API','Core','UI') else c
STATE={'BrowseModel','AppModel','AppPresenter','AppSearchHost','AppFreshness','TopShelfExport','TopShelfCards','TuningCardContent'}
def target(f): return 'State' if f in STATE else tgt(f)
if __name__=='__main__':
  low={'Base','State'}|{x for x in map(target,C.cat) if x.endswith('Core')}
  need=set(); cross={}
  for n,v in T.nodes.items():
    for r in T.refs[n]:
      if target(T.nodes[r][0])!=target(v[0]): need.add(r); cross.setdefault(T.nodes[r][0],set()).add(r)
  for f,c in C.G.code.items():
    for m in re.finditer(r'(?m)^ +(?:\w+(?:\(\w+\))? )*struct (\w+)',c):
      if 'private' in m[0]: continue
      if any(target(g)!=target(f) and re.search(r'\b'+m[1]+r'\(',C.G.code[g]) for g in C.G.code): need.add(m[1])
  spec={}
  for f in C.files if hasattr(C,'files') else C.G.files:
    p='PigKit/Sources/PigShared/TopShelfSnapshot.swift' if f=='TopShelfSnapshot' else 'PigKit/Sources/PigKit/%s.swift'%f
    if f=='TopShelfSnapshot' or target(f) in low: spec[p]=None
    elif f in cross: spec[p]=sorted(cross[f])
  json.dump(spec,open('/tmp/split/spec.json','w')); json.dump(sorted(need),open('/tmp/split/inits.json','w'))
  print(len(spec),'files',sum(v is None for v in spec.values()),'whole',len(need),'types')
