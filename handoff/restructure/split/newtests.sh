# test files written before the split (@testable import PigKit) -> the split's imports. newtests.sh <git ref in /tmp/swift> <out dir> <file>...
set -e
R=$1; O=$2; shift 2; mkdir -p "$O"; W=/tmp/newtests-work
[ -d "$W" ] || git -C /tmp/sp3 worktree add -q --detach "$W" sp3~6
cd "$W"; git checkout -q -f --detach "$(git -C /tmp/sp3 rev-parse sp3~6)"; git clean -fdq
for f in "$@"; do mkdir -p "$(dirname "$f")"; git -C /tmp/swift show "$R:$f" > "$f"; done
python3 /tmp/split/imports.py "$W" | tail -1
for f in "$@"; do mkdir -p "$O/$(dirname "$f")"; cp "$f" "$O/$f"; done
