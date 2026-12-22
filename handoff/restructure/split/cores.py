import sys; sys.path.insert(0,'/tmp/split')
import areas2, tgraph as T, graph as G, re, collections
def ui(f): return bool(re.search(r'^\s*(@\w+ )?import (SwiftUI|UIKit|AVKit)',G.files[f],re.M))
F=['Sport','Guide','Recordings','Player','Settings','Search']
fa=collections.defaultdict(set)
for n,v in T.nodes.items(): fa[v[0]].add(T.area[n])
area={f:next(iter(fa[f])) if fa[f] else G.A[f] for f in G.files}
cat={f:(a+('' if ui(f) else 'Core') if a in F else a) for f,a in area.items()}
if __name__=='__main__':
  c=collections.Counter(cat.values()); print(c)
  for k in sorted(c): 
    if k.endswith('Core') and k!='Core': print(k,sorted(f for f in cat if cat[f]==k))
  print('UI-importing in Core',[f for f in cat if cat[f]=='Core' and ui(f)])
  print('non-UI in UI',[f for f in cat if cat[f]=='UI' and not ui(f)])
  # edges from cores/Core/UI upward
  e=collections.defaultdict(collections.Counter)
  for n in T.nodes:
    a=cat[T.nodes[n][0]]
    for r in T.refs[n]:
      b=cat[T.nodes[r][0]]
      if a!=b: e[(a,b)][n+'->'+r]+=1
  for (a,b),v in sorted(e.items()):
    low=a in('API','Core','UI','Shared') or a.endswith('Core')
    if low and b not in('API','Shared'): print(a,'=>',b,len(v),list(v)[:14])
