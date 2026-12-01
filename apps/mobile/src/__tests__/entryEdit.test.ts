import { describe, it, expect } from 'vitest';
import { MANUAL_ENTRY_DESCRIPTION_MAX_CHARS } from '@phare/core';
import { ApiError } from '../lib/apiErrors';
import { accountMoved, amountField, buildEditBody, editableKind, editErrorKey, editProblemKey, entryPath, recurringSeriesPath, type EditDraft } from '../lib/entryEdit';

const draft = (over: Partial<EditDraft> = {}): EditDraft => ({
  date: '2026-10-14', description: 'Groceries', amount: '86,40', categoryId: '', accountId: 'chq', ...over,
});

describe('editableKind — which route a Timeline row takes', () => {
  it('income and expense go through the expense route', () => {
    expect(editableKind({ isBridge: false, type: 'expense' })).toBe('entry');
    expect(editableKind({ isBridge: false, type: 'income' })).toBe('entry');
  });

  it('a transfer goes through the transfer route, which moves both sides', () => {
    expect(editableKind({ isBridge: false, type: 'transfer' })).toBe('transfer');
  });

  it('a card payment is computed and cannot be edited, whatever its type', () => {
    expect(editableKind({ isBridge: true, type: 'transfer' })).toBeNull();
    expect(editableKind({ isBridge: true, type: 'expense' })).toBeNull();
  });
});

describe('entryPath', () => {
  it('names the route for each kind, escaping the id', () => {
    expect(entryPath('entry', 'a b')).toBe('/api/expenses/a%20b');
    expect(entryPath('transfer', 'tx-1')).toBe('/api/transfers/tx-1');
  });
});

describe('buildEditBody', () => {
  it('an expense: date, trimmed description, amount read exactly from a French keypad', () => {
    expect(buildEditBody('entry', 'expense', draft({ description: '  Groceries  ' }), 'chq')).toEqual({
      ok: true, body: { date: '2026-10-14', description: 'Groceries', amount: 86.4 },
    });
  });

  it('sends a category only when one was picked — "keep current" sends none', () => {
    expect(buildEditBody('entry', 'expense', draft({ categoryId: 'cat-1' }), 'chq')).toMatchObject({ body: { categoryId: 'cat-1' } });
    const kept = buildEditBody('entry', 'expense', draft(), 'chq');
    expect(kept.ok && 'categoryId' in kept.body).toBe(false);
  });

  it('never sends a category for income', () => {
    const body = buildEditBody('entry', 'income', draft({ categoryId: 'cat-1' }), 'chq');
    expect(body.ok && 'categoryId' in body.body).toBe(false);
  });

  it('never sends a type: money out stays money out', () => {
    const body = buildEditBody('entry', 'expense', draft(), 'chq');
    expect(body.ok && 'type' in body.body).toBe(false);
  });

  it('a transfer sends exactly date, description and amount', () => {
    expect(buildEditBody('transfer', 'transfer', draft({ categoryId: 'cat-1' }), 'chq')).toEqual({
      ok: true, body: { date: '2026-10-14', description: 'Groceries', amount: 86.4 },
    });
  });

  it('refuses a date that is not a real calendar date', () => {
    expect(buildEditBody('entry', 'expense', draft({ date: '2026-02-30' }), 'chq')).toEqual({ ok: false, problem: 'dateInvalid' });
  });

  it('refuses a blank description, and one past quick entry’s limit — never cut', () => {
    expect(buildEditBody('entry', 'expense', draft({ description: '  ' }), 'chq')).toEqual({ ok: false, problem: 'descriptionRequired' });
    expect(buildEditBody('entry', 'expense', draft({ description: 'x'.repeat(MANUAL_ENTRY_DESCRIPTION_MAX_CHARS + 1) }), 'chq'))
      .toEqual({ ok: false, problem: 'descriptionTooLong' });
    expect(buildEditBody('entry', 'expense', draft({ description: 'x'.repeat(MANUAL_ENTRY_DESCRIPTION_MAX_CHARS) }), 'chq').ok).toBe(true);
  });

  it.each(['0', '-5', '', 'abc', '1,234.50'])('refuses the amount %p', (amount) => {
    expect(buildEditBody('entry', 'expense', draft({ amount }), 'chq')).toEqual({ ok: false, problem: 'amountInvalid' });
  });
});

describe('amountField', () => {
  it('shows a debt draw (stored negative) as its positive size', () => {
    expect(amountField(-250)).toBe('250');
    expect(amountField(86.4)).toBe('86.4');
  });
});

describe('message keys', () => {
  it('a 409 says the entry is gone; anything else uses the shared mapping', () => {
    expect(editErrorKey(new ApiError('server', 409, null))).toBe('edit.errors.gone');
    expect(editErrorKey(new ApiError('network', null, null))).not.toBe('edit.errors.gone');
  });

  it('each problem has its own key', () => {
    expect(editProblemKey('dateInvalid')).toBe('entry.problems.dateInvalid');
    expect(editProblemKey('descriptionRequired')).toBe('entry.problems.descriptionRequired');
    expect(editProblemKey('descriptionTooLong')).toBe('entry.problems.descriptionTooLong');
    expect(editProblemKey('amountInvalid')).toBe('entry.problems.amountInvalid');
  });
});

describe('recurringSeriesPath — "All from today on" (2026-11-02)', () => {
  it('is the rule’s own DELETE, never the entry’s', () => {
    expect(recurringSeriesPath('rule-1')).toBe('/api/recurring/rule-1');
    expect(recurringSeriesPath('a/b')).toBe('/api/recurring/a%2Fb');
  });
});

describe('editErrorKey — the savings floor (2026-11-02)', () => {
  it('a change that would take a savings account below zero has its own message', () => {
    expect(editErrorKey(new ApiError('server', 400, 'BALANCE_WOULD_GO_NEGATIVE'))).toBe('edit.errors.wouldGoNegative');
  });
});

describe('the account (2026-11-30)', () => {
  const sent = (type: 'income' | 'expense' | 'transfer', accountId: string, current = 'chq') => {
    const built = buildEditBody(type === 'transfer' ? 'transfer' : 'entry', type, draft({ accountId }), current);
    if (!built.ok) throw new Error('not built');
    return built.body;
  };

  it('a picked account is sent, for money out and money in', () => {
    expect(sent('expense', 'visa').accountId).toBe('visa');
    expect(sent('income', 'visa').accountId).toBe('visa');
  });

  it('an untouched or unknown account is never sent', () => {
    expect('accountId' in sent('expense', 'chq')).toBe(false);
    expect('accountId' in sent('expense', '')).toBe(false);
  });

  it('an entry opened without its account can still be moved', () => {
    expect(sent('expense', 'visa', '').accountId).toBe('visa');
  });

  it('a transfer never sends one: one side would move alone', () => {
    expect('accountId' in sent('transfer', 'visa')).toBe(false);
  });

  it('a move counts only when the server names the account asked for', () => {
    expect(accountMoved({ accountId: 'visa' }, { accountId: 'visa' })).toBe(true);
    expect(accountMoved({ accountId: 'visa' }, { accountId: 'chq' })).toBe(false);
    // A server from before 2026-11-30: { saved: true } and nothing moved.
    expect(accountMoved({ accountId: 'visa' }, {})).toBe(false);
    expect(accountMoved({ accountId: 'visa' }, null)).toBe(false);
    expect(accountMoved({ amount: 5 }, {})).toBe(true);
    expect(accountMoved({ amount: 5 }, { accountId: 'chq' })).toBe(true);
  });

  it('each refusal has its own message', () => {
    expect(editErrorKey(new ApiError('server', 400, 'ACCOUNT_NOT_FOUND'))).toBe('entry.errors.accountNotFound');
    expect(editErrorKey(new ApiError('server', 400, 'ACCOUNT_NOT_ALLOWED'))).toBe('edit.errors.accountNotAllowed');
  });
});
