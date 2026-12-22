import sys,re; sys.path.insert(0,'/tmp/split'); a=sys.argv[1:]; sys.argv=['x']
import layout as L
for q in a:
  for i,o in enumerate(L.items):
    if L.lab(i)==q or o['file']+':'==q:
      us=[L.lab(j) for j in range(len(L.items)) if i in L.refs[j]]
      print('##',L.lab(i),o['n'],'members',re.findall(r'(?m)^    (?:@[\w.]+(?:\([^)]*\))? )*(?:\w+(?:\(\w+\))? )*(?:func|var|let)\s+(\w+)',o['s'])[:14]); print('   uses',[L.lab(j) for j in L.refs[i]][:14]); print('   used by',us[:14],len(us))
