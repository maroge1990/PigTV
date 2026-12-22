# 1.23.0 as it ships (22 Dec, 22:15 Sydney)
Base: ff55553f + ../../516-test.patch (test only). Then `bash ../number-split.sh <repo> <base> <this folder>` gives builds 785-789.
The same app code as the earlier set: PigKit tree 9e235675721d088027a4513ba170dfbe6e98d9a9.
Left out after Codex's review: the area picker (../later/0405, 0409). Nothing in the gate uses it. Codex, 2 highs and 1 medium, to fix when it comes back:
1. A Guide rule reaches the iPad player's channel list through BrowseModel and AppModel, and the picker doesn't follow it (it stops at shared files).
2. `--with-map` measures the coverage side from the area side's base: use the map's own recording commit and its age check.
3. A device's `skips` entry stays valid after the suite's file changes.
Following (1) properly makes almost every change run everything (../FASTER-GATE.md), so only the lighter level is worth bringing back, said to be lighter.
