"""how many UI suites an area rule would run for past commits. Area of a change = areas now holding the changed lines' top-level items (by the file's pieces: home and parts)."""
import subprocess,re,os,glob,collections,json,statistics
R='/tmp/sp3'; g=lambda *a:subprocess.run(['git','-C',R,*a],capture_output=True,text=True).stdout
SU=[os.path.basename(p)[:-15] for p in glob.glob(R+'/PigTVUITests/*UITests.swift')]
def area(s):
    for k,a in (('Sport','Sport'),('Cricket','Sport'),('StagingF1','Sport'),('Guide','Guide'),('Record','Recordings'),('Offline','Recordings'),('Player','Player'),('OutsidePlay','Player'),('Settings','Settings'),('Search','Search')):
        if k in s: return a
    return 'Shell'
SA=collections.defaultdict(set)
for s in SU: SA[area(s)].add(s)
SA['Settings'].add('SportSettings'); SA['Settings'].add('SettingsSportPopUps')
print({k:len(v) for k,v in SA.items()},len(SU))
CROSS={'PigTV','TabSwitch','ReturnFromBackground','PageHeaderPlacement'}
USES={'SportCore':{'Sport'},'SportUI':{'Sport'},'RecordingsCore':{'Recordings'},'RecordingsUI':{'Recordings'},'PlayerCore':{'Player'},'PlayerUI':{'Player'},'GuideCore':{'Guide'},'GuideUI':{'Guide'},'SearchCore':{'Search'},'SearchUI':{'Search'},'SettingsUI':{'Settings'}}
item={}  # type name -> area
for p in glob.glob(R+'/PigKit/Sources/*/*.swift'):
    a=p.split('/')[-2]; f=os.path.basename(p)[:-6].split('+')[0]
    for m in re.finditer(r'(?m)^(?:[\w@()]+ )*?(struct|class|enum|protocol|actor|extension|func) (\w+)',open(p).read()): item.setdefault((f,m[2]),a); item.setdefault(f,a)
rows=[]
for c in g('log','--format=%h','-n','160','62f13bd','--','PigTV').split():
    d=g('show','--format=%s','-U0',c,'--','PigTV'); sub=d.split('\n')[0]; ar=set(); f=None
    for l in d.split('\n'):
        if l.startswith('+++ b/'): f=os.path.basename(l)[:-6] if l.endswith('.swift') else None
        m=re.match(r'@@.*?@@ ?(.*)',l)
        if m and f:
            w=re.search(r'(?:struct|class|enum|protocol|actor|extension|func) (\w+)',m[1]); ar.add(item.get((f,w[1] if w else ''),item.get(f,'gone')))
    ar.discard('gone')
    if not ar: continue
    wide=ar&{'PigBase','PigState','PigKit','PigShared'}
    run=set(SU) if wide else CROSS.union(*(SA[x] for a in ar for x in USES[a]))
    rows.append((c,len(run),wide,ar,sub[:70]))
n=len(rows); nar=[r for r in rows if not r[2]]
print(n,'commits; narrow',len(nar),'median suites when narrow',statistics.median(r[1] for r in nar) if nar else 0)
print(collections.Counter(tuple(sorted(r[2])) for r in rows).most_common())
for r in rows[:25]: print(r[0],r[1],sorted(r[3]),r[4])
