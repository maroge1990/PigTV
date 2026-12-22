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
  spec={}
  for f in C.files if hasattr(C,'files') else C.G.files:
    if f=='TopShelfSnapshot': continue
    p='PigKit/Sources/PigKit/%s.swift'%f
    if target(f) in low: spec[p]=None
    elif f in cross: spec[p]=sorted(cross[f])
  json.dump(spec,open('/tmp/split/spec.json','w')); json.dump(sorted(need),open('/tmp/split/inits.json','w'))
  print(len(spec),'files',sum(v is None for v in spec.values()),'whole',len(need),'types')
