# Dashboard: a failed month switch keeps the old month's figures

**Found:** 2026-12-01, while making the month-end bars clickable. Not fixed there.

`src/app/[locale]/dashboard/page.tsx`, the snapshot-only effect: the month in
the header changes at once, then the figures are fetched. On an error answer
(no `hasPlan`) the effect returns without a word, and a network failure is an
unhandled rejection. Either way the previous month's actuals stay under the
new month's name.

A future month hides the actuals, so it shows for past months and for coming
back to the current one. The app is not affected: it keeps the old month with
its own heading and shows the error.

**Fix:** show the server's reason and drop, or clearly mark, the stale figures.
