import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeFakeCardSupabase, type Row } from '@/app/api/card-envelope/__tests__/fakeCardSupabase';
import { recordedEvents } from '../../test/eventWriterDouble';
import { buildFallbackTopRecommendation } from '@/lib/coachingHelpers';

// ---------------------------------------------------------------------------
// 2be22642's December 1 review (November 2026), 2026-12-02. Three failures:
//
//   1. The review's history read (August 2026 to October 2027) held 1,104
//      rows; PostgREST returned the first 1,000 and said nothing. The letter
//      narrated Visa Avion at $2,368 "under its goal" (the Cards page: $3,518.37,
//      over), Costco Lineu at $813.93 ($959.25), Costco Julia at $0 ($740.42).
//   2. Nothing compared the payload with the dashboard or the Cards page
//      before the model saw it.
//   3. The top recommendation's draft held "{{DEBT_PAYMENT}}" with no debt
//      to fill it; code swapped in "couldn't be generated safely", which
//      passed the figure check and was saved.
//   4. (Regenerate) last month's letter was read with the member's session,
//      which has no privilege on conversations: "permission denied", 500.
// ---------------------------------------------------------------------------

const createMock = vi.fn();
vi.mock('@/lib/anthropic', () => ({
  anthropic: { messages: { create: (...a: unknown[]) => createMock(...a) } },
}));

// The real check, unless a test replaces it.
const hooks = vi.hoisted(() => ({ check: null as null | ((...a: unknown[]) => unknown), checkArgs: [] as unknown[] }));
vi.mock('@/lib/reviewPayloadCheck', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/reviewPayloadCheck')>();
  return {
    ...real,
    checkPayloadAgainstLedger: (...a: Parameters<typeof real.checkPayloadAgainstLedger>) => {
      hooks.checkArgs.push(a[0]);
      return hooks.check ? hooks.check(...a) : real.checkPayloadAgainstLedger(...a);
    },
  };
});

const HH = 'hh-1';
const CHQ = 'chq';
const VISA = 'visa';

const tx = (id: string, account_id: string, date: string, amount: number, type: string, extra: Row = {}): Row =>
  ({ id, household_id: HH, account_id, date, amount, type, transfer_peer_id: null, recurring_item_id: null, description: null, category_id: null, is_bridge: false, ...extra });

function seed(): Record<string, Row[]> {
  return {
    accounts: [
      { id: CHQ, household_id: HH, name: 'Chequing', type: 'chequing', goal_target: null, goal_target_date: null, is_sinking_fund: false, statement_close_day: null },
      { id: VISA, household_id: HH, name: 'Visa Avion', type: 'credit_card', goal_target: null, goal_target_date: null, is_sinking_fund: false, statement_close_day: 27, payment_day: 17 },
    ],
    transactions: [
      // 1,100 materialized future rows FIRST: a single request capped at
      // 1,000 returns these and never reaches the card's cycle below.
      ...Array.from({ length: 1100 }, (_, i) => tx(`a-future-${String(i).padStart(4, '0')}`, CHQ, '2027-03-15', 1, 'expense')),
      tx('n-income', CHQ, '2026-11-02', 5000, 'income'),
      tx('n-bill', CHQ, '2026-11-03', 6000, 'expense'),
      // Visa Avion's November cycle (Oct 28 – Nov 27): $3,518.37.
      tx('z-visa-1', VISA, '2026-10-30', 2000, 'expense'),
      tx('z-visa-2', VISA, '2026-11-20', 1518.37, 'expense'),
    ],
    monthly_goals: [{ household_id: HH, account_id: VISA, month: '2026-11-01', card_goal: 3000 }],
    card_envelope_items: [],
    sinking_funds: [],
    recurring_items: [],
    categories: [],
    account_balance_anchors: [],
    conversations: [],
  };
}

const ai = (text: string) => ({ content: [{ type: 'text', text }] });
const plan = (topRecommendation: string) => ai(JSON.stringify({ lineClassifications: [], topRecommendation }));

async function run(opts: { locale?: 'en' | 'fr'; store?: Record<string, Row[]>; letters?: Record<string, Row[]> } = {}) {
  const { generateMonthlyReview } = await import('@/lib/monthlyReviewService');
  const { client } = makeFakeCardSupabase(opts.store ?? seed(), { maxRows: 1000 });
  const letters = opts.letters ? makeFakeCardSupabase(opts.letters).client : client;
  const result = await generateMonthlyReview({
    supabase: client as never,
    lettersClient: letters as never,
    householdId: HH,
    locale: opts.locale ?? 'en',
    timezone: 'America/Toronto',
    reviewMonth: '2026-11',
    userId: null,
  });
  const reviewCall = createMock.mock.calls.find((c) => (c[0].messages[0].content as string).includes('Their plan:\n'));
  const prompt = reviewCall![0].messages[0].content as string;
  const payload = JSON.parse(prompt.slice(prompt.indexOf('Their plan:\n') + 12, prompt.indexOf('\n\nWrite ')));
  return { result, payload };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T07:37:00Z')); // the cron's run: 02:37 in Toronto
  createMock.mockReset();
  hooks.check = null;
  hooks.checkArgs = [];
});
afterEach(() => { vi.useRealTimers(); });

describe('1. every row of the review window is read', () => {
  it('Visa Avion is $3,518.37 and $518.37 over its $3,000 goal, as the Cards page shows, through a 1,000-row cap', async () => {
    createMock.mockResolvedValueOnce(plan('Keep going.')).mockResolvedValueOnce(ai('November closed with a deficit.'));
    const { payload } = await run();
    expect(payload.cards).toHaveLength(1);
    expect(payload.cards[0]).toMatchObject({ name: 'Visa Avion', goal: 3000, spent: 3518.37, overGoalBy: 518.37 });
    expect(payload.month).toMatchObject({ income: 5000, expenses: 6000, netCashFlow: -1000 });
  });
});

describe('2. the payload is checked against the dashboard and the Cards page before any AI call', () => {
  it('the check receives exactly the month and card figures the letter is given', async () => {
    createMock.mockResolvedValueOnce(plan('Keep going.')).mockResolvedValueOnce(ai('November closed with a deficit.'));
    const { payload } = await run();
    const args = hooks.checkArgs[0] as { month: string; monthFigures: Record<string, unknown>; cards: Record<string, unknown>[] };
    expect(args.month).toBe('2026-11');
    expect(args.monthFigures).toEqual(payload.month);
    expect(args.cards).toEqual([
      { cardId: VISA, cardName: 'Visa Avion', closeDay: 27, cycleMonth: '2026-11', goal: 3000, spent: 3518.37, previousCycleSpent: 0, overGoalBy: 518.37, categories: [] },
    ]);
  });

  it('a mismatch: no AI call, no letter, a review_guard_failed event with both values, and its own error', async () => {
    const mismatches = [{ field: 'cards[Visa Avion].spent', payload: 2368, ledger: 3518.37 }];
    hooks.check = async () => mismatches;
    const { ReviewPayloadMismatchError } = await import('@/lib/reviewPayloadCheck');
    await expect(run()).rejects.toBeInstanceOf(ReviewPayloadMismatchError);
    expect(createMock).not.toHaveBeenCalled();
    const failed = recordedEvents.find((e) => e.event_type === 'review_guard_failed');
    expect(failed?.metadata).toEqual({ month: '2026-11', kind: 'payload_mismatch', mismatches });
  });

  it('the error names the field and both values', async () => {
    hooks.check = async () => [{ field: 'month.income', payload: 1, ledger: 2 }];
    await expect(run()).rejects.toThrow('month.income: review 1, ledger 2');
  });
});

describe('3. a template token with no debt to fill it is a failed draft', () => {
  const tokenDraft = 'Pay {{DEBT_PAYMENT}} on the credit line this month.';

  it('EN: both drafts hold the token → code\'s own sentence, never "couldn\'t be generated"; both drafts recorded', async () => {
    createMock
      .mockResolvedValueOnce(plan(tokenDraft))
      .mockResolvedValueOnce(plan(tokenDraft))
      .mockResolvedValueOnce(ai('November closed with a deficit.'));
    const { result } = await run();
    const expected = buildFallbackTopRecommendation({
      reviewMonthName: 'November 2026', locale: 'en', monthInProgress: false, netCashFlow: -1000, topNeedName: null, startingContribution: 0,
    });
    expect(result.topRecommendation).toBe(expected);
    expect(result.topRecommendation).toContain('$1,000.00');
    expect(result.topRecommendation).not.toContain("couldn't be generated");
    const failed = recordedEvents.find((e) => e.event_type === 'review_guard_failed');
    expect(failed?.metadata).toMatchObject({ kind: 'top_recommendation', outcome: 'fallback', token: true, drafts: [tokenDraft, tokenDraft] });
  });

  it('FR: the same, in French', async () => {
    createMock
      .mockResolvedValueOnce(plan(tokenDraft))
      .mockResolvedValueOnce(plan(tokenDraft))
      .mockResolvedValueOnce(ai('Novembre s’est terminé avec un déficit.'));
    const { result } = await run({ locale: 'fr' });
    expect(result.topRecommendation).toBe(buildFallbackTopRecommendation({
      reviewMonthName: 'novembre 2026', locale: 'fr', monthInProgress: false, netCashFlow: -1000, topNeedName: null, startingContribution: 0,
    }));
    expect(result.topRecommendation).toContain('déficit de 1 000,00 $');
    expect(result.topRecommendation).not.toContain('pas pu être générée');
  });

  it('a clean retry is used, and the retry event says the token triggered it', async () => {
    createMock
      .mockResolvedValueOnce(plan(tokenDraft))
      .mockResolvedValueOnce(plan('Cover the $1,000 deficit before adding anything new.'))
      .mockResolvedValueOnce(ai('November closed with a deficit.'));
    const { result } = await run();
    expect(result.topRecommendation).toBe('Cover the $1,000 deficit before adding anything new.');
    const retried = recordedEvents.find((e) => e.event_type === 'review_text_guard_retried');
    expect(retried?.metadata).toMatchObject({ kind: 'top_recommendation', triggeredBy: ['token'], outcome: 'retry_passed', drafts: [tokenDraft] });
  });
});

describe('4. last month\'s letter is read through lettersClient, never the ledger client', () => {
  it('the previous recommendation comes from lettersClient\'s rows', async () => {
    createMock.mockResolvedValueOnce(plan('Keep going.')).mockResolvedValueOnce(ai('November closed with a deficit.'));
    const letters = {
      conversations: [{ household_id: HH, type: 'monthly_review', review_month: '2026-10', generated_by: 'cron', created_at: '2026-11-01',
        messages: [{ type: 'top_recommendation', content: 'Put $77 toward the reserve.' }] }],
    };
    // The ledger client's own conversations would refuse, as a member's would.
    const { payload } = await run({ letters, store: { ...seed(), conversations: [] } });
    expect(payload.previousRecommendation?.text).toBe('Put $77 toward the reserve.');
  });
});
