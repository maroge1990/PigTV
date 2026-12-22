"""assign every top-level item to a target; no reference may point upward. layout.py [n]"""
import sys,re,os,glob,collections,json; sys.path.insert(0,'/tmp/split')
import pieces as P, graph as G, names as N
SRC=os.environ.get('SRC','/tmp/acc')+'/PigKit/Sources/PigKit'
CO=['PigBase','SportCore','RecordingsCore','PlayerCore','GuideCore','SearchCore','PigState']
FE=['PlayerUI','SportUI','RecordingsUI','GuideUI','SearchUI','SettingsUI']   # each may import the ones before it
ALL=CO+FE+['PigKit']
MAP={'Base':'PigBase','State':'PigState','App':'PigKit','Sport':'SportUI','Player':'PlayerUI','Recordings':'RecordingsUI','Guide':'GuideUI','Search':'SearchUI','Settings':'SettingsUI'}
FILE={'RecordingTouchChrome':'PlayerUI','AppPresenter':'PigState','AppModel':'PigState','AppSearchHost':'PigKit'}
ITEM={}   # (file,name) -> target, chosen by hand
CUTS=set() # (user, used) references that a seam removes
exec(open('/tmp/split/hand.py').read()) if os.path.exists('/tmp/split/hand.py') else None
items=[]
for p in sorted(glob.glob(SRC+'/*.swift')):
    f=os.path.basename(p)[:-6]
    for k,o in enumerate(P.items(open(p,'rb').read().replace(b'#Preview {',b'//Preview {'))):
        if o['kind'] in('dir','trivia','import'): continue
        s=G.strip(o['text'].decode()); 
        priv=bool(re.match(r'\s*(@[\w.]+(\([^)]*\))?\s+)*(\w+(\(\w+\))? )*?(private|fileprivate) ',s.lstrip()+' ')) and re.match(r'(@[\w.]+(\([^)]*\))?\s+)*((final|nonisolated|indirect) )*(private|fileprivate)\b',s.lstrip()) is not None
        items.append(dict(file=f,k=k,kind=o['kind'],name=o['name'].split('.')[0],full=o['name'],s=s,priv=priv,n=o['text'].count(b'\n'),cond=o['cond']))
byname=collections.defaultdict(list)
for i,o in enumerate(items):
    if o['kind']!='extension': byname[o['name']].append(i)
mem=collections.defaultdict(list)
for i,o in enumerate(items):
    if o['kind']=='extension':
        for m in re.finditer(r'(?m)^    (?:@[\w.]+(?:\([^)]*\))? )*((?:\w+(?:\(\w+\))? )*)(func|var|let)\s+(\w+)',o['s']):
            if 'private' not in m[1]: mem[m[3]].append(i)
declared=collections.Counter()
for o in items:
    for m in re.finditer(r'\b(?:func|var|let|case)\s+(\w+)',o['s']): declared[m[1]]+=1
refs=[set() for _ in items]
for i,o in enumerate(items):
    for w in set(re.findall(r'\b[A-Za-z_]\w*',o['s'])):
        for j in byname.get(w,()):
            if j==i or (items[j]['priv'] and items[j]['file']!=o['file']): continue
            if items[j]['kind'] in('func','var','let') and w[0].islower() and items[j]['file']!=o['file'] and items[j]['priv']: continue
            refs[i].add(j)
    for w in set(re.findall(r'\.(\w+)',o['s'])):
        js=mem.get(w,())
        # a member only extensions declare; of a name others declare too, only foreign-type helpers of the same file
        if js and declared[w]==len(js):
            for j in js:
                if j!=i: refs[i].add(j)
# members of a type's extensions used without a dot: by the type itself, its other extensions, and what conforms to it
for j,o in enumerate(items):
    if o['kind']!='extension' or o['name'] not in byname: continue
    ms=set(re.findall(r'(?m)^    (?:@[\w.]+(?:\([^)]*\))? )*(?:\w+(?:\(\w+\))? )*(?:func|var|let) (\w+)',o['s']))
    for i,q in enumerate(items):
        if i==j or j in refs[i]: continue
        if q['name']!=o['name'] and not re.search(r'\b%s\b'%o['name'],q['s'].split('{')[0]): continue
        if q['name']!=o['name'] and q['kind'] not in('class','struct','enum','actor','extension','protocol'): continue
        if any(re.search(r'(?<![.\w])%s\b'%w,q['s']) and not re.search(r'\b(?:func|var|let) %s\b'%w,q['s']) for w in ms): refs[i].add(j)
# an extension that reads its type's private members stays with the type
glue={}
for i,o in enumerate(items):
    if o['kind']!='extension': continue
    for j in byname.get(o['name'],()):
        if items[j]['file']!=o['file']: continue
        pv=set(re.findall(r'(?m)^    (?:@[\w.]+(?:\([^)]*\))? )*(?:private|fileprivate)(?:\(set\))? (?:\w+ )*?(?:func|var|let)\s+(\w+)',items[j]['s']))
        if any(re.search(r'\b%s\b'%w,o['s']) for w in pv): glue[i]=j
        pe=set(re.findall(r'(?m)^    (?:@[\w.]+(?:\([^)]*\))? )*(?:private|fileprivate) (?:\w+ )*?(?:func|var|let)\s+(\w+)',o['s']))
        if any(re.search(r'\b%s\b'%w,items[j]['s']) for w in pe): glue[i]=j
def allowed(X): return set(ALL[:ALL.index(X)+1])
def lab(i): o=items[i]; return ('ext:' if o['kind']=='extension' else '')+o['full']+'@'+o['file']
def solve():
    t=[]
    for o in items:
        ms=set(re.findall(r'\b(?:func|var|let)\s+(\w+)',o['s']))
        x=next((v for (f,n,m),v in ITEM_K.items() if f==o['file'] and n==o['name'] and m in ms),None) or ITEM.get((o['file'],o['name'])) or FILE.get(o['file'])
        if not x:
            x=N.target(o['file']); x=MAP.get(x,x)
        t.append(x)
    s=list(t); why={}
    fixed={i for i,o in enumerate(items) if (o['file'],o['name']) in ITEM}
    ch=True
    while ch:
        ch=False
        for i in range(len(items)):
            if i in glue and t[i]!=t[glue[i]]: t[i]=t[glue[i]]; ch=True
            for j in list(refs[i])+([k for k in byname.get(items[i]['name'],())] if items[i]['kind']=='extension' else []):
                if (items[i]['name'],items[j]['name']) in CUTS: continue
                if ALL.index(t[j])>ALL.index(t[i]):
                    t[j]=t[i]; why[j]=i; ch=True
    return s,t,why
if __name__=='__main__':
    s,t,why=solve()
    a=collections.Counter();b=collections.Counter()
    for i,o in enumerate(items): a[s[i]]+=o['n']; b[t[i]]+=o['n']
    for x in ALL: print('%-15s %6d -> %6d'%(x,a[x],b[x]))
    def chain(i):
        c=[i]
        while c[-1] in why and len(c)<10 and why[c[-1]] not in c: c.append(why[c[-1]])
        return ' < '.join(lab(x) for x in c)
    mv=sorted(((items[i]['n'],i) for i in why if s[i]!=t[i]),reverse=True)
    fs=collections.defaultdict(set)
    for i,o in enumerate(items): fs[o['file']].add(t[i])
    print(len(mv),'items move;',sum(len(v)>1 for v in fs.values()),'files split')
    for n,i in mv[:int(sys.argv[1]) if len(sys.argv)>1 else 40]: print(n,s[i],'->',t[i],'|',chain(i))
