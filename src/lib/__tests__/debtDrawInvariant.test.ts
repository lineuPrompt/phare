import { describe, it, expect, vi, beforeEach } from 'vitest';
import { reconcileMonth, type ReconcileTxRow, type ReconcileAccountRow } from '../reconcileHelpers';
import { computeGoalBalance } from '../dashboardHelpers';

/**
 * Debt draw invariant (Build 4, 2026-08-01) — create_transfer's p_kind='draw'.
 *
 * The live bug: a founder drew $2,000 from his credit line to cover
 * expenses. There was no draw concept — he had to type a plain
 * type='income' row on chequing (inflating surplus) plus an unlinked
 * negative transfer row on the debt account by hand. This file drives the
 * REAL exported route handlers (POST /api/transfers, same as
 * transferLifecycleInvariant.test.ts's Part A) against a fake Supabase
 * client whose rpc('create_transfer', …) reimplements the actual plpgsql
 * function's p_kind logic (20260801000000_create_transfer_draw_kind.sql) —
 * including the debt-only restriction and the sign-flip — since the RPC
 * itself is SQL, not something a generic fake can proxy through.
 */

type Row = Record<string, unknown> & { id: string };

function makeFakeSupabase(seed: { users: Row[]; household_members: Row[]; accounts: Row[]; transactions: Row[] }) {
  const store: Record<string, Row[]> = {
    users: [...seed.users],
    household_members: [...seed.household_members],
    accounts: [...seed.accounts],
    transactions: [...seed.transactions],
  };
  let idCounter = 1;

  function selectChain(rows: Row[]) {
    let result = rows;
    const api = {
      eq(field: string, value: unknown) { result = result.filter((r) => r[field] === value); return api; },
      in(field: string, values: unknown[]) { result = result.filter((r) => values.includes(r[field])); return api; },
      // Paged reads (selectAllRows, 2026-12-02): honoured, not ignored.
      gt(field: string, value: string) { result = result.filter((r) => String(r[field]) > value); return api; },
      limit(n: number) { result = result.slice(0, n); return api; },
      order(field?: string) { if (field) result = [...result].sort((a, b) => (String(a[field]) < String(b[field]) ? -1 : String(a[field]) > String(b[field]) ? 1 : 0)); return api; },
      single() {
        return Promise.resolve(result[0] ? { data: { ...result[0] }, error: null } : { data: null, error: { message: 'not found' } });
      },
      maybeSingle() {
        return Promise.resolve({ data: result[0] ? { ...result[0] } : null, error: null });
      },
      then(resolve: (v: { data: Row[]; error: null }) => unknown) {
        return Promise.resolve({ data: result.map((r) => ({ ...r })), error: null }).then(resolve);
      },
    };
    return api;
  }

  const supabase = {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }) },
    from(table: string) {
      const rows = store[table];
      if (!rows) throw new Error(`fake supabase: unknown table "${table}"`);
      return {
        select() { return selectChain(rows); },
        update(patch: Record<string, unknown>) {
          const filters: { field: string; value: unknown }[] = [];
          const inFilters: { field: string; values: unknown[] }[] = [];
          const api = {
            eq(field: string, value: unknown) { filters.push({ field, value }); return api; },
            in(field: string, values: unknown[]) { inFilters.push({ field, values }); return api; },
            then(resolve: (v: { data: null; error: null }) => unknown) {
              store[table] = rows.map((r) => {
                const matchesEq = filters.every((f) => r[f.field] === f.value);
                const matchesIn = inFilters.every((f) => f.values.includes(r[f.field]));
                return matchesEq && matchesIn ? { ...r, ...patch } : r;
              });
              return Promise.resolve({ data: null, error: null }).then(resolve);
            },
          };
          return api;
        },
        delete() {
          const filters: { field: string; value: unknown }[] = [];
          const api = {
            eq(field: string, value: unknown) { filters.push({ field, value }); return api; },
            then(resolve: (v: { data: null; error: null }) => unknown) {
              store[table] = rows.filter((r) => !filters.every((f) => r[f.field] === f.value));
              return Promise.resolve({ data: null, error: null }).then(resolve);
            },
          };
          return api;
        },
      };
    },
    // Reimplements create_transfer's real behavior INCLUDING p_kind
    // (20260801000000_create_transfer_draw_kind.sql, as changed by
    // 20261027000000_create_transfer_draw_from_savings.sql): tenant checks,
    // a draw against ANY goal type (the debt-only restriction is gone), and
    // the signed-amount insert — same value on both sides of the pair,
    // negative for a draw, positive for a contribution/payment.
    rpc(name: string, params: Record<string, unknown>) {
      if (name !== 'create_transfer') throw new Error(`fake supabase: unexpected rpc "${name}"`);

      const fail = (message: string) => Promise.resolve({ data: null, error: { message } });

      if (!params.p_household_id) return fail('create_transfer: p_household_id is required');
      if (!params.p_member_id) return fail('create_transfer: p_member_id is required');
      if (!params.p_chequing_id || !params.p_goal_id) {
        return fail('create_transfer: p_chequing_id and p_goal_id are required');
      }
      if (params.p_chequing_id === params.p_goal_id) {
        return fail('create_transfer: p_chequing_id and p_goal_id must differ');
      }
      if (!(Number(params.p_amount) > 0)) return fail('create_transfer: p_amount must be positive');
      if (!params.p_date) return fail('create_transfer: p_date is required');
      const kind = (params.p_kind as string | undefined) ?? 'contribution';
      if (kind !== 'contribution' && kind !== 'draw') {
        return fail(`create_transfer: p_kind must be contribution or draw (got ${kind})`);
      }

      const member = store.household_members.find((m) => m.id === params.p_member_id);
      if (!member || member.household_id !== params.p_household_id) {
        return fail(`create_transfer: member ${params.p_member_id} does not belong to household ${params.p_household_id}`);
      }

      const chq = store.accounts.find((a) => a.id === params.p_chequing_id);
      if (!chq || chq.household_id !== params.p_household_id) {
        return fail(`create_transfer: chequing account ${params.p_chequing_id} does not belong to household ${params.p_household_id}`);
      }
      if (chq.type !== 'chequing') {
        return fail(`create_transfer: account ${params.p_chequing_id} is not a chequing account (type=${chq.type})`);
      }

      const goal = store.accounts.find((a) => a.id === params.p_goal_id);
      if (!goal || goal.household_id !== params.p_household_id) {
        return fail(`create_transfer: goal account ${params.p_goal_id} does not belong to household ${params.p_household_id}`);
      }
      if (!['savings', 'tfsa', 'rrsp', 'debt'].includes(goal.type as string)) {
        return fail(`create_transfer: account ${params.p_goal_id} is not a goal account (type=${goal.type})`);
      }
      const signedAmount = kind === 'draw' ? -Number(params.p_amount) : Number(params.p_amount);

      const goalRow: Row = {
        id: `tx-${idCounter++}`,
        household_id: params.p_household_id,
        member_id: params.p_member_id,
        account_id: params.p_goal_id,
        amount: signedAmount,
        description: params.p_description,
        date: params.p_date,
        type: 'transfer',
        source: 'manual',
        transfer_peer_id: null,
        recurring_item_id: params.p_recurring_item_id ?? null,
        is_bridge: false,
      };
      const chqRow: Row = {
        id: `tx-${idCounter++}`,
        household_id: params.p_household_id,
        member_id: params.p_member_id,
        account_id: params.p_chequing_id,
        amount: signedAmount,
        description: params.p_description,
        date: params.p_date,
        type: 'transfer',
        source: 'manual',
        transfer_peer_id: goalRow.id,
        recurring_item_id: params.p_recurring_item_id ?? null,
        is_bridge: false,
      };
      goalRow.transfer_peer_id = chqRow.id;
      store.transactions = [...store.transactions, goalRow, chqRow];
      return Promise.resolve({ data: { chequing_row_id: chqRow.id, goal_row_id: goalRow.id }, error: null });
    },
    currentTransactions(): Row[] {
      return store.transactions;
    },
  };

  return supabase;
}

const HOUSEHOLD = 'hh-1';
const CHEQUING = 'acc-chq';
const DEBT = 'acc-debt';
const SAVINGS = 'acc-sav';

function accountsFixture(): ReconcileAccountRow[] {
  return [
    { id: CHEQUING, type: 'chequing', name: 'Chequing' },
    { id: DEBT,     type: 'debt',     name: 'Credit Line' },
    { id: SAVINGS,  type: 'savings',  name: 'Emergency Fund' },
  ];
}

function reconcileAll(supabase: ReturnType<typeof makeFakeSupabase>) {
  const txns = supabase.currentTransactions().map((r) => ({
    id: r.id,
    date: r.date as string,
    description: (r.description ?? null) as string | null,
    amount: Number(r.amount),
    type: r.type as string,
    account_id: (r.account_id ?? null) as string | null,
    // Debt-payment vs savings classification (2026-08-01) needs the real
    // peer link create_transfer wrote — included here so this test exercises
    // the actual data shape the RPC produces, not a hand-picked shortcut.
    transfer_peer_id: (r.transfer_peer_id ?? null) as string | null,
    is_bridge: Boolean(r.is_bridge),
  })) as ReconcileTxRow[];
  return reconcileMonth(txns, accountsFixture());
}

function seedSupabase(existingTxns: Row[] = []) {
  return makeFakeSupabase({
    users: [{ id: 'user-1', household_id: HOUSEHOLD }],
    household_members: [{ id: 'member-1', household_id: HOUSEHOLD, user_id: 'user-1' }],
    accounts: [
      { id: CHEQUING, household_id: HOUSEHOLD, type: 'chequing', name: 'Chequing' },
      { id: DEBT,     household_id: HOUSEHOLD, type: 'debt',     name: 'Credit Line' },
      { id: SAVINGS,  household_id: HOUSEHOLD, type: 'savings',  name: 'Emergency Fund' },
    ],
    transactions: existingTxns,
  });
}

vi.mock('@/lib/supabase-server', () => ({
  createClient: vi.fn(),
}));

describe('POST /api/transfers with kind=draw — creates a real linked pair', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('a draw creates two peer rows, negative on both sides, debt balance more negative and chequing balance more positive', async () => {
    const supabase = seedSupabase([
      { id: 'e1', household_id: HOUSEHOLD, account_id: CHEQUING, amount: 3000, type: 'income', date: '2026-07-01', description: 'Salary', is_bridge: false },
    ]);
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);

    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-21', amount: 2000, goalAccountId: DEBT, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
    const { chequingRowId, goalRowId } = await res.json();

    const txns = supabase.currentTransactions();
    expect(txns).toHaveLength(3); // salary + 2 draw-pair sides

    const chqRow = txns.find((t) => t.id === chequingRowId)!;
    const debtRow = txns.find((t) => t.id === goalRowId)!;
    expect(Number(chqRow.amount)).toBe(-2000);
    expect(Number(debtRow.amount)).toBe(-2000);
    expect(chqRow.transfer_peer_id).toBe(debtRow.id);
    expect(debtRow.transfer_peer_id).toBe(chqRow.id);

    // Description defaults to "(draw)", matching the "(payment)" convention
    // for contributions to a debt destination.
    expect(chqRow.description).toBe('Credit Line (draw)');

    // Debt balance is more negative (owes more); real chequing cash is up.
    const today = '2026-07-31';
    const allTxRows = txns.map((t) => ({ amount: Number(t.amount), type: t.type as string, account_id: t.account_id as string, date: t.date as string }));
    expect(computeGoalBalance(allTxRows, DEBT, today)).toBe(-2000);

    const result = reconcileAll(supabase);
    const chqAudit = result.accounts.find((a) => a.accountId === CHEQUING)!;
    expect(chqAudit.monthBalance).toBe(5000); // 3000 income + 2000 draw inflow
    expect(result.totalBorrowed).toBe(2000);
    // Reconciliation-screen fix (2026-08-01): verify the draw is not hiding
    // inside Income — it must not be, since it's type='transfer', never
    // type='income'. totalIncome is exactly the real salary row, unchanged
    // by a $2,000 draw landing in the same month.
    expect(result.totalIncome).toBe(3000);
    expect(result.reconciled).toBe(true);
  });

  it('a real debt payment (kind=contribution) is bucketed as totalDebtPayments, not totalSavings — reconciliation-screen fix, verified against the actual RPC-written peer link', async () => {
    const supabase = seedSupabase([]);
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);

    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-31', amount: 833.33, goalAccountId: DEBT, kind: 'contribution' }),
    }));
    expect(res.status).toBe(200);

    // A savings contribution in the same month, for contrast — must land in
    // the OTHER bucket.
    await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-31', amount: 300, goalAccountId: SAVINGS, kind: 'contribution' }),
    }));

    const result = reconcileAll(supabase);
    expect(result.totalDebtPayments).toBe(833.33);
    expect(result.totalSavings).toBe(300);
    expect(result.totalBorrowed).toBe(0);
    // Split is presentation-only — both are still chequing outflows, netting
    // the same way as if it were all one undifferentiated "savings" bucket.
    expect(result.netFromBuckets).toBe(-1133.33);
    expect(result.netFromChequing).toBe(-1133.33);
    expect(result.reconciled).toBe(true);
  });

  it('kind defaults to contribution when omitted — existing callers are unaffected', async () => {
    const supabase = seedSupabase([]);
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);

    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-05', amount: 300, goalAccountId: SAVINGS }),
    }));
    expect(res.status).toBe(200);
    const txns = supabase.currentTransactions();
    expect(txns.every((t) => Number(t.amount) === 300)).toBe(true); // positive, unchanged behaviour
  });
});

/**
 * Withdrawals (2026-10-27) — a draw from a savings goal or the Reserve Fund,
 * the same mechanism as the credit line (Lineu: "it should work exactly as
 * the credit line"). Classified as withdrawn, never borrowed, and never more
 * than the account holds on the withdrawal's date.
 */
describe('POST /api/transfers with kind=draw from savings — a withdrawal', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const funded = () => seedSupabase([
    { id: 'e1', household_id: HOUSEHOLD, account_id: CHEQUING, amount: 3000, type: 'income', date: '2026-07-01', description: 'Salary', is_bridge: false },
    // $500 already saved: a real pair, as create_transfer writes it.
    { id: 's-g', household_id: HOUSEHOLD, account_id: SAVINGS, amount: 500, type: 'transfer', date: '2026-06-10', description: 'Emergency Fund', transfer_peer_id: 's-c', is_bridge: false },
    { id: 's-c', household_id: HOUSEHOLD, account_id: CHEQUING, amount: 500, type: 'transfer', date: '2026-06-10', description: 'Emergency Fund', transfer_peer_id: 's-g', is_bridge: false },
  ]);

  it('creates a negative pair: savings balance down, chequing up, counted as withdrawn — not borrowed, not income', async () => {
    const supabase = funded();
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);

    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-21', amount: 200, goalAccountId: SAVINGS, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
    const { chequingRowId, goalRowId } = await res.json();

    const txns = supabase.currentTransactions();
    const chqRow = txns.find((t) => t.id === chequingRowId)!;
    const savRow = txns.find((t) => t.id === goalRowId)!;
    expect(Number(chqRow.amount)).toBe(-200);
    expect(Number(savRow.amount)).toBe(-200);
    expect(savRow.account_id).toBe(SAVINGS);
    expect(chqRow.description).toBe('Emergency Fund (withdrawal)');

    const rows = txns.map((t) => ({ amount: Number(t.amount), type: t.type as string, account_id: t.account_id as string, date: t.date as string }));
    expect(computeGoalBalance(rows, SAVINGS, '2026-07-31')).toBe(300);

    // July only: the salary and the withdrawal pair.
    const julyOnly = txns.filter((t) => (t.date as string).startsWith('2026-07'));
    const result = reconcileAll({ ...supabase, currentTransactions: () => julyOnly });
    expect(result.totalWithdrawn).toBe(200);
    expect(result.totalBorrowed).toBe(0);
    expect(result.totalIncome).toBe(3000);
    expect(result.totalSavings).toBe(0);
    expect(result.netFromBuckets).toBe(3000);
    expect(result.reconciled).toBe(true);
    expect(result.accounts.find((a) => a.accountId === CHEQUING)!.monthBalance).toBe(3200);
  });

  it('the whole balance can come out', async () => {
    const supabase = funded();
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);
    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-21', amount: 500, goalAccountId: SAVINGS, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
  });

  it('more than the balance on that date is refused with 400 INSUFFICIENT_BALANCE, before the RPC runs', async () => {
    const supabase = funded();
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);
    const { POST } = await import('../../app/api/transfers/route');
    const before = supabase.currentTransactions().length;
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-21', amount: 500.01, goalAccountId: SAVINGS, kind: 'draw' }),
    }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INSUFFICIENT_BALANCE');
    expect(body.available).toBe(500);
    expect(supabase.currentTransactions()).toHaveLength(before);
  });

  it('the balance is read as of the withdrawal date: money that arrives later does not count', async () => {
    const supabase = funded();
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);
    const { POST } = await import('../../app/api/transfers/route');
    // Dated before the June 10 deposit: nothing there yet.
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-06-01', amount: 100, goalAccountId: SAVINGS, kind: 'draw' }),
    }));
    expect(res.status).toBe(400);
    expect((await res.json()).available).toBe(0);
  });

  it('a debt draw has no balance floor — borrowing is what makes it negative', async () => {
    const supabase = seedSupabase([]);
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);
    const { POST } = await import('../../app/api/transfers/route');
    const res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-05', amount: 300, goalAccountId: DEBT, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
  });

  it('the database function itself now accepts a draw from savings (mirrors the 20261027 migration)', async () => {
    const supabase = funded();
    const { data, error } = await supabase.rpc('create_transfer', {
      p_household_id: HOUSEHOLD,
      p_member_id: 'member-1',
      p_chequing_id: CHEQUING,
      p_goal_id: SAVINGS,
      p_amount: 100,
      p_date: '2026-07-05',
      p_description: 'Emergency Fund (withdrawal)',
      p_kind: 'draw',
    });
    expect(error).toBeNull();
    expect(data).toBeTruthy();
  });
});


describe('Full-cycle invariant: draw → payment → draw stays reconciled through POST /api/transfers at every step', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('three real POSTs (draw, payment, draw) each leave the ledger reconciled with the running debt balance correct', async () => {
    const supabase = seedSupabase([]);
    const { createClient } = await import('@/lib/supabase-server');
    (createClient as ReturnType<typeof vi.fn>).mockResolvedValue(supabase);
    const { POST } = await import('../../app/api/transfers/route');

    // July — draw $2,000
    let res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-07-21', amount: 2000, goalAccountId: DEBT, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
    expect(reconcileAll(supabase).reconciled).toBe(true);

    // August — payment $500
    res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-08-31', amount: 500, goalAccountId: DEBT, kind: 'contribution' }),
    }));
    expect(res.status).toBe(200);
    expect(reconcileAll(supabase).reconciled).toBe(true);

    // September — draw $1,000 again
    res = await POST(new Request('http://localhost/api/transfers', {
      method: 'POST',
      body: JSON.stringify({ date: '2026-09-25', amount: 1000, goalAccountId: DEBT, kind: 'draw' }),
    }));
    expect(res.status).toBe(200);
    const finalResult = reconcileAll(supabase);
    expect(finalResult.reconciled).toBe(true);
    expect(finalResult.netDifference).toBe(0);

    // Running debt balance: -2000 (draw) + 500 (payment) - 1000 (draw) = -2500.
    const allTxRows = supabase.currentTransactions().map((t) => ({
      amount: Number(t.amount), type: t.type as string, account_id: t.account_id as string, date: t.date as string,
    }));
    expect(computeGoalBalance(allTxRows, DEBT, '2026-09-30')).toBe(-2500);
  });
});
