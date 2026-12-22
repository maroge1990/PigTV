import re,os,sys,collections,json,fnmatch
R='PigKit/Sources'
files={}
for d,_,fs in os.walk(R):
  for f in fs:
    if f.endswith('.swift'):
      files[f[:-6]]=open(os.path.join(d,f)).read()
def strip(s):
  s=re.sub(r'/\*.*?\*/','',s,flags=re.S); s=re.sub(r'"""(.*?)"""','""',s,flags=re.S)
  s=re.sub(r'//[^\n]*','',s)
  # keep interpolations
  return re.sub(r'"((?:\\.|[^"\\\n])*)"',lambda m:' '.join(re.findall(r'\\\((.*?)\)',m[1])),s)
code={f:strip(s) for f,s in files.items()}
def pats(s): return s.split()
AREA=[('Shared',[]),
('API','APIClient KeychainStore LinkGate'),
('Sport','Sport* Cricket* F1* NFL* League* SettingsSport* Fixture*'),
('Guide','Guide* OnNow* ProgrammeMenu* ProgrammeTags*'),
('Player','Player* Playback* PadPlayer* CustomPlayer* StreamInfo* ChannelWarmer* DisplayMode* LiveViewing*'),
('Recordings','Record* Recording* Scheduled* DetailScreens* DetailComponents*'),
('Settings','Settings* SignIn* Pairing*'),
('Search','Search* LibrarySearch*'),
('App','PigTVApp ContentView LibraryView AppModel AppPresenter UIFixture* Fixture*'),
('UI','Pig* Brand* PageBackdrop PageState* CardStyles TVActionStyle TabBarStyle TabPush WhileVisible NextFrame AssetSymbols Pad* PopUp*'),
('Core','*')]
def area(f):
  if f in shared: return 'Shared'
  for a,p in AREA:
    if p and any(fnmatch.fnmatch(f,x) for x in p.split()): return a
shared=[f[:-6] for f in os.listdir(R+'/PigShared')] if os.path.isdir(R+'/PigShared') else []
decl=collections.defaultdict(set); ext=collections.defaultdict(set)
for f,s in code.items():
  depth=0
  for m in re.finditer(r'^(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|package|internal|final|indirect|nonisolated|fileprivate|private)\s+)*(struct|class|enum|protocol|actor|typealias|func|let|var)\s+(\w+)',s,re.M):
    if re.search(r'\b(private|fileprivate)\b',m[0]): continue
    decl[m[2]].add(f)
json.dump({f:[area(f),files[f].count('\n')] for f in files},open('/tmp/split/area.json','w'))
A={f:area(f) for f in files}
edges=collections.defaultdict(lambda: collections.defaultdict(set))
for f,s in code.items():
  for w in set(re.findall(r'\b[A-Za-z_]\w*\b',s)):
    if w in decl and f not in decl[w] and (w[0].isupper()):
      for g in decl[w]: edges[f][g].add(w)
pickle=(files,A,edges)
if __name__=='__main__':
  n=collections.Counter(); l=collections.Counter()
  for f in files: n[A[f]]+=1; l[A[f]]+=files[f].count('\n')
  for a in n: print(a,n[a],l[a], ' '.join(sorted(f for f in files if A[f]==a)) if a in('Core','UI','App','API','Shared') else '')
  order=['Shared','API','Core','UI','Sport','Guide','Recordings','Player','Settings','Search','App']
  allow={'Shared':[], 'API':['Shared'],'Core':['Shared','API'],'UI':['Shared','API','Core']}
  for a in order[4:10]: allow[a]=['Shared','API','Core','UI']
  allow['App']=order
  bad=collections.defaultdict(lambda: collections.defaultdict(list))
  for f in edges:
    for g in edges[f]:
      a,b=A[f],A[g]
      if a!=b and b not in allow[a]: bad[(a,b)][f].append((g,len(edges[f][g]),sorted(edges[f][g])[:4]))
  for k in sorted(bad,key=lambda k:-len(bad[k])):
    tgt=collections.Counter(w for f in bad[k] for g,_,ws in bad[k][f] for w in ws)
    print(k,len(bad[k]),'files; top',tgt.most_common(8))
