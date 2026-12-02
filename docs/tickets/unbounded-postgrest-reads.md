# Unbounded reads stop at 1,000 rows without saying so

**Filed** 2026-12-02. **Status:** FIXED 2026-12-02 (uncommitted until Lineu commits).

PostgREST answers at most 1,000 rows per request and gives no error. Every
multi-row `transactions` read now goes through `selectAllTransactions`
(src/lib/selectAllRows.ts: keyset pages by id, exact count). Reads that can
return at most one row (`single`, `maybeSingle`, `limit(1)`, head counts,
lookups by `id` or `transfer_peer_id`) stay as they were.
`src/lib/__tests__/transactionsReadsPaged.test.ts` fails on any new unpaged
read in `src/`, `apps/mobile/src` or `packages/core/src`.

Already short for 2be22642 (1,313 rows) before the fix: the CSV export
(1,000 of 1,313 rows), the internal reconcile months list, and the monthly
review (fixed in 4d0bcf1).

Mobile never reads the table directly; it calls the web routes fixed here.

Not tested at the boundary, because neither can pass 1,000 rows:
- save-plan's `goal transfers` read only covers accounts already confirmed
  to hold zero rows.
- `ensureBridgesForWindow`'s existing-bridge read returns one row per card
  per month.
