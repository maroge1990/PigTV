# Choose a channel pop-up: build spec (1.6.0 item 18, Mark picked B 13 Dec 08:01Z)
Apple TV. Board: CC1Chooser.png (option B, middle). Replaces the full-screen SportChannelPicker (SportPages.swift ~214, a pushed DetailPage).
iPhone/iPad/web unchanged: log in PARITY.md when shipped.

## Presentation
- The same centred card as the Record pop-up (R5, recording-actions/SPEC.md) over the dimmed, blurred page it was opened from. Back/Menu closes it and returns focus to the game tile or button that opened it.
- Header like the Record card: the two sides' discs, kicker **Watch** (rose), title (e.g. "Australia v New Zealand"), one meta line ("Cricket · 1st Test · Live · ends in 25 min"). No pig + "Choose a channel" page header, no hint text.

## Rows
- One row per channel, every row the same height (~96 pt): logo tile, channel name, channel number (secondary).
- Quality buttons at the right in aligned columns (up to 3 per row, e.g. 720 · 30, 720 · 25, Other): words only, no ▶ icons, all one width (the widest label sets it), standard button look (translucent at rest, rose fill + ring when focused). "Other" always last.
- Recommended channel is the first row, rose-tinted (TINT, like a chosen pill). No "Recommended" word.
- Unknown quality: one "Watch" button in the first column, same width.
- Row order and which qualities show: unchanged from today's picker logic.

## Focus (Fable notes)
- Opens on the recommended row's first (best) quality, so Select plays at once.
- Down from any column lands on the next row's first button; Up into the recommended row returns to its best quality (column 1), not the last-used column. Left/Right move within a row.
- More rows than fit (cap ~6): the list scrolls inside the card, header stays fixed, focused row fully visible.

## Tests
- Presented as an overlay card (not a pushed page); Back dismisses to the opener.
- Initial focus = recommended row, column 1. Down from column 3 lands on next row column 1.
- All quality buttons in the card have one width; no icon images in them.

## Device steps (T5)
1. Sport: long press (or Select) a game with several channels: a centred card over the dimmed Sport page.
2. Focus is on the first row's first quality; Select plays it.
3. Down/Up move straight between rows; qualities line up in columns.
4. Back closes the card and focus is back on the game.
