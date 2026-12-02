import { NextResponse } from 'next/server';
import { selectAllTransactions, byDateThenId } from '@/lib/selectAllRows';
import { createClient } from '@/lib/supabase-server';
import {
  categoryActualsForCard,
  uncategorizedSpend,
  totalSpendForCard,
  envelopeRemaining,
  envelopeStatus,
  EnvTx,
  CardTxRow,
  groupEntriesByCategory,
  cycleState,
  pastPlanState,
} from '@/lib/envelopeHelpers';
import { categoryDisplayName } from '@/lib/categoryTranslations';
import { businessToday, statementCycleWindow } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';
import { fetchCardPlanForMonth, fetchLaterOwnPlanMonths } from '@/lib/cardPlanServer';
import { cardPlanWriter } from '@/lib/cardPlanWriter';

async function resolveHousehold(supabase: Awaited<ReturnType<typeof createClient>>) {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data } = await supabase
    .from('users').select('household_id').eq('id', user.id).single();
  return data?.household_id ? { householdId: data.household_id as string, userId: user.id } : null;
}

// GET /api/card-envelope?cardId=<uuid>&month=YYYY-MM
// Returns the decision-view payload for one card and month:
//   card details, total goal, per-category sub-budgets + actuals, uncategorized, total spent.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const cardId = url.searchParams.get('cardId');
    const monthParam = url.searchParams.get('month');
    const locale = url.searchParams.get('locale') === 'fr' ? 'fr' : 'en';

    if (!cardId || !monthParam || !/^\d{4}-\d{2}$/.test(monthParam)) {
      return NextResponse.json({ error: 'cardId and month (YYYY-MM) required' }, { status: 400 });
    }

    const supabase = await createClient();
    const ctx = await resolveHousehold(supabase);
    if (!ctx) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    const { householdId } = ctx;

    // Card account details
    const { data: card } = await supabase
      .from('accounts')
      .select('id, name, type, statement_close_day, payment_day')
      .eq('id', cardId)
      .eq('household_id', householdId)
      .single();
    if (!card) return NextResponse.json({ error: 'Card not found' }, { status: 404 });

    // Statement-cycle scoping (2026-07-31) — see envelopeHelpers.ts's
    // rewritten DISPLAY CONTRACT. closeDay null falls back to the plain
    // calendar month via statementCycleWindow's own fallback, so a card with
    // no close day set behaves exactly as before.
    const closeDay = (card.statement_close_day as number | null) ?? null;
    const cycleWindow = statementCycleWindow(monthParam, closeDay);

    // Closed cycles (close date passed) are history: snapshot-only goal, and
    // the plan is read-only — see POST below and envelopeHelpers.cycleState.
    const timezone = await getHouseholdTimezone(supabase, householdId);
    const state = cycleState(monthParam, closeDay, businessToday(timezone));
    const closed = state === 'closed';

    // The card's plan for this month — goal and category budgets — by the
    // one read rule (cardPlanServer.fetchCardPlanForMonth): closed → this
    // month's own snapshot; open/future → carried forward. The grid, the
    // cross-card strip and the monthly review resolve the same way.
    const { goal: totalGoal, items } = await fetchCardPlanForMonth(supabase, householdId, cardId, monthParam, closed);

    // Later open/future months with a plan of their own: what the editor
    // asks about before saving this month. A closed month is not editable,
    // so it has nothing to ask.
    const laterPlanMonths = closed
      ? []
      : await fetchLaterOwnPlanMonths(supabase, householdId, cardId, monthParam, closeDay, businessToday(timezone));

    // Transactions for this card's statement cycle — the window can spill
    // into the adjacent calendar month at either end, so the query is scoped
    // to the cycle window itself, not the calendar month.
    const txns = (await selectAllTransactions<EnvTx>(
      supabase, 'card cycle transactions',
      'id, account_id, amount, category_id, type, date, is_bridge, description, installment_label, recurring_item_id',
      (q) => q.eq('household_id', householdId).eq('account_id', cardId).gte('date', cycleWindow.start).lte('date', cycleWindow.end)
    )).sort(byDateThenId);
    const byCategory = categoryActualsForCard(txns, cardId, monthParam, closeDay);

    // Per-category entry lines for the accordion — same cycle-window filter
    // categoryActualsForCard uses above, so the entry list can never drift
    // from the $ actual shown next to it. See groupEntriesByCategory's
    // docstring for the current display contract (statement cycle, not
    // calendar month).
    const { byCategory: entriesByCategory, uncategorized: uncategorizedEntries } =
      groupEntriesByCategory(txns as CardTxRow[], cardId, monthParam, closeDay);

    // All household expense categories — needed both for the editor's
    // add-category dropdown and to name any category that has net activity
    // (e.g. a refund) but no saved envelope item.
    const { data: categories } = await supabase
      .from('categories')
      .select('id, name, name_fr')
      .eq('household_id', householdId)
      .eq('type', 'expense')
      .order('name');
    const categoryById = new Map((categories ?? []).map((c) => [c.id, c]));

    const envelopeItems = items.map((item) => {
      const cats = item.categories;
      const monthlyAmount = item.monthlyAmount;
      const actual = byCategory.get(item.categoryId) ?? 0;
      return {
        categoryId: item.categoryId,
        categoryName: cats ? categoryDisplayName(cats, locale) : '?',
        monthlyAmount,
        actual,
        remaining: envelopeRemaining(monthlyAmount, actual),
        status: envelopeStatus(monthlyAmount, actual),
        planned: true,
      };
    });

    // Categories with net activity (spend or a refund) but no saved envelope
    // item — still visible and netted, never a totals-only ghost.
    const coveredIds = new Set(envelopeItems.map((i) => i.categoryId));
    for (const [categoryId, actual] of byCategory) {
      if (coveredIds.has(categoryId)) continue;
      const cat = categoryById.get(categoryId);
      envelopeItems.push({
        categoryId,
        categoryName: cat ? categoryDisplayName(cat, locale) : '?',
        monthlyAmount: 0,
        actual,
        remaining: envelopeRemaining(0, actual),
        status: envelopeStatus(0, actual),
        planned: false,
      });
    }

    const uncategorized = uncategorizedSpend(txns, cardId, monthParam, closeDay);
    const totalSpent = totalSpendForCard(txns, cardId, monthParam, closeDay);

    const categoriesForEditor = (categories ?? []).map((c) => ({
      id: c.id,
      name: categoryDisplayName(c, locale),
    }));

    return NextResponse.json({
      card,
      totalGoal,
      envelopeItems,
      uncategorized,
      totalSpent,
      categories: categoriesForEditor,
      entriesByCategory,
      uncategorizedEntries,
      cycleState: state,
      laterPlanMonths,
      // Closed cycles only: what was saved for exactly this month. Items above
      // and totalGoal are that month's own snapshot when closed.
      pastPlan: closed ? pastPlanState(items.length > 0, totalGoal !== null) : null,
    });
  } catch (error) {
    console.error('GET /api/card-envelope error:', error);
    return NextResponse.json({ error: 'Failed to load envelope' }, { status: 500 });
  }
}

// POST /api/card-envelope
// Saves a card's complete envelope: total goal, category sub-budgets, statement days.
// Body: {
//   cardId: string, month: string (YYYY-MM),
//   totalGoal: number,
//   items: Array<{ categoryId: string, monthlyAmount: number }>,
//   statementCloseDay: number | null, paymentDay: number | null
// }
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { cardId, month, totalGoal, items, statementCloseDay, paymentDay, laterPlans, laterPlanMonths: seenLaterMonths } = body;

    if (!cardId || !month || !/^\d{4}-\d{2}$/.test(month)) {
      return NextResponse.json({ error: 'cardId and month required' }, { status: 400 });
    }
    if (typeof totalGoal !== 'number' || totalGoal < 0) {
      return NextResponse.json({ error: 'Invalid totalGoal' }, { status: 400 });
    }
    if (!Array.isArray(items)) {
      return NextResponse.json({ error: 'items must be an array' }, { status: 400 });
    }
    if (!items.every((i: unknown) => typeof (i as { categoryId?: unknown } | null)?.categoryId === 'string')) {
      return NextResponse.json({ error: 'Each item needs a categoryId' }, { status: 400 });
    }
    if (laterPlans !== undefined && laterPlans !== 'apply' && laterPlans !== 'keep') {
      return NextResponse.json({ error: "laterPlans must be 'apply' or 'keep'" }, { status: 400 });
    }
    if (laterPlans !== undefined && !(Array.isArray(seenLaterMonths) && seenLaterMonths.every((m: unknown) => typeof m === 'string'))) {
      return NextResponse.json({ error: 'laterPlanMonths must list the months the choice was made about' }, { status: 400 });
    }

    const supabase = await createClient();
    const ctx = await resolveHousehold(supabase);
    if (!ctx) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    const { householdId } = ctx;

    // Guard: account must belong to this household
    const { data: card } = await supabase
      .from('accounts')
      .select('id, statement_close_day')
      .eq('id', cardId)
      .eq('household_id', householdId)
      .single();
    if (!card) return NextResponse.json({ error: 'Card not found' }, { status: 404 });

    // CLOSED-CYCLE LOCK (2026-09-11). Once a cycle's statement close date has
    // passed, its goal and category budgets are history — what the family
    // planned for that month — and must not be rewritten after its spending
    // is known. This is the enforcement; the Cards page hiding its Edit
    // button is only a courtesy. Checked BEFORE any write, so a refused
    // request changes nothing, statement days included.
    //
    // Uses the card's STORED close day, not one in this request body: a
    // request cannot unlock a month by claiming a later close day.
    // Transaction entry (POST /api/expenses) is deliberately NOT locked — a
    // late-posted charge still belongs to its closed cycle.
    const storedCloseDay = (card.statement_close_day as number | null) ?? null;
    const timezone = await getHouseholdTimezone(supabase, householdId);
    const today = businessToday(timezone);
    if (cycleState(month, storedCloseDay, today) === 'closed') {
      return NextResponse.json(
        { error: 'This statement has closed. Its plan can no longer be changed.', code: 'cycle_closed' },
        { status: 409 }
      );
    }

    // OWN CATEGORIES ONLY (launch plan 1.6). The plan is written through the
    // service role below, which no RLS checks, so every category named must be
    // proven to be this household's own first. Checked before any write.
    const categoryIds = [...new Set((items as { categoryId: string }[]).map((i) => i.categoryId))];
    if (categoryIds.length > 0) {
      const { data: ownCategories, error: categoryErr } = await supabase
        .from('categories')
        .select('id')
        .eq('household_id', householdId)
        .in('id', categoryIds);
      if (categoryErr) {
        console.error('Envelope categories check error:', categoryErr);
        return NextResponse.json({ error: `Failed to check categories: ${categoryErr.message}` }, { status: 500 });
      }
      if ((ownCategories ?? []).length !== categoryIds.length) {
        return NextResponse.json(
          { error: 'One or more categories do not belong to this household', code: 'unknown_category' },
          { status: 400 }
        );
      }
    }

    // LATER PLANS (2026-09-29). A later open/future month with a plan of its
    // own outranks this one (order is by month, never by save time), so
    // saving this month does not reach it. The household decides, explicitly,
    // for exactly the months it was shown: 'apply' removes those later plans
    // so this month carries into them; 'keep' leaves them. No choice, or a
    // choice made about a different set of months (the page went stale), is
    // refused BEFORE any write. Closed months are never in the list, so they
    // are never touched.
    const laterOwnPlanMonths = await fetchLaterOwnPlanMonths(supabase, householdId, cardId, month, storedCloseDay, today);
    if (laterOwnPlanMonths.length > 0) {
      const seen = laterPlans !== undefined ? [...new Set(seenLaterMonths as string[])].sort() : null;
      if (seen === null || seen.join(',') !== laterOwnPlanMonths.join(',')) {
        return NextResponse.json(
          {
            error: 'Later months have their own plans. Choose whether this plan replaces them.',
            code: 'later_plans_decision_required',
            laterPlanMonths: laterOwnPlanMonths,
          },
          { status: 409 }
        );
      }
    }

    const monthStart = `${month}-01`;

    // Every plan write goes through the service role (launch plan 1.6):
    // members can only read monthly_goals and card_envelope_items, so the
    // closed-cycle lock above cannot be stepped around. Each write names the
    // household itself.
    const writer = await cardPlanWriter();

    // 1. Upsert monthly goal for this card + month
    const { error: goalErr } = await writer
      .from('monthly_goals')
      .upsert(
        { household_id: householdId, account_id: cardId, month: monthStart, card_goal: totalGoal },
        { onConflict: 'household_id,account_id,month' }
      );
    if (goalErr) {
      console.error('Envelope goal upsert error:', goalErr);
      return NextResponse.json({ error: 'Failed to save goal' }, { status: 500 });
    }

    // 2. Replace this month's envelope items only (month-scoped: never
    // touches another month's saved rows).
    const { error: delErr } = await writer
      .from('card_envelope_items')
      .delete()
      .eq('household_id', householdId)
      .eq('account_id', cardId)
      .eq('month', monthStart);
    if (delErr) {
      console.error('Envelope items delete error:', delErr);
      return NextResponse.json({ error: 'Failed to update categories' }, { status: 500 });
    }

    if (items.length > 0) {
      const rows = items.map((item: { categoryId: string; monthlyAmount: number }) => ({
        household_id: householdId,
        account_id: cardId,
        category_id: item.categoryId,
        monthly_amount: item.monthlyAmount,
        month: monthStart,
      }));
      const { error: insErr } = await writer.from('card_envelope_items').insert(rows);
      if (insErr) {
        console.error('Envelope items insert error:', insErr);
        return NextResponse.json({ error: 'Failed to save categories' }, { status: 500 });
      }
    }

    // 2b. 'apply': remove the later months' own plans so this month carries
    // into them. This month is already saved, so a failure here is partial
    // and says so: the later months still hold their own plans.
    let laterPlansRemoved = 0;
    if (laterPlans === 'apply' && laterOwnPlanMonths.length > 0) {
      const laterStarts = laterOwnPlanMonths.map((m) => `${m}-01`);
      for (const table of ['monthly_goals', 'card_envelope_items'] as const) {
        const { error: removeErr } = await writer
          .from(table)
          .delete()
          .eq('household_id', householdId)
          .eq('account_id', cardId)
          .in('month', laterStarts);
        if (removeErr) {
          console.error(`Later plans ${table} delete error:`, removeErr);
          return NextResponse.json(
            {
              error: `This month's plan was saved, but the later months' plans could not be replaced: ${removeErr.message}`,
              code: 'later_plans_remove_failed',
            },
            { status: 500 }
          );
        }
      }
      laterPlansRemoved = laterOwnPlanMonths.length;
    }

    // 3. Update account statement days (only the fields provided). The goal
    // and category rows above are already committed at this point, so a
    // failure here is genuinely partial — not returning a plain
    // `{saved: true}` here matters: a hidden failure would mean bridge
    // computation keeps using the OLD statement_close_day/payment_day next
    // time ensureBridgesForWindow runs, silently misdating the card's
    // payment. `daysUpdateFailed` forces the client to surface this rather
    // than read `saved: true` as "everything I submitted was saved."
    const accountUpdates: Record<string, number | null> = {};
    if (statementCloseDay !== undefined) accountUpdates.statement_close_day = statementCloseDay;
    if (paymentDay         !== undefined) accountUpdates.payment_day         = paymentDay;

    let daysUpdateFailed = false;
    if (Object.keys(accountUpdates).length > 0) {
      const { error: acctErr } = await supabase
        .from('accounts')
        .update(accountUpdates)
        .eq('id', cardId)
        .eq('household_id', householdId);
      if (acctErr) {
        console.error('Account days update error:', acctErr);
        daysUpdateFailed = true;
      }
    }

    return NextResponse.json({ saved: true, daysUpdateFailed, laterPlansRemoved });
  } catch (error) {
    console.error('POST /api/card-envelope error:', error);
    return NextResponse.json({ error: 'Failed to save envelope' }, { status: 500 });
  }
}
