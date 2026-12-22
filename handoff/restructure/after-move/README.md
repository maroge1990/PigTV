# Changes after the move (apply on 0216, never in the same release step as the move)

- 0300: audit S1, the layouts behind `#if true ... #else` and what only they used (about 660 lines). Parsed only.
- S19 (`SportPhoneLeaguePage`) waits: the spoiler UI test that opens it must first run on the real inline league page.
- 0301: audit B2, Mark 21 Dec 23:31Z "Ask first everywhere". Parsed only; its two UI tests (TouchLayoutUITests, RecordPageUITests) need the Mac.
- 0302: audit B1 and B3, Mark 21 Dec 23:30Z "Remove them" and 23:38Z "iphone should only work in portrait". Parsed only.
  On the Mac: run `PhoneUprightUITests` on a Pro Max as well as the gate's iPhone, and `SportPhoneFrontUITests` (new league states test).
  When it ships, PigTV docs: PRODUCT.md (sport pages: iPhone and web only), PARITY.md (C1-C8, F6, T1, T8, T9, "What the iPad
  draws today": the TV and iPad sport pages are retired). Re-record `Tools/test-impact-map.json` after it.
- 0303: Record off after rewinding into an earlier programme, and the programme on screen named, on Apple TV and iPhone (Mark
  21 Dec 23:48Z "Copy the iPad: turn Record off"). It also draws the waiting Record faint, on the iPad too. Parsed only.
- Later: Mark, 22 Dec 00:29Z, drops the iPhone's per-sport pages too ("get rid of sport pages for now, same as ipad/tv"). They go with the new
  iPhone Sport home, since today's links to them. 0302 stays as it is; no work on those pages, and S19 goes with them.
