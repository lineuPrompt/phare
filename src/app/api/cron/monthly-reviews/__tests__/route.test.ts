import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// The cron's three hazards: an unauthenticated caller spending money, one
// household's failure abandoning the rest, and a claim that outlives a failed
// generation and blocks the retry forever.
// ---------------------------------------------------------------------------

type Resolution = { data?: unknown; error?: unknown };

let households: Resolution;
let txRows: Resolution;
let existingReviews: Resolution;
let claimResult: Resolution;
// `.update(...).select('id')` resolves to the ROWS MATCHED. An empty array is
// the real signal that the claim vanished underneath a running generation, so
// the mock has to model the data, not just the error.
let updateResult: Resolution;
/** Consumed in order; falls back to `updateResult` once empty. */
let updateResults: Resolution[] = [];
/** Every object passed to .update(), in call order. */
let updatePayloads: Record<string, unknown>[] = [];
/** Every object passed to .insert(), in call order. */
let insertPayloads: Record<string, unknown>[] = [];
let deleteError: unknown = null;
let generateThrows = false;
let guardFails = false;
let payloadMismatch = false;
let ops: string[] = [];
/** The household's local date, as businessToday would return it. */
let today = '2026-09-01';
/** Runs inside each generation — lets a test move the clock as a slow letter would. */
let onGenerate: (() => void) | null = null;
let deletedClaimIds: string[] = [];

function chain(resolution: Resolution, table: string, method: string): unknown {
  return new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return (r: (v: Resolution) => unknown) => Promise.resolve(resolution).then(r);
      return (...args: unknown[]) => {
        // Releasing a claim narrows by `.eq('id', …)`; reclaiming corpses
        // narrows by `.in('id', [...])`. Both are deletions of claim rows.
        if (method === 'delete' && (prop === 'eq' || prop === 'in')) {
          const target = args[1];
          if (Array.isArray(target)) target.forEach((id) => deletedClaimIds.push(String(id)));
          else deletedClaimIds.push(String(target));
        }
        return chain(resolution, table, method);
      };
    },
  });
}

vi.mock('@/lib/supabase-admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => {
        ops.push(`select:${table}`);
        if (table === 'households') return chain(households, table, 'select');
        if (table === 'transactions') return chain(txRows, table, 'select');
        if (table === 'conversations') return chain(existingReviews, table, 'select');
        return chain({ data: [], error: null }, table, 'select');
      },
      insert: (payload: unknown) => {
        ops.push(`insert:${table}`);
        insertPayloads.push(payload as Record<string, unknown>);
        return chain(claimResult, table, 'insert');
      },
      // Payloads and per-call results are both needed now: the takeover path
      // issues TWO updates (the compare-and-swap, then the fill), and the
      // difference between them is the whole point of the design.
      update: (payload: unknown) => {
        ops.push(`update:${table}`);
        updatePayloads.push(payload as Record<string, unknown>);
        const res = updateResults.length ? updateResults.shift()! : updateResult;
        return chain(res, table, 'update');
      },
      delete: () => { ops.push(`delete:${table}`); return chain({ error: deleteError }, table, 'delete'); },
    }),
  }),
}));

// The recurring top-up (2026-11-04): which households it ran for, in order
// with the rest of the run, and one that throws.
let topUpThrowsFor: string | null = null;
vi.mock('@/lib/recurringTopUp', () => ({
  topUpRecurringRules: async (_admin: unknown, householdId: string, day: string) => {
    ops.push(`topUp:${householdId}:${day}`);
    if (householdId === topUpThrowsFor) throw new Error('recurring_items read failed: boom');
    return { rules: 2, topped: 1, inserted: 3, errors: [] };
  },
}));

vi.mock('@/lib/householdTimezone', () => ({ getHouseholdTimezone: async () => 'America/Toronto' }));
// Spreads the real module rather than replacing it wholesale. This used to be
// `vi.mock('@/lib/dateHelpers', () => ({ businessToday: ... }))`, which was
// safe when the mocked module held only date helpers. '@phare/core' is a
// barrel of ~40 exports, so replacing it entirely would leave every other
// core symbol in this route's graph undefined. Intent is unchanged: pin
// businessToday, leave everything else real.
vi.mock('@phare/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@phare/core')>();
  return { ...actual, businessToday: () => today };
});
vi.mock('@/lib/monthlyReviewService', () => ({
  generateMonthlyReview: async () => {
    ops.push('generate');
    onGenerate?.();
    if (generateThrows) throw new Error('anthropic down');
    if (payloadMismatch) {
      const { ReviewPayloadMismatchError } = await import('@/lib/reviewPayloadCheck');
      throw new ReviewPayloadMismatchError([{ field: 'cards[Visa Avion].spent', payload: 2368, ledger: 3518.37 }]);
    }
    if (guardFails) {
      // From the module the route itself loads, so instanceof holds.
      const { LetterGuardError } = await import('@/lib/letterGuards');
      throw new LetterGuardError(['$2,451'], []);
    }
    return { topRecommendation: 'rec', reviewText: 'text' };
  },
}));

async function runCron(auth = 'Bearer test-secret') {
  const { GET } = await import('../route');
  return GET(new Request('http://localhost/api/cron/monthly-reviews', {
    headers: auth ? { authorization: auth } : {},
  }));
}

describe('monthly review cron', () => {
  beforeEach(() => {
    vi.resetModules();
    ops = [];
    deletedClaimIds = [];
    deleteError = null;
    generateThrows = false;
    guardFails = false;
    payloadMismatch = false;
    today = '2026-09-01';
    onGenerate = null;
    topUpThrowsFor = null;
    vi.restoreAllMocks();
    process.env.CRON_SECRET = 'test-secret';
    households = { data: [{ id: 'hh1', locale: 'en' }], error: null };
    // Data in August, the month reviewed on 1 September.
    txRows = { data: ['2026-07', '2026-08'].map((m) => ({ date: `${m}-15` })), error: null };
    existingReviews = { data: [], error: null };
    claimResult = { data: { id: 'claim-1' }, error: null };
    updateResult = { data: [{ id: 'claim-1' }], error: null };
    updateResults = [];
    updatePayloads = [];
    insertPayloads = [];
  });

  /** A review that was actually written — two messages, not an empty claim. */
  const filledReview = (month: string, createdAt = '2026-09-01T07:00:00Z') => ({
    id: `conv-${month}`,
    review_month: month,
    messages: [{ type: 'top_recommendation' }, { type: 'monthly_review' }],
    created_at: createdAt,
    generated_by: 'cron',
  });

  /** A real letter the FAMILY generated mid-month. Provisional, not canonical. */
  const manualReview = (month: string, createdAt = '2026-08-14T12:00:00Z') => ({
    id: `manual-${month}`,
    review_month: month,
    messages: [{ type: 'top_recommendation' }, { type: 'monthly_review' }],
    created_at: createdAt,
    generated_by: 'manual',
  });

  // --- authentication -----------------------------------------------------

  it('refuses without the bearer secret — this endpoint spends money', async () => {
    const res = await runCron('');
    expect(res.status).toBe(401);
    expect(ops).not.toContain('generate');
  });

  it('refuses a wrong secret', async () => {
    expect((await runCron('Bearer wrong')).status).toBe(401);
    expect(ops).not.toContain('generate');
  });

  it('refuses to run at all when CRON_SECRET is unset', async () => {
    delete process.env.CRON_SECRET;
    expect((await runCron()).status).toBe(503);
  });

  // --- the happy path -----------------------------------------------------

  it('claims BEFORE generating', async () => {
    await runCron();
    expect(ops.indexOf('insert:conversations')).toBeLessThan(ops.indexOf('generate'));
  });

  it('generates for a due household and fills the claim', async () => {
    const json = await (await runCron()).json();
    expect(json.generated).toBe(1);
    expect(json.outcomes[0]).toMatchObject({ status: 'generated', month: '2026-08' });
    expect(ops).toContain('update:conversations');
  });

  // --- the recurring top-up (2026-11-04) ----------------------------------

  it('tops up every household, on its own today, before any letter is written', async () => {
    households = { data: [{ id: 'hh1', locale: 'en' }, { id: 'hh2', locale: 'fr' }], error: null };
    const json = await (await runCron()).json();
    expect(ops.filter((o) => o.startsWith('topUp:'))).toEqual(['topUp:hh1:2026-09-01', 'topUp:hh2:2026-09-01']);
    expect(ops.indexOf('topUp:hh2:2026-09-01')).toBeLessThan(ops.indexOf('generate'));
    expect(json.topUps).toEqual([
      { householdId: 'hh1', inserted: 3, errors: [] },
      { householdId: 'hh2', inserted: 3, errors: [] },
    ]);
  });

  it('a household whose top-up fails is reported, and still gets its letter', async () => {
    topUpThrowsFor = 'hh1';
    const json = await (await runCron()).json();
    expect(json.topUps).toEqual([{ householdId: 'hh1', inserted: 0, errors: ['recurring_items read failed: boom'] }]);
    expect(json.generated).toBe(1);
  });

  // --- idempotency --------------------------------------------------------

  it('a 23505 on the claim is not an error — another run won', async () => {
    claimResult = { data: null, error: { code: '23505', message: 'duplicate key' } };
    const json = await (await runCron()).json();
    expect(json.outcomes[0].status).toBe('claimed_by_other');
    expect(ops).not.toContain('generate');
  });

  it('skips a month already generated without even claiming', async () => {
    existingReviews = { data: [filledReview('2026-08')], error: null };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'already_generated' });
    expect(ops).not.toContain('insert:conversations');
  });

  // --- the failure delete-on-failure CANNOT cover --------------------------
  // A killed function (platform timeout, OOM) never reaches the catch, so its
  // empty claim survives. Every later run then reports `claimed_by_other`,
  // which reads exactly like healthy idempotency while the household silently
  // never receives that month.

  it('reclaims an empty claim left by a killed run, and generates', async () => {
    existingReviews = {
      data: [{
        id: 'corpse-1',
        review_month: '2026-08',
        messages: [],
        created_at: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
      }],
      error: null,
    };
    const json = await (await runCron()).json();

    expect(deletedClaimIds).toContain('corpse-1');
    // And the month must NOT read as already_generated afterwards.
    expect(json.outcomes[0]).toMatchObject({ status: 'generated', month: '2026-08' });
  });

  it('leaves a RECENT empty claim alone — that is a live generation', async () => {
    // The whole risk of the reclaim: a run still inside its own maxDuration
    // must not have the row deleted out from under it by an overlapping run.
    existingReviews = {
      data: [{
        id: 'inflight-1',
        review_month: '2026-08',
        messages: [],
        created_at: new Date(Date.now() - 60 * 1000).toISOString(),
      }],
      error: null,
    };
    const json = await (await runCron()).json();

    expect(deletedClaimIds).not.toContain('inflight-1');
    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'already_generated' });
    expect(ops).not.toContain('generate');
  });

  it('does not reclaim a FILLED claim however old it is', async () => {
    existingReviews = { data: [filledReview('2026-08', '2020-01-01T00:00:00Z')], error: null };
    const json = await (await runCron()).json();
    expect(deletedClaimIds).not.toContain('conv-2026-08');
    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'already_generated' });
  });

  it('reports claim_reclaimed rather than a false success when the update matches nothing', async () => {
    // Our claim was reclaimed as a corpse mid-generation and another run owns
    // the month. The text went nowhere, so reporting `generated` would be a lie.
    updateResult = { data: [], error: null };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'claim_reclaimed' });
    expect(json.generated).toBe(0);
  });

  // --- THE failure mode this design creates -------------------------------

  it('RELEASES the claim when generation fails', async () => {
    // Without this the empty claim satisfies the uniqueness check forever, and
    // the household silently never receives that month — a permanent failure
    // manufactured from a transient one.
    generateThrows = true;
    const json = await (await runCron()).json();

    expect(deletedClaimIds).toContain('claim-1');
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'generation_failed' });
  });

  it('a letter that failed its guards releases the claim and is reported as guard_failed', async () => {
    // Nothing is saved; the run's report says why this household has no
    // letter, distinct from the AI being down.
    guardFails = true;
    const json = await (await runCron()).json();

    expect(deletedClaimIds).toContain('claim-1');
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'guard_failed' });
  });

  it('a payload that disagreed with the ledger releases the claim and is reported as payload_mismatch (2026-12-02)', async () => {
    payloadMismatch = true;
    const json = await (await runCron()).json();

    expect(deletedClaimIds).toContain('claim-1');
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'payload_mismatch' });
  });

  it('reports claim_stuck when the release ITSELF fails', async () => {
    // The one case needing a human, so it must be distinguishable in the body
    // and not collapsed into a generic failure.
    generateThrows = true;
    deleteError = { message: 'db down' };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'claim_stuck' });
  });

  it('claim_stuck logs the GENERATION error too, not just the cleanup error', async () => {
    // Knowing which row to delete does not tell you whether deleting it helps.
    // Dropping genErr here loses the only record of why generation failed.
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    generateThrows = true;
    deleteError = { message: 'db down' };
    await runCron();

    const stuckCall = spy.mock.calls.find((c) => String(c[0]).includes('COULD NOT BE RELEASED'));
    expect(stuckCall).toBeDefined();
    const logged = stuckCall!
      .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    expect(logged).toContain('anthropic down'); // the generation error
    expect(logged).toContain('db down');        // the cleanup error
    spy.mockRestore();
  });

  // --- isolation and eligibility ------------------------------------------

  it('one household failing does not stop the others', async () => {
    households = { data: [{ id: 'hh1', locale: 'en' }, { id: 'hh2', locale: 'fr' }], error: null };
    generateThrows = true;
    const json = await (await runCron()).json();
    // Both were attempted, neither abandoned the sweep.
    expect(json.checked).toBe(2);
    expect(json.failed).toBe(2);
  });

  it('generates for a household with only ONE month of data', async () => {
    // The reversal: a family invited in November must not wait until February.
    txRows = { data: [{ date: '2026-08-15' }], error: null };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'generated', month: '2026-08' });
  });

  it('skips a household with no data for the reviewed month, without claiming', async () => {
    // July rows say nothing about August.
    txRows = { data: [{ date: '2026-07-15' }], error: null };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'no_data_for_month' });
    expect(ops).not.toContain('insert:conversations');
  });

  // --- a manual row must not consume the month ------------------------------
  // A family who pressed Regenerate on 14 August has a real letter for
  // '2026-08' describing half a month. The month-end letter gets its OWN row
  // (2026-11-02): the refresh is never read, replaced, emptied or deleted, and
  // both stay in the archive. Before, the cron took the refresh's row over, and
  // a failed or killed takeover left the mid-month draft as the month's letter
  // for good.

  it('a manual refresh for the month does not settle it: a NEW cron row is inserted beside it', async () => {
    existingReviews = { data: [manualReview('2026-08')], error: null };
    const json = await (await runCron()).json();

    expect(json.outcomes[0]).toMatchObject({ status: 'generated', month: '2026-08' });
    expect(insertPayloads).toHaveLength(1);
    expect(insertPayloads[0]).toMatchObject({ review_month: '2026-08', generated_by: 'cron', messages: [] });
    // The only update fills the NEW claim; nothing relabels the refresh.
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0]).toHaveProperty('messages');
    expect(updatePayloads[0]).not.toHaveProperty('generated_by');
  });

  it('a failed generation deletes only its own empty claim, never the refresh', async () => {
    existingReviews = { data: [manualReview('2026-08')], error: null };
    generateThrows = true;
    const json = await (await runCron()).json();

    expect(deletedClaimIds).toEqual(['claim-1']);
    expect(updatePayloads).toEqual([]);
    expect(json.outcomes[0]).toMatchObject({ status: 'failed', reason: 'generation_failed' });
  });

  it('a missed month is retried on the 3rd (catch-up), and not on the 8th', async () => {
    today = '2026-09-03';
    const due = await (await runCron()).json();
    expect(due.outcomes[0]).toMatchObject({ status: 'generated', month: '2026-08' });

    vi.resetModules();
    ops = [];
    today = '2026-09-08';
    const late = await (await runCron()).json();
    expect(late.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'outside_catch_up_window' });
    expect(ops).not.toContain('generate');
  });

  it('past the run budget, the remaining households are deferred and never started', async () => {
    households = { data: [{ id: 'hh1', locale: 'en' }, { id: 'hh2', locale: 'en' }], error: null };
    // hh1's letter takes 241 seconds: the budget is spent when hh2 comes up.
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    onGenerate = () => { now += 241_000; };
    const json = await (await runCron()).json();

    expect(json.outcomes).toEqual([
      expect.objectContaining({ householdId: 'hh1', status: 'generated' }),
      { householdId: 'hh2', status: 'deferred', reason: 'run_budget_spent' },
    ]);
    expect(ops.filter((o) => o === 'generate')).toHaveLength(1);
  });

  it('a CRON row for the month still settles it — no rewrite, no second call', async () => {
    existingReviews = { data: [filledReview('2026-08')], error: null };
    const json = await (await runCron()).json();

    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'already_generated' });
    expect(ops).not.toContain('generate');
  });

  it('a legacy row with no generated_by settles the month, like a cron row', async () => {
    // Rows written before the column existed. Treating them as manual would
    // regenerate and bill for months that were already delivered.
    existingReviews = {
      data: [{ ...filledReview('2026-08'), generated_by: null }],
      error: null,
    };
    const json = await (await runCron()).json();
    expect(json.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'already_generated' });
  });

  it('stamps its own rows as cron', async () => {
    await runCron();
    const inserted = insertPayloads[0];
    expect(inserted).toMatchObject({ generated_by: 'cron', review_month: '2026-08' });
  });

  it('returns 200 even when households failed — a non-2xx would re-sweep everyone', async () => {
    generateThrows = true;
    const res = await runCron();
    expect(res.status).toBe(200);
  });
});
