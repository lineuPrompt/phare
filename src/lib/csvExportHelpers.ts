import { signAmount } from './timelineHelpers';
import {  } from './selectAllRows';
import { categoryDisplayName } from './categoryTranslations';
import enMessages from '../messages/en.json';
import frMessages from '../messages/fr.json';

/**
 * CSV assembly for "export my data". Pure string work — the route does the
 * auth and the query, this decides what a row says.
 *
 * SIGN CONVENTION
 * ---------------
 * The amount column runs through timelineHelpers.signAmount, the same one
 * canonical opinion the ledger walk and planChainHelpers already share. A
 * family opening this in Excel sees the signs the app showed them, including
 * a debt draw reading positive (stored negative, transfer → -amount). There is
 * deliberately no raw-amount column: two amount columns disagreeing about a
 * transfer is exactly the confusion this avoids.
 */

export type ExportTx = {
  date: string;
  amount: number;
  type: string;
  description?: string | null;
  is_bridge?: boolean | null;
  recurring_item_id?: string | null;
  source?: string | null;
  accounts?: unknown;
  categories?: unknown;
};

export type CsvLabels = {
  /** Column headers, in COLUMN_ORDER. */
  headers: string[];
  yes: string;
  no: string;
  /** transactions.type → display. */
  types: Record<string, string>;
  /** transactions.source → display. */
  sources: Record<string, string>;
};

/** Written as an escape, not a literal, so it survives editors and diffs. */
export const UTF8_BOM = '\uFEFF';

/**
 * The export's PostgREST select, kept here so a test can assert on it.
 *
 * `accounts!account_id` is NOT decoration. transactions has TWO foreign keys
 * into accounts \u2014 account_id and bridge_source_account (added with the card
 * bridge feature) \u2014 so a bare `accounts(name)` is ambiguous and PostgREST
 * rejects the whole query with PGRST201, exporting nothing. The bridge account
 * is provenance we already expose via the is_bridge flag; the account column
 * means the account the money actually moved in, which is account_id.
 */
export const TRANSACTIONS_EXPORT_SELECT =
  'id, created_at, date, amount, type, description, is_bridge, recurring_item_id, source, accounts!account_id(name), categories(name, name_fr)';

export const COLUMN_ORDER = [
  'date',
  'account',
  'type',
  'category',
  'description',
  'amount',
  'source',
  'isBridge',
  'isRecurring',
] as const;

/**
 * PostgREST returns an embedded to-one relation as an object or as a
 * single-element array depending on how it detects the relationship. Both are
 * accepted rather than pinning one shape and silently exporting blank columns
 * if it ever changes.
 */
function embeddedOne<T>(embedded: unknown): T | null {
  const row = Array.isArray(embedded) ? embedded[0] : embedded;
  return (row ?? null) as T | null;
}

/**
 * Escape one cell for RFC-4180 CSV.
 *
 * `isText` guards against CSV formula injection: a description a family typed
 * (or that came off a bank statement) starting with = + - @ is executed as a
 * formula by Excel and Sheets on open. Those cells get an apostrophe prefix.
 * The flag exists because the amount column legitimately starts with '-' for
 * every expense — blanket-prefixing would corrupt every negative number.
 */
export function escapeCsvCell(value: string, isText = false): string {
  let cell = value ?? '';

  if (isText && /^[=+\-@\t\r]/.test(cell)) {
    cell = `'${cell}`;
  }

  if (/[",\r\n]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

export function buildCsvLine(cells: { value: string; isText?: boolean }[]): string {
  return cells.map((c) => escapeCsvCell(c.value, c.isText)).join(',');
}

/**
 * Build the full CSV document.
 *
 * Emits CRLF line endings and a UTF-8 BOM. Both are for Excel specifically:
 * without the BOM, Excel on Windows reads the file as ANSI and renders every
 * French accent as mojibake — "Épicerie" becomes "Ãpicerie" — which for a
 * bilingual product makes the French export look broken on open.
 *
 * Dates stay ISO (YYYY-MM-DD) and amounts use a '.' decimal separator in both
 * locales: those are interchange formats, not display copy. Only the headers
 * and the enumerated values (type, source, yes/no) are localized.
 */
export function buildTransactionsCsv(
  rows: ExportTx[],
  locale: string,
  labels: CsvLabels
): string {
  if (labels.headers.length !== COLUMN_ORDER.length) {
    throw new Error(
      `CSV headers length ${labels.headers.length} does not match ${COLUMN_ORDER.length} columns`
    );
  }

  const lines: string[] = [
    buildCsvLine(labels.headers.map((h) => ({ value: h, isText: true }))),
  ];

  for (const tx of rows) {
    const account = embeddedOne<{ name?: string | null }>(tx.accounts);
    const category = embeddedOne<{ name: string; name_fr?: string | null }>(tx.categories);

    lines.push(
      buildCsvLine([
        { value: tx.date ?? '' },
        { value: account?.name ?? '', isText: true },
        { value: labels.types[tx.type] ?? tx.type ?? '', isText: true },
        { value: category ? categoryDisplayName(category, locale) : '', isText: true },
        { value: tx.description ?? '', isText: true },
        { value: signAmount({ type: tx.type, amount: Number(tx.amount) }).toFixed(2) },
        { value: labels.sources[tx.source ?? ''] ?? tx.source ?? '', isText: true },
        { value: tx.is_bridge ? labels.yes : labels.no, isText: true },
        { value: tx.recurring_item_id ? labels.yes : labels.no, isText: true },
      ])
    );
  }

  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/** e.g. phare-transactions-2026-07-30.csv */
export function exportFilename(today: string): string {
  return `phare-transactions-${today}.csv`;
}

/**
 * The localized CSV labels, read straight from the message files.
 *
 * Deliberately NOT next-intl's getTranslations: this runs in a route handler
 * under /api, outside the [locale] segment, so there is no request locale to
 * inherit and the locale has to be passed explicitly anyway. Importing the
 * messages directly removes a request-context dependency from the one code
 * path that has to work while someone is trying to get their data out, and
 * makes the labels unit-testable without a Next runtime.
 */
export function exportLabels(locale: string): CsvLabels {
  const messages = (locale === 'fr' ? frMessages : enMessages).exportData;

  return {
    headers: COLUMN_ORDER.map((column) => messages.columns[column]),
    yes: messages.yes,
    no: messages.no,
    types: messages.types,
    sources: messages.sources,
  };
}
