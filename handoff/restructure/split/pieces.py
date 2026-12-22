"""segment a Swift file into top-level items: [(kind,name,text,cond)] where cond is the tuple of enclosing #if conditions."""
import re,sys; sys.path.insert(0,'/tmp/split')
import access as X
DECL=re.compile(rb'^(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:\w+(?:\([\w ]+\))?\s+)*?(struct|class|enum|protocol|actor|extension|typealias|func|let|var|import)\s+(`?[\w.]+`?|[^\s(]+)')
def items(src):
    """src bytes -> list of dicts; concatenating every 'text' gives src back"""
    out=[];i=0;start=0;n=len(src);conds=[]
    def flush(kind,name,end):
        nonlocal start
        out.append(dict(kind=kind,name=name,text=src[start:end],cond=tuple(conds))); start=end
    while i<n:
        ls=i
        le=src.find(b'\n',i); le=n if le<0 else le+1
        line=src[ls:le]; st=line.strip()
        if st.startswith(b'//') or not st: i=le; continue
        if st.startswith(b'/*'): i=src.find(b'*/',ls)+2; i=src.find(b'\n',i)+1; continue
        m=re.match(rb'#(if|elseif|else|endif)\b(.*)',st)
        if m:
            if start<ls: flush('trivia',None,ls)
            start=ls; 
            if m[1]==b'if': flush('dir','if',le); conds.append(m[2].split(b'//')[0].strip().decode())
            elif m[1]==b'endif': conds.pop(); flush('dir','endif',le)
            else:
                c=conds.pop(); flush('dir',m[1].decode(),le); conds.append(('!(%s)'%c) if m[1]==b'else' else m[2].decode().strip()+' && !(%s)'%c)
            i=le; continue
        # an item: attributes may be on their own lines
        j=ls
        while True:
            md=DECL.match(src[j:j+400].lstrip())
            if md: break
            if re.match(rb'@[\w.]+(\([^\n]*\))?\s*(//.*)?$',src[j:src.find(b'\n',j)].strip()): j=src.find(b'\n',j)+1; continue
            raise SystemExit('cannot read %r'%src[j:j+120])
        kind=md[1].decode(); name=md[2].decode()
        # end: balanced over () [] {} strings and comments; ends at a newline with nothing open and no continuation
        d=0;k=j;body=False
        while k<n:
            c=src[k:k+1]
            if src[k:k+2]==b'//': k=src.find(b'\n',k); continue
            if src[k:k+2]==b'/*': k=src.find(b'*/',k)+2; continue
            if c==b'#' and re.match(rb'#+"',src[k:k+6]): k=X.raw(src,k); continue
            if c==b'"': k=X.string(src,k); continue
            if c in b'([{': d+=1
            if c in b')]}': d-=1; body=body or c==b'}'
            if c==b'\n' and d==0:
                rest=src[k+1:k+200].lstrip()
                before=src[j:k].rstrip()
                if kind in('struct','class','enum','protocol','actor','extension','func') and not body: k+=1; continue
                if before[-1:] in b'=,:&|?+' or re.match(rb'(\.|\?|:|&&|\|\||\+ |=)',rest): k+=1; continue
                break
            k+=1
        flush(kind,name,min(k+1,n)); i=start
    if start<n: flush('trivia',None,n)
    assert b''.join(o['text'] for o in out)==src
    return out
if __name__=='__main__':
    import glob,collections
    c=collections.Counter()
    for f in sorted(glob.glob('/tmp/acc/PigKit/Sources/Pig*/*.swift')):
        try:
            for o in items(open(f,'rb').read()): c[o['kind']]+=1
        except (SystemExit,AssertionError) as e: print(f.split('/')[-1],repr(str(e))[:200])
    print(c)
