import sys,collections; sys.path.insert(0,'/tmp/split')
import assign as A, tgraph as T
# seams: (from, to) references that will go through a hook or be rewritten; the reference disappears from the graph
CUT={('PageWords','SportFrontText'),('RecordingSides','FixtureText'),('PigLogoContrast','SportCardTint'),('LinkGate','AppModel'),('ChannelArtwork','GuidePerf'),
('SportFollowSettingsModel','AppPresenter'),('RecordingDownloads','AppPresenter'),('SportFollowSettingsModel','RecordingRuleOwner'),
('SportHomeRules','RecordedRules'),('RecordedRules','SportHomeRules'),('SportCardRules','SportHoldMenu'),
('AppModel','LibraryView'),('AppPopUp','SportGamePress'),('AppModel','GuideFixtures'),('BrowseModel','GuideFixtures'),('BrowseModel','GuidePerf')}
# whole files that belong to the app target after all (they present the areas' pages)
FORCE={}
for n,v in T.nodes.items():
  if v[0] in('AppSearchHost',): FORCE[n]='App'
for n in ('AppPopUp','AppPopUpLayer','ext:View@AppPresenter'): FORCE[n]='App'
def run():
  T_=T.refs
  for a,b in CUT: T_[a].discard(b)
  s=A.start(); s.update(FORCE)
  return s,A.solve(forced=FORCE)
if __name__=='__main__':
  s,(t,why)=run()
  a=collections.Counter(); b=collections.Counter()
  for n,v in T.nodes.items(): a[s[n]]+=v[1]; b[t[n]]+=v[1]
  for k in A.CO+A.FE+['App']: print('%-15s %6d -> %6d'%(k,a[k],b[k]))
  def chain(n):
    c=[n]
    while c[-1] in why and len(c)<12 and why[c[-1]][0] not in c: c.append(why[c[-1]][0])
    return ' < '.join('%s'%x for x in c)
  mv=sorted(((T.nodes[n][1],n,s[n],t[n]) for n in why if s[n]!=t[n]),reverse=True)
  print(len(mv),'types,',sum(m[0] for m in mv),'lines move')
  for m in mv[:int(sys.argv[1]) if len(sys.argv)>1 else 40]: print(*m,'|',chain(m[1]))
