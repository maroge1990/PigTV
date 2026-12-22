# whole split from the seams: /tmp/seam (committed) -> /tmp/sp3 commits A move, C scans, B access, D targets
set -e
export SRC=/tmp/seam
cd /tmp/sp3; git checkout -q -f -B sp3 seams; git clean -fdq
cd /tmp/acc; python3 /tmp/split/move.py /tmp/sp3; cd /tmp/sp3; git add -A; git commit -qm A
git -C /tmp/acc format-patch -1 --stdout split2~1 | git am -q
cd /tmp/acc; python3 /tmp/split/spec2.py /tmp/sp3 /tmp/seam; sh /tmp/split/run2.sh /tmp/sp3; python3 /tmp/split/noniso.py /tmp/sp3; cd /tmp/sp3; git add -A; git commit -qm B
python3 /tmp/split/imports.py /tmp/sp3; git add -A; git commit -qm D
git -C /tmp/acc format-patch -1 --stdout split2 | git am -q
for p in tvos ios; do /tmp/swimg/root/usr/bin/swiftc -frontend -target arm64-apple-${p}26.5 -parse $(find PigKit/Sources PigTVTests -name '*.swift') 2>&1 | grep error: | head -5; done
