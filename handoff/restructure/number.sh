#!/bin/bash
# number.sh <repo> <base> <patchdir>: the move chain on <base>, app commits numbered, then the version commit.
set -euo pipefail
cd "$1"; git checkout -q --detach "$2"; P=$3
for f in $(ls "$P"/02*.patch | LC_ALL=C sort -V); do
  n=
  case "$(basename "$f")" in 0201-*) n=780;; 0202-*) n=781;; 0203-*) n=782;; 0212-*) n=783;; esac
  git am -q -3 "$f"
  if [ -n "$n" ]; then
    sh Tools/bump-build.sh $n >/dev/null
    git commit -q --amend -a -m "$n: $(git log -1 --format=%B)"
  fi
done
sh Tools/bump-build.sh 784; sh Tools/set-version.sh 1.22.0
git commit -q -a -m "784: app version 1.22.0

Refs maroge1990/PigTV#469

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01PPvgnTb2nxq4DdCfeStEmF"
git log --oneline "$2"..HEAD
