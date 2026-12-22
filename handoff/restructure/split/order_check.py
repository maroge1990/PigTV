"""independent of move.py: with every #if resolved per platform, each top-level declaration (doc comment, attributes, body) of a file before the move is
in exactly one part after it, whole, under the same conditions, and each part keeps the file's order. order_check.py <before repo> <before ref> <after repo> <after ref>"""
import sys,re,subprocess,collections
def tree(R,ref):
    g=lambda *a:subprocess.run(['git','-C',R,*a],capture_output=True,text=True,check=True).stdout
    out=collections.defaultdict(dict)
    for p in g('ls-tree','-r','--name-only',ref,'PigKit/Sources').split('\n'):
        if p.endswith('.swift'):
            a=p.split('/')[2]; f=p.split('/')[-1][:-6]; out[f.split('+')[0]][p]=g('show',ref+':'+p)
    return out
def cond(e,osn,dbg):
    e=e.strip()
    v={'os(tvOS)':osn=='tvOS','os(iOS)':osn=='iOS','DEBUG':dbg}
    x=re.sub(r'os\(\w+\)|\bDEBUG\b',lambda m:str(v[m[0]]),e).replace('&&',' and ').replace('||',' or ').replace('!',' not ')
    try: return bool(eval(x,{}))
    except Exception: return ('?',e)
def resolve(s,osn,dbg):
    out=[]; st=[]
    for l in s.split('\n'):
        t=l.strip()
        if re.match(r'#if\b',t): c=cond(t[3:],osn,dbg); st.append([c,c]); 
        elif t.startswith('#elseif'): c=cond(t[7:],osn,dbg); st[-1]=[(not st[-1][1]) and c,st[-1][1] or c]
        elif t.startswith('#else'): st[-1]=[(not st[-1][1]) if isinstance(st[-1][1],bool) else ('else',st[-1][1]),True]
        elif t.startswith('#endif'): st.pop()
        elif all(x[0] for x in st):
            u=[str(x[0]) for x in st if not isinstance(x[0],bool)]
            out.append((l,tuple(u)))
    return out
def blocks(ls):
    """split at a blank line when the next line starts at column 0 and depth is zero"""
    b=[];cur=[];d=0; instr=False
    for l,u in ls:
        if not l.strip():
            if d==0 and cur: b.append(tuple(cur)); cur=[]
            elif cur: cur.append(('',u))
            continue
        if re.match(r'(@\w+(\([^)]*\))? )?import ',l) and d==0: continue
        cur.append((l,u))
        if '"""' in l and l.count('"""')%2: instr=not instr
        if not instr and l.count('"""')==0:
            c=re.sub(r'#?"(?:[^"\\]|\\.)*"#?','',l); c=re.sub(r'//.*','',c); d+=c.count('{')+c.count('(')+c.count('[')-c.count('}')-c.count(')')-c.count(']')
            if d==0 and l.startswith('}'): b.append(tuple(cur)); cur=[]
    if cur: b.append(tuple(cur))
    return b
A=tree(*sys.argv[1:3]); B=tree(*sys.argv[3:5]); bad=0; n=0
assert set(A)==set(B),set(A)^set(B)
dec=lambda b:any(not l.strip().startswith('//') for l,_ in b)
for osn in('tvOS','iOS'):
    for dbg in(True,False):
        for f in A:
            a=[x for p in A[f] for x in blocks(resolve(A[f][p],osn,dbg)) if dec(x)]; parts=[[x for x in blocks(resolve(B[f][p],osn,dbg)) if dec(x)] for p in sorted(B[f])]
            n+=len(a)
            if collections.Counter(a)!=collections.Counter(x for q in parts for x in q):
                bad+=1; print('DIFF',osn,dbg,f); ca=collections.Counter(a); cb=collections.Counter(x for q in parts for x in q)
                for x in list((ca-cb))[:2]: print('   lost',x[0][0][:120],len(x))
                for x in list((cb-ca))[:2]: print('   new ',x[0][0][:120],len(x))
            for q in parts:
                it=iter(a)
                if not all(any(y==x for y in it) for x in q): bad+=1; print('ORDER',osn,dbg,f)
print(n,'declarations over four builds;',bad,'problems')
