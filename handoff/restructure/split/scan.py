"""how source scans see split files: every test text("X.swift") where X is split, with the lines that use it"""
import json,re,glob
sp=json.load(open('/tmp/split/pieces.json'))
print(len(sp),'split files')
for f in sorted(glob.glob('/tmp/acc/PigTVTests/**/*.swift',recursive=True)):
    ls=open(f).read().split('\n')
    for i,l in enumerate(ls):
        for m in re.finditer(r'"([\w+]+)\.swift"',l):
            if m[1] in sp: print(f.split('/')[-1],i+1,m[1],list(sp[m[1]]),'|',l.strip()[:150])
