"""plain data structs exported from a main-actor target without `nonisolated`, and who reads them from nonisolated code elsewhere. iso.py <root>"""
import re,glob,sys,os
R=sys.argv[1]+'/PigKit/Sources/'
nonis=set(); dat={}
src={p:open(p).read() for p in glob.glob(R+'*/*.swift')}
for p,s in src.items():
    for m in re.finditer(r'(?m)^( *)((?:\w+(?:\(\w+\))? |@[\w.]+ )*)(struct|enum|class|actor|extension) (\w+)([^{\n]*)\{',s):
        if 'nonisolated' in m[2]: nonis.add(m[4])
        elif m[3]=='struct' and re.search('package|public',m[2]):
            q=s.find('\n'+m[1]+'}',m.end()); b=s[m.end():q] if '\n' in s[m.end():m.end()+1] else s[m.end():s.find('\n',m.end())]
            dat[m[4]]=(os.path.relpath(p,R),s[:m.start()].count('\n')+1,m[5].strip(),b)
print(len(nonis),len(dat))
for n,(p,l,c,b) in sorted(dat.items(),key=lambda x:x[1][0]):
    if re.search(r'\b(View|ViewModifier|ButtonStyle|Shape|PreferenceKey|Layout|\w*Style|EnvironmentKey|\w*Representable|ViewRepresentable|App|Scene)\b',c): continue
    kinds=sorted(set(re.findall(r'\b(func|init|var \w+: [^=\n]*\{|@\w+)',b)))
    print(p,l,n,'|',c,'|',len(b.split('\n')),[k[:40] for k in kinds][:5])
