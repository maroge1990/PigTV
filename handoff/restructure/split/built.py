"""types built or used in another area without an exported init / declaration. built.py <root>"""
import re,glob,sys,collections; sys.path.insert(0,'/tmp/split'); import graph as G
R=sys.argv[1]; code={p:G.strip(open(p).read()) for p in glob.glob(R+'/PigKit/Sources/*/*.swift')}; ar=lambda p:p.split('/')[-2]
allc=collections.defaultdict(str)
for p,c in code.items(): allc[ar(p)]+=c
T={}
for p,c in code.items():
    for m in re.finditer(r'(?m)^( *)((?:@[\w.]+(?:\([^)\n]*\))? |\w+(?:\(\w+\))? )*)(struct|class|enum|protocol|actor|typealias) (\w+)([^\n]*)',c):
        q=c.find('\n'+m[1]+'}',m.end()) ; b=m[0] if m[5].rstrip().endswith('}') else c[m.start():q]
        T.setdefault(m[4],[]).append((p,m[1],m[2],m[3],b))
n=0
for w,ds in T.items():
    if len(ds)>1: continue
    p,ind,mod,k,b=ds[0]
    if 'private' in mod: continue
    us=[a for a,c in allc.items() if a!=ar(p) and re.search(r'(?<!\.)\b%s\b'%w if not ind else r'\b%s\b'%w,c)]
    if not us: continue
    ex='package' in mod or 'public' in mod
    if not ex and not ind: print('HIDDEN',w,p.split('Sources/')[1],us[:4]); n+=1
    if ex and k in('struct','class') :
        bu=[a for a in us if re.search(r'\b%s(<[\w., ]+>)?(?:\(| \{)'%w,allc[a])]
        if bu and not re.search(r'\b(package|public) (?:\w+ )*init',b): print('NOINIT',w,p.split('Sources/')[1],bu); n+=1
print(n)
