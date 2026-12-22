# add to spec the types that exported signatures name (run after access.py on the tree; prints how many were added)
import json,re,sys; sys.path.insert(0,'/tmp/split')
import tgraph as T
root=sys.argv[1]; sp=json.load(open('/tmp/split/spec.json')); 
exp=set()
import glob,os
code={f:T.G.strip(open(f).read()) for f in glob.glob(root+'/PigKit/Sources/Pig*/*.swift')}
decl={}  # type -> (file, exported)
for f,c in code.items():
  for m in re.finditer(r'(?m)^( *)((?:@[\w.]+(?:\([^)]*\))? +|\w+(?:\(\w+\))? +)*?)(struct|class|enum|protocol|actor|typealias) +(\w+)',c):
    if m[1]=='' and 'private' not in m[2]: decl[m[4]]=(f,'package' in m[2] or 'public' in m[2])
need=set()
for f,c in code.items():
  for m in re.finditer(r'\bpackage\b[^\n]*',c):
    l=m[0]
    p=m.end()
    while l.count('(')>l.count(')') and p<len(c):
      q=c.find('\n',p+1); q=len(c) if q<0 else q; l+=c[p:q]; p=q
    for w in re.findall(r'\b[A-Z]\w*',l):
      if w in decl and not decl[w][1]: need.add(w)
for w in need:
  p=os.path.relpath(decl[w][0],root); o=sp.get(p,[])
  if o is not None: sp[p]=sorted(set(o)|{w})
json.dump(sp,open('/tmp/split/spec.json','w')); print('added',len(need),sorted(need)[:40])
