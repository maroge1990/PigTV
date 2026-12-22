"""members a test uses that no area it imports declares, though another does. testmem.py <root>"""
import re,glob,sys,os,collections
R=sys.argv[1]; D=collections.defaultdict(set)
strip=lambda s: re.sub(r'"(?:[^"\\\n]|\\.)*"','""',re.sub(r'//[^\n]*','',s))
AR=[os.path.basename(d) for d in glob.glob(R+'/PigKit/Sources/*')]
for a in AR:
    for p in glob.glob(R+'/PigKit/Sources/%s/*.swift'%a):
        s=strip(open(p).read())
        for m in re.finditer(r'\b(?:func|var|let) (\w+)',s): D[m[1]].add(a)
        for m in re.finditer(r'(?m)^\s*(?:package |public |indirect )*case ([a-z]\w*[^\n:]*)$',s):
            for x in re.finditer(r'(?:^|, )(\w+)',re.sub(r'\([^()]*\)','',m[1])): D[x[1]].add(a)
for p in sorted(glob.glob(R+'/PigTVTests/*.swift')):
    s=open(p).read(); im=set(re.findall(r'(?m)^@testable import (\w+)',s)); s=strip(s)
    own=set(re.findall(r'\b(?:func|var|let|case) (\w+)',s)); out=collections.defaultdict(set)
    for w in set(re.findall(r'\.(\w+)\b',s)):
        if w in D and not D[w]&im and w not in own: out[tuple(sorted(D[w]))].add(w)
    for k,v in out.items(): print(os.path.basename(p),sorted(im),'needs',k,sorted(v)[:8])
