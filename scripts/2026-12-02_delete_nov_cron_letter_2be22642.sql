-- ---------------------------------------------------------------------------
-- 2026-12-02 — delete 2be22642's wrong November 2026 month-end letter.
--
-- WHY: the cron wrote it on 1 December from a read cut off at 1,000 rows
-- (Visa Avion $2,368 instead of $3,518.37; see commit 4d0bcf1). Lineu chose to
-- delete it so the next daily run (07:00 UTC) rewrites November with the fixed
-- code: decideReview keeps last month due on local days 1–7, and only a
-- 'cron' row settles a month — the 'manual' November refresh (bab1a773) stays.
--
-- Run in the Supabase SQL Editor AFTER 4d0bcf1 is live on Vercel and BEFORE
-- 2026-12-08 07:00 UTC (the catch-up window closes after the 7th, Toronto).
-- Scope: one row, household 2be22642 only.
-- ---------------------------------------------------------------------------

-- BEFORE — expect exactly 1 row: 2026-11, cron, created 2026-12-01 07:38:12 UTC.
SELECT id, household_id, review_month, generated_by, created_at
FROM conversations
WHERE id = 'de8048a0-979b-4ff5-b73c-52c57ae64540'
  AND household_id = '2be22642-53c5-4599-ad3b-42a076e10484';

-- BEFORE — the household's letters: expect total 7, and the fingerprint of
-- the 6 OTHER rows = 6f77aea8d370ca87527cb9c147374c23 (taken 2026-12-02).
SELECT count(*) AS total,
       md5(string_agg(id::text || '|' || coalesce(review_month, '') || '|' || coalesce(generated_by, '') || '|' || md5(messages::text), ',' ORDER BY id)
           FILTER (WHERE id <> 'de8048a0-979b-4ff5-b73c-52c57ae64540')) AS others_md5
FROM conversations
WHERE household_id = '2be22642-53c5-4599-ad3b-42a076e10484';

BEGIN;

-- Expected: DELETE 1
DELETE FROM conversations
WHERE id = 'de8048a0-979b-4ff5-b73c-52c57ae64540'
  AND household_id = '2be22642-53c5-4599-ad3b-42a076e10484'
  AND review_month = '2026-11'
  AND generated_by = 'cron';

COMMIT;

-- VERIFY — expect: target_rows 0, total 6, others_md5 6f77aea8d370ca87527cb9c147374c23
-- (unchanged), and nov_rows showing only the 'manual' refresh.
SELECT
  (SELECT count(*) FROM conversations WHERE id = 'de8048a0-979b-4ff5-b73c-52c57ae64540') AS target_rows,
  count(*) AS total,
  md5(string_agg(id::text || '|' || coalesce(review_month, '') || '|' || coalesce(generated_by, '') || '|' || md5(messages::text), ',' ORDER BY id)) AS others_md5,
  string_agg(review_month || ':' || generated_by, ', ' ORDER BY generated_by) FILTER (WHERE review_month = '2026-11') AS nov_rows
FROM conversations
WHERE household_id = '2be22642-53c5-4599-ad3b-42a076e10484';
