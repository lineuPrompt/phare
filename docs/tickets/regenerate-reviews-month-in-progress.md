# Regenerate never rewrites the month-end letter

**Filed** 2026-12-02. **Status:** OPEN. For 2be22642's November letter Lineu chose option (b) on 2026-12-02: `scripts/2026-12-02_delete_nov_cron_letter_2be22642.sql`. The general question (a) is still open.

`POST /api/regenerate-plan` reviews `businessMonth` — the month in progress —
and writes the `(household, month, 'manual')` row. It never touches the
month-end letter the cron wrote (`'cron'` row, the month just ended).

So on 2 December, pressing Regenerate writes a December 2026 refresh. It does
not replace 2be22642's wrong December 1 letter about November.

Options: (a) a "rewrite last month's letter" action for the first days of a
month; (b) a one-off: delete the 2026-11 `'cron'` row
(`de8048a0-979b-4ff5-b73c-52c57ae64540`) so the next daily run rewrites it
(decideReview keeps last month due until CATCH_UP_LAST_DAY) — a deletion on a
real household, Lineu's call only.
