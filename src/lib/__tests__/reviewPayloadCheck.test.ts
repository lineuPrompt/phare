import { describe, it, expect } from 'vitest';
import { makeFakeCardSupabase, type Row } from '@/app/api/card-envelope/__tests__/fakeCardSupabase';
import { compareMonthFigures, compareCardFigures, checkPayloadAgainstLedger, type MonthFigures } from '@/lib/reviewPayloadCheck';
import type { MonthTotals } from '@/lib/dashboardHelpers';

// ---------------------------------------------------------------------------
// The review's payload against the dashboard and the Cards page, to the cent,
// before any AI call (2026-12-02).
// ---------------------------------------------------------------------------

// 2be22642's November 2026, as the dashboard shows it.
const NOVEMBER: MonthFigures = {
  income: 12527.44, expenses: 15294, savings: 814.15, debtPayments: 500, borrowed: 500, withdrawn: 650, netCashFlow: -4080.71,
};
const ledgerOf = (m: MonthFigures): MonthTotals => ({
  totalIncome: m.income, totalExpenses: m.expenses, totalSavings: m.savings, totalDebtPayments: m.debtPayments,
  totalBorrowed: m.borrowed, totalWithdrawn: m.withdrawn, netCashFlow: m.netCashFlow, savingsByDestination: [],
} as MonthTotals);

describe('compareMonthFigures', () => {
  it('equal figures: no mismatch', () => {
    expect(compareMonthFigures(NOVEMBER, ledgerOf(NOVEMBER))).toEqual([]);
  });

  it.each(Object.keys(NOVEMBER) as (keyof MonthFigures)[])('one cent off on %s is a mismatch, with both values', (field) => {
    const payload = { ...NOVEMBER, [field]: NOVEMBER[field] + 0.01 };
    expect(compareMonthFigures(payload, ledgerOf(NOVEMBER))).toEqual([
      { field: `month.${field}`, payload: payload[field], ledger: NOVEMBER[field] },
    ]);
  });

  it('floating-point noise below a cent is not a mismatch', () => {
    expect(compareMonthFigures({ ...NOVEMBER, income: 12527.44 + 1e-9 }, ledgerOf(NOVEMBER))).toEqual([]);
  });
});

describe('compareCardFigures', () => {
  // The December 1 letter's Visa Avion against the Cards page's.
  const card = { cardId: 'v', cardName: 'Visa Avion', closeDay: 27, cycleMonth: '2026-11', goal: 3000, spent: 2368, previousCycleSpent: 5696.18, categories: [] };
  const none = new Map<string, number>();

  it('catches the December 1 letter: $2,368 under goal vs $3,518.37, $518.37 over', () => {
    expect(compareCardFigures(card, { goal: 3000, spent: 3518.37, categoryActuals: none }, { goal: 3000, spent: 5696.18, categoryActuals: none })).toEqual([
      { field: 'cards[Visa Avion].spent', payload: 2368, ledger: 3518.37 },
      { field: 'cards[Visa Avion].overGoalBy', payload: null, ledger: 518.37 },
    ]);
  });

  it('a matching card: no mismatch', () => {
    expect(compareCardFigures({ ...card, spent: 3518.37, overGoalBy: 518.37 }, { goal: 3000, spent: 3518.37, categoryActuals: none }, { goal: 3000, spent: 5696.18, categoryActuals: none })).toEqual([]);
  });

  it('a goal of 0 is "unset" on the Cards page, never over: no overGoalBy expected', () => {
    expect(compareCardFigures({ ...card, goal: 0, spent: 50 }, { goal: 0, spent: 50, categoryActuals: none }, { goal: 0, spent: 5696.18, categoryActuals: none })).toEqual([]);
  });

  it("each planned category's actual, this cycle and the one before, against the cycle read", () => {
    const cats = [{ categoryId: 'rest', name: 'Restaurants', actual: 500, previousActual: 810.54 }];
    expect(compareCardFigures(
      { ...card, spent: 3518.37, overGoalBy: 518.37, categories: cats },
      { goal: 3000, spent: 3518.37, categoryActuals: new Map([['rest', 629.2]]) },
      { goal: 3000, spent: 5696.18, categoryActuals: new Map([['rest', 810.54]]) },
    )).toEqual([{ field: 'cards[Visa Avion].categories[Restaurants].actual', payload: 500, ledger: 629.2 }]);
  });

  it('goal null vs a goal, and the previous cycle, are each checked', () => {
    expect(compareCardFigures({ ...card, goal: null, spent: 100, previousCycleSpent: 1 }, { goal: 1000, spent: 100, categoryActuals: none }, { goal: null, spent: 2, categoryActuals: none })).toEqual([
      { field: 'cards[Visa Avion].goal', payload: null, ledger: 1000 },
      { field: 'cards[Visa Avion].previousCycleSpent', payload: 1, ledger: 2 },
    ]);
  });
});

describe('checkPayloadAgainstLedger — reads through the dashboard and Cards page functions', () => {
  const HH = 'hh-1';
  const accounts = [
    { id: 'chq', household_id: HH, name: 'Chequing', type: 'chequing', is_sinking_fund: false },
    { id: 'visa', household_id: HH, name: 'Visa', type: 'credit_card', is_sinking_fund: false, statement_close_day: 27 },
  ];
  const tx = (id: string, account_id: string, date: string, amount: number, type: string): Row =>
    ({ id, household_id: HH, account_id, date, amount, type, transfer_peer_id: null, category_id: null, is_bridge: false });
  // 1,200 chequing rows in November and 1,100 card rows in its cycle: both
  // past one request's cap.
  const store = () => ({
    accounts,
    transactions: [
      ...Array.from({ length: 1200 }, (_, i) => tx(`c${String(i).padStart(4, '0')}`, 'chq', '2026-11-10', 10, 'expense')),
      ...Array.from({ length: 1100 }, (_, i) => tx(`v${String(i).padStart(4, '0')}`, 'visa', '2026-11-05', 2, 'expense')),
    ],
    monthly_goals: [{ household_id: HH, account_id: 'visa', month: '2026-11-01', card_goal: 3000 }],
    card_envelope_items: [],
  });
  const month: MonthFigures = { income: 0, expenses: 12000, savings: 0, debtPayments: 0, borrowed: 0, withdrawn: 0, netCashFlow: -12000 };
  const visa = { cardId: 'visa', cardName: 'Visa', closeDay: 27, cycleMonth: '2026-11', goal: 3000, spent: 2200, previousCycleSpent: 0, categories: [] };

  it('every row counts, through a 1,000-row cap: the true figures match', async () => {
    const { client } = makeFakeCardSupabase(store(), { maxRows: 1000 });
    const result = await checkPayloadAgainstLedger({
      supabase: client as never, householdId: HH, month: '2026-11', today: '2026-12-01',
      accounts: accounts as never, monthFigures: month, cards: [visa],
    });
    expect(result).toEqual([]);
  });

  it('a payload built from the first 1,000 rows is refused, with both values', async () => {
    const { client } = makeFakeCardSupabase(store(), { maxRows: 1000 });
    const result = await checkPayloadAgainstLedger({
      supabase: client as never, householdId: HH, month: '2026-11', today: '2026-12-01',
      accounts: accounts as never,
      monthFigures: { ...month, expenses: 10000, netCashFlow: -10000 },
      cards: [{ ...visa, spent: 2000 }],
    });
    expect(result).toEqual([
      { field: 'month.expenses', payload: 10000, ledger: 12000 },
      { field: 'month.netCashFlow', payload: -10000, ledger: -12000 },
      { field: 'cards[Visa].spent', payload: 2000, ledger: 2200 },
    ]);
  });
});
