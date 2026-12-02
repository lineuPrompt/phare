# Unbounded reads stop at 1,000 rows without saying so

**Filed** 2026-12-02, from the December 1 review of 2be22642.

**Status:** OPEN. Audit, then fix route by route.

## The problem

PostgREST answers at most `max_rows` rows per request (1,000 on Supabase)
and gives no error when it stops. 2be22642 has 1,313 transactions and adds
roughly 70 a month, plus 12 months of materialized future rows per rule.

The monthly review's own reads (history, goal accounts, trends, month
ahead), the dashboard's month summary, `/api/cards/overview` and the cron's
months read now go through `selectAllRows` (keyset pages, exact count;
`src/lib/selectAllRows.ts`). 27 files under `src/app` and `src/lib` still
read `transactions`. Any of them whose filter can match more than 1,000
rows is silently wrong past that point. First suspects: an all-time read on
one account (goal balances on `/api/dashboard` and `/api/goals`), the
Timeline range, `/api/expenses` without a month, exports.

## What to do

For each read: can it exceed 1,000 rows within two years? If yes, move it
to `selectAllRows` + `afterKey`. No new code path: reuse those two.
