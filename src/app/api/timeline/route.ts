import { NextResponse } from 'next/server';
import { selectAllTransactions, byDateThenId } from '@/lib/selectAllRows';
import { createClient } from '@/lib/supabase-server';
import {
  selectAnchorsForTimeline,
  buildCashTimeline,
  type TimelineAnchor,
  type TimelineTx,
} from '@/lib/timelineHelpers';
import { groupUnbalancedTransactions } from '@/lib/timelineDisplayHelpers';
import { ensureBridgesForWindow } from '@/lib/bridgeHelpers';
import { loadEntitlement } from '@/lib/entitlementServer';
import { HORIZON_MONTHS_FREE, HORIZON_MONTHS_PRO, entitledHorizonEndMonth } from '@/lib/entitlement';
import { businessToday } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';
import { logEvent } from '@/lib/eventLogger';
import { addMonthsToMonth } from '@/lib/goalHelpers';
import {
  buildPlanChain,
  explainPlanPath,
  computeStatementHistory,
  STATEMENT_CHECK_LOOKBACK_MONTHS,
  type CardStatementHistory,
  type ChequingChainTx,
  type PlanChainMonthPayload as PlanMonthPayload,
} from '@/lib/planChainHelpers';
import type { EnvTx } from '@/lib/envelopeHelpers';
import { TRANSACTION_COLUMNS, toTimelineTxs, markWithdrawals } from '@/lib/timelineLedger';


// GET /api/timeline?account=<chequingId>[&windowStart=<YYYY-MM-01>]
//
// Returns a running-balance timeline. Default window: today's month through
// today+11 months (matching the materialized recurring-item/bridge range).
// `windowStart` optionally pulls the start of the window earlier — e.g. to
// the earliest account_balance_anchor's month — for the Cash Timeline page's
// month-by-month navigation, fetched once per page load rather than per month.
// Single query per resource type — no per-month round trips.
//
// Response shape matches TimelineResult from timelineHelpers.ts, plus one
// additive field:
//   { ok: true, balancesStartDate, openingBalance, closingBalance, todayBalance,
//     days, dip, nextIncomeDate, unbalancedDays }
//   { ok: false, reason: 'no_anchor' }
//
// unbalancedDays: real transactions strictly before balancesStartDate but at
// or after windowStart — the mid-window-first-anchor case, where a day has
// entries but no known balance. [] when there's nothing to show (the normal
// case). Existing consumers that don't read this field are unaffected.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const accountId = url.searchParams.get('account');
    if (!accountId) {
      return NextResponse.json({ error: 'Missing account param' }, { status: 400 });
    }
    const windowStartParam = url.searchParams.get('windowStart');
    if (windowStartParam && !/^\d{4}-\d{2}-01$/.test(windowStartParam)) {
      return NextResponse.json({ error: 'Invalid windowStart param (expected YYYY-MM-01)' }, { status: 400 });
    }
    // Distinguishes a genuine Timeline PAGE load from the dashboard's own
    // call to this same endpoint (the dip tile) — only the Timeline page
    // sends this. See eventLogger.ts's FUNNEL INSTRUMENTATION note.
    const isPageView = url.searchParams.get('pageView') === '1';
    // The chained 12-month plan (planChainHelpers.ts) is several extra
    // queries — opt-in so the dashboard's lightweight dip-tile call to this
    // same endpoint doesn't pay for it.
    const includePlan = url.searchParams.get('includePlan') === '1';

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const { data: userRow } = await supabase
      .from('users').select('household_id').eq('id', user.id).single();
    if (!userRow?.household_id) {
      return NextResponse.json({ error: 'No household' }, { status: 400 });
    }
    const householdId = userRow.household_id as string;

    if (isPageView) {
      void logEvent(householdId, user.id, 'timeline_opened');
    }

    const { data: account } = await supabase
      .from('accounts')
      .select('id, type')
      .eq('id', accountId)
      .eq('household_id', householdId)
      .single();
    if (!account) return NextResponse.json({ error: 'Account not found' }, { status: 404 });
    if (account.type !== 'chequing') {
      return NextResponse.json({ error: 'Only chequing accounts support timeline' }, { status: 400 });
    }
    const chequingId = account.id as string;

    const { data: memberRow } = await supabase
      .from('household_members').select('id').eq('household_id', householdId).eq('user_id', user.id).single();
    const memberId = (memberRow?.id ?? null) as string | null;

    // ── 12-month window ────────────────────────────────────────────────────────

    const timezone = await getHouseholdTimezone(supabase, householdId);
    const today = businessToday(timezone);
    const [ty, tm] = today.split('-').map(Number);

    // defaultWindowStart: first day of today's month
    const defaultWindowStart = `${ty}-${String(tm).padStart(2, '0')}-01`;

    // windowEnd: last day of (today's month + 11 months). Materialization is
    // always pinned to today's month regardless of windowStart navigation.
    const weRaw = (tm - 1) + 11; // 0-indexed month index, may exceed 11
    const weYear = ty + Math.floor(weRaw / 12);
    const weMonth = (weRaw % 12) + 1;
    const weLastDay = new Date(weYear, weMonth, 0).getDate();
    const windowEnd = `${weYear}-${String(weMonth).padStart(2, '0')}-${String(weLastDay).padStart(2, '0')}`;

    // windowStart: caller may pull this earlier (e.g. to the earliest anchor's
    // month) for month-navigation; never later than the default.
    const windowStart =
      windowStartParam && windowStartParam < defaultWindowStart ? windowStartParam : defaultWindowStart;

    // ── Entitled forward horizon ────────────────────────────────────────────
    // The LAST month a free household may navigate to. Past months are never
    // bounded — a household's own history is theirs, and the pricing card sells
    // a projection horizon, not an archive.
    //
    // Computed here and returned on every response so the Timeline's month nav
    // and the projection chain agree on one boundary. Piece 3 bounded the chain
    // but not the ledger, which left a free household able to page to month 8 of
    // their day ledger while the projection stopped at month 3 — one paywall
    // contradicting itself.
    //
    // NOTHING BELOW THIS LINE CHANGES. The 12-month window, the bridge
    // materialisation, the real walk — all still run in full. A free
    // household's bridge rows and ledger are byte-identical to a Pro
    // household's; only what is RETURNED is trimmed.
    const horizonEntitlement = await loadEntitlement(supabase, householdId);
    const horizonMonthCount = horizonEntitlement.isPro ? HORIZON_MONTHS_PRO : HORIZON_MONTHS_FREE;
    // Shared with the Cards page's month picker (GET /api/cards/months) — one
    // function, so the two surfaces cannot disagree on where the horizon ends.
    const horizonEndMonth = entitledHorizonEndMonth(`${ty}-${String(tm).padStart(2, '0')}`, horizonEntitlement.isPro);

    // ── Bridge: ensure credit card payment rows exist ───────────────────────────
    // A bridge payment for spend month M appears in the chequing ledger in month M+1.
    // The 12 payment months in the window (windowStart..windowEnd) correspond to
    // 12 spend months: [windowStart month − 1 ... windowEnd month − 1].

    const { data: cardAccounts } = await supabase
      .from('accounts')
      .select('id, name, payment_day, statement_close_day')
      .eq('household_id', householdId)
      .eq('type', 'credit_card');

    const cards = (cardAccounts ?? []).map((a) => ({
      id: a.id as string,
      name: a.name as string,
      payment_day: (a.payment_day ?? null) as number | null,
      statement_close_day: (a.statement_close_day ?? null) as number | null,
    }));

    const spendMonths: string[] = [];
    for (let i = 0; i < 12; i++) {
      // rawIdx: 0-indexed month offset from Jan of ty.
      // tm-2 = one month before windowStart (0-indexed). Handles Jan (tm=1) → -1 correctly:
      //   Math.floor(-1/12) = -1, ((-1%12)+12)%12 = 11 → December of previous year.
      const rawIdx = (tm - 2) + i;
      const smy = ty + Math.floor(rawIdx / 12);
      const smm = ((rawIdx % 12) + 12) % 12 + 1;
      spendMonths.push(`${smy}-${String(smm).padStart(2, '0')}`);
    }

    await ensureBridgesForWindow({ supabase, householdId, chequingId, memberId, cards, spendMonths });

    // ── Anchors ────────────────────────────────────────────────────────────────
    // Fetch all anchors up to windowEnd; selectAnchorsForTimeline picks the ones
    // the algorithm needs (latest pre-window anchor + in-window corrective anchors).

    const { data: rawAnchors } = await supabase
      .from('account_balance_anchors')
      .select('anchor_date, balance')
      .eq('account_id', chequingId)
      .eq('household_id', householdId)
      .lte('anchor_date', windowEnd)
      .order('anchor_date', { ascending: true });

    const allAnchors: TimelineAnchor[] = (rawAnchors ?? []).map((a) => ({
      date: a.anchor_date as string,
      balance: Number(a.balance),
    }));

    const anchors = selectAnchorsForTimeline(allAnchors, windowStart, windowEnd);

    if (anchors.length === 0) {
      return NextResponse.json({ ok: false, reason: 'no_anchor' });
    }

    // ── Transactions ───────────────────────────────────────────────────────────
    // Fetch from the earliest anchor's date (anchors[0].date, which may precede
    // windowStart) through windowEnd. This gives buildCashTimeline the pre-window
    // transactions it needs to derive openingBalance when the anchor is before the window.

    const fetchStart = anchors[0].date;

    // Every row of the window, paged (2026-12-02): one request stops at 1,000
    // without saying so, and a missed row shifts every balance after it.
    // A failed read now throws (it used to draw a timeline from nothing).
    const rawTxns = (await selectAllTransactions<{ date: string }>(
      supabase, 'timeline transactions', TRANSACTION_COLUMNS,
      (q) => q.eq('household_id', householdId).eq('account_id', chequingId).gte('date', fetchStart).lte('date', windowEnd)
    )).sort(byDateThenId);

    // A draw from savings is tagged so it never reads as borrowed money.
    const transactions: TimelineTx[] = await markWithdrawals(supabase, householdId, toTimelineTxs(rawTxns));

    // ── Build ──────────────────────────────────────────────────────────────────

    const result = buildCashTimeline({ anchors, transactions, windowStart, windowEnd, today });

    // ── Unbalanced days: mid-window first anchor ────────────────────────────────
    // Real entries between windowStart and balancesStartDate that buildCashTimeline
    // deliberately omits (no known balance to attach them to). Fetched separately
    // since they fall before fetchStart (= anchors[0].date = balancesStartDate here).

    let unbalancedDays: ReturnType<typeof groupUnbalancedTransactions> = [];
    if (result.ok && result.balancesStartDate > windowStart) {
      const balancesStartDate = result.balancesStartDate;
      const rawPreAnchorTxns = (await selectAllTransactions<{ date: string }>(
        supabase, 'pre-anchor transactions', TRANSACTION_COLUMNS,
        (q) => q.eq('household_id', householdId).eq('account_id', chequingId).gte('date', windowStart).lt('date', balancesStartDate)
      )).sort(byDateThenId);

      unbalancedDays = groupUnbalancedTransactions(
        await markWithdrawals(supabase, householdId, toTimelineTxs(rawPreAnchorTxns)),
        windowStart,
        result.balancesStartDate
      );
    }

    // ── The chained 12-month plan (opt-in, planChainHelpers.ts) ─────────────────
    // Anchors at result.todayBalance (real balance as of today — never
    // recomputed here) and chains forward using exactly two inputs: every
    // dated chequing row at its real signed value (income/expense/transfer
    // alike — see planChainHelpers.ts's THE MODEL note), and per-card cost
    // (closed/open/max, reusing computeCardEnvelopeRemainders unchanged).
    // horizonAvailable is what was COMPUTED (always 12); horizonMonths is what
    // is RETURNED. They differ only for a free household, and the gap is what
    // the lock UI reports honestly rather than guessing at.
    let plan: {
      months: PlanMonthPayload[];
      horizonMonths: number;
      horizonLocked: boolean;
      horizonAvailable: number;
      statementHistory: CardStatementHistory[];
    } | null = null;

    if (includePlan && result.ok && result.todayBalance !== null) {
      const currentMonth = today.slice(0, 7);

      // Dated basis: the SAME chequing transactions already fetched for the
      // real walk above (fetchStart..windowEnd) — no second query.
      // planChainHelpers excludes only is_bridge itself.
      const datedTransactions: ChequingChainTx[] = transactions.map((t) => ({
        account_id: chequingId,
        date: t.date,
        type: t.type,
        amount: t.amount,
        recurring_item_id: t.recurringItemId,
        is_bridge: t.isBridge,
        id: t.id,
        transfer_peer_id: t.transferPeerId,
      }));

      // Card budgets/actuals across the whole 12-month plan horizon. Cards
      // were already resolved above for bridge-ensuring; reused as-is.
      let cardBudgetRows: { account_id: string; card_goal: number; month: string }[] = [];
      let cardTxRows: (EnvTx & { amount: number })[] = [];
      const firstCardTxDate = new Map<string, string>();
      if (cards.length > 0) {
        const cardIds = cards.map((c) => c.id);
        // Latest cycle month the chain ever needs: month 12's relevant cycle
        // is (currentMonth + 11) − 1 = currentMonth + 10.
        const latestCycleMonth = addMonthsToMonth(currentMonth, 10);

        const [{ data: goalRows }, cardTxns, ...firsts] = await Promise.all([
          supabase
            .from('monthly_goals')
            .select('account_id, card_goal, month')
            .eq('household_id', householdId)
            .in('account_id', cardIds)
            .lte('month', `${latestCycleMonth}-01`),
          // Every card row of the span, paged; a failed read throws.
          // The plan needs ~2 months back (a close_day near month-start
          // pushes a window back); the statement check needs its closed
          // statements, the oldest starting a month before its cycle month.
          selectAllTransactions<{ account_id: string; date: string; type: string; amount: number; category_id: string | null; is_bridge: boolean | null }>(
            supabase, 'card transactions', 'account_id, date, type, amount, category_id, is_bridge',
            (q) => q.eq('household_id', householdId).in('account_id', cardIds).in('type', ['expense', 'income'])
              .gte('date', `${addMonthsToMonth(currentMonth, -(STATEMENT_CHECK_LOOKBACK_MONTHS + 1))}-01`)
              .lte('date', windowEnd)
          ),
          // Each card's first transaction ever: a statement that ended before
          // it is "no data", not a $0 statement (computeStatementHistory).
          ...cardIds.map((id) =>
            supabase
              .from('transactions')
              .select('date')
              .eq('household_id', householdId)
              .eq('account_id', id)
              .order('date', { ascending: true })
              .limit(1)
          ),
        ]);

        cardBudgetRows = (goalRows ?? []).map((r) => ({
          account_id: r.account_id as string, card_goal: Number(r.card_goal), month: r.month as string,
        }));
        cardTxRows = cardTxns.map((r) => ({
          account_id: r.account_id as string, date: r.date as string, type: r.type as string, amount: Number(r.amount),
          category_id: (r.category_id ?? null) as string | null, is_bridge: (r.is_bridge ?? null) as boolean | null,
        }));
        firsts.forEach((res, i) => {
          if (res.error) throw new Error(`card first transaction read failed: ${res.error.message}`);
          const row = (res.data as { date: string }[] | null)?.[0];
          if (row) firstCardTxDate.set(cardIds[i], row.date);
        });
      }

      // The breakdown's classifier inputs: every account (savings vs debt by
      // type), the other side of each planned transfer, and the recurring
      // rules (extra payments). Reads that fail throw — a breakdown built on
      // a missing read would misclassify silently.
      const transferPeerIds = [...new Set(
        datedTransactions
          .filter((t) => t.type === 'transfer' && t.date > today && t.transfer_peer_id)
          .map((t) => t.transfer_peer_id as string)
      )];
      const [accountsRes, rulesRes, peersRes] = await Promise.all([
        supabase.from('accounts').select('id, type, name').eq('household_id', householdId),
        supabase.from('recurring_items').select('id, description, cadence, type')
          .eq('household_id', householdId).in('type', ['income', 'expense']),
        transferPeerIds.length === 0
          ? Promise.resolve({ data: [], error: null })
          : selectAllTransactions<{ account_id: string; type: string; amount: number }>(
              supabase, 'transfer peers', 'id, account_id, type, amount',
              (q) => q.eq('household_id', householdId).in('id', transferPeerIds)
            ).then((data) => ({ data, error: null }), (err: unknown) => ({ data: null, error: { message: err instanceof Error ? err.message : String(err) } })),
      ]);
      if (accountsRes.error) throw new Error(`accounts read failed: ${accountsRes.error.message}`);
      if (rulesRes.error) throw new Error(`recurring rules read failed: ${rulesRes.error.message}`);
      if (peersRes.error) throw new Error(`transfer peers read failed: ${peersRes.error.message}`);

      // Unanchored recurring items disclosed per month (all months equally
      // affected — a never-anchored rule materializes into none of them,
      // see planChainHelpers.ts / dashboard's own existing disclosure).
      const [{ count: unanchoredIncomeCount }, { count: unanchoredExpenseCount }] = await Promise.all([
        supabase.from('recurring_items').select('id', { count: 'exact', head: true })
          .eq('household_id', householdId).eq('type', 'income').eq('active', true).is('anchor_date', null),
        supabase.from('recurring_items').select('id', { count: 'exact', head: true })
          .eq('household_id', householdId).eq('type', 'expense').eq('active', true).is('anchor_date', null),
      ]);

      const months = buildPlanChain({
        anchorBalance: result.todayBalance,
        today,
        currentMonth,
        monthsAhead: 12,
        chequingId,
        datedTransactions,
        cards,
        cardBudgetRows,
        cardTransactions: cardTxRows,
        unanchoredIncomeCount: unanchoredIncomeCount ?? 0,
        unanchoredExpenseCount: unanchoredExpenseCount ?? 0,
        accounts: (accountsRes.data ?? []).map((a) => ({ id: a.id as string, type: a.type as string, name: (a.name ?? null) as string | null })),
        transferPeers: ((peersRes.data ?? []) as Record<string, unknown>[]).map((p) => ({
          id: p.id as string, account_id: (p.account_id ?? null) as string | null,
          type: p.type as string, amount: Number(p.amount),
        })),
        recurringItems: ((rulesRes.data ?? []) as Record<string, unknown>[]).map((r) => ({
          id: r.id as string, description: r.description as string, cadence: r.cadence as string, type: r.type as string,
        })),
      });

      // ── Horizon gate ─────────────────────────────────────────────────────
      // buildPlanChain ALWAYS computes the full 12 months above, and the
      // bridge materialisation window above is likewise never shortened. Only
      // what is RETURNED is trimmed.
      //
      // That separation is deliberate and load-bearing. ensureBridgesForWindow
      // creates real transaction rows, and the dashboard materialises the same
      // 12-month window independently — shrinking the computation for free
      // households would change which bridge rows exist in the database, so a
      // free household's ledger would differ from a Pro one's. A paywall must
      // change what someone SEES, never what their data IS.
      //
      // Computing all 12 and slicing also lets the lock state say honestly how
      // many further months exist, without a second pass.
      const allowedMonths = horizonMonthCount;

      // The "why" line reads the path the household SEES — the lowest month
      // of 3 is not the lowest of 12.
      const visible = explainPlanPath(months.slice(0, allowedMonths));

      // A breakdown that does not add up to the chain's own change is an
      // error for THAT month only: logged with both nets, sent with none.
      // The Timeline, the snapshot and every other month carry on.
      const payloadMonths: PlanMonthPayload[] = visible.map((m) => {
        if (m.breakdown.status === 'ok') return m as PlanMonthPayload;
        console.error('plan breakdown mismatch', {
          householdId, month: m.month, linesNet: m.breakdown.linesNet, chainNet: m.breakdown.chainNet,
        });
        return { ...m, breakdown: { status: 'error' } };
      });

      plan = {
        months: payloadMonths,
        horizonMonths: allowedMonths,
        horizonLocked: months.length > allowedMonths,
        horizonAvailable: months.length,
        statementHistory: computeStatementHistory({
          cards, cardTransactions: cardTxRows, firstTransactionDate: firstCardTxDate, currentMonth, today,
        }),
      };
    }

    return NextResponse.json(
      result.ok ? { ...result, unbalancedDays, plan, horizonEndMonth, isPro: horizonEntitlement.isPro } : result
    );
  } catch (error) {
    console.error('Timeline GET error:', error);
    return NextResponse.json({ error: 'Failed to load timeline' }, { status: 500 });
  }
}
