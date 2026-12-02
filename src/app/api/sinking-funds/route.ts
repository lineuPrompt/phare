import { NextResponse } from 'next/server';
import { selectAllTransactions, byDateThenId } from '@/lib/selectAllRows';
import { createClient } from '@/lib/supabase-server';
import { computeGoalBalance } from '@/lib/dashboardHelpers';
import { computeContributionDrift } from '@/lib/contributionDrift';
import { businessToday, nextOccurrence, firstOfNextMonth } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';

/**
 * GET /api/sinking-funds
 *
 * The management-page read path (Build 4 Part A lifecycle, 2026-07-21) —
 * everything needed to view and act on the ONE shared buffer: real balance,
 * the recurring contribution (amount + next date, so an edit can be driven
 * straight through the existing PATCH /api/recurring/[id] split machinery),
 * contribution history (past) vs upcoming (future, materialized ahead of
 * time), and bills already paid from it. Per-fund rows stay informational —
 * see dashboard/route.ts's sinkingFunds shape, same convention here.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const { data: userRow } = await supabase
      .from('users').select('household_id').eq('id', user.id).single();
    if (!userRow?.household_id) return NextResponse.json({ error: 'No household' }, { status: 400 });
    const householdId = userRow.household_id;

    // Every read below reports its own failure, as GET /api/goals does: a
    // failed read used to answer 200 with a $0 Reserve Fund and no funds,
    // which every client showed as the real figure.
    const readFailed = (what: string, err: { message: string }) => {
      console.error(`Sinking funds GET ${what} read error:`, err);
      return NextResponse.json({ error: `Failed to load reserve funds: could not read ${what}: ${err.message}` }, { status: 500 });
    };

    const { data: fundRows, error: fundsErr } = await supabase
      .from('sinking_funds')
      .select('id, name, annual_amount, monthly_provision, due_month, linked_account_id, active')
      .eq('household_id', householdId);
    if (fundsErr) return readFailed('sinking_funds', fundsErr);
    const funds = (fundRows ?? []).map((sf) => ({
      id: sf.id,
      name: sf.name,
      annual_amount: Number(sf.annual_amount),
      monthly_provision: Number(sf.monthly_provision),
      due_month: sf.due_month,
      active: sf.active !== false,
    }));

    const linkedAccountId = (fundRows ?? []).find((sf) => sf.linked_account_id)?.linked_account_id ?? null;
    // Contribution follows the sum of ACTIVE allocations only — excluded
    // lines are display-only and never count toward what the buffer funds.
    const totalMonthlyProvision = Math.round(
      (fundRows ?? [])
        .filter((sf) => sf.active !== false)
        .reduce((sum, sf) => sum + Number(sf.monthly_provision ?? 0), 0) * 100
    ) / 100;

    if (!linkedAccountId) {
      return NextResponse.json({
        funds,
        buffer: {
          linkedAccountId: null,
          balance: 0,
          fundedAlready: false,
          totalMonthlyProvision,
          contributionAmount: null,
          cadence: null,
          secondDay: null,
          anchorDate: null,
          recurringItemId: null,
          nextContributionDate: null,
          tombstonesAfterBoundary: 0,
          contributions: [],
          upcomingContributions: [],
          withdrawals: [],
          billsPaid: [],
        },
      });
    }

    const timezone = await getHouseholdTimezone(supabase, householdId);
    const today = businessToday(timezone);

    let txRows: { id: string; date: string }[];
    try {
      txRows = (await selectAllTransactions<{ date: string }>(
        supabase, 'reserve transactions', 'id, amount, type, account_id, date, description',
        (q) => q.eq('household_id', householdId).eq('account_id', linkedAccountId)
      )).sort(byDateThenId).reverse(); // newest first, as before
    } catch (err) {
      return readFailed('transactions', { message: (err instanceof Error ? err.message : String(err)).replace(/^[\w -]+ read failed: /, '') });
    }
    const allTx = txRows as unknown as {
      id: string; amount: number | string; type: string; account_id: string | null;
      date: string; description: string | null;
    }[];

    const balance = computeGoalBalance(allTx, linkedAccountId, today);

    const toLine = (tx: typeof allTx[number]) => ({
      id: tx.id, date: tx.date, description: tx.description, amount: Number(tx.amount),
    });
    // A contribution is stored positive; a withdrawal (a draw back to
    // chequing, 2026-10-27) negative on the buffer side. Split by sign so a
    // withdrawal never reads as a contribution, and never feeds the drift
    // check below, which compares contributions against the rule's amount.
    const transferRows = allTx.filter((t) => t.type === 'transfer' && Number(t.amount) >= 0);
    const contributions = transferRows.filter((t) => t.date <= today).map(toLine);
    const upcomingContributions = transferRows.filter((t) => t.date > today).map(toLine)
      .sort((a, b) => a.date.localeCompare(b.date));
    // Amount shown as a positive magnitude; past and future together, newest
    // first, as the query already orders them.
    const withdrawals = allTx
      .filter((t) => t.type === 'transfer' && Number(t.amount) < 0)
      .map((t) => ({ ...toLine(t), amount: -Number(t.amount) }));
    const billsPaid = allTx.filter((t) => t.type === 'expense' && t.date <= today).map(toLine);

    const { data: recurringRow, error: ruleErr } = await supabase
      .from('recurring_items')
      .select('id, amount, cadence, anchor_date, second_day, effective_from')
      .eq('household_id', householdId)
      .eq('destination_account_id', linkedAccountId)
      .eq('type', 'transfer')
      .eq('active', true)
      .maybeSingle();
    if (ruleErr) return readFailed('recurring_items', ruleErr);

    const recurringItemId = recurringRow?.id ?? null;
    const contributionAmount = recurringRow ? Number(recurringRow.amount) : null;
    const cadence = recurringRow?.cadence ?? null;
    const secondDay = recurringRow?.second_day ?? null;
    const anchorDate = recurringRow?.anchor_date ?? null;

    // Detached occurrences (edited or deleted singles) dated on/after the
    // boundary a schedule edit would use. A tombstone is keyed to a DATE, so
    // it survives an amount change intact but cannot follow the schedule to a
    // new day: move the 9th to the 15th and a tombstoned 9th no longer
    // matches anything the new rule generates, leaving either a duplicate
    // (edited singles keep their row — detach nulls recurring_item_id, so the
    // split's delete misses them) or a resurrected occurrence (deleted
    // singles come back on the new day). Surfaced so the UI can say this
    // BEFORE the household commits, rather than letting them find out after.
    let tombstonesAfterBoundary = 0;
    if (recurringItemId) {
      const { count, error: skippedErr } = await supabase
        .from('recurring_skipped_dates')
        .select('date', { count: 'exact', head: true })
        .eq('household_id', householdId)
        .eq('recurring_item_id', recurringItemId)
        .gte('date', firstOfNextMonth(today));
      if (skippedErr) return readFailed('recurring_skipped_dates', skippedErr);
      tombstonesAfterBoundary = count ?? 0;
    }
    const nextContributionDate = recurringRow
      ? nextOccurrence(
          { cadence: recurringRow.cadence, anchorDate: recurringRow.anchor_date, secondDay: recurringRow.second_day },
          today
        )
      : null;

    return NextResponse.json({
      funds,
      buffer: {
        linkedAccountId,
        balance,
        fundedAlready: balance > 0,
        totalMonthlyProvision,
        contributionAmount,
        cadence,
        secondDay,
        anchorDate,
        recurringItemId,
        nextContributionDate,
        tombstonesAfterBoundary,
        // Same check the goal cards run. The buffer's upcoming rows are
        // read-only in this section, but they are NOT out of reach: the
        // Timeline's day ledger edits any transfer row, buffer contributions
        // included, and detaches it exactly the same way. This household
        // already has one such row ($350 against a $628.02 rule), so the
        // notice is not hypothetical here.
        contributionDrift: computeContributionDrift(
          upcomingContributions,
          contributionAmount,
          recurringRow?.effective_from ?? null
        ),
        contributions,
        upcomingContributions,
        withdrawals,
        billsPaid,
      },
    });
  } catch (error) {
    console.error('Sinking funds GET error:', error);
    return NextResponse.json({ error: 'Failed to load reserve funds' }, { status: 500 });
  }
}
