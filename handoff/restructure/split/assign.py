import sys,collections; sys.path.insert(0,'/tmp/split')
import names as N, cores as C, tgraph as T
CO=['Base','SportCore','RecordingsCore','PlayerCore','GuideCore','SearchCore','State']
FE=['Sport','Recordings','Player','Guide','Search','Settings']
FD={'Recordings':{'Player'},'Guide':{'Recordings','Player'},'Sport':{'Player'},'Search':{'Sport','Guide','Recordings','Player'},'Settings':{'Sport','Guide','Recordings','Player','Search'}}
def deps(x):
  if x in CO: return set(CO[:CO.index(x)])
  if x in FE: return set(CO)|FD.get(x,set())
  return set(CO)|set(FE)
APPT={'AppModel':'State','AppPresenter':'State'}
def start():
  t={}
  for n,v in T.nodes.items():
    x=N.target(v[0]); t[n]= 'App' if x in('App','Shared') and v[0] not in('AppModel','AppPresenter') else x
    if v[0]=='TopShelfSnapshot': t[n]='Base'
    if v[0] in('AppModel','AppPresenter'): t[n]='State'
  return t
def solve(cuts=set(),forced={}):
  t=start(); t.update(forced); why={}
  ch=True
  while ch:
    ch=False
    for n in T.nodes:
      X=t[n]
      for r in T.refs[n]:
        Y=t[r]
        if Y==X or Y in deps(X) or (n,r) in cuts or r in cuts or n in cuts: continue
        # target for r: X if X is lower than Y, else the common lower level
        if X in CO and (Y in FE or Y=='App' or (Y in CO and CO.index(Y)>CO.index(X))): to=X
        elif X in FE and (Y in FE or Y=='App'): to=CO[max([0]+[CO.index(t[q]) for q in T.refs[r] if t[q] in CO])]
        else: continue
        t[r]=to; why[r]=(n,X,Y); ch=True
  return t,why
if __name__=='__main__':
  s=start(); t,why=solve(set(sys.argv[1:]))
  a=collections.Counter(); b=collections.Counter()
  for n,v in T.nodes.items(): a[s[n]]+=v[1]; b[t[n]]+=v[1]
  for k in CO+FE+['App']: print('%-15s %6d -> %6d'%(k,a[k],b[k]))
  mv=sorted(((T.nodes[n][1],n,s[n],t[n],why[n][0]) for n in why if s[n]!=t[n]),reverse=True)
  print(len(mv),'types move')
  for m in mv[:60]: print(*m)
