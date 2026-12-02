import type { SupabaseClient } from '@supabase/supabase-js';
import { statementCycleWindow } from '@phare/core';
import { computeMonthTotals, type MonthTotals } from '@/lib/dashboardHelpers';
import { totalSpendForCard, categoryActualsForCard, cycleState, type EnvTx } from '@/lib/envelopeHelpers';
import { fetchCardPlanForMonth } from '@/lib/cardPlanServer';
import { addMonthsToMonth } from '@/lib/goalHelpers';
import { selectAllRows, afterKey } from '@/lib/selectAllRows';

// ---------------------------------------------------------------------------
// ONE READ PER FIGURE, SHARED (2026-12-02).
//
// The dashboard's month summary and the Cards page's per-cycle goal/spent are
// read here, and only here: GET /api/dashboard, GET /api/cards/overview and
// the monthly review all call these. The review also calls them a SECOND time,
// fresh, just before any AI call, and refuses to write a letter whose payload
// disagrees (monthlyReviewService.ts, checkPayloadAgainstLedger).
// ---------------------------------------------------------------------------

type AccountRow = Parameters<typeof computeMonthTotals>[1][number];

export type MonthLedgerRow = {
  id: string;
  amount: number | string;
  type: string;
  account_id: string | null;
  transfer_peer_id: string | null;
  category_id: string | null;
  description: string | null;
  recurring_item_id: string | null;
  is_bridge: boolean | null;
  date: string;
};

function monthBounds(month: string): { start: string; end: string } {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`monthLedger: month must be 'YYYY-MM', got "${month}"`);
  return { start: `${month}-01`, end: `${addMonthsToMonth(month, 1)}-01` };
}

/** Every transaction dated in `month` ('YYYY-MM'), all of them. */
export async function fetchMonthLedgerRows(
  supabase: SupabaseClient,
  householdId: string,
  month: string
): Promise<MonthLedgerRow[]> {
  const { start, end } = monthBounds(month);
  return selectAllRows<MonthLedgerRow>('month transactions', (afterId) =>
    afterKey(
      supabase
        .from('transactions')
        .select('id, amount, type, account_id, transfer_peer_id, category_id, description, recurring_item_id, is_bridge, date', { count: 'exact' })
        .eq('household_id', householdId)
        .gte('date', start)
        .lt('date', end),
      afterId
    )
  );
}

/** The dashboard's month summary: computeMonthTotals over every row of the month. */
export function monthSummaryFromRows(rows: MonthLedgerRow[], accounts: AccountRow[]): MonthTotals {
  return computeMonthTotals(
    rows.map((tx) => ({
      id: tx.id,
      amount: Number(tx.amount),
      type: tx.type,
      account_id: tx.account_id,
      transfer_peer_id: tx.transfer_peer_id ?? null,
    })),
    accounts
  );
}

export async function loadMonthSummary(
  supabase: SupabaseClient,
  householdId: string,
  month: string,
  accounts: AccountRow[]
): Promise<MonthTotals> {
  return monthSummaryFromRows(await fetchMonthLedgerRows(supabase, householdId, month), accounts);
}

export type CardCycleSummary = {
  goal: number | null;
  spent: number;
  /** Spend per category in the cycle (categoryActualsForCard), as the Cards page shows each envelope. */
  categoryActuals: Map<string, number>;
};

/**
 * One card's statement cycle labelled `month`, as GET /api/cards/overview
 * shows it: the goal by the Cards page's closed/carried-forward rule, and
 * totalSpendForCard over every row in the cycle window.
 */
export async function loadCardCycleSummary(
  supabase: SupabaseClient,
  householdId: string,
  card: { id: string; statement_close_day?: number | null },
  month: string,
  today: string
): Promise<CardCycleSummary> {
  const closeDay = card.statement_close_day ?? null;
  const window = statementCycleWindow(month, closeDay);
  const closed = cycleState(month, closeDay, today) === 'closed';
  const [{ goal }, txns] = await Promise.all([
    fetchCardPlanForMonth(supabase, householdId, card.id, month, closed),
    selectAllRows<EnvTx & { id: string }>('card cycle transactions', (afterId) =>
      afterKey(
        supabase
          .from('transactions')
          .select('id, account_id, amount, category_id, type, date, is_bridge', { count: 'exact' })
          .eq('household_id', householdId)
          .eq('account_id', card.id)
          .gte('date', window.start)
          .lte('date', window.end),
        afterId
      )
    ),
  ]);
  return {
    goal,
    spent: totalSpendForCard(txns, card.id, month, closeDay),
    categoryActuals: categoryActualsForCard(txns, card.id, month, closeDay),
  };
}
