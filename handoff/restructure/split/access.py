#!/usr/bin/env python3
"""access.py <root> <files-list> <init-names>: add `package` to every unmarked type-scope declaration of the listed files,
and a written memberwise initialiser to the named structs that rely on the implicit one. Offsets come from swiftc's own parse
(tvOS and iOS, DEBUG on and off), so both #if sides are covered."""
import json,re,subprocess,sys,os,concurrent.futures as cf
SW='/tmp/swimg/root/usr/bin/swiftc'
TYPES={'struct_decl','class_decl','enum_decl','protocol','actor_decl'}
MEM={'func_decl','subscript_decl','constructor_decl','typealias'}
TYPEHEAD=re.compile(rb'(^|[\s)])(struct|class|enum|actor|extension|protocol)\s+[\w`]')
def bodies(t):
    """blank every brace body that is not a type's or an extension's (the parser's expression dump is not always valid JSON)"""
    o=bytearray(t);n=len(t);i=0;stack=[];head=0
    def blank(a,b):
        for k in range(a,b):
            if o[k]!=10: o[k]=32
    while i<n:
        c=t[i:i+1]
        if t[i:i+2]==b'//':
            j=t.find(b'\n',i); j=n if j<0 else j; blank(i,j); i=j; continue
        if t[i:i+2]==b'/*':
            j=t.find(b'*/',i)+2; blank(i,j); i=j; continue
        if t[i:i+1]==b'#' and re.match(rb'#+"',t[i:i+6]):
            i=raw(t,i); continue
        if c==b'"': i=string(t,i); continue
        if c==b'{':
            if TYPEHEAD.search(bytes(o[head:i])): stack.append(i); head=i+1; i+=1; continue
            j=close(t,i)
            if re.match(rb'\{\s*(didSet|willSet|@)',t[i:i+400]): blank(i,j+1)
            else: blank(i+1,j)
            i=j+1; head=i if t[i:i+1]!=b')' else head; continue
        if c==b'(':
            j=paren(t,i); w=bytes(o[max(0,i-60):i])
            if not re.search(rb'(@[\w.]+\s*|\b(private|fileprivate|internal|package|public|nonisolated|unowned))$',w): blank(i+1,j)
            i=j+1; continue
        if c==b'}': head=i+1
        if c==b';': head=i+1
        if c==b'\n' and not re.search(rb'(struct|class|enum|actor|extension|protocol)\s+[\w`][^{]*$',bytes(o[head:i])) : head=i+1
        i+=1
    return bytes(o)
def raw(t,i):
    h=re.match(rb'#+',t[i:i+6])[0]; q=b'"' ; j=i+len(h)
    if t[j:j+3]==b'"""': q=b'"""'
    j+=len(q)
    while t[j:j+len(q)+len(h)]!=q+h:
        if j>=len(t): raise SystemExit('raw string')
        if t[j:j+2+len(h)]==b'\\'+h+b'(':
            j+=2+len(h); d=1
            while d:
                if t[j:j+1]==b'"': j=string(t,j); continue
                if re.match(rb'#+"',t[j:j+6]): j=raw(t,j); continue
                d+=(t[j:j+1]==b'(')-(t[j:j+1]==b')'); j+=1
            continue
        j+=1
    return j+len(q)+len(h)
def string(t,i):
    if t[i:i+3]==b'"""':
        j=i+3
        while t[j:j+3]!=b'"""':
            j+=2 if t[j:j+1]==b'\\' and t[j+1:j+2]!=b'(' else 1
        return j+3
    j=i+1
    while t[j:j+1]!=b'"':
        if t[j:j+2]==b'\\(':
            d=1;j+=2
            while d:
                x=t[j:j+1]
                if x==b'"': j=string(t,j); continue
                d+= (x==b'(')-(x==b')'); j+=1
            continue
        j+=2 if t[j:j+1]==b'\\' else 1
    return j+1
def paren(t,i): return close(t,i,b'(',b')')
def close(t,i,A=b'{',B=b'}'):
    d=0
    while True:
        c=t[i:i+1]
        if t[i:i+2]==b'//': i=t.find(b'\n',i); continue
        if t[i:i+2]==b'/*': i=t.find(b'*/',i)+2; continue
        if c==b'#' and re.match(rb'#+"',t[i:i+6]):
            i=raw(t,i); continue
        if c==b'"': i=string(t,i); continue
        if c==A: d+=1
        if c==B:
            d-=1
            if d==0: return i
        i+=1
def noinit(t):
    '''on a retry: blank the initial values of type-scope properties too'''
    o=bytearray(t)
    for m in re.finditer(rb'(?m)^[ \t]*(?:@[\w.]+(?:\([^)\n]*\))?\s+)*(?:[\w]+(?:\(\w+\))?\s+)*(?:let|var)\s[^=\n]*?(=)(?!=)',t):
        i=m.start(1); j=i; d=0
        while j<len(t):
            c=t[j:j+1]
            if c==b'"': j=string(t,j); continue
            if c in b'([{': d+=1
            if c in b')]}':
                d-=1
                if d<0: break
            if c==b'\n' and d<=0: break
            j+=1
        for k in range(i,j):
            if o[k]!=10: o[k]=32
    return bytes(o)
def parse(path,src,retry=False):
    # every #if branch made active: directives blanked, offsets kept (the parser leaves #if members out of its dump)
    t=re.sub(rb'(?m)^[ \t]*#(if|elseif|else|endif)\b[^\n]*',lambda m:b' '*len(m[0]),src)
    t=bodies(t)
    # a function type's attribute after `=` breaks the dump (what follows nests inside the alias): any type will do here
    t=re.sub(rb'(?m)^([ \t]*(?:\w+ )*typealias [^=\n]*= )([^\n]{3,})$',lambda m:m[1]+b'Int'+b' '*(len(m[2])-3),t)
    if retry: t=noinit(t)
    p='/tmp/split/w/%d.swift'%os.getpid(); os.makedirs('/tmp/split/w',exist_ok=True); open(p,'wb').write(t)
    r=subprocess.run([SW,'-frontend','-target','arm64-apple-tvos26.5','-dump-parse','-dump-ast-format','json',p],capture_output=True)
    errs=[l for l in r.stderr.decode().split('\n') if '.swift:' in l and ' error:' in l and 'associated value' not in l]
    # the parser's JSON sometimes leaves out one "}" before a "]"; put it back, and only that
    o=r.stdout.decode()
    for _ in range(400):
        try: return json.loads(o),errs
        except json.JSONDecodeError as e:
            p=e.pos
            if o[p:p+1]==']': o=o[:p]+'}'+o[p:]
            elif o[p:p+4]=='"":{': o=o[:p]+o[p+3:]
            elif o[p:p+1]==':' and o[p-2:p]=='""': o=o[:p-2]+o[p+1:]
            elif not retry: return parse(path,src,True)[0],[]
            else: raise SystemExit('%s %s %r'%(path,e,o[max(0,p-90):p+60]))
    raise SystemExit('%s: too many repairs'%path)
def acc(n):
    for x in n.get('attrs') or []:
        if x['_kind']=='access_control_attr': return x['access_level']
def nm(n):
    b=(n.get('name') or {}); b=b.get('base_name') or {}; return b.get('name') or b.get('special')
class F: pass
def collect(tree,ins,structs,src,only):
    def members(items,ctx,inext_private=False):
        varacc={}
        for m in items:
            if m['_kind']=='var_decl': varacc[m['range']['start']]=m
        for m in items:
            k=m['_kind']
            if k in TYPES:
                a=acc(m)
                keep = a not in('private','fileprivate')
                if keep and only is not None and ctx is None and nm(m) not in only: continue
                if keep and a is None: ins.add(m['range']['start'])
                if keep and k!='protocol': members(m.get('members') or [],m)
                if keep and k in('struct_decl','class_decl'): structs.append(m)
            elif k=='extension_decl':
                if acc(m) in('private','fileprivate'): continue
                if only is not None and m.get('extended_type','').split('.')[0].split('<')[0] not in only: continue
                members(m.get('members') or [],m)
            elif k=='pattern_binding_decl':
                vs=[v for s,v in varacc.items() if m['range']['start']<=s<=m['range']['end'] ]
                vs=[v for v in vs if v['range']['start']>=m['range']['start']][:1]
                if vs and acc(vs[0]) is None and (ctx is not None or only is None): ins.add(m['range']['start'])
            elif k in MEM:
                if m.get('implicit'): continue
                if acc(m) is None and (ctx is not None or only is None): ins.add(m['range']['start'])
    members(tree['items'],None)
def split_top(s,ch):
    out=[];st=[];cur='';i=0
    while i<len(s):
        c=s[i]
        if c=='"':
            b=s.encode(); k=string(s[i:].encode(),0); seg=s[i:].encode()[:k].decode(); cur+=seg; i+=len(seg); continue
        if c in '([{': st.append(c)
        elif c=='<' and re.search(r'\w$',cur) and '{' not in st: st.append(c)
        elif c in ')]}':
            while st and st[-1]=='<': st.pop()
            if st: st.pop()
        elif c=='>' and st and st[-1]=='<' and s[i-1]!='-': st.pop()
        elif c==ch and not st and not (ch=='=' and (s[i+1:i+2]=='=' or s[i-1:i] in '=!<>')):
            out.append(cur);cur='';i+=1;continue
        cur+=c;i+=1
    out.append(cur);return out
WR={'State','Binding','Bindable','ObservedObject','StateObject','GestureState','FocusState','Environment','EnvironmentObject','Namespace',
    'AccessibilityFocusState','ScaledMetric','AppStorage','FocusState.Binding','ViewBuilder','UIApplicationDelegateAdaptor'}
STATIC={'DetailMetrics.logo':'CGSize'}   # a constant's own type is not its owner's; only these are used without a written type
NONISO={'PlaybackEvent'}  # built from nonisolated code today, which the implicit initialiser allows
def infer(d):
    d=d.strip()
    if re.fullmatch(r'-?\d+',d): return 'Int'
    if re.fullmatch(r'-?\d+\.\d+',d): return 'Double'
    if d in('true','false'): return 'Bool'
    if d=='UUID().uuidString': return 'String'
    if re.fullmatch(r'"[^"]*"',d): return 'String'
    m=re.fullmatch(r'([A-Z][\w.]*(?:<.*>)?)\(.*\)',d,re.S)
    if m: return m[1]
    m=re.fullmatch(r'([A-Z]\w*)\.(\w+)',d)
    if m: return STATIC.get(m[1]+'.'+m[2])
def active(src,pos,tv):
    st=[]
    for x in re.finditer(rb'(?m)^[ \t]*#(if|elseif|else|endif)\b([^\n]*)',src[:pos]):
        k=x[1];c=x[2].decode().split('//')[0]
        def ev(c):
            c=re.sub(r'os\((\w+)\)',lambda q:str({'tvOS':tv,'iOS':not tv}.get(q[1],False)),c); c=re.sub(r'canImport\(\w+\)|targetEnvironment\(\w+\)','True',c)
            return bool(eval(c.replace('DEBUG','True').replace('&&',' and ').replace('||',' or ').replace('!',' not ')))
        if k==b'if': v=ev(c); st.append([v,v])
        elif k==b'elseif': v=ev(c) and not st[-1][1]; st[-1]=[v,v or st[-1][1]]
        elif k==b'else': st[-1]=[not st[-1][1],True]
        else: st.pop()
    return all(a for a,_ in st)
def memberwise(m,src,path,warn,tv):
    if any(x['_kind']=='constructor_decl' and not x.get('implicit') for x in m.get('members') or []): return None
    if m['_kind']=='class_decl': return [],[]   # a class's implicit init takes nothing
    ps=[];body=[]
    vars_={v['range']['start']:v for v in m['members'] if v['_kind']=='var_decl'}
    for b in m['members']:
        if b['_kind']!='pattern_binding_decl' or not active(src,b['range']['start'],tv): continue
        s,e=b['range']['start'],b['range']['end']
        vs=[v for p,v in vars_.items() if s<=p<=e]
        if not vs: continue
        v0=vs[0]
        if v0.get('static') or any(x.get('_kind')=='lazy_attr' for x in v0.get('attrs') or []): continue
        al=[x['range'] for x in v0.get('attrs') or [] if x['_kind']=='custom_attr' and x.get('range')]
        # full text of the declaration (the parser's end is the last token's start)
        end=e
        while end<len(src) and src[end:end+1] not in b'\n': end+=1
        end=min(end,m['range']['end']) if e<m['range']['end'] else end
        if b'{' in src[s:end] : 
            q=src.find(b'{',s,end); 
            if q>=0 and src.count(b'{',s,end)>src.count(b'}',s,end): end=min(max(end,close(src,q)+1),m['range']['end'])
        txt=src[s:end].decode()
        if ';' in txt and '"' not in txt.split(';')[0] and '{' not in txt.split(';')[0]: txt=txt.split(';')[0]
        # drop a trailing comment
        txt=re.sub(r'\s*//[^\n]*$','',txt)
        attrs=[src[r['start']:].decode()[:80] for r in al]
        wr=[re.match(r'@?([\w.]+)',a)[1] for a in attrs]
        pr=acc(v0) in('private','fileprivate')
        let=bool(v0.get('let'))
        t=re.sub(r'^(?:\w+(?:\(\w+\))?\s+)*?(let|var)\s+','',txt,count=1)
        for part in split_top(t,','):
            q=split_top(part,'=')
            head=q[0]; dflt='='.join(q[1:]).strip() if len(q)>1 else None
            h=split_top(head,':'); name=h[0].strip(); ty=':'.join(h[1:]).strip() if len(h)>1 else None
            # computed / observed
            obs=False
            if ty is not None and dflt is None:
                i=ty.find('{')
                if i>=0:
                    rest=ty[i:]
                    acs=[a for v in vs if nm(v)==name for a in (v.get('accessors') or [])]
                    if re.search(r'^\{\s*(didSet|willSet)',rest) or any(a.get('didSet') or a.get('willSet') for a in acs): obs=True; ty=ty[:i].strip()
                    else: continue
            if dflt is not None:
                i=re.search(r'\s*\{\s*(didSet|willSet)',dflt)
                if i: dflt=dflt[:i.start()].strip()
            if ty is None and '{' in name: continue
            w=[x for x in wr if x!='ViewBuilder']
            if w and w[0] in('Environment','EnvironmentObject','Namespace','FocusState','AccessibilityFocusState','GestureState','AppStorage','UIApplicationDelegateAdaptor'): continue
            if let and dflt is not None: continue
            if pr:
                if dflt is None and not (ty or '').endswith('?') and not w: warn.append('%s %s.%s private without default'%(path,nm(m),name)); return None
                continue
            if ty is None: ty=infer(dflt or '')
            if ty is None: warn.append('%s %s.%s: no type for %r'%(path,nm(m),name,dflt)); return None
            n=name.strip('`')
            pre='@ViewBuilder ' if 'ViewBuilder' in wr else ''
            if w[:1]==['Binding']: ps.append('%s: Binding<%s>'%(name,ty)); body.append('_%s = %s'%(n,name)); continue
            if w[:1]==['FocusState.Binding']: ps.append('%s: FocusState<%s>.Binding'%(name,ty)); body.append('_%s = %s'%(n,name)); continue
            if w[:1]==['Bindable']: ps.append('%s: %s'%(name,ty)); body.append('_%s = Bindable(wrappedValue: %s)'%(n,name)); continue
            if w[:1]==['ObservedObject']: ps.append('%s: %s'%(name,ty)); body.append('_%s = ObservedObject(wrappedValue: %s)'%(n,name)); continue
            if w[:1]==['State']: 
                ps.append('%s: %s%s'%(name,ty,' = '+dflt if dflt else ' = nil' if ty.endswith('?') else '')); body.append('_%s = State(initialValue: %s)'%(n,name)); continue
            if w: warn.append('%s %s.%s wrapper %s'%(path,nm(m),name,w)); return None
            fn=bool(re.search(r'->',re.sub(r'<[^<>]*>','',ty))) and not ty.endswith('?')
            if ty.startswith('(') and ty.endswith(')?'): fn=False
            built= pre and not fn
            pt=('() -> '+ty) if built else ('@escaping ' if fn else '')+ty
            ps.append('%s%s: %s%s'%(pre,name,pt,' = '+dflt if dflt else ' = nil' if (ty.endswith('?') and not let) else ''))
            body.append('self.%s = %s'%(n,name+('()' if built else '')))
    return ps,body
def job(a):
    path,only,inits=a
    src=open(path,'rb').read(); ins=set(); warn=[]; add={}; NI={}
    structs=[]; tree,errs=parse(path,src); warn+=[path+' '+e for e in errs]
    collect(tree,ins,structs,src,only)
    for m in structs:
        if nm(m) not in inits: continue
        r=[memberwise(m,src,path,warn,tv) if active(src,m['range']['start'],tv) else None for tv in(True,False)]
        if any(r): add[m['range']['end']]=r; NI[m['range']['end']]=nm(m) in NONISO
    out=src; edits=[(p,b'package ') for p in ins]
    def text(r,i,ni=False):
        t=text0(r,i)
        return t.replace('package init','nonisolated package init',1) if ni else t
    def text0(r,i):
        ps,body=r
        if not body: return i+'package init() {}\n'
        one='%spackage init(%s) {'%(i,', '.join(ps))
        if len(one)>120: one='%spackage init(\n%s\n%s) {'%(i,',\n'.join(i+'    '+p for p in ps),i)
        return one+''.join('\n'+i+'    '+b for b in body)+'\n'+i+'}\n'
    for e,(a_,b_) in add.items():
        ls=src.rfind(b'\n',0,e)+1; own=not src[ls:e].strip(); i=(src[ls:e].decode() if own else re.match(rb'\s*',src[ls:])[0].decode().replace('\n',''))+'    '
        if a_ and b_ and a_!=b_: t=i+'#if os(tvOS)\n'+text(a_,i)+i+'#else\n'+text(b_,i)+i+'#endif\n'
        else: t=text(a_ or b_,i,NI[e])
        edits.append((ls if own else e,('\n'+t).encode()))
    # compiled into the Top Shelf extension too, an Xcode target, which has no `package`
    if 'PigShared' in path: edits=[(p,b.replace(b'package ',b'public ')) for p,b in edits]
    for p,b in sorted(edits,reverse=True): out=out[:p]+b+out[p:]
    open(path,'wb').write(out)
    return len(ins),len(add),sorted(set(warn))
def safe(a):
    try: return job(a)
    except SystemExit as e: return 0,0,['BAD '+str(e)]
if __name__=='__main__':
    root=sys.argv[1]; spec=json.load(open(sys.argv[2])) # {file: null | [types]}
    inits=set(json.load(open(sys.argv[3])))
    jobs=[(os.path.join(root,f),None if o is None else set(o),inits) for f,o in spec.items()]
    with cf.ProcessPoolExecutor(4) as ex: rs=list(ex.map(safe,jobs))
    print('package',sum(r[0] for r in rs),'inits',sum(r[1] for r in rs))
    for r in rs:
        for w in r[2]: print('WARN',w)
