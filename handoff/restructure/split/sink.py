import sys,collections; sys.path.insert(0,'/tmp/split')
import tgraph as T
LOW={'Shared','API','Core','UI'}; a=T.area
APP={'AppModel','AppPresenter'}
def clo(n):
  s={n};q=[n]
  while q:
    x=q.pop()
    for r in T.refs[x]:
      if a[r] not in LOW and r not in s: s.add(r); q.append(r)
  return s
need=collections.defaultdict(set)
for n in T.nodes:
  for r in T.refs[n]:
    if a[r] in LOW or a[r]==a[n] or a[n]=='App': continue
    need[r].add((a[n],n))
rows=[]
for r,u in need.items():
  c=clo(r); lines=sum(T.nodes[x][1] for x in c)
  rows.append((lines,len(c),a[r],r,T.nodes[r][0],sorted({x[0] for x in u}),len(u),sorted({a[x] for x in c}), 'APP' if any(a[x]=='App' for x in c) else ''))
rows.sort()
if __name__=='__main__':
  print(len(rows))
  for x in rows: print(*x[:4],x[4],'<-',','.join(x[5]),x[6],'spans',','.join(x[7]),x[8])
