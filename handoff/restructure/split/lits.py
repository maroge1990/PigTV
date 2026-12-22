"""every string literal line of the seams tree is still in the split tree, unchanged. lits.py <before root> <after root>"""
import sys,glob,collections,re
def lines(R,pats):
    c=collections.Counter()
    for pat in pats:
        for p in glob.glob(R+pat,recursive=True):
            for l in open(p).read().split('\n'):
                for m in re.findall(r'"(?:[^"\\]|\\.)*"',l): c[m]+=1
    return c
a,b=[lines(R,['/PigKit/Sources/**/*.swift']) for R in sys.argv[1:3]]
print('lost',[(k,a[k]-b[k]) for k in a if a[k]>b[k]][:20]); print('new',[(k,b[k]-a[k]) for k in b if b[k]>a[k]][:20])
a,b=[lines(R,['/PigTVTests/**/*.swift']) for R in sys.argv[1:3]]
print('tests lost',[(k,a[k]-b[k]) for k in a if a[k]>b[k]][:20]); print('tests new',[(k,b[k]-a[k]) for k in b if b[k]>a[k]][:20])
