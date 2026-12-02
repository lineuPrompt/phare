import { describe, it, expect } from 'vitest';
import { selectAllRows, afterKey, PAGE_SIZE } from '@/lib/selectAllRows';
import { makeFakeCardSupabase, type Row } from '@/app/api/card-envelope/__tests__/fakeCardSupabase';

// ---------------------------------------------------------------------------
// selectAllRows — every row, never PostgREST's first 1,000 (2026-12-02).
// The fake applies maxRows exactly as PostgREST does: silently, per request.
// ---------------------------------------------------------------------------

const rows = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `r-${String(i).padStart(5, '0')}`, household_id: 'hh', amount: 1 }));

type R = Row & { id: string };
type Q = { gt(c: string, v: string): Q; order(c: string, o: { ascending: boolean }): Q; limit(n: number): Q } & PromiseLike<{ data: R[] | null; error: null; count?: number }>;

function read(client: ReturnType<typeof makeFakeCardSupabase>['client'], withCount = true, beforeEachPage?: (n: number) => void) {
  let n = 0;
  return selectAllRows<R>('test rows', (afterId) => {
    beforeEachPage?.(n++);
    const q = (client.from('transactions').select('id, amount', withCount ? { count: 'exact' } : undefined) as unknown as { eq: (f: string, v: unknown) => Q })
      .eq('household_id', 'hh');
    return afterKey(q, afterId);
  });
}

describe('selectAllRows', () => {
  it('reads all 2,345 rows through a 1,000-row cap', async () => {
    const { client } = makeFakeCardSupabase({ transactions: rows(2345) }, { maxRows: PAGE_SIZE });
    const got = await read(client);
    expect(got).toHaveLength(2345);
    expect(new Set(got.map((r) => r.id)).size).toBe(2345);
  });

  it('keeps paging under a cap LOWER than its page size, using the exact count', async () => {
    const { client } = makeFakeCardSupabase({ transactions: rows(1200) }, { maxRows: 500 });
    expect(await read(client)).toHaveLength(1200);
  });

  it('without a count, reads every page until a short one', async () => {
    const { client } = makeFakeCardSupabase({ transactions: rows(2001) }, { maxRows: PAGE_SIZE });
    expect(await read(client, false)).toHaveLength(2001);
  });

  it('exactly one full page, then an empty one: stops, no duplicates', async () => {
    const { client } = makeFakeCardSupabase({ transactions: rows(1000) }, { maxRows: PAGE_SIZE });
    expect(await read(client, false)).toHaveLength(1000);
  });

  it('a row added between pages before the boundary: no row counted twice (keyset, not offsets)', async () => {
    // With offsets, page 2 would start at position 1,000, which after the
    // insert is r-00999 again: counted twice.
    const fake = makeFakeCardSupabase({ transactions: rows(1500) }, { maxRows: PAGE_SIZE });
    const got = await read(fake.client, true, (n) => {
      if (n === 1) fake.store.transactions.unshift({ id: 'r-00000a', household_id: 'hh', amount: 1 });
    });
    const ids = got.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('r-01499');
    expect(ids).toHaveLength(1500);
  });

  it('a failed page throws with the label; never a partial list', async () => {
    const { client } = makeFakeCardSupabase({ transactions: rows(10) }, { failTables: ['transactions'] });
    await expect(read(client)).rejects.toThrow('test rows read failed: simulated transactions failure');
  });
});
