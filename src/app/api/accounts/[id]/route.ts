import { NextResponse } from 'next/server';
import { selectAllTransactions } from '@/lib/selectAllRows';
import { createClient } from '@/lib/supabase-server';
import { computeGoalBalance, GOAL_ACCOUNT_TYPES, acceptsOpeningBalance } from '@/lib/dashboardHelpers';
import { setOpeningBalance } from '@/lib/openingBalance';
import { businessToday } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';

async function getHousehold(supabase: Awaited<ReturnType<typeof createClient>>) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: userRow } = await supabase
    .from('users').select('household_id').eq('id', user.id).single();
  return userRow?.household_id ?? null;
}

// PATCH: update a card's statement_close_day/payment_day, or a goal's name /
// target amount / target date (both clearable — "no target" is a valid
// state) / debt amount owed.
//
// A debt's amount owed is corrected via a NEW transaction row (the delta
// between the desired balance and today's actual balance), never by
// mutating the original opening-balance row — the ledger stays
// append-honest, same principle as everywhere else money moves in this app.
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { statementCloseDay, paymentDay, name, goalTarget, goalTargetDate, newAmountOwed, openingBalance } = body;

    const supabase = await createClient();
    const householdId = await getHousehold(supabase);
    if (!householdId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const { data: current } = await supabase
      .from('accounts')
      .select('id, type')
      .eq('id', id)
      .eq('household_id', householdId)
      .single();
    if (!current) return NextResponse.json({ error: 'Account not found' }, { status: 404 });

    const timezone = await getHouseholdTimezone(supabase, householdId);

    // Validate day values when provided
    const toDay = (v: unknown) => {
      if (v === null || v === undefined) return undefined;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 31) return 'invalid';
      return n;
    };

    const closeDay = toDay(statementCloseDay);
    const payDay   = toDay(paymentDay);
    if (closeDay === 'invalid' || payDay === 'invalid') {
      return NextResponse.json({ error: 'Day must be between 1 and 31' }, { status: 400 });
    }

    if (name !== undefined && !String(name).trim()) {
      return NextResponse.json({ error: 'Name cannot be empty' }, { status: 400 });
    }

    const updates: Record<string, number | string | null> = {};
    if (closeDay !== undefined) updates.statement_close_day = closeDay as number;
    if (payDay   !== undefined) updates.payment_day         = payDay   as number;
    if (name !== undefined) updates.name = String(name).trim();
    // Clearable: goalTarget/goalTargetDate explicitly sent as null clears
    // them ("no target" is a valid state) — only an entirely absent field
    // leaves the current value untouched.
    if ('goalTarget' in body) {
      if (goalTarget !== null && (typeof goalTarget !== 'number' || goalTarget < 0)) {
        return NextResponse.json({ error: 'Target amount must be a positive number or null' }, { status: 400 });
      }
      updates.goal_target = goalTarget;
    }
    if ('goalTargetDate' in body) {
      updates.goal_target_date = goalTargetDate;
    }

    // Opening balance — a STATED STARTING POSITION, not a record of an event,
    // so it is upserted in place rather than corrected by a delta row. This is
    // deliberately the opposite of newAmountOwed below, which appends a
    // 'Balance correction' because a debt balance genuinely moved over time.
    // Sending null or 0 removes it ("I never had a starting balance"), which
    // is a real answer and distinct from omitting the field entirely.
    if ('openingBalance' in body) {
      // These two would fight. newAmountOwed's delta is computed from the
      // balance as it stands, and changing the opening balance in the same
      // request moves that balance underneath it — the delta would be wrong
      // by exactly the opening-balance change. They mean different things
      // (a re-baseline vs. a restated starting position); pick one.
      if (newAmountOwed !== undefined && newAmountOwed !== null) {
        return NextResponse.json(
          { error: 'Send either openingBalance or newAmountOwed, not both — they would compute against each other.' },
          { status: 400 }
        );
      }
      if (!acceptsOpeningBalance(current.type)) {
        return NextResponse.json(
          { error: 'An opening balance can only be set on a savings, TFSA, RRSP, or debt account.' },
          { status: 400 }
        );
      }
      if (openingBalance !== null && !Number.isFinite(Number(openingBalance))) {
        return NextResponse.json({ error: 'Opening balance must be a number or null' }, { status: 400 });
      }
    }

    // Debt correction: insert a new transaction for the delta between the
    // desired balance and today's actual (today-cutoff) balance — never
    // mutate the opening row. Only meaningful for a debt account.
    let correctionAmount: number | null = null;
    if (newAmountOwed !== undefined && newAmountOwed !== null) {
      if (current.type !== 'debt') {
        return NextResponse.json({ error: 'Amount owed only applies to a debt account' }, { status: 400 });
      }
      const desiredOwed = Number(newAmountOwed);
      if (!Number.isFinite(desiredOwed) || desiredOwed < 0) {
        return NextResponse.json({ error: 'Amount owed must be a non-negative number' }, { status: 400 });
      }
      const today = businessToday(timezone);
      // Every row of the account (selectAllTransactions): one request stops at 1,000.
      const allTxns = await selectAllTransactions<{ amount: number | string; type: string; account_id: string | null; date?: string }>(
        supabase, 'account transactions', 'amount, type, account_id, date',
        (q) => q.eq('household_id', householdId).eq('account_id', id)
      );
      const currentBalance = computeGoalBalance(
        allTxns,
        id,
        today
      );
      const desiredBalance = -Math.abs(desiredOwed); // debt balance is always <= 0
      correctionAmount = Math.round((desiredBalance - currentBalance) * 100) / 100;
    }

    if (Object.keys(updates).length === 0 && correctionAmount === null && !('openingBalance' in body)) {
      return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
    }

    // Applied before the account row update so a failure here surfaces as an
    // error instead of a half-applied edit. Unlike account creation, this is
    // fatal: the household explicitly asked for this number to change.
    if ('openingBalance' in body) {
      const amount = openingBalance === null ? null : Number(openingBalance);
      const obErr = await setOpeningBalance(
        supabase, householdId, id, amount, businessToday(timezone)
      );
      if (obErr) {
        console.error('Opening balance update error:', obErr);
        return NextResponse.json({ error: obErr }, { status: 500 });
      }
    }

    if (correctionAmount !== null && correctionAmount !== 0) {
      const { data: { user } } = await supabase.auth.getUser();
      const { data: member } = await supabase
        .from('household_members').select('id')
        .eq('household_id', householdId).eq('user_id', user?.id ?? '').single();

      const { error: correctionErr } = await supabase.from('transactions').insert({
        household_id: householdId,
        member_id: member?.id ?? null,
        category_id: null,
        description: 'Balance correction',
        amount: correctionAmount,
        date: businessToday(timezone),
        type: 'transfer',
        source: 'manual',
        account_id: id,
      });
      if (correctionErr) {
        console.error('Debt correction insert error:', correctionErr);
        return NextResponse.json({ error: correctionErr.message }, { status: 500 });
      }
    }

    let account = current;
    if (Object.keys(updates).length > 0) {
      const { data: updated, error } = await supabase
        .from('accounts')
        .update(updates)
        .eq('id', id)
        .eq('household_id', householdId)
        .select('id, name, type, statement_close_day, payment_day, goal_target, goal_target_date')
        .single();

      if (error) {
        console.error('Account PATCH error:', error);
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      if (!updated) return NextResponse.json({ error: 'Account not found' }, { status: 404 });
      account = updated;
    }

    return NextResponse.json({ account });
  } catch (error) {
    console.error('Account PATCH threw:', error);
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE: remove an account. Chequing cannot be deleted (it's the base
// account). A goal/debt account routes through delete_goal_account (RPC) —
// honest consequences (relabel past chequing history, cancel future
// transfers + the recurring rule) instead of the generic block-if-has-
// transactions guard below, which every goal would otherwise always hit.
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const supabase = await createClient();
    const householdId = await getHousehold(supabase);
    if (!householdId) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const { data: account } = await supabase
      .from('accounts')
      .select('type, is_sinking_fund')
      .eq('id', id)
      .eq('household_id', householdId)
      .single();

    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    if (account.type === 'chequing') {
      return NextResponse.json({ error: 'Cannot delete the chequing account' }, { status: 400 });
    }

    // A sinking-fund buffer is a 'savings' account too, so this check MUST
    // come before the generic goal-account branch below — it carries expense
    // rows (bill payments) that delete_goal_account's blanket delete would
    // silently erase with no trace. See 20260727000000_delete_sinking_fund_buffer.sql.
    if (account.is_sinking_fund) {
      const timezone = await getHouseholdTimezone(supabase, householdId);
      const today = businessToday(timezone);
      const { data: result, error: rpcErr } = await supabase.rpc('delete_sinking_fund_buffer', {
        p_household_id: householdId,
        p_account_id: id,
        p_today: today,
      });
      if (rpcErr) {
        console.error('delete_sinking_fund_buffer RPC error:', rpcErr);
        return NextResponse.json({ error: rpcErr.message || 'Failed to delete reserve fund' }, { status: 500 });
      }
      return NextResponse.json({ deleted: true, ...result });
    }

    if ((GOAL_ACCOUNT_TYPES as readonly string[]).includes(account.type)) {
      const timezone = await getHouseholdTimezone(supabase, householdId);
      const today = businessToday(timezone);
      const { data: result, error: rpcErr } = await supabase.rpc('delete_goal_account', {
        p_household_id: householdId,
        p_goal_id: id,
        p_today: today,
      });
      if (rpcErr) {
        console.error('delete_goal_account RPC error:', rpcErr);
        return NextResponse.json({ error: rpcErr.message || 'Failed to delete goal' }, { status: 500 });
      }
      return NextResponse.json({ deleted: true, ...result });
    }

    // Block deletion when transactions exist — account_id is NOT NULL in the DB
    const { count } = await supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', id);
    if (count && count > 0) {
      return NextResponse.json(
        { error: 'Cannot delete an account that has transactions. Remove all transactions first.' },
        { status: 400 }
      );
    }

    const { error } = await supabase
      .from('accounts')
      .delete()
      .eq('id', id)
      .eq('household_id', householdId);

    if (error) {
      console.error('Account delete error:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    return NextResponse.json({ deleted: true });
  } catch (error) {
    console.error('Account DELETE threw:', error);
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
