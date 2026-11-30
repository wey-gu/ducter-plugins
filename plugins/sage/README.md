# Sage

A soft sage-green look for Ducter. It changes Ducter's
colours and feel, nothing else: no code, no reads, no network, no layout. Install it with
`ducter plugin add`, then choose it in **Settings › 插件 / Plugins**; **换回 Pebble / Back to
Pebble** is always one tap away.

`theme.json` is the whole plugin: one token file, both papers (light and dark), validated by
`ducter plugin check` against the same contrast floors Ducter itself holds.

## The colours

- **Key colour `#B4C294`**: a soft sage green. It is the user bubble in both papers and the
  accent on the dark paper.
- **Light accent `#94A76E`**: one step deeper, so the send button and chosen marks stand out on
  the pale page at least as much as Pebble's orange does.
- **Grounds**: the light paper is a pale tint of the sage; the dark paper is a green-black of the
  same hue.
- **States**: needs you in lavender and working in mist blue, waiting in honey, done in leaf
  green, failed in rose, so done never reads as the accent.

## Contrast

Every text pair `check` holds is at least 5.6 to 1 in the light paper and 6.5 to 1 in the dark
(WCAG AA is 4.5). Body text on the page is 14.1 to 1 (light) and 15.5 to 1 (dark).
