#!/bin/bash
# number-series.sh <repo> <base commit> <app version> <patch dir or patch>...: the patches in order on <base>, each commit that changes the
# app numbered from the base's build, then the version commit.
set -euo pipefail
cd "$1"; BASE=$2; VERSION=$3; shift 3; git checkout -q --detach "$BASE"
[ -z "$(git status --porcelain)" ] || { echo "not clean"; exit 1; }
N=$(sed -n 's/.*CURRENT_PROJECT_VERSION = \([0-9]*\);.*/\1/p' PigTV.xcodeproj/project.pbxproj | sort -n | tail -1)
for p in "$@"; do
  [ -d "$p" ] && set -- "$p"/*.patch || set -- "$p"
  for f in "$@"; do
    git am -q -3 "$f"
    if git diff --name-only HEAD~1 | grep -qE '^(PigKit/(Sources/|Package\.swift)|PigTV/|PigTVTopShelf/)'; then   # app code: a build number
      N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; git commit -q --amend -a -m "$N: $(git log -1 --format=%B)"
    fi
  done
done
N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; sh Tools/set-version.sh "$VERSION" >/dev/null
git commit -q -a -m "$N: app version $VERSION

Refs maroge1990/PigTV#469

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF"
git log --oneline "$BASE"..HEAD
