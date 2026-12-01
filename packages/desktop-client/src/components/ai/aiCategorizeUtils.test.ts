import type { CategorizeResult } from '@actual-app/core/server/ai/categorize';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  buildReviewRowDraft,
  canReuseSiblingPrediction,
  countUniquePlannedNewCategories,
  countUniquePlannedRules,
  findRuleConflicts,
  getPayeeSiblingKey,
  getTransactionFingerprint,
  isNeedsReview,
  loadPredictionCache,
  NEW_CSP_CATEGORY_PLACEHOLDER,
  NEW_STANDARD_CATEGORY_PLACEHOLDER,
  partitionReviewRows,
  prunePredictionCache,
  savePredictionCache,
} from './aiCategorizeUtils';
import type { UncategorizedTransaction } from './aiCategorizeUtils';

function makeTx(
  overrides: Partial<UncategorizedTransaction> = {},
): UncategorizedTransaction {
  return {
    id: 'tx-1',
    account: 'acct-1',
    date: '2026-11-28',
    amount: -4500,
    payee: 'payee-1',
    'payee.name': "Trader Joe's",
    'account.name': 'Sapphire Credit',
    notes: '',
    category: undefined,
    csp_category: undefined,
    ...overrides,
  };
}

function makePrediction(
  overrides: Partial<CategorizeResult> = {},
): CategorizeResult {
  return {
    standard_category_id: 'cat-groceries',
    csp_category_id: 'csp-groceries',
    suggested_new_standard_category: null,
    suggested_standard_category_group_id: null,
    suggested_new_csp_category: null,
    suggested_csp_category_group_id: null,
    confidence: 'certain',
    suggest_rule_condition: 'payee',
    reasoning: 'Matches recent grocery history.',
    ...overrides,
  };
}

describe('aiCategorizeUtils', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('invalidates cached predictions when transaction fields change or transaction is categorized', () => {
    const tx1 = makeTx({ id: 'tx-1', notes: '' });
    const tx2 = makeTx({ id: 'tx-2', notes: 'original note' });
    const pred = makePrediction();

    savePredictionCache('budget-a', {
      'tx-1': {
        fingerprint: getTransactionFingerprint(tx1),
        result: pred,
        cachedAt: Date.now(),
      },
      'tx-2': {
        fingerprint: getTransactionFingerprint(tx2),
        result: pred,
        cachedAt: Date.now(),
      },
      'tx-3': {
        fingerprint: 'stale',
        result: pred,
        cachedAt: Date.now(),
      },
    });

    const loaded = loadPredictionCache('budget-a');
    expect(Object.keys(loaded)).toEqual(['tx-1', 'tx-2', 'tx-3']);

    // tx-2 had its notes edited, tx-3 is no longer uncategorized
    const pruned = prunePredictionCache(loaded, [
      tx1,
      { ...tx2, notes: 'Thai food Friday' },
    ]);
    expect(Object.keys(pruned)).toEqual(['tx-1']);
  });

  it('deduplicates sibling payees only when notes are empty and prediction is certain', () => {
    expect(getPayeeSiblingKey(makeTx({ notes: '' }))).toBe('payee-1::acct-1');
    expect(getPayeeSiblingKey(makeTx({ notes: 'Split dinner' }))).toBeNull();
    expect(getPayeeSiblingKey(makeTx({ payee: undefined }))).toBeNull();

    expect(
      canReuseSiblingPrediction(makePrediction({ confidence: 'certain' })),
    ).toBe(true);
    expect(
      canReuseSiblingPrediction(makePrediction({ confidence: 'confident' })),
    ).toBe(false);
    expect(
      canReuseSiblingPrediction(makePrediction({ confidence: 'unsure' })),
    ).toBe(false);
    expect(
      canReuseSiblingPrediction(
        makePrediction({
          confidence: 'certain',
          suggested_new_standard_category: 'Pet Care',
          suggested_standard_category_group_id: 'grp-1',
        }),
      ),
    ).toBe(false);
  });

  it('preserves existing category on partially categorized rows and leaves unsure rows unchecked by default', () => {
    const partialTx = makeTx({
      category: 'cat-existing',
      csp_category: undefined,
    });
    const partialRow = buildReviewRowDraft(
      partialTx,
      makePrediction({
        standard_category_id: 'cat-other',
        csp_category_id: 'csp-utilities',
      }),
      false,
      null,
    );
    expect(partialRow.selectedStandardId).toBe('cat-existing');
    expect(partialRow.selectedCspId).toBe('csp-utilities');
    expect(partialRow.checked).toBe(true);
    expect(partialRow.createRule).toBe(true);

    const unsureRow = buildReviewRowDraft(
      makeTx({ id: 'tx-unsure' }),
      makePrediction({ confidence: 'unsure' }),
      false,
      null,
    );
    expect(unsureRow.checked).toBe(false);
    expect(unsureRow.createRule).toBe(false);
    expect(isNeedsReview(unsureRow)).toBe(true);
  });

  it('partitions review rows into Needs Review, High Confidence, and Pending', () => {
    const certainRow = buildReviewRowDraft(
      makeTx({ id: 'tx-certain' }),
      makePrediction({ confidence: 'certain' }),
      false,
      null,
    );
    const confidentRow = buildReviewRowDraft(
      makeTx({ id: 'tx-confident' }),
      makePrediction({ confidence: 'confident' }),
      false,
      null,
    );
    const newCatRow = buildReviewRowDraft(
      makeTx({ id: 'tx-new' }),
      makePrediction({
        confidence: 'certain',
        standard_category_id: null,
        suggested_new_standard_category: 'Pet Care',
        suggested_standard_category_group_id: 'grp-everyday',
      }),
      false,
      null,
    );
    const errorRow = buildReviewRowDraft(
      makeTx({ id: 'tx-err' }),
      null,
      false,
      'API timeout',
    );
    const fetchingRow = buildReviewRowDraft(
      makeTx({ id: 'tx-loading' }),
      null,
      true,
      null,
    );

    expect(newCatRow.selectedStandardId).toBe(
      NEW_STANDARD_CATEGORY_PLACEHOLDER,
    );

    const partitioned = partitionReviewRows([
      certainRow,
      confidentRow,
      newCatRow,
      errorRow,
      fetchingRow,
    ]);

    expect(partitioned.needsReview.map(r => r.tx.id)).toEqual([
      'tx-confident',
      'tx-new',
      'tx-err',
    ]);
    expect(partitioned.highConfidence.map(r => r.tx.id)).toEqual([
      'tx-certain',
    ]);
    expect(partitioned.pending.map(r => r.tx.id)).toEqual(['tx-loading']);
  });

  it('detects conflicting rules and deduplicates planned rules & new categories', () => {
    const row1 = buildReviewRowDraft(
      makeTx({ id: 'tx-1', payee: 'payee-amazon', 'payee.name': 'Amazon' }),
      makePrediction({
        standard_category_id: 'cat-shopping',
        csp_category_id: 'csp-fun',
        confidence: 'certain',
      }),
      false,
      null,
    );
    const row2 = buildReviewRowDraft(
      makeTx({ id: 'tx-2', payee: 'payee-amazon', 'payee.name': 'Amazon' }),
      makePrediction({
        standard_category_id: 'cat-household',
        csp_category_id: 'csp-fixed',
        confidence: 'certain',
      }),
      false,
      null,
    );
    const newCat1 = buildReviewRowDraft(
      makeTx({ id: 'tx-3', payee: 'payee-vet' }),
      makePrediction({
        standard_category_id: null,
        csp_category_id: null,
        suggested_new_standard_category: 'Pet Care',
        suggested_standard_category_group_id: 'grp-1',
        suggested_new_csp_category: 'Pets',
        suggested_csp_category_group_id: 'csp-grp-1',
      }),
      false,
      null,
    );
    const newCat2 = buildReviewRowDraft(
      makeTx({ id: 'tx-4', payee: 'payee-petco' }),
      makePrediction({
        standard_category_id: null,
        csp_category_id: null,
        suggested_new_standard_category: 'pet care',
        suggested_standard_category_group_id: 'grp-1',
        suggested_new_csp_category: 'Pets',
        suggested_csp_category_group_id: 'csp-grp-1',
      }),
      false,
      null,
    );

    expect(newCat1.selectedCspId).toBe(NEW_CSP_CATEGORY_PLACEHOLDER);

    const conflicts = findRuleConflicts([row1, row2]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].label).toBe('Amazon');
    expect(conflicts[0].rowIds).toEqual(['tx-1', 'tx-2']);

    // Two Amazon rows share 1 rule condition, plus 2 pet payees = 3 unique rules
    expect(countUniquePlannedRules([row1, row2, newCat1, newCat2])).toBe(3);
    // "Pet Care" and "pet care" dedupe to 1 standard + 1 CSP = 2 unique new categories
    expect(countUniquePlannedNewCategories([newCat1, newCat2])).toBe(2);
  });
});
