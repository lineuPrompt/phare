import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase-admin';
import { businessToday } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';
import { decideReview } from '@/lib/reviewSchedule';
import { generateMonthlyReview } from '@/lib/monthlyReviewService';
import { LetterGuardError } from '@/lib/letterGuards';
import { ReviewPayloadMismatchError } from '@/lib/reviewPayloadCheck';
import { selectAllRows, afterKey } from '@/lib/selectAllRows';
import { topUpRecurringRules } from '@/lib/recurringTopUp';

// ---------------------------------------------------------------------------
// GET /api/cron/monthly-reviews — month-end review generation.
//
// SCHEDULE: DAILY AT 07:00 UTC — and this is a CONSTRAINT, not a preference.
//
// Vercel Hobby permits daily cron jobs only. The original hourly schedule
// (0 * * * *) was rejected at deployment VALIDATION, which silently blocked
// five consecutive deployments — no build ran at all, so it did not look like a
// cron problem. If this ever needs to be finer-grained again, that is a Vercel
// Pro decision ($20/mo), not a code change.
//
// WHY ONE DAILY RUN IS CORRECT FOR CANADA. 07:00 UTC lands in the small hours
// across every Canadian zone:
//
//     zone           summer (DST)          winter (standard)
//     Pacific        00:00 same day        23:00 PREVIOUS day
//     Mountain       01:00                 00:00
//     Central        02:00                 01:00
//     Eastern        03:00                 02:00
//     Atlantic       04:00                 03:00
//     Newfoundland   04:30                 03:30
//
// Note the Pacific winter row: 07:00 UTC is 23:00 the day BEFORE. That does not
// break anything — the run whose local date is the 1st simply arrives one UTC
// day later, landing at 23:00 on the 1st in Vancouver. Verified by simulating a
// full year at both offsets: every zone gets EXACTLY ONE run per month whose
// local date is the 1st. Never zero, never two.
//
// THIS IS CORRECT FOR CANADA ONLY. The whole scheme depends on the country
// spanning roughly UTC-8 to UTC-2:30, so a single instant is "the small hours"
// everywhere in it. Serving households outside that span would need either a
// second daily run at a complementary hour, or hourly on Vercel Pro. Adding a
// non-Canadian household without doing one of those would silently skip them —
// their local date would never be the 1st when the job fires.
//
// THE PER-HOUSEHOLD CHECK STAYS regardless. Asking "is it the 1st where THIS
// family lives?" is what makes a single daily run CORRECT rather than
// coincidentally right for the current schedule — and it is what will keep this
// honest if the schedule ever changes. Without it, a daily UTC job would
// generate a Vancouver household's July review at 4pm on 31 July, narrating a
// month still in progress as though it had ended.
//
// AUTHENTICATED. Without CRON_SECRET this is a public endpoint that spends
// money on demand: each household it processes makes two Anthropic calls on the
// most expensive prompts in the app.
//
// PRO GATE AND QUOTA DO NOT APPLY HERE, deliberately. Entitlement asks who may
// REQUEST a review; a scheduled one is not requested. And the quota bounds what
// a user may spend on demand — a monthly generation must not eat the four
// refreshes a household paid for. Both stay in POST /api/regenerate-plan.
//
// IDEMPOTENCY IS A CLAIM, NOT A LOOK. The row is inserted BEFORE generating, so
// the unique index on (household_id, review_month, generated_by) is what serialises two
// overlapping runs: the insert either wins or raises 23505. A read-then-write
// check would leave a window in which both runs see "not generated" and both
// pay for a generation.
//
// AND THE CLAIM IS DELETED IF GENERATION FAILS. Without that, a transient
// Anthropic error leaves a claim with no content that BLOCKS THE RETRY
// FOREVER — the household silently never receives that month, and nothing
// surfaces it. This is the failure mode the claim-first design creates, and
// deleting on failure is the price of it.
//
// BUT DELETE-ON-FAILURE ONLY COVERS FAILURES WE LIVE TO HANDLE. If the function
// is KILLED mid-generation — platform timeout, OOM — no catch runs, and the
// empty claim survives exactly as if it had never been guarded. Every later run
// then hits 23505 and reports `claimed_by_other`, which is indistinguishable in
// the logs from healthy idempotency, so the household silently never gets that
// month. Two Sonnet calls at 40–90s under a platform ceiling that may sit below
// the maxDuration declared here makes that a live risk, not a theoretical one.
//
// SO AN EMPTY CLAIM EXPIRES. A row with `messages = []` older than
// STUCK_CLAIM_MS is a corpse, not a claim: the next run deletes it and proceeds.
// See the constant for why the threshold is where it is.
// ---------------------------------------------------------------------------

export const maxDuration = 300;

// How long an empty claim may sit before the next run treats it as abandoned.
//
// The floor is the longest a LEGITIMATE generation can hold an empty claim, and
// that is bounded by the function's own lifetime — maxDuration, 300s above. The
// ceiling is the gap between runs: on a daily cron, any threshold under 24h
// behaves identically for the scheduled path, because the next run is a day
// later either way. The threshold therefore only bites when two runs overlap
// closely — a double-pressed Run button, a manual curl beside the cron.
//
// That makes the choice one-sided: too tight reclaims live work, too loose costs
// nothing anyone observes. 30 minutes is 6× the maxDuration ceiling and still
// far inside the daily gap.
const STUCK_CLAIM_MS = 30 * 60 * 1000;

// THE RUN STOPS STARTING HOUSEHOLDS AFTER THIS (2026-11-02). Households are
// written one after another, each with two long model calls, so with enough of
// them due the platform kills the function at maxDuration partway through one.
// Stopping at 240s leaves a household's own generation the remaining minute
// to finish inside the 300s ceiling. Those not reached are reported
// 'deferred' and picked up by the next daily run: decideReview keeps last
// month due until CATCH_UP_LAST_DAY.
const RUN_BUDGET_MS = 240 * 1000;

type TopUpOutcome = { householdId: string; inserted: number; errors: string[] };

type Outcome = {
  householdId: string;
  status: 'generated' | 'skipped' | 'claimed_by_other' | 'failed' | 'deferred';
  month?: string;
  reason?: string;
};

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('Cron monthly-reviews — CRON_SECRET is not set; refusing to run');
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  // Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`.
  const auth = request.headers.get('authorization');
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const admin = createAdminClient();
  const outcomes: Outcome[] = [];
  const topUps: TopUpOutcome[] = [];
  const startedAt = Date.now();

  try {
    const { data: households, error } = await admin
      .from('households')
      .select('id, locale');

    if (error) {
      console.error('Cron monthly-reviews — could not list households:', error);
      return NextResponse.json({ error: 'household_list_failed' }, { status: 503 });
    }

    // ---- RECURRING TOP-UP, EVERY HOUSEHOLD, BEFORE ANY LETTER (2026-11-04) --
    // Keeps each active recurring rule 12 months ahead (recurringTopUp.ts):
    // rows were written once at creation and ran out after a year. First, so
    // a letter written below reads a ledger that is already complete; in this
    // daily job rather than a second cron entry, because a cron entry Vercel
    // Hobby refuses blocks every deployment (see SCHEDULE above). A household
    // whose top-up fails is reported and still gets its letter.
    for (const household of (households ?? []) as { id: string }[]) {
      try {
        const today = businessToday(await getHouseholdTimezone(admin, household.id));
        const result = await topUpRecurringRules(admin, household.id, today);
        if (result.inserted > 0 || result.errors.length > 0) {
          topUps.push({ householdId: household.id, inserted: result.inserted, errors: result.errors });
        }
      } catch (err) {
        topUps.push({ householdId: household.id, inserted: 0, errors: [err instanceof Error ? err.message : String(err)] });
      }
    }
    if (topUps.some((t) => t.errors.length > 0)) {
      console.error('Cron monthly-reviews — recurring top-up failures:', JSON.stringify(topUps.filter((t) => t.errors.length > 0)));
    }

    for (const household of (households ?? []) as { id: string; locale: string | null }[]) {
      const householdId = household.id;

      // Out of time: report the rest as deferred, never start one that the
      // platform would kill halfway (see RUN_BUDGET_MS).
      if (Date.now() - startedAt > RUN_BUDGET_MS) {
        outcomes.push({ householdId, status: 'deferred', reason: 'run_budget_spent' });
        continue;
      }

      // PER-HOUSEHOLD ISOLATION. One family's failure must never stop the rest:
      // a bare Promise.all or an unguarded loop would abandon every household
      // after the first error, with no record of where it stopped.
      try {
        const timezone = await getHouseholdTimezone(admin, householdId);
        const localToday = businessToday(timezone);

        // Months with real ledger data, for the SAME threshold the coaching
        // layer uses. A second definition of "enough history" would drift from
        // the one the review's own prose is built on.
        // Every row, paged (selectAllRows, 2026-12-02): a single request
        // stopped at 1,000 of 2be22642's 1,313 rows without saying so.
        const txMonths = await selectAllRows<{ id: string; date: string }>('transaction months', (afterId) =>
          afterKey(
            admin
              .from('transactions')
              .select('id, date', { count: 'exact' })
              .eq('household_id', householdId),
            afterId
          )
        );

        const monthsWithData = new Set(txMonths.map((t) => t.date.slice(0, 7)));
        const history = [...monthsWithData].map((month) => ({ month, hasRealData: true }));

        // ---- RECLAIM CORPSES BEFORE DECIDING ------------------------------
        // An empty claim past STUCK_CLAIM_MS is the wreckage of a run that was
        // killed before its catch could release it. Left alone it satisfies the
        // uniqueness check forever, so this has to happen BEFORE the months are
        // handed to decideReview — otherwise the corpse reads as
        // `already_generated` and the claim insert is never reached.
        const { data: existing } = await admin
          .from('conversations')
          .select('id, review_month, messages, created_at, generated_by')
          .eq('household_id', householdId)
          .not('review_month', 'is', null);

        const existingRows = (existing ?? []) as {
          id: string;
          review_month: string;
          messages: unknown[] | null;
          created_at: string;
          generated_by: string | null;
        }[];

        const corpseCutoff = Date.now() - STUCK_CLAIM_MS;
        const corpses = existingRows.filter(
          (r) => (r.messages?.length ?? 0) === 0 && Date.parse(r.created_at) < corpseCutoff
        );

        // Ids actually removed. A corpse whose delete FAILS stays in
        // existingReviewMonths on purpose: reporting `already_generated` is
        // less confusing than walking into a 23505 we already predicted.
        const reclaimedIds = new Set<string>();

        if (corpses.length > 0) {
          const ids = corpses.map((c) => c.id);
          const { error: reclaimErr } = await admin
            .from('conversations')
            .delete()
            .in('id', ids);

          if (reclaimErr) {
            console.error(
              'Cron monthly-reviews — found abandoned empty claim(s) but could not delete them. ' +
              'These BLOCK their month until removed by hand:',
              householdId, corpses.map((c) => `${c.id}@${c.review_month}`), reclaimErr
            );
          } else {
            ids.forEach((id) => reclaimedIds.add(id));
            // Error level on purpose. The row is unblocked, but a generation
            // died without ever logging why, and this line is the only record
            // that it happened at all. It also warns that months OTHER than
            // last month are not regenerated by this sweep — the cron only ever
            // targets previousMonthOf(today), so an older reclaimed month stays
            // missing until someone backfills it.
            console.error(
              'Cron monthly-reviews — RECLAIMED abandoned empty claim(s); a previous run was ' +
              'killed mid-generation without releasing them:',
              householdId, corpses.map((c) => `${c.id}@${c.review_month}`)
            );
          }
        }

        const liveRows = existingRows.filter((r) => !reclaimedIds.has(r.id));

        // A MANUAL ROW DOES NOT SETTLE ITS MONTH. Someone who pressed
        // Regenerate on 14 August has a real letter for '2026-08', but it
        // describes half a month. Only 'cron' rows, and legacy rows predating
        // the column, settle a month. The month-end letter has its OWN row
        // (2026-11-02, unique on household, month AND generated_by): the
        // refresh is never touched and both stay in the archive.
        const existingReviewMonths = liveRows
          .filter((r) => r.generated_by !== 'manual')
          .map((r) => r.review_month);

        const decision = decideReview({ householdId, localToday, history, existingReviewMonths });
        if (!decision.due) {
          outcomes.push({ householdId, status: 'skipped', reason: decision.reason });
          continue;
        }

        const month = decision.month;

        // ---- THE CLAIM ----------------------------------------------------
        // Insert an empty 'cron' row. The unique index on (household_id,
        // review_month, generated_by) is the lock: the insert either wins or
        // raises 23505. A manual refresh for the same month is a different
        // row and is never read, emptied or replaced here.
        const { data: claim, error: claimErr } = await admin
          .from('conversations')
          .insert({
            household_id: householdId,
            // No author: a scheduled review is not written by a member, and
            // recording one would be a small lie. conversations.user_id is
            // already nullable (ON DELETE SET NULL against users).
            user_id: null,
            type: 'monthly_review',
            review_month: month,
            messages: [],
            generated_by: 'cron',
          })
          .select('id')
          .single();

        if (claimErr) {
          // 23505 — another run already claimed this month. Not an error:
          // exactly what the claim is for.
          if ((claimErr as { code?: string }).code === '23505') {
            outcomes.push({ householdId, status: 'claimed_by_other', month });
            continue;
          }
          console.error('Cron monthly-reviews — claim failed:', householdId, month, claimErr);
          outcomes.push({ householdId, status: 'failed', month, reason: 'claim_failed' });
          continue;
        }
        const claimId: string = claim.id;

        // ---- Generate, and release the claim if it fails ------------------
        try {
          const { topRecommendation, reviewText } = await generateMonthlyReview({
            supabase: admin,
            householdId,
            locale: household.locale === 'fr' ? 'fr' : 'en',
            timezone,
            // THE SAME `month` THE CLAIM WAS FILED UNDER. The service used to
            // derive its own window from the current calendar month, so this
            // run — at 07:00 on the 1st — produced a letter about the month
            // that had just STARTED and stored it as the month that had just
            // ended. The row was labelled correctly and read wrongly.
            reviewMonth: month,
            userId: null,
            lettersClient: admin,
          });

          const locale = household.locale === 'fr' ? 'fr' : 'en';
          const { data: filled, error: fillErr } = await admin
            .from('conversations')
            .update({
              messages: [
                { role: 'assistant', type: 'top_recommendation', content: topRecommendation, locale },
                { role: 'assistant', type: 'monthly_review', content: reviewText, locale },
              ],
              // The date the page shows for this letter: when the text was
              // written, not when the empty claim was inserted.
              created_at: new Date().toISOString(),
            })
            .eq('id', claimId)
            .select('id');

          if (fillErr) throw new Error(`could not write review text: ${fillErr.message}`);

          // ZERO ROWS UPDATED — our claim was reclaimed as a corpse while this
          // generation was still running, and an overlapping run now owns the
          // month. Nothing is lost or duplicated: the unique index still allows
          // only one row, and the run that reclaimed it writes the review. But
          // without this check the update silently matches nothing and we
          // report `generated` for text that went nowhere.
          if (!filled || filled.length === 0) {
            console.error(
              'Cron monthly-reviews — claim %s was reclaimed while this run was still generating; ' +
              'the review text was discarded and an overlapping run owns %s:',
              claimId, month, householdId
            );
            outcomes.push({ householdId, status: 'failed', month, reason: 'claim_reclaimed' });
          } else {
            outcomes.push({ householdId, status: 'generated', month });
          }
        } catch (genErr) {
          // RELEASE THE CLAIM: delete the empty row. Left behind, it satisfies
          // the uniqueness check on every future run, so the household would
          // never receive this month — a permanent failure made from a
          // transient one. The next daily run retries (CATCH_UP_LAST_DAY).
          const { error: cleanupErr } = await admin
            .from('conversations')
            .delete()
            .eq('id', claimId);

          if (cleanupErr) {
            // The one case needing a human: the claim survives and will block
            // retries until it is fixed by hand.
            // BOTH errors. cleanupErr says the row is stuck; genErr says why
            // the generation failed in the first place — and that is the one
            // you need to know whether a retry will work. Logging only the
            // cleanup failure tells you which row to fix and nothing about
            // whether fixing it helps.
            //
            console.error(
              'Cron monthly-reviews — GENERATION FAILED AND CLAIM COULD NOT BE RELEASED. ' +
              'Row %s, month %s: DELETE the row (it is an empty claim), or this household ' +
              'never gets that month. Generation error:',
              claimId, month,
              genErr, '| Cleanup error:', cleanupErr
            );
            outcomes.push({ householdId, status: 'failed', month, reason: 'claim_stuck' });
          } else {
            console.error('Cron monthly-reviews — generation failed, claim released:', householdId, month, genErr);
            // A letter that failed its figure or name guard twice is its own
            // outcome, so the run's report says why this household has no
            // letter; the review_guard_failed event holds the figures.
            outcomes.push({
              householdId,
              status: 'failed',
              month,
              // payload_mismatch: the review's figures disagreed with the
              // dashboard or the Cards page, so nothing was sent to the model.
              reason: genErr instanceof ReviewPayloadMismatchError
                ? 'payload_mismatch'
                : genErr instanceof LetterGuardError ? 'guard_failed' : 'generation_failed',
            });
          }
        }
      } catch (householdErr) {
        console.error('Cron monthly-reviews — household threw:', householdId, householdErr);
        outcomes.push({ householdId, status: 'failed', reason: 'unexpected' });
      }
    }

    const generated = outcomes.filter((o) => o.status === 'generated').length;
    const failed = outcomes.filter((o) => o.status === 'failed').length;

    // A SUCCESSFUL SWEEP MUST LEAVE A TRACE. The outcomes array only ever
    // existed in the response body, which nothing reads on the scheduled path —
    // so a healthy run and a run that skipped every household for the wrong
    // reason looked identical in Vercel's logs: one 200 and a duration.
    console.log(
      'Cron monthly-reviews —',
      JSON.stringify({ checked: outcomes.length, generated, failed, outcomes, topUps })
    );

    // Always 200 once authenticated: a non-2xx makes Vercel retry the WHOLE
    // sweep, re-walking every household to re-skip them. Per-household failures
    // are reported in the body and logged, and the claim design makes the next
    // scheduled run the natural retry.
    return NextResponse.json({ ok: true, checked: outcomes.length, generated, failed, outcomes, topUps });
  } catch (err) {
    console.error('Cron monthly-reviews — sweep threw:', err);
    return NextResponse.json({ error: 'sweep_failed', outcomes, topUps }, { status: 500 });
  }
}
