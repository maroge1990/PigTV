#!/bin/bash
# number-browse.sh <repo> <base = 1.23.1's commit> <flaky dir> <browsemodel patches dir>: the unreliable-test patches, then the BrowseModel
# split, app commits numbered from the base's build, then 1.24.0's version commit.
set -euo pipefail
cd "$1"; git checkout -q --detach "$2"
[ -z "$(git status --porcelain)" ] || { echo "not clean"; exit 1; }
N=$(sed -n 's/.*CURRENT_PROJECT_VERSION = \([0-9]*\);.*/\1/p' PigTV.xcodeproj/project.pbxproj | sort -n | tail -1)
for f in "$3"/000[0-7]-*.patch "$4"/05[01][0-9]-*.patch; do
  git am -q -3 "$f"
  if git diff --name-only HEAD~1 | grep -qE '^(PigKit/Sources|PigTV)/'; then   # app code: a build number
    N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; git commit -q --amend -a -m "$N: $(git log -1 --format=%B)"
  fi
done
N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; sh Tools/set-version.sh 1.24.0 >/dev/null
git commit -q -a -m "$N: app version 1.24.0

Refs maroge1990/PigTV#469

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF"
git log --oneline "$2"..HEAD
