# Changes after the move (apply on 0216, never in the same release step as the move)

- 0300: audit S1, the layouts behind `#if true ... #else` and what only they used (about 660 lines). Parsed only.
- S19 (`SportPhoneLeaguePage`) waits: the spoiler UI test that opens it must first run on the real inline league page.
- B1, decided by Mark 21 Dec 23:30Z ("Remove them"): the per-sport pages' Apple TV and iPad layouts go, in their own commit after 1.22.0,
  together with B3 (big iPhone sideways) once he has decided that. iPhone keeps `SportPageView`; correct PRODUCT, PARITY and ARCHITECTURE.
- 0301: audit B2, Mark 21 Dec 23:31Z "Ask first everywhere". Parsed only; its two UI tests (TouchLayoutUITests, RecordPageUITests) need the Mac.
