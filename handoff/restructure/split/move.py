"""step 2: every top-level item into PigKit/Sources/<target>/, one module still. move.py <checkout>"""
import sys,os,re,collections,json; root=sys.argv[1]; os.environ['SRC']=root; sys.argv=['x']; sys.path.insert(0,'/tmp/split')
import layout as L, pieces as P
s,t,why=L.solve(); src=root+'/PigKit/Sources/'
by=collections.defaultdict(dict); home={}
for i,o in enumerate(L.items): by[o['file']][o['k']]=t[i]; home.setdefault(o['file'],s[i])
def emit(its,tg,first,x):
    out=[]   # tree: list of text or ('if',[(dirtext,[...])...],endtext)
    st=[out]; frames=[]
    for k,o in enumerate(its):
        tx=o['text']
        if o['kind']=='dir':
            n=o['name']
            if n=='if': f=[[tx,[]]]; frames.append(f); st.append(f[-1][1])
            elif n=='endif': st.pop(); f=frames.pop(); st[-1].append(('if',f,tx))
            else: st.pop(); frames[-1].append([tx,[]]); st.append(frames[-1][-1][1])
        elif o['kind']=='import':
            if not first: tx=tx[re.search(rb'(?m)^\s*(@\w+(\([^)]*\))? )*import ',tx).start():].lstrip(b'\n')
            st[-1].append(tx)
        elif o['kind']=='trivia':
            if first: st[-1].append(tx)
        elif tg.get(k)==x: st[-1].append(tx)
    def fl(n):
        r=b''
        for e in n:
            if isinstance(e,bytes): r+=e
            else:
                b=[(d,fl(c)) for d,c in e[1]]
                if any(c.strip() for _,c in b): r+=b''.join(d+c for d,c in b)+e[2]
        return r
    return fl(out)
man={}
for f,tg in by.items():
    p=src+'PigKit/'+f+'.swift'; raw=open(p,'rb').read(); its=P.items(raw.replace(b'#Preview {',b'//Preview {'))
    c=collections.Counter()
    for k,x in tg.items(): c[x]+=its[k]['text'].count(b'\n')
    h=home[f] if home[f] in c else c.most_common(1)[0][0]
    man[f]={}
    for x in sorted(c,key=L.ALL.index):
        d=src+x; os.makedirs(d,exist_ok=True); nm=f+'.swift' if x==h else f+'+'+x+'.swift'
        b=emit(its,tg,x==h,x).replace(b'//Preview {',b'#Preview {')
        if len(c)==1: assert b==raw,f
        man[f][x]=nm; open(d+'/'+nm+'.new','wb').write(b)
    os.remove(p)
for d,_,fs in os.walk(src):
    for q in fs:
        if q.endswith('.new'): os.rename(d+'/'+q,d+'/'+q[:-4])
json.dump({f:v for f,v in man.items() if len(v)>1},open('/tmp/split/pieces.json','w'),indent=0)
P_=root+'/PigKit/Package.swift'; z=open(P_).read()
dirs=[x for x in ['PigShared']+L.ALL if os.path.isdir(src+x)]
z=z.replace('sources: ["PigKit", "PigShared"]','sources: ['+', '.join('"%s"'%x for x in dirs)+']'); open(P_,'w').write(z)
print(len(man),'files;',sum(len(v) for v in man.values()),'after')
