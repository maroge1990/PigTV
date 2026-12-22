import sys,re,collections; sys.path.insert(0,'/tmp/split')
import graph as G
A=dict(G.A)
# top-level blocks by brace depth 0
nodes={}  # name->(file, lines, text)
exts=[]
for f,s in G.code.items():
  # split into top-level blocks
  depth=0;start=0;cur=[]
  lines=s.split('\n'); buf=[]
  for ln in lines:
    buf.append(ln); depth+=ln.count('{')-ln.count('}')
    if depth==0 and (ln.startswith('}') or ('{' in ln and '}' in ln) or re.match(r'(\w+ )*(typealias|let|var) ',ln)):
      t='\n'.join(buf); buf=[]
      m=re.search(r'^(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|package|internal|final|indirect|nonisolated|fileprivate|private)\s+)*(struct|class|enum|protocol|actor|typealias|func|let|var|extension)\s+(\w+)',t,re.M)
      if m:
        if m[1]=='extension': exts.append((m[2],f,t))
        else: nodes.setdefault(m[2],[f,0,'']); nodes[m[2]][1]+=t.count('\n'); nodes[m[2]][2]+=t
# extensions: of our type => belongs to type if same area; else own node
for name,f,t in exts:
  if name in nodes and A[nodes[name][0]]==A[f]: nodes[name][1]+=t.count('\n'); nodes[name][2]+=t
  else:
    k='ext:%s@%s'%(name,f); nodes.setdefault(k,[f,0,'']); nodes[k][1]+=t.count('\n'); nodes[k][2]+=t
names=set(n for n in nodes if not n.startswith('ext:') and (n[0].isupper()))
refs={n:(set(re.findall(r'\b[A-Z]\w*\b',v[2]))&names)-{n} for n,v in nodes.items()}
area={n:A[v[0]] for n,v in nodes.items()}
F=['Sport','Guide','Recordings','Player','Settings','Search']
def run(over,cut=()):
  ar=dict(area); ar.update(over)
  # base = API/Core/UI/Shared as one lower layer
  low={n for n in nodes if ar[n] in('Shared','API','Core','UI')}
  why={}
  q=list(low)
  users=collections.defaultdict(set)
  for n in nodes:
    for r in refs[n]:
      if (n,r) in cut or r in cut: continue
      if ar[n] in F and ar[r] in F and ar[n]!=ar[r] and r not in low: low.add(r); q.append(r); why[r]=n
      if ar[r]=='App' and ar[n]!='App' and r not in low: low.add(r); q.append(r); why[r]=n
  while q:
    n=q.pop()
    for r in refs[n]:
      if r not in low and r not in cut: low.add(r); q.append(r); why[r]=n
  return ar,low,why
if __name__=='__main__':
  cut=set(sys.argv[1:])
  ar,low,why=run({},cut)
  tot=collections.Counter(); sunk=collections.Counter()
  for n,v in nodes.items():
    tot[ar[n]]+=v[1]
    if n in low: sunk[ar[n]]+=v[1]
  for a in tot: print(a,tot[a],'sunk',sunk[a])
  big=sorted(((nodes[n][1],n,ar[n],why.get(n)) for n in low if ar[n] in F+['App']),reverse=True)[:45]
  for b in big: print(b)
