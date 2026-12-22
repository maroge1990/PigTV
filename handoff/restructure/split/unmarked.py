"""members left without `package` in exported types of the lower targets. unmarked.py <root>"""
import re,sys,glob,collections,json,os; sys.path.insert(0,'/tmp/split'); import graph as G
R=sys.argv[1]; sp=json.load(open('/tmp/split/spec.json')); tot=collections.Counter()
for p,only in sp.items():
    c=G.strip(open(R+'/'+p).read()); cur=None; stack=[]
    for l in c.split('\n'):
        m=re.match(r'( *)((?:@[\w.]+(?:\([^)]*\))? |\w+(?:\(\w+\))? )*)(struct|class|enum|protocol|actor|extension) ([\w.]+)',l)
        ind=len(l)-len(l.lstrip())
        while stack and l.strip() and ind<=stack[-1][0]: stack.pop()
        if m:
            pub='package' in m[2] or 'public' in m[2]
            priv='private' in m[2]
            stack.append((ind,m[3],m[4],(pub or m[3]=='extension') and not priv and (not stack or stack[-1][3]))); 
            continue
        if stack and stack[-1][3] and stack[-1][1]!='protocol' and ind==stack[-1][0]+4:
            m=re.match(r' *((?:@[\w.]+(?:\([^)]*\))? |\w+(?:\(\w+\))? )*)(func|var|let|init|subscript)\b',l)
            if m and not re.search(r'\b(package|public|private|fileprivate)\b(?!\(set)',m[1]) and not(only and stack[0][2].split('.')[0] not in only): tot[p.split('Sources/')[1]+' '+stack[-1][2]]+=1
for k,v in tot.most_common(30): print(v,k)
print(sum(tot.values()))
