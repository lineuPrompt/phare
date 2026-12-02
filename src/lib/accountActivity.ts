import { selectAllTransactions } from '@/lib/selectAllRows';

type Client = Parameters<typeof selectAllTransactions>[0];

/**
 * How many transactions each account holds: its own rows plus the bridge
 * payments drawn from it (bridge_source_account). save-plan decides from this
 * whether an account "carries real activity" and must be kept, so every row
 * is counted (paged, 2026-12-02): a count taken from one request's first
 * 1,000 rows could call an account with activity empty, and delete it.
 */
export async function transactionCountsByAccount(
  supabase: Client,
  householdId: string,
  accountIds: string[]
): Promise<Map<string, number>> {
  const [own, bridges] = await Promise.all([
    selectAllTransactions<{ account_id: string | null }>(
      supabase, 'account activity', 'account_id',
      (q) => q.eq('household_id', householdId).in('account_id', accountIds)
    ),
    selectAllTransactions<{ bridge_source_account: string | null }>(
      supabase, 'bridge activity', 'bridge_source_account',
      (q) => q.eq('household_id', householdId).in('bridge_source_account', accountIds)
    ),
  ]);
  const counts = new Map<string, number>();
  const add = (id: string | null) => { if (id) counts.set(id, (counts.get(id) ?? 0) + 1); };
  own.forEach((r) => add(r.account_id));
  bridges.forEach((r) => add(r.bridge_source_account));
  return counts;
}
