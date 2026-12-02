# Letter figures are right, but two framings are not

**Filed** 2026-12-02, from the real-AI dry run of 2be22642's November letter.
**Status:** OPEN. AI output — diagnose first, stop for approval.

1. **A payload field name reached the prose** (ticketed 2026-12-02, Lineu:
   "don't fix now"). The dry-run letter for 2be22642's November said: "With a
   typical surplus of −$37.25 and coaching.startingContribution at $0, there
   is no extra room…". The VOCABULARY rule covers "code", not field names, and
   no guard looks for them. Likely fix (STOP: AI output): refuse any payload
   key in the letter or the top recommendation (a dotted path such as
   `coaching.startingContribution`, or a bare key such as `monthlyShortfall`,
   `fallbackApplies`), so the letter is retried and then refused like a
   figure-guard failure; plus one line in the prompt's VOCABULARY rule.
2. A draft top recommendation used a goal's `monthlyShortfall` ($253.75, the
   travel goal) as "reduce card spending by at least $253.75 to begin closing
   this gap". The figure is in the allowed list (topNeedOwnFigures), so the
   figure guard passes; the meaning is wrong. In the final run the draft was
   refused on another figure and code's own line was used.
