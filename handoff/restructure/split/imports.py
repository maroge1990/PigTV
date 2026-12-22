"""split step 4: import lines per file and the manifest. imports.py <moved+opened root> ; reads extra.json {file: [modules]} for what the compiler asked for"""
import sys,os,re,json,glob,collections; root=sys.argv[1]; sys.path.insert(0,'/tmp/split')
import graph as G
os.chdir(root)
ALL=['PigShared','PigBase','SportCore','RecordingsCore','PlayerCore','GuideCore','SearchCore','PigState','PlayerUI','SportUI','RecordingsUI','GuideUI','SearchUI','SettingsUI','PigKit']
S='PigKit/Sources/'
raw={}; code={}
for a in ALL:
    for p in sorted(glob.glob(S+a+'/*.swift')): raw[p]=open(p).read(); code[p]=G.strip(raw[p])
area=lambda p:p.split('/')[2]
types=collections.defaultdict(set); mem=collections.defaultdict(set); free=collections.defaultdict(set)
for p,c in code.items():
    for m in re.finditer(r'(?m)^( *)((?:@[\w.]+(?:\([^)\n]*\))? +|\w+(?:\(\w+\))? +)*?)(struct|class|enum|protocol|actor|typealias|func|var|let|case) +(\w+)',c):
        if re.search(r'\b(private|fileprivate)\b(?!\(set\))',m[2]): continue
        if len(m[1])>4 : continue
        if m[3] in('struct','class','enum','protocol','actor','typealias') and not m[1]: types[m[4]].add(area(p))
        elif not m[1]: free[m[4]].add(area(p))
        else: mem[m[4]].add(area(p))
        if m[3]=='case':
            for w in re.findall(r'(?:case|,) *(\w+)',c[m.start():c.find('\n',m.end())]): mem[w].add(area(p))
ext=collections.defaultdict(set)   # (type, member) -> areas, for a type whose extensions sit in several
for p,c in code.items():
    cur=None
    for l in c.split('\n'):
        m=re.match(r'(?:\w+(?:\(\w+\))? |@\S+ )*(?:extension|struct|enum|class) (\w+)',l)
        if m: cur=m[1]
        for m in re.finditer(r'\b(?:func|var|let|case) (\w+)',l): ext[(cur,m[1])].add(area(p))
extra=json.load(open('/tmp/split/extra.json')) if os.path.exists('/tmp/split/extra.json') else {}
def wants(p,c,own,test=False):
    low=set(ALL if test else ALL[:ALL.index(own)]); w=set(extra.get(p,[])); up=set()
    for n in set(re.findall(r'\b[A-Za-z_]\w*',c)):
        for d in (types,free):
            t=d.get(n)
            if t and own not in t and (d is types or re.search(r'(?<![.\w])%s\b'%n,c)): w|=t&low; up|=(t-low) if not t&low else set()
    for n in set(re.findall(r'\.(\w+)',c)):
        t=mem.get(n)
        if t and own not in t and len(t)==1: w|=t&low
    if test:
        for k in set(re.findall(r'\b([A-Z]\w+)\.(\w+)\b',c)):
            if len(ext.get(k,()))==1: w|=ext[k]
    return w,up
def put(s,ls):
    if not ls: return s
    m=re.search(r'(?m)^(?:@\w+(?:\([^)\n]*\))? )?import [^\n]*\n(?:(?:@\w+(?:\([^)\n]*\))? )?import [^\n]*\n)*',s)
    d=re.search(r'(?m)^#if',s)
    if m and not (d and d.start()<m.start()): return s[:m.end()]+''.join(ls)+s[m.end():]
    i=0
    for l in s.splitlines(True):
        if l.startswith('//') : i+=len(l)
        else: break
    return s[:i]+''.join(ls)+s[i:]
# Foundation brings the Objective-C runtime's Category too: outside the app's own module a bare name is ambiguous
def qualify(s):
    out=[]
    for l in s.split('\n'):
        r=''
        for m in re.finditer(r'"(?:[^"\\\\]|\\\\.)*"|//.*|[^"/]+|.',l):
            x=m[0]
            if x[0]!='"' and x[:2]!='//': x=re.sub(r'(?<![.\w])Category\b(?=\W|$)','PigBase.Category',x)
            r+=x
        out.append(r)
    return '\n'.join(out)
deps=collections.defaultdict(set); n=0
for p,c in code.items():
    w,up=wants(p,c,area(p)); w|={'PigBase'} if area(p) not in('PigShared','PigBase') else set(); deps[area(p)]|=w; n+=len(w)
    if up: print('UP',p,up)
    open(p,'w').write(put(raw[p] if area(p)=='PigBase' else qualify(raw[p]),['import %s\n'%x for x in sorted(w)]))
print(n,'imports'); 
for a in ALL: print(a,sorted(deps[a],key=ALL.index))
tn=0
for p in sorted(glob.glob('PigTVTests/**/*.swift',recursive=True)):
    s=open(p).read()
    if '@testable import PigKit\n' not in s: continue
    w,_=wants(p,G.strip(s),'PigTVTests',True)
    s=re.sub(r'\bPigKit\.(\w+)',lambda m:(sorted(types[m[1]])[0]+'.'+m[1]) if len(types.get(m[1],()))==1 else m[0],s)
    s=qualify(s)
    if not w: w={'PigKit'}
    elif w!={'PigShared'}: w|={'PigBase'}
    tn+=len(w); open(p,'w').write(s.replace('@testable import PigKit\n',''.join('@testable import %s\n'%x for x in sorted(w))))
print(tn,'test imports')
P='PigKit/Package.swift'; z=open(P).read()
z=z.replace('type: .dynamic, targets: ["PigKit"]','type: .dynamic, targets: areas.map(\\.name)')
i=z.index('    targets: [\n        .target('); j=z.index('    swiftLanguageModes')
z=z[:i]+'''    targets: areas.map { area in
        .target(
            name: area.name,
            dependencies: area.uses.map { .init(stringLiteral: $0) },
            path: "Sources/\\(area.name)",
            swiftSettings: settings,
            // PigTVApp loads AVKit on tvOS (see PigTVApp.init); the app target links it too.
            linkerSettings: area.name == "PigKit" ? [.linkedFramework("AVKit", .when(platforms: [.tvOS]))] : []
        )
    },
'''+z[j:]
red=lambda a:sorted(deps[a],key=ALL.index)
z=z.replace('let package = Package(','''// The split by area, lowest first: each area uses only areas above it in this list. A change in one area can only reach
// the areas that use it, which is what the area test runs rely on.
let areas: [(name: String, uses: [String])] = [
'''+''.join('    ("%s", [%s]),\n'%(a,', '.join('"%s"'%x for x in red(a))) for a in ALL)+''']

let package = Package(''',1)
open(P,'w').write(z)
