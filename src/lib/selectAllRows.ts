// ---------------------------------------------------------------------------
// EVERY ROW, NEVER THE FIRST THOUSAND (2026-12-02).
//
// PostgREST returns at most `max_rows` rows per request (1,000 on Supabase by
// default) and says nothing when it stops: no error, no flag, just a shorter
// array. 2be22642's November letter (cron, 1 December) read its review window
// (August 2026 to October 2027, 1,104 rows) in one request, got 1,000, and
// narrated card cycles built from the rest: Visa Avion "$2,368, under its
// $3,000 goal" when the Cards page showed $3,518.37, over it; Costco Lineu
// $813.93 instead of $959.25; Costco Julia $0 instead of $740.42.
//
// KEYSET PAGES: each request asks for the rows after the last id seen,
// ordered by id. Offsets would count a row twice, or skip one, if a row were
// added or removed between two pages; a keyset never does. Each row must
// therefore carry `id`.
//
// STOPPING: when the rows read reach the exact count of the first page, or a
// page comes back empty. Without a count (a caller that did not ask for one),
// on the first page shorter than PAGE_SIZE — which would stop early under a
// server cap below 1,000, so every caller here asks for the count.
//
// A failed page THROWS: an empty or partial list must never stand in for
// "could not read".
// ---------------------------------------------------------------------------

export const PAGE_SIZE = 1000;
/** A runaway loop is a bug, not a big household: 200,000 rows. */
const MAX_PAGES = 200;

type Page<T> = { data: T[] | null; error: { message?: string } | null; count?: number | null };

/**
 * `page(afterId)` builds ONE request: the caller's own filters,
 * `select(cols incl. id, { count: 'exact' })`, `.order('id')`,
 * `.limit(PAGE_SIZE)`, and `.gt('id', afterId)` when afterId is not null.
 */
export async function selectAllRows<T extends { id: string }>(
  label: string,
  page: (afterId: string | null) => PromiseLike<Page<T>>
): Promise<T[]> {
  const rows: T[] = [];
  let total: number | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const afterId = rows.length === 0 ? null : rows[rows.length - 1].id;
    const { data, error, count } = await page(afterId);
    if (error) throw new Error(`${label} read failed: ${error.message ?? String(error)}`);
    const got = data ?? [];
    if (n === 0 && typeof count === 'number' && count > 0) total = count;
    rows.push(...got);
    if (got.length === 0) return rows;
    if (total !== null ? rows.length >= total : got.length < PAGE_SIZE) return rows;
  }
  throw new Error(`${label} read failed: more than ${MAX_PAGES} pages`);
}

type KeysetQuery<Q> = {
  gt(column: string, value: string): Q;
  order(column: string, options: { ascending: boolean }): Q;
  limit(n: number): Q;
};

/** One keyset page of `query`: rows after `afterId`, by id, PAGE_SIZE at most. */
export function afterKey<Q extends KeysetQuery<Q>>(query: Q, afterId: string | null): Q {
  return (afterId === null ? query : query.gt('id', afterId)).order('id', { ascending: true }).limit(PAGE_SIZE);
}

/** The filter methods a transactions read uses; each returns the same builder. */
export type TxQuery = {
  eq(column: string, value: unknown): TxQuery;
  in(column: string, values: readonly unknown[]): TxQuery;
  gte(column: string, value: string): TxQuery;
  gt(column: string, value: string): TxQuery;
  lte(column: string, value: string): TxQuery;
  lt(column: string, value: string): TxQuery;
  order(column: string, options: { ascending: boolean }): TxQuery;
  limit(n: number): TxQuery;
} & PromiseLike<Page<Record<string, unknown> & { id: string }>>;

type FromClient = { from(table: string): { select(columns: string, options: { count: 'exact' }): unknown } };

/**
 * EVERY multi-row `transactions` read goes through here (2026-12-02): the
 * caller's filters, then keyset pages of PAGE_SIZE by id with an exact count.
 * `id` is added to the columns when missing (the keyset needs it). Rows come
 * back in id order: a caller that shows them by date sorts them itself.
 * Pinned by transactionsReadsPaged.test.ts, which fails on any other
 * multi-row read of the table.
 */
export async function selectAllTransactions<T>(
  supabase: FromClient,
  label: string,
  columns: string,
  where: (query: TxQuery) => TxQuery
): Promise<(T & { id: string })[]> {
  const cols = /(^|,)\s*id\s*(,|$)/.test(columns) ? columns : `id, ${columns}`;
  const rows = await selectAllRows(label, (afterId) =>
    afterKey(where(supabase.from('transactions').select(cols, { count: 'exact' }) as TxQuery), afterId)
  );
  return rows as unknown as (T & { id: string })[];
}

/** Ascending by date, then id: the order the date-ordered reads used to ask the database for. */
export function byDateThenId<R extends { date: string; id: string }>(a: R, b: R): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
