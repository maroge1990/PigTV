# Splitting the app by area

Apply after the release commit, in order: `for p in 040*.patch.gz; do zcat $p | git am; done`.
0400 small seams · 0401 the move into area folders (one module) · 0402 scans, contract checks and test picker read a
split file as one · 0403 package access · 0404 a target per area, with imports. All made by the scripts here (`build.sh`);
`hand.py` holds the hand choices. Plan: `SPLIT-PLAN.md`.
