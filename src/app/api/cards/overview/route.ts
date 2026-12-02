import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase-server';
import { envelopeStatus } from '@/lib/envelopeHelpers';
import { businessToday } from '@phare/core';
import { getHouseholdTimezone } from '@/lib/householdTimezone';
import { loadCardCycleSummary } from '@/lib/monthLedger';

// GET /api/cards/overview?month=YYYY-MM
// The missing third question: which card has room, without opening any
// card. One row per credit card, in creation order, reading the same
// shared envelope math every other card surface uses — including the
// statement-cycle scoping (2026-07-31): this cross-card summary and the
// per-card detail on CardDecisionView sit on the same screen and must never
// disagree, even for one commit, so this route threads each card's own
// statement_close_day through exactly like /api/card-envelope does.
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const monthParam = url.searchParams.get('month');
    if (!monthParam || !/^\d{4}-\d{2}$/.test(monthParam)) {
      return NextResponse.json({ error: 'Invalid month' }, { status: 400 });
    }

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const { data: userRow } = await supabase
      .from('users').select('household_id').eq('id', user.id).single();
    if (!userRow?.household_id) return NextResponse.json({ error: 'No household' }, { status: 400 });
    const householdId = userRow.household_id as string;

    // Scope matches the cards page's own card tabs (credit_card only).
    const { data: cards } = await supabase
      .from('accounts')
      .select('id, name, type, statement_close_day')
      .eq('household_id', householdId)
      .eq('type', 'credit_card')
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });

    const cardList = cards ?? [];
    if (cardList.length === 0) return NextResponse.json({ cards: [] });

    // Same goal rule as the decision view below it, per card (close days
    // differ, so one card's cycle can be closed while another's is open):
    // closed → that month's own goal; otherwise carried forward.
    const timezone = await getHouseholdTimezone(supabase, householdId);
    const today = businessToday(timezone);

    const rows = await Promise.all(
      cardList.map(async (card) => {
        // The one shared read (monthLedger.ts): the monthly review checks its
        // card figures against this same function before any letter is written.
        const { goal, spent } = await loadCardCycleSummary(
          supabase,
          householdId,
          { id: card.id as string, statement_close_day: (card.statement_close_day as number | null) ?? null },
          monthParam,
          today
        );

        return {
          id: card.id,
          name: card.name,
          goal,
          spent,
          remaining: goal !== null ? Math.round((goal - spent) * 100) / 100 : null,
          status: envelopeStatus(goal ?? 0, spent),
        };
      })
    );

    return NextResponse.json({ month: monthParam, cards: rows });
  } catch (error) {
    console.error('GET /api/cards/overview error:', error);
    return NextResponse.json({ error: 'Failed to load cards overview' }, { status: 500 });
  }
}
