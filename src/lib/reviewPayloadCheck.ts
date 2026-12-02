import type { SupabaseClient } from '@supabase/supabase-js';
import type { MonthTotals } from '@/lib/dashboardHelpers';
import { loadMonthSummary, loadCardCycleSummary, type CardCycleSummary } from '@/lib/monthLedger';
import { addMonthsToMonth } from '@/lib/goalHelpers';
import { overBy } from '@/lib/cardOverTarget';

// ---------------------------------------------------------------------------
// A WRONG PAYLOAD NEVER REACHES THE MODEL (2026-12-02).
//
// The figure guard checks that a letter only restates figures its payload
// holds. Nothing checked the payload itself. 2be22642's November letter
// restated, faithfully, card figures read from a silently truncated query:
// the guard passed, and the letter was wrong.
//
// Before ANY AI call, the review's month figures are compared, to the cent,
// with the dashboard's own summary for that month, and each card's cycle
// figures with GET /api/cards/overview's for that cycle — both read again,
// fresh, through the same shared functions those routes call
// (monthLedger.ts). Any difference: no letter, a review_guard_failed event
// with both values, and a visible error.
// ---------------------------------------------------------------------------

export type MonthFigures = {
  income: number;
  expenses: number;
  savings: number;
  debtPayments: number;
  borrowed: number;
  withdrawn: number;
  netCashFlow: number;
};

export type CardFigures = {
  cardId: string;
  cardName: string;
  closeDay: number | null;
  cycleMonth: string;
  goal: number | null;
  spent: number;
  previousCycleSpent: number;
  /** As the letter receives it: present only when spent is past the goal. */
  overGoalBy?: number;
  /** Each planned category's actual in this cycle and the one before, as the review computed them. */
  categories: { categoryId: string; name: string; actual: number; previousActual: number }[];
};

export type PayloadMismatch = { field: string; payload: number | null; ledger: number | null };

export class ReviewPayloadMismatchError extends Error {
  readonly mismatches: PayloadMismatch[];
  constructor(mismatches: PayloadMismatch[]) {
    super(
      'The review was not written: its figures did not match the dashboard and the Cards page (' +
        mismatches.map((m) => `${m.field}: review ${m.payload ?? 'none'}, ledger ${m.ledger ?? 'none'}`).join('; ') +
        ').'
    );
    this.name = 'ReviewPayloadMismatchError';
    this.mismatches = mismatches;
  }
}

const cents = (n: number | null | undefined): number | null =>
  n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 100);

function differ(field: string, payload: number | null | undefined, ledger: number | null | undefined): PayloadMismatch[] {
  return cents(payload) === cents(ledger) ? [] : [{ field, payload: payload ?? null, ledger: ledger ?? null }];
}

/** The seven month figures against the dashboard's summary, to the cent. */
export function compareMonthFigures(payload: MonthFigures, ledger: MonthTotals): PayloadMismatch[] {
  return [
    ...differ('month.income', payload.income, ledger.totalIncome),
    ...differ('month.expenses', payload.expenses, ledger.totalExpenses),
    ...differ('month.savings', payload.savings, ledger.totalSavings),
    ...differ('month.debtPayments', payload.debtPayments, ledger.totalDebtPayments),
    ...differ('month.borrowed', payload.borrowed, ledger.totalBorrowed),
    ...differ('month.withdrawn', payload.withdrawn, ledger.totalWithdrawn),
    ...differ('month.netCashFlow', payload.netCashFlow, ledger.netCashFlow),
  ];
}

/** One card's cycle figures against /api/cards/overview's, this cycle and the one before. */
export function compareCardFigures(card: CardFigures, cycle: CardCycleSummary, previous: CardCycleSummary): PayloadMismatch[] {
  const label = `cards[${card.cardName}]`;
  // The Cards page's own rule (envelopeStatus via overBy): a goal of 0 is
  // "unset", never "over".
  const ledgerOver = overBy(cycle.goal, cycle.spent);
  return [
    ...differ(`${label}.goal`, card.goal, cycle.goal),
    ...differ(`${label}.spent`, card.spent, cycle.spent),
    ...differ(`${label}.previousCycleSpent`, card.previousCycleSpent, previous.spent),
    ...differ(`${label}.overGoalBy`, card.overGoalBy ?? null, ledgerOver),
    ...card.categories.flatMap((c) => [
      ...differ(`${label}.categories[${c.name}].actual`, c.actual, cycle.categoryActuals.get(c.categoryId) ?? 0),
      ...differ(`${label}.categories[${c.name}].previousActual`, c.previousActual, previous.categoryActuals.get(c.categoryId) ?? 0),
    ]),
  ];
}

/** Reads the dashboard's and the Cards page's figures again and compares. Empty: they match. */
export async function checkPayloadAgainstLedger(params: {
  supabase: SupabaseClient;
  householdId: string;
  month: string;
  today: string;
  accounts: Parameters<typeof loadMonthSummary>[3];
  monthFigures: MonthFigures;
  cards: CardFigures[];
}): Promise<PayloadMismatch[]> {
  const { supabase, householdId, month, today, accounts, monthFigures, cards } = params;
  const summary = await loadMonthSummary(supabase, householdId, month, accounts);
  const perCard = await Promise.all(
    cards.map(async (card) => {
      const ref = { id: card.cardId, statement_close_day: card.closeDay };
      const [cycle, previous] = await Promise.all([
        loadCardCycleSummary(supabase, householdId, ref, card.cycleMonth, today),
        loadCardCycleSummary(supabase, householdId, ref, addMonthsToMonth(card.cycleMonth, -1), today),
      ]);
      return compareCardFigures(card, cycle, previous);
    })
  );
  return [...compareMonthFigures(monthFigures, summary), ...perCard.flat()];
}
