# App restructure hand-off (PigTV-Swift, base 8687124)

Apply 0200 to 0211 in order with `git am -3` on PigTV-Swift main 8687124.

- 0200 to 0205: snapshot harness, dead-code sweep, iOS 26.5 minimum, two test fixes, failed result bundles kept. One full
  `changed` gate on 0205 is reliability run 2.
- 0206 to 0211: the gate reads either source layout, and the move's checks. One full gate on 0211 is reliability run 3.
- 0004 and 0005 are the trial move (not for main); the real move is written from them.

App commits get their build number just before the push to main.
