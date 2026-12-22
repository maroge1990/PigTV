# patches 0400-0409 from sp3 into the hand-off, applied again on a clean copy to prove them
set -e
O=/home/user/PigTV/handoff/restructure/split; D=$(mktemp -d)
cd /tmp/sp3; git format-patch -q -M -o "$D" seams~1..sp3
python3 - "$D" "$O" <<'PY'
import glob,re,gzip,sys
T="\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>\nClaude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF\n"
M={'A':"refactor: every top-level item in the folder of its area, still one module (split step 1)\n\nMoved by handoff/restructure/split/move.py: no line of code is lost or changed, only imports and #if lines repeat."+T,
'B':"refactor: package access and written initialisers in what other areas use (split step 3)"+T,
'D':"refactor: each area is its own target with its own imports (split step 4)"+T}
names=['0400-seams','0401-areas-in-folders','0402-scans-read-parts','0403-package-access','0404-area-targets','0405-area-selector','0406-record-over-list-test','0407-bar-names-test','0408-area-rule','0409-area-users']
fs=sorted(glob.glob(sys.argv[1]+'/*')); assert len(fs)==10
for n,f in zip(names,fs):
    s=open(f).read(); m=re.search(r'^Subject: (\[PATCH[^\]]*\] )([ABD])\n\n---\n',s,re.M)
    if m:
        a,_,b=M[m[2]].partition('\n\n'); s=s[:m.start()]+'Subject: '+m[1]+a+'\n\n'+b+'---\n'+s[m.end():]
    open(sys.argv[2]+'/'+n+'.patch.gz','wb').write(gzip.compress(s.encode(),9,mtime=0))
PY
cd /tmp/chk; git checkout -q -f --detach seams~1; for p in "$O"/040*.gz; do zcat "$p" | git am -q 2>/dev/null; done
A=$(git rev-parse HEAD:PigKit); B=$(git -C /tmp/sp3 rev-parse sp3:PigKit); [ "$A" = "$B" ] && echo "PigKit $A"
cp /tmp/split/*.py /tmp/split/*.sh "$O"/; [ ! -f /tmp/split/extra.json ] || cp /tmp/split/extra.json "$O"/
rm -f -- /home/user/PigTV/handoff/restructure/split/areas2.py /home/user/PigTV/handoff/restructure/split/assign.py /home/user/PigTV/handoff/restructure/split/try.py /home/user/PigTV/handoff/restructure/split/up.py
cd /home/user/PigTV; git add -A handoff; git commit -qm "docs: hand-off, split patches ($1)

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF"; git push origin claude/project-thread-4bezcg 2>&1 | tail -1; cp -r "$O"/* /mnt/project-files/restructure-app/split/
