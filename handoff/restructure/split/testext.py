"""`Type.member` in a test where the member's extension is in an area the test does not import. testext.py <root>"""
import re,glob,sys,os,collections
sys.path.insert(0,'/tmp/split'); import graph as G
R=sys.argv[1]; D=collections.defaultdict(set)
for p in glob.glob(R+'/PigKit/Sources/*/*.swift'):
    s=G.strip(open(p).read()); a=p.split('/')[-2]; cur=None
    for l in s.split('\n'):
        m=re.match(r'(?:\w+(?:\(\w+\))? |@\S+ )*(?:extension|struct|enum|class) (\w+)',l)
        if m: cur=m[1]
        for m in re.finditer(r'\b(?:func|var|let|case) (\w+)',l): D[(cur,m[1])].add(a)
for p in sorted(glob.glob(R+'/PigTVTests/*.swift')):
    s=open(p).read(); im=set(re.findall(r'(?m)^@testable import (\w+)',s)); s=G.strip(s)
    for k in set(re.findall(r'\b([A-Z]\w+)\.(\w+)\b',s)):
        if k in D and not D[k]&im: print(os.path.basename(p),k,D[k])
