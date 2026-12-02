import { NextResponse } from 'next/server';
import { selectAllTransactions } from '@/lib/selectAllRows';
import { createClient } from '@/lib/supabase-server';
import {
  buildTransactionsCsv,
  exportFilename,
  exportLabels,
  TRANSACTIONS_EXPORT_SELECT,
  type ExportTx,
} from '@/lib/csvExportHelpers';
import { formatLocalDate } from '@phare/core';

// ---------------------------------------------------------------------------
// GET /api/export/transactions?locale=fr — "export my data", v1.
//
// Household-scoped the same way everything else is: the session client, so
// RLS's `household_id = auth_household_id()` does the scoping. There is no
// household_id filter in the query below on purpose — adding one would imply
// RLS isn't already doing it.
//
// Open to any authenticated member, not owner-gated: every member can already
// see this data in the app, and a member exporting their own household's
// records is the PIPEDA-friendly default. The button currently lives on the
// owner-only household page, so members have no entry point yet — that's a UI
// placement decision, not an API restriction.
//
// ERROR POSTURE: failures return the real reason. This is an authenticated
// caller reading their own household's data, and the failure modes here are
// schema/query faults, not anything that leaks another tenant. A generic
// "please try again" hid a PostgREST embed error through a full build-and-ship
// cycle — the loud version is the one worth having.
// ---------------------------------------------------------------------------
export async function GET(request: Request) {
  try {
    const supabase = await createClient();

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });

    const requested = new URL(request.url).searchParams.get('locale');
    const locale = requested === 'fr' ? 'fr' : 'en';

    // EVERY row (2026-12-02): one request stopped at 1,000 — 2be22642's export
    // held 1,000 of its 1,313 rows. Paged by id, then put back in the order
    // the export has always used: date, then entry time.
    let rows: (ExportTx & { id: string; date: string; created_at?: string })[] = [];
    let error: { code?: string; message: string; details?: string; hint?: string } | null = null;
    try {
      rows = (await selectAllTransactions<ExportTx & { date: string; created_at?: string }>(
        supabase, 'export transactions', TRANSACTIONS_EXPORT_SELECT, (q) => q
      )).sort((a, b) =>
        a.date !== b.date ? (a.date < b.date ? -1 : 1)
          : (a.created_at ?? '') !== (b.created_at ?? '') ? ((a.created_at ?? '') < (b.created_at ?? '') ? -1 : 1)
          : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      );
    } catch (err) {
      error = { message: err instanceof Error ? err.message : String(err) };
    }

    if (error) {
      console.error('Transactions export — query failed', {
        userId: user.id,
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      });
      return NextResponse.json(
        {
          error: `Export failed while reading your transactions: ${error.message}`,
          code: error.code ?? null,
          hint: error.hint ?? null,
        },
        { status: 500 }
      );
    }

    const csv = buildTransactionsCsv(rows, locale, exportLabels(locale));

    return new NextResponse(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${exportFilename(formatLocalDate(new Date()))}"`,
        // A financial export should never sit in a shared or browser cache.
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('Transactions export GET threw:', err);
    return NextResponse.json(
      { error: `Export failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 500 }
    );
  }
}
