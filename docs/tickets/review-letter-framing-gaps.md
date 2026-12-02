# Letter figures are right, but two framings are not

**Filed** 2026-12-02, from the real-AI dry run of 2be22642's November letter.
**Status:** OPEN. AI output — diagnose first, stop for approval.

1. A payload field name reached the prose: "coaching.startingContribution at
   $0". The VOCABULARY rule covers "code", not field names. A check that
   refuses `\b[a-z]+\.[a-z][A-Za-z]+\b` would catch it.
2. A draft top recommendation used a goal's `monthlyShortfall` ($253.75, the
   travel goal) as "reduce card spending by at least $253.75 to begin closing
   this gap". The figure is in the allowed list (topNeedOwnFigures), so the
   figure guard passes; the meaning is wrong. In the final run the draft was
   refused on another figure and code's own line was used.
