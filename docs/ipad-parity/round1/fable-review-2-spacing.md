# Fable review 2: iPad Sport home spacing (14 Dec 2026, on IP6SportHomeAgreed)

Applied in IP7SportHomeSpacing.png (gen4.py):
1. 13": the spare height was hiding in 24.5 pt gaps. Gaps are now 8 pt both ways and tiles 90 pt (padding 8/12, discs 16), giving six rows (24 games).
2. 11": the 88 pt tile was shorter than its content and the badge touched the edge. Tiles are now 95 pt, four rows, 8 pt gaps.
3. 11" banner: Watch race overlapped the subtitle. Title is now 26, top padding 16, and the button sits 12 above the bottom.
4. The tab bar and pig sat in the status bar. The bar is now at y 24, 44 pt high, with the pig centred on it at the margin. The banner starts at y 80.
5. Sport buttons are 48 pt with their text centred. Bottom margin is 24 (13") and 20 (11").
6. The link is a 20 pt line with 8 pt above and below (hit area 44), 14 pt semibold.
7. Type is at least 12 pt: names 14; venue, time, badge and the buttons' second line 12.
Also: the row label is the live count alone (no "then starting soon" words); session tiles are 96 wide with "Sun 13"; banner inset is 24 (13") or 20 (11").
Stack 13" / 11": tab bar 24-68, banner 80-300 / 80-276, label 316 / 288, grid 340-920 / 312-716, link 932 / 724, buttons 960-1008 / 752-800.
Open: check the follow tint on a device (faint on dark). Hide the link when every game fits.
