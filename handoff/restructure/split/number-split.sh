#!/bin/bash
# number-split.sh <repo> <base> <patchdir>: the split on <base>, app commits numbered from the base's build, then 1.23.0's version commit.
set -euo pipefail
cd "$1"; git checkout -q --detach "$2"; P=$3
[ -z "$(git status --porcelain)" ] || { echo "not clean"; exit 1; }
N=$(sed -n 's/.*CURRENT_PROJECT_VERSION = \([0-9]*\);.*/\1/p' PigTV.xcodeproj/project.pbxproj | sort -u); [ "$(echo "$N" | wc -l)" = 1 ]
for f in "$P"/040[0-9]-*.patch.gz; do
  zcat "$f" | git am -q -3
  case "$(basename "$f")" in 0400-*|0401-*|0403-*|0404-*)
    N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; git commit -q --amend -a -m "$N: $(git log -1 --format=%B)";;
  esac
done
N=$((N+1)); sh Tools/bump-build.sh $N >/dev/null; sh Tools/set-version.sh 1.23.0 >/dev/null
git commit -q -a -m "$N: app version 1.23.0

Refs maroge1990/PigTV#469

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF"
git log --oneline "$2"..HEAD
