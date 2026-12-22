"""past TestFlight ranges and single commits through the implemented selector and the coverage map. A change made before the split is placed in the area that now
holds the changed lines' enclosing declaration (approximate). replay2.py"""
import subprocess,re,os,glob,collections,statistics,importlib.util,sys
sys.dont_write_bytecode=True; R='/tmp/sp3'
sp=importlib.util.spec_from_file_location('t',R+'/Tools/test-impact.py'); T=importlib.util.module_from_spec(sp); sp.loader.exec_module(T)
g=lambda *a:subprocess.run(['git','-C','/tmp/swift',*a],capture_output=True,text=True).stdout
table,pr=T.load_areas(T.DEFAULT_AREAS); assert table,pr
M=T.load_map(T.DEFAULT_MAP); U=T.ui_suites(); EX=T.plan_skipped_suites(U); _n=T.area_name(table,T.area_users(T.package_sources(),table['uses'],table['shared']))
name=lambda x:(lambda k:[k] if isinstance(k,str) else k)(_n(x))
item={}
for p in glob.glob(R+'/PigKit/Sources/*/*.swift'):
    a=p.split('/')[-2]; f=os.path.basename(p)[:-6]
    for m in re.finditer(r'(?m)^(?:[\w@()]+ )*?(struct|class|enum|protocol|actor|extension|func) (\w+)',open(p).read()): item.setdefault((f.split('+')[0],m[2]),(a,f))
    if '+' not in f: item[f]=(a,f)
def raw(rng):
    out=set(); f=None
    for l in g('diff','--no-renames','-U0',*rng).split('\n'):
        m=re.match(r'diff --git a/(\S+) b/',l)
        if m:
            f=m[1]; k=os.path.basename(f)[:-6]
            if not (f.startswith('PigTV/') and f.endswith('.swift')): out.add(f)
            elif k not in item: out.add('gone:'+k)
        m=re.match(r'@@.*?@@ ?(.*)',l)
        if m and f and f.startswith('PigTV/') and f.endswith('.swift'):
            k=os.path.basename(f)[:-6]; w=re.search(r'(?:struct|class|enum|protocol|actor|extension|func) (\w+)',m[1])
            x=item.get((k,w[1] if w else ''),item.get(k))
            if x: out.add('PigKit/Sources/%s/%s.swift'%x)
    return {x for x in out if not x.startswith('gone:') and not x.startswith('Tools/test-impact') and x!='PigTV.xcodeproj/project.pbxproj'}
def one(label,rng):
    r=raw(rng)
    if not any(x.startswith('PigKit/') for x in r): return
    A=T.plan([k for x in r for k in name(x)],T.area_map(table),U,excluded=EX); B=T.plan(sorted(r),M,U,excluded=EX)
    n=lambda P:sum(len(P[p]['run']) for p in T.PLATFORMS)
    return label,n(A),n(B),'full' if A['tvos']['mode']=='full' else 'narrow',A['tvos']['reason'][:60],{(p,s) for p in T.PLATFORMS for s in set(B[p]['run'])-set(A[p]['run'])},r
tot=sum(len(T.platform_suites(p,U,EX)) for p in T.PLATFORMS)
def show(t,rows):
    rows=[r for r in rows if r]; nar=[r for r in rows if r[3]=='narrow']
    print(t,len(rows),'ranges; narrow',len(nar),'suite runs of',tot,'median when narrow',statistics.median(r[1] for r in nar) if nar else 0,'map median',statistics.median(r[2] for r in rows))
    print('  why wide',collections.Counter(r[4] for r in rows if r[3]=='full').most_common(8)); return rows
cs=g('log','--format=%h','-n','160','62f13bd','--','PigTV').split()
rows=show('commits',[one(c,(c+'^',c)) for c in cs])
tags=[t for t in g('tag','--merged','62f13bd','--sort=creatordate','-l','tf/*').split()]
show('TestFlights',[one(b,(a,b)) for a,b in zip(tags[-26:],tags[-25:])])
om=collections.Counter(x for r in rows if r[3]=='narrow' for x in r[5]); print('distinct omitted',len(om))
by=collections.defaultdict(set)
for r in rows:
    if r[3]=='narrow':
        ar={x.split('/')[2] for x in r[6] if x.startswith('PigKit/')}
        for x in r[5]: by[x[1]]|=ar
json=__import__('json'); json.dump({k:sorted(v) for k,v in by.items()},open('/tmp/split/omitted.json','w'),indent=0)
print({a:sum(len(T.plan(name('PigKit/Sources/%s/x.swift'%a),T.area_map(table),U,excluded=EX)[p]['run']) for p in T.PLATFORMS) for a in table['areas']})
print(collections.Counter(tuple(sorted({x.split('/')[2] for x in r[6] if x.startswith('PigKit/')})) for r in rows if r[3]=='narrow').most_common(12))
