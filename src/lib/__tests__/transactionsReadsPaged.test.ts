import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// NO TRANSACTIONS READ STOPS AT 1,000 ROWS (2026-12-02).
//
// PostgREST answers at most 1,000 rows per request and says nothing. In
// December 2026, three single-request reads were already short for 2be22642
// (1,313 rows): the monthly review's window, the CSV export, and the reconcile
// months list. Every multi-row read of `transactions` must page through
// selectAllTransactions (or selectAllRows + afterKey) in src/lib/selectAllRows.ts.
//
// This is a STRUCTURAL guard over source, on purpose: the behaviour of each
// paged path at the 1,000-row boundary is pinned by its own test
// (pagedReadsBoundary.test.ts and the review suites). This test only stops a
// NEW unpaged read from being added. A read is accepted unpaged only when it
// cannot return more than one row: .single(), .maybeSingle(), .limit(1),
// a head-only count, or a lookup by primary key / peer key.
// ---------------------------------------------------------------------------

const ROOTS = ['src', 'apps/mobile/src', 'packages/core/src'];
const PAGER = path.normalize('src/lib/selectAllRows.ts');

/** Every `.from(<transactions>)…select(` chain in `source` that is not paged or one-row. */
export function unpagedTransactionReads(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  // 'transactions', "transactions", or a variable typed to include it (recurringTopUp's `table`).
  const re = /\.from\(\s*(?:'transactions'|"transactions"|`transactions`|table)\s*\)/g;
  for (const m of source.matchAll(re)) {
    const start = m.index ?? 0;
    // The chain: up to the end of the statement or the next .from(.
    const rest = source.slice(start + m[0].length);
    const stop = rest.search(/;|\.from\(/);
    const chain = rest.slice(0, stop === -1 ? rest.length : stop);
    if (!/^\s*\.select\(/.test(chain)) continue; // a write
    const before = source.slice(Math.max(0, start - 400), start);
    // Inside an afterKey( … ) call: one opened before it, in the same statement.
    const k = before.lastIndexOf('afterKey(');
    const paged = k !== -1 && !before.slice(k).includes(';');
    const oneRow =
      /\.single\(\)|\.maybeSingle\(\)|\.limit\(\s*1\s*\)|head:\s*true/.test(chain) ||
      /\.eq\(\s*'(?:id|transfer_peer_id)'/.test(chain) ||
      /\.in\(\s*'id',\s*ids\s*\)/.test(chain); // transfers/[id]: the two rows of one pair
    if (paged || oneRow) continue;
    found.push({ line: source.slice(0, start).split('\n').length, text: (m[0] + chain).replace(/\s+/g, ' ').slice(0, 140) });
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

describe('the scanner itself', () => {
  it('flags a bare multi-row read', () => {
    const src = `const { data } = await supabase\n  .from('transactions')\n  .select('amount, date')\n  .eq('household_id', h)\n  .gte('date', a);`;
    expect(unpagedTransactionReads(src)).toHaveLength(1);
  });

  it('flags one inside a Promise.all, and a read through the `table` variable without limit(1)', () => {
    const src = `await Promise.all([supabase.from('transactions').select('id').eq('household_id', h), supabase.from(table).select('date').eq('x', 1)]);`;
    expect(unpagedTransactionReads(src)).toHaveLength(2);
  });

  it('accepts a paged read, a one-row read, and writes', () => {
    const src = [
      `const r = await selectAllRows('x', (afterId) => afterKey(supabase.from('transactions').select('id', { count: 'exact' }).eq('household_id', h), afterId));`,
      `await supabase.from('transactions').select('date').eq('household_id', h).order('date').limit(1);`,
      `await supabase.from('transactions').select('id').eq('id', id).maybeSingle();`,
      `await supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('account_id', a);`,
      `await supabase.from('transactions').insert(rows);`,
      `await supabase.from('transactions').delete().eq('id', id);`,
    ].join('\n');
    expect(unpagedTransactionReads(src)).toEqual([]);
  });

  it('a paged read earlier in the file does not excuse a later bare one', () => {
    const src = `afterKey(supabase.from('transactions').select('id').eq('a', 1), afterId);\nconst x = 1;\nawait supabase.from('transactions').select('amount').eq('household_id', h);`;
    expect(unpagedTransactionReads(src)).toHaveLength(1);
  });
});

describe('every transactions read in the codebase is paged or one-row', () => {
  const files = ROOTS.flatMap(sourceFiles).filter((f) => path.normalize(f) !== PAGER);

  it('scans the web app, the mobile app and core (sanity: it finds the known reads)', () => {
    const withReads = files.filter((f) => /\.from\(\s*'transactions'\s*\)\s*\.select|from\('transactions'\)\n\s*\.select/.test(fs.readFileSync(f, 'utf8')));
    expect(withReads.length).toBeGreaterThan(5);
  });

  it('no file holds an unpaged multi-row read', () => {
    const offenders = files.flatMap((f) =>
      unpagedTransactionReads(fs.readFileSync(f, 'utf8')).map((o) => `${f}:${o.line} ${o.text}`)
    );
    expect(offenders).toEqual([]);
  });
});
