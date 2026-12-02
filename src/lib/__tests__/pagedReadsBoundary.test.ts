import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeFakeCardSupabase, type Row } from '@/app/api/card-envelope/__tests__/fakeCardSupabase';

// ---------------------------------------------------------------------------
// EVERY PAGED PATH AT THE 1,000-ROW BOUNDARY (2026-12-02).
//
// The fake applies PostgREST's cap the way PostgREST does: at most 1,000 rows
// per request, silently. Each test puts more than 1,000 rows behind one read
// and arranges them so the rows that change the figure come LAST — after the
// first 1,000 in insertion order and in date order — so a single request
// would miss them. Each asserts the figure the household sees.
// ---------------------------------------------------------------------------

const hold = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase-server', () => ({ createClient: async () => hold.client }));
vi.mock('@/lib/conversationsClient', () => ({ conversationsClient: async () => hold.client }));

const HH = 'hh-1';
const USER = 'user-1';
const CHQ = 'chq';
const VISA = 'visa';
const GOAL = 'goal';
const RESERVE = 'reserve';
const DEBT = 'debt';
const N = 1100; // past one request's 1,000

const base = (): Record<string, Row[]> => ({
  users: [{ id: USER, household_id: HH }],
  households: [{ id: HH, timezone: 'America/Toronto', locale: 'en', subscription_status: 'active', subscription_current_period_end: '2099-01-01T00:00:00Z', comp_until: null }],
  household_members: [{ id: 'm1', household_id: HH, user_id: USER, deleted_at: null }],
  accounts: [
    { id: CHQ, household_id: HH, name: 'Chequing', type: 'chequing', goal_target: null, goal_target_date: null, is_sinking_fund: false, statement_close_day: null, payment_day: null },
    { id: VISA, household_id: HH, name: 'Visa', type: 'credit_card', goal_target: null, goal_target_date: null, is_sinking_fund: false, statement_close_day: 27, payment_day: 17 },
    { id: GOAL, household_id: HH, name: 'Trip', type: 'savings', goal_target: 5000, goal_target_date: '2028-12-01', is_sinking_fund: false, statement_close_day: null },
    { id: RESERVE, household_id: HH, name: 'Reserve', type: 'savings', goal_target: null, goal_target_date: null, is_sinking_fund: true, statement_close_day: null },
    { id: DEBT, household_id: HH, name: 'Credit Line', type: 'debt', goal_target: 0, goal_target_date: '2027-12-01', is_sinking_fund: false, statement_close_day: null },
  ],
  transactions: [],
  sinking_funds: [{ id: 'sf1', household_id: HH, name: 'Tax', annual_amount: 1200, monthly_provision: 100, due_month: 3, due_day: null, linked_account_id: RESERVE, active: true }],
  account_balance_anchors: [{ id: 'a1', household_id: HH, account_id: CHQ, anchor_date: '2026-11-01', balance: 0 }],
  categories: [{ id: 'cat-food', household_id: HH, name: 'Groceries & Pharmacy', name_fr: null }],
  file_imports: [{ id: 'imp', household_id: HH }],
});

let seq = 0;
const tx = (account_id: string, date: string, amount: number, type: string, extra: Row = {}): Row => ({
  id: `t${String(seq++).padStart(6, '0')}`, household_id: HH, account_id, date, amount, type, transfer_peer_id: null,
  recurring_item_id: null, description: 'x', category_id: null, is_bridge: false, is_opening_balance: false, created_at: '2026-11-01T00:00:00Z', ...extra,
});
/** N rows of $1 on `account`, ids sorted after everything seeded earlier. */
const many = (account: string, date: (i: number) => string, type: string, extra: Row = {}) =>
  Array.from({ length: N }, (_, i) => tx(account, date(i), 1, type, extra));

function install(store: Record<string, Row[]>) {
  const fake = makeFakeCardSupabase(store, { userId: USER, maxRows: 1000 });
  hold.client = fake.client;
  return fake;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-02T17:00:00Z'));
  seq = 0;
});
afterEach(() => { vi.useRealTimers(); });

const day = (i: number, month = '2026-11') => `${month}-${String((i % 27) + 1).padStart(2, '0')}`;

describe('Cards', () => {
  it('GET /api/card-envelope: the cycle total counts all 1,100 rows', async () => {
    const s = base();
    s.transactions = many(VISA, (i) => day(i), 'expense', { category_id: 'cat-food' });
    install(s);
    const { GET } = await import('@/app/api/card-envelope/route');
    const json = await (await GET(new Request(`http://x/api/card-envelope?cardId=${VISA}&month=2026-11`))).json();
    expect(json.totalSpent).toBe(N);
  });

  it('GET /api/card-envelope/grid: the month\'s actual counts all 1,100 rows', async () => {
    const s = base();
    s.transactions = many(VISA, (i) => day(i), 'expense', { category_id: 'cat-food' });
    install(s);
    const { GET } = await import('@/app/api/card-envelope/grid/route');
    const json = await (await GET(new Request(`http://x/api/card-envelope/grid?cardId=${VISA}&month=2026-11`))).json();
    const col = json.months.indexOf('2026-11');
    expect(col).toBeGreaterThanOrEqual(0);
    expect(json.totalActuals[col]).toBe(N);
  });

  it('GET /api/cards/overview: spent counts all 1,100 rows', async () => {
    const s = base();
    s.transactions = many(VISA, (i) => day(i), 'expense');
    install(s);
    const { GET } = await import('@/app/api/cards/overview/route');
    const json = await (await GET(new Request('http://x/api/cards/overview?month=2026-11'))).json();
    expect(json.cards[0].spent).toBe(N);
  });

  it('ensureBridgesForWindow: the chequing payment is the whole cycle, $1,100', async () => {
    const s = base();
    s.transactions = many(VISA, (i) => day(i), 'expense');
    const fake = install(s);
    const { ensureBridgesForWindow } = await import('@/lib/bridgeHelpers');
    await ensureBridgesForWindow({
      supabase: fake.client as never, householdId: HH, chequingId: CHQ, memberId: null,
      cards: [{ id: VISA, name: 'Visa', payment_day: 17, statement_close_day: 27 }], spendMonths: ['2026-11'],
    });
    const bridge = fake.store.transactions.find((r) => r.is_bridge === true);
    expect(Number(bridge?.amount)).toBe(N);
  });
});

describe('Timeline', () => {
  it('GET /api/timeline: today\'s balance counts all 1,100 chequing rows (anchor 0, $1 income each)', async () => {
    const s = base();
    s.transactions = many(CHQ, (i) => day(i), 'income');
    install(s);
    const { GET } = await import('@/app/api/timeline/route');
    const json = await (await GET(new Request(`http://x/api/timeline?account=${CHQ}&windowStart=2026-11-01`))).json();
    expect(json.ok).toBe(true);
    expect(json.todayBalance).toBe(N);
  });

  it('markWithdrawals: all 1,100 draws from savings are recognised, not only the first 1,000', async () => {
    const s = base();
    const draws: Row[] = [];
    const peers: Row[] = [];
    for (let i = 0; i < N; i++) {
      const out = tx(CHQ, day(i), -1, 'transfer');
      const peer = tx(GOAL, day(i), -1, 'transfer', { transfer_peer_id: out.id });
      out.transfer_peer_id = peer.id;
      draws.push(out); peers.push(peer);
    }
    s.transactions = [...draws, ...peers];
    const fake = install(s);
    const { markWithdrawals, toTimelineTxs } = await import('@/lib/timelineLedger');
    const marked = await markWithdrawals(fake.client as never, HH, toTimelineTxs(draws));
    expect(marked.filter((t) => (t as { isWithdrawal?: boolean }).isWithdrawal).length).toBe(N);
  });
});

describe('Dashboard, goals and the reserve', () => {
  it('GET /api/dashboard: the goal\'s balance counts all 1,100 deposits', async () => {
    const s = base();
    s.transactions = many(GOAL, (i) => day(i), 'transfer');
    install(s);
    const { GET } = await import('@/app/api/dashboard/route');
    const json = await (await GET(new Request('http://x/api/dashboard?month=2026-11'))).json();
    expect(json.goalAccounts.find((g: { id: string }) => g.id === GOAL).balance).toBe(N);
  });

  it('GET /api/goals: the goal\'s balance counts all 1,100 deposits', async () => {
    const s = base();
    s.transactions = many(GOAL, (i) => day(i), 'transfer');
    install(s);
    const { GET } = await import('@/app/api/goals/route');
    const json = await (await GET()).json();
    expect(json.goals.find((g: { id: string }) => g.id === GOAL).balance).toBe(N);
  });

  it('GET /api/sinking-funds: the reserve\'s balance counts all 1,100 deposits', async () => {
    const s = base();
    s.transactions = many(RESERVE, (i) => day(i), 'transfer');
    install(s);
    const { GET } = await import('@/app/api/sinking-funds/route');
    const json = await (await GET()).json();
    expect(json.buffer.balance).toBe(N);
  });

  it('POST /api/transfers: a $1,050 withdrawal from a $1,100 goal is allowed (1,000 rows would refuse it)', async () => {
    const s = base();
    s.transactions = many(GOAL, (i) => day(i), 'transfer');
    const fake = install(s);
    // create_transfer is a database function; the fake records the call.
    const rpcCalls: [string, Record<string, unknown>][] = [];
    hold.client = { ...fake.client, rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push([name, args]);
      return { data: { chequing_row_id: 'c', goal_row_id: 'g' }, error: null };
    } };
    const { POST } = await import('@/app/api/transfers/route');
    const res = await POST(new Request('http://x/api/transfers', { method: 'POST', body: JSON.stringify({ kind: 'draw', goalAccountId: GOAL, amount: 1050, date: '2026-12-01' }) }));
    const json = await res.json();
    expect(json.code).not.toBe('INSUFFICIENT_BALANCE');
    expect(res.status).toBe(200);
    expect(rpcCalls.map(([n, a]) => [n, a.p_amount, a.p_kind])).toEqual([['create_transfer', 1050, 'draw']]);
  });

  it('DELETE /api/transfers/[id]: removing one $1 deposit from $1,100 before a $1,050 draw leaves $49 — allowed', async () => {
    // Read from the first 1,000 rows only, the account would show the draw
    // and 999 deposits (−$51) and the deletion would push it lower: refused.
    const s = base();
    const draw = tx(GOAL, '2026-12-01', -1050, 'transfer');
    const drawOut = tx(CHQ, '2026-12-01', -1050, 'transfer', { transfer_peer_id: draw.id });
    draw.transfer_peer_id = drawOut.id;
    const deposits = many(GOAL, (i) => day(i), 'transfer');
    const target = deposits[0];
    const targetOut = tx(CHQ, target.date as string, 1, 'transfer', { transfer_peer_id: target.id });
    target.transfer_peer_id = targetOut.id;
    s.transactions = [draw, drawOut, ...deposits, targetOut];
    install(s);
    const { DELETE } = await import('@/app/api/transfers/[id]/route');
    const res = await DELETE(new Request(`http://x/api/transfers/${target.id}`, { method: 'DELETE' }), { params: Promise.resolve({ id: target.id as string }) });
    const json = await res.json();
    expect(json.code).not.toBe('BALANCE_WOULD_GO_NEGATIVE');
    expect(res.status).toBeLessThan(300);
  });

  it('PATCH /api/accounts/[id]: owing $1,200 on a debt at −$1,100 writes a −$100 correction', async () => {
    const s = base();
    s.transactions = Array.from({ length: N }, (_, i) => tx(DEBT, day(i), -1, 'transfer'));
    const fake = install(s);
    const { PATCH } = await import('@/app/api/accounts/[id]/route');
    const res = await PATCH(new Request(`http://x/api/accounts/${DEBT}`, { method: 'PATCH', body: JSON.stringify({ newAmountOwed: 1200 }) }), { params: Promise.resolve({ id: DEBT }) });
    expect(res.status).toBeLessThan(300);
    const correction = fake.writes.find((w) => w.op === 'insert' && w.table === 'transactions');
    expect(Number((correction?.payload as Row).amount)).toBe(-100);
  });
});

describe('Export, reviews, reconcile, save-plan', () => {
  it('GET /api/export/transactions: all 1,100 rows are in the CSV, in date order', async () => {
    const s = base();
    // Latest dates first in insertion order: a date-ordered single request
    // would also have dropped rows.
    s.transactions = many(CHQ, (i) => day(N - 1 - i), 'expense');
    install(s);
    const { GET } = await import('@/app/api/export/transactions/route');
    const csv = await (await GET(new Request('http://x/api/export/transactions?locale=en'))).text();
    const lines = csv.trim().split('\n').slice(1);
    expect(lines).toHaveLength(N);
    const dates = lines.map((l) => l.slice(0, 10).replace(/"/g, ''));
    expect([...dates].sort()).toEqual(dates);
  });

  it('GET /api/reconcile/months: a month whose only rows are past the first 1,000 is listed', async () => {
    process.env.PHARE_INTERNAL_HOUSEHOLD_IDS = HH;
    const s = base();
    s.transactions = [...many(CHQ, (i) => day(i), 'expense'), tx(CHQ, '2026-03-15', 1, 'expense')];
    install(s);
    const { GET } = await import('@/app/api/reconcile/months/route');
    const json = await (await GET()).json();
    expect(json.months).toContain('2026-03');
  });

  it('GET /api/reconcile: the month counts all 1,100 rows', async () => {
    process.env.PHARE_INTERNAL_HOUSEHOLD_IDS = HH;
    const s = base();
    s.transactions = many(CHQ, (i) => day(i), 'expense');
    install(s);
    const { GET } = await import('@/app/api/reconcile/route');
    const json = await (await GET(new Request('http://x/api/reconcile?month=2026-11'))).json();
    expect(json.totalExpenses).toBe(N);
  });

  it('transactionCountsByAccount (save-plan keep/delete): an account whose rows are all past the first 1,000 has activity', async () => {
    const s = base();
    s.transactions = [...many(VISA, (i) => day(i), 'expense'), tx(GOAL, '2026-11-30', 5, 'transfer')];
    const fake = install(s);
    const { transactionCountsByAccount } = await import('@/lib/accountActivity');
    const counts = await transactionCountsByAccount(fake.client as never, HH, [VISA, GOAL]);
    expect(counts.get(VISA)).toBe(N);
    expect(counts.get(GOAL)).toBe(1);
  });
});

describe('the rest of the paged reads', () => {
  it('GET /api/reviews: November’s net cash flow counts all 1,100 rows', async () => {
    const s = base();
    s.transactions = many(CHQ, (i) => day(i), 'income');
    s.conversations = [{ id: 'c1', household_id: HH, type: 'monthly_review', review_month: '2026-11', generated_by: 'cron', created_at: '2026-12-01T07:00:00Z', messages: [{ type: 'monthly_review', content: 'x' }] }];
    install(s);
    const { GET } = await import('@/app/api/reviews/route');
    const json = await (await GET()).json();
    expect(json.months.find((m: { month: string }) => m.month === "2026-11").netCashFlow).toBe(N);
  });

  it('transactionCountsByAccount: bridge payments past the first 1,000 count as the card’s activity', async () => {
    const s = base();
    s.transactions = many(CHQ, (i) => day(i), 'expense', { is_bridge: true, bridge_source_account: VISA });
    const fake = install(s);
    const { transactionCountsByAccount } = await import('@/lib/accountActivity');
    expect((await transactionCountsByAccount(fake.client as never, HH, [VISA])).get(VISA)).toBe(N);
  });

  it('GET /api/timeline: entries before a mid-month first anchor are all listed as unbalanced days', async () => {
    const s = base();
    s.account_balance_anchors = [{ id: 'a1', household_id: HH, account_id: CHQ, anchor_date: '2026-11-20', balance: 0 }];
    s.transactions = many(CHQ, (i) => `2026-11-${String((i % 19) + 1).padStart(2, '0')}`, 'expense');
    install(s);
    const { GET } = await import('@/app/api/timeline/route');
    const json = await (await GET(new Request(`http://x/api/timeline?account=${CHQ}&windowStart=2026-11-01`))).json();
    const listed = (json.unbalancedDays as { transactions?: unknown[]; entries?: unknown[] }[])
      .reduce((n, d) => n + (d.transactions ?? d.entries ?? []).length, 0);
    expect(listed).toBe(N);
  });

  it('GET /api/timeline plan: the open Visa cycle’s cost counts all 1,100 card rows', async () => {
    const s = base();
    // December's cycle (Nov 28 – Dec 27), dated up to today.
    s.transactions = many(VISA, (i) => (i % 2 === 0 ? '2026-11-29' : '2026-12-01'), 'expense');
    install(s);
    const { GET } = await import('@/app/api/timeline/route');
    const json = await (await GET(new Request(`http://x/api/timeline?account=${CHQ}&includePlan=1`))).json();
    const costs = (json.plan.months as { cardCost: { cardId: string; amount: number }[] }[]).flatMap((m) => m.cardCost.filter((c) => c.cardId === VISA).map((c) => c.amount));
    expect(costs).toContain(N);
    expect(costs).not.toContain(1000);
  });

  it('GET /api/timeline plan: 1,100 planned credit-line payments are all debt payments (an unread peer falls back to savings)', async () => {
    const s = base();
    const rows: Row[] = [];
    for (let i = 0; i < N; i++) {
      const goalSide = tx(DEBT, '2026-12-15', 1, 'transfer');
      const out = tx(CHQ, '2026-12-15', 1, 'transfer', { transfer_peer_id: goalSide.id });
      goalSide.transfer_peer_id = out.id;
      rows.push(out, goalSide);
    }
    s.transactions = rows;
    install(s);
    const { GET } = await import('@/app/api/timeline/route');
    const json = await (await GET(new Request(`http://x/api/timeline?account=${CHQ}&includePlan=1`))).json();
    const dec = (json.plan.months as { month: string; breakdown: { lines?: { savings?: number } } }[]).find((m) => m.month === '2026-12');
    expect((dec?.breakdown.lines as { debtPayments?: number } | undefined)?.debtPayments).toBe(N);
  });
});

