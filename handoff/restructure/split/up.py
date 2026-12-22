import sys,collections; sys.path.insert(0,'/tmp/split')
import assign as A, tgraph as T
s=A.start()
out=collections.defaultdict(list)
def sz(r):
  # closure size above Base needed if r sinks to X
  seen={r};q=[r]
  while q:
    x=q.pop()
    for y in T.refs[x]:
      if s[y]!='Base' and y not in seen: seen.add(y);q.append(y)
  return sum(T.nodes[x][1] for x in seen),len(seen)
for n in T.nodes:
  X=s[n]
  for r in T.refs[n]:
    Y=s[r]
    if Y==X or Y in A.deps(X): continue
    out[(X,Y,r)].append(n)
rows=[]
for (X,Y,r),us in out.items(): rows.append((X,Y,r,*sz(r),us))
rows.sort(key=lambda x:((A.CO+A.FE+['App']).index(x[0]),x[3]))
for x in rows: print(x[0],'->',x[1],x[2],x[3],x[4],'by',','.join(x[5][:6]),'' if len(x[5])<7 else '+%d'%(len(x[5])-6))
