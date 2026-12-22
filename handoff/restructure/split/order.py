import json,re,glob,os,subprocess
sp=json.load(open('/tmp/split/pieces.json')); R='/tmp/acc/'
ORD=['PigBase','SportCore','RecordingsCore','PlayerCore','GuideCore','SearchCore','PigState','PlayerUI','SportUI','RecordingsUI','GuideUI','SearchUI','SettingsUI','PigKit']
old={};new={}
for f,v in sp.items():
    old[f]=subprocess.run(['git','-C',R,'show','HEAD~1:PigKit/Sources/PigKit/'+f+'.swift'],capture_output=True,text=True).stdout
    home=[x for x in v if '+' not in v[x]]; rest=[x for x in ORD if x in v and x not in home]
    new[f]='\n'.join(open(R+'PigKit/Sources/%s/%s'%(x,v[x])).read() for x in home+rest)
bad=0
for t in sorted(glob.glob(R+'PigTVTests/**/*.swift',recursive=True)):
    s=open(t).read()
    for fn in re.split(r'(?m)^    (?=(?:static |private |@MainActor )*func )',s)[1:]:
        fs=[f for f in sp if '"%s.swift"'%f in fn]
        for f in fs:
            lit=[bytes(x,'utf8').decode('unicode_escape') if '\\n' in x or '\\"' in x else x for x in re.findall(r'"((?:[^"\\\n]|\\.)*)"',fn)]
            lit=[l for l in dict.fromkeys(lit) if len(l)>3]
            a=[l for l in lit if l in old[f]]; 
            miss=[l for l in lit if (l in old[f])!=(l in new[f])]
            cnt=[l for l in a if old[f].count(l)!=new[f].count(l)]
            oo=sorted(a,key=old[f].index); no=sorted([l for l in a if l in new[f]],key=new[f].index)
            if miss or cnt or oo!=no: bad+=1; print(os.path.basename(t),re.search(r'func (\w+)',fn)[1],f,'MISS',miss,'COUNT',cnt,'\n   old',[x[:50] for x in oo],'\n   new',[x[:50] for x in no]) if oo!=no or miss or cnt else 0
print(bad)
