"""every written initialiser against the memberwise one it stands for: same parameters, order, defaults, each assigned to its own property. Per platform.
init_check.py <before repo> <before ref> <after repo> <after ref> (after = the access step)"""
import sys,re,collections
sys.argv_=sys.argv; src=open('/tmp/split/order_check.py').read().split('A=tree(')[0]; exec(src)
A=tree(*sys.argv[1:3]); B=tree(*sys.argv[3:5]); bad=n=0; sk=collections.Counter()
def strip(l): return re.sub(r'\s*//.*$','',l) if '"' not in l else l
def split(s):
    out=[];d=0;c='';q=False;i=0
    while i<len(s):
        ch=s[i]
        if ch=='"' and s[i-1]!='\\': q=not q
        if not q:
            if ch in '([{': d+=1
            if ch in ')]}': d-=1
            if ch=='<' : d+=1
            if ch=='>' and s[i-1]!='-': d-=1
        if ch==',' and d==0 and not q: out.append(c.strip()); c=''
        else: c+=ch
        i+=1
    if c.strip(): out.append(c.strip())
    return out
norm=lambda t:re.sub(r'\s+','',re.sub(r'\b(package|public|@MainActor|any|PigBase\.)\s*','',t)).replace('?=nil','?')
for osn in('tvOS','iOS'):
    old=collections.Counter(l for f in A for p in A[f] for l,_ in resolve(A[f][p],osn,True))
    for f in B:
        for p in B[f]:
            L=[l for l,_ in resolve(B[f][p],osn,True)]
            for i,l in enumerate(L):
                m=re.match(r'( +)(?:nonisolated )?(?:package|public) init\(',l)
                if not m: continue
                j=i; txt=l
                while txt.count('(')!=txt.count(')') or '{' not in txt: j+=1; txt+='\n'+L[j]
                if old[re.sub(r'\b(package|public) ','',l)]: continue
                ind=m[1]; k=j
                e=next(x for x in range(j,len(L)) if L[x].startswith(ind+'}') or (x==j and L[x].rstrip().endswith('}')))
                body=[x.strip() for x in L[j+1:e]]
                own=ind[:-4]; s=next(x for x in range(i,-1,-1) if re.match(own+r'(?:[@\w()]+ )*(struct|class|actor|enum|extension) ',L[x]))
                if ' class ' in ' '+L[s]: sk['class']+=1; continue
                props=[];x=s+1;d=0
                while x<i:
                    t=L[x]; pm=re.match(ind+r'((?:@\w+(?:\([^)]*\))? |\w+(?:\(\w+\))? )*)(let|var) (\w+)(.*)$',t)
                    c0=re.sub(r'"(?:[^"\\]|\\.)*"','',strip(t))
                    if d==0 and pm:
                        r=pm[4]; y=x
                        while (r.count('(')>r.count(')') or r.count('[')>r.count(']')) : y+=1; r+=' '+L[y].strip()
                        r=re.sub(r'\s*//.*$','',r) if '"' not in r else re.sub(r'\s+//[^"]*$','',r)
                        for w in re.findall(r'(\w+)(: [^=]*(?:= .*)?)$',pm[3]+r) or [(pm[3],r)]: pass
                        comp=re.search(r'\{\s*$|\{.*\}$',r) and not re.search(r'=\s*\{|=.*\{',r) and 'didSet' not in L[x+1]
                        props.append((pm[1],pm[2],pm[3],r,bool(comp)))
                    d+=c0.count('{')-c0.count('}')+c0.count('(')-c0.count(')')
                    x+=1
                exp=[]
                for at,k_,nm,r,comp in props:
                    if comp or 'static' in at or re.search(r'@(State|Environment|FocusState|AppStorage|ScaledMetric|Namespace|GestureState|FocusedValue|StateObject)\b',at): continue
                    if k_=='let' and re.search(r'(^|[^=<>!])=[^=]',r): continue
                    exp.append((nm,r,at))
                ps=split(txt[txt.index('(')+1:txt.rindex(')',0,txt.rindex('{'))]); n+=1
                pn=[re.sub(r'^(@\w+(\([^)]*\))? )*','',q).split(':')[0].strip() for q in ps]
                err=[]
                if pn!=[q[0] for q in exp]: err.append(('names',pn,[q[0] for q in exp]))
                else:
                    for q,(nm,r,at) in zip(ps,exp):
                        a_=norm(re.sub(r'^(@\w+(\([^)]*\))? )*','',q)); b_=norm(nm+r)
                        a_=a_.replace('@escaping','').replace('@ViewBuilder',''); b_=b_.replace('@ViewBuilder','')
                        if '@Binding' in at: a_=re.sub(r':Binding<(.*)>$',r':\1',a_)
                        if ':' not in b_.split('=')[0]: # the type is inferred from the default
                            w=re.match(r'(\w+):(\w+)=(.*)$',a_)
                            if w and w[2]==('Bool' if w[3] in('true','false') else 'Date' if w[3]=='Date()' else 'String' if w[3][0]=='"' else 'Int' if w[3].isdigit() else 'Double'): a_=w[1]+'='+w[3]
                        if '@ViewBuilder' in at and re.sub(r':\(\)->',':',a_)==b_: a_=b_
                        if a_!=b_: err.append((q,nm+r))
                body=[re.sub(r'^(_\w+) = (?:ObservedObject|Bindable)\(wrappedValue: (\w+)\)$',r'\1 = \2',b) for b in body]
                asg=[re.match(r'(?:self\.)?(_?\w+) = (\w+)(?:\(\))?$',b) for b in body]
                if any(b and not a for a,b in zip(asg,body)): err.append(('body',[b for a,b in zip(asg,body) if not a][:3]))
                got=[a and a[1].lstrip('_') for a in asg if a]
                if got!=pn or any(a and a[1].lstrip('_')!=a[2] for a in asg): err.append(('assign',got,pn))
                if err: bad+=1; print(osn,p.split('/')[-1],L[s].strip()[:70],err[:2])
print(n,'written initialisers checked (both platforms);',bad,'to look at;',dict(sk))
