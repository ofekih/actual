import { send } from '@actual-app/core/platform/client/connection';
import type { CategorizeResult } from '@actual-app/core/server/ai/categorize';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildReviewRowDraft } from './aiCategorizeUtils';
import type { UncategorizedTransaction } from './aiCategorizeUtils';
import { commitAICategorizationBatch } from './commitAICategorization';

vi.mock('@actual-app/core/platform/client/connection', () => ({
  send: vi.fn(),
}));

function makeTx(
  overrides: Partial<UncategorizedTransaction> = {},
): UncategorizedTransaction {
  return {
    id: 'tx-1',
    account: 'acct-1',
    date: '2026-11-28',
    amount: -5000,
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
    reasoning: 'Consistent grocery store.',
    ...overrides,
  };
}

describe('commitAICategorizationBatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deduplicates suggested new categories across rows and deduplicates identical rules', async () => {
    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(async (name: string) => {
      if (name === 'ai-apply-categorization') {
        return {
          standard_category_id: 'new-std-uuid',
          csp_category_id: 'new-csp-uuid',
        };
      }
      if (name === 'rules-get') {
        return [];
      }
      if (name === 'rule-add') {
        return {
          id: 'rule-new',
          stage: null,
          conditionsOp: 'and',
          conditions: [],
          actions: [],
        };
      }
      if (name === 'query') {
        return { data: [] };
      }
      return undefined;
    });

    const newCatPrediction = makePrediction({
      standard_category_id: null,
      csp_category_id: null,
      suggested_new_standard_category: 'Pet Care',
      suggested_standard_category_group_id: 'grp-everyday',
      suggested_new_csp_category: 'Pets',
      suggested_csp_category_group_id: 'csp-grp-fixed',
      confidence: 'certain',
    });

    const row1 = buildReviewRowDraft(
      makeTx({ id: 'tx-1', payee: 'payee-vet' }),
      newCatPrediction,
      false,
      null,
    );
    const row2 = buildReviewRowDraft(
      makeTx({ id: 'tx-2', payee: 'payee-vet' }),
      {
        ...newCatPrediction,
        suggested_new_standard_category: 'pet care',
      },
      false,
      null,
    );

    const res = await commitAICategorizationBatch([row1, row2]);

    // New categories created only ONCE despite two rows suggesting them
    const applyCalls = sendMock.mock.calls.filter(
      ([name]) => name === 'ai-apply-categorization',
    );
    expect(applyCalls).toHaveLength(1);

    // Both transactions updated with the shared newly created UUIDs
    const txUpdates = sendMock.mock.calls.filter(
      ([name]) => name === 'transaction-update',
    );
    expect(txUpdates).toHaveLength(2);
    expect(txUpdates[0][1]).toEqual({
      id: 'tx-1',
      category: 'new-std-uuid',
      csp_category: 'new-csp-uuid',
    });
    expect(txUpdates[1][1]).toEqual({
      id: 'tx-2',
      category: 'new-std-uuid',
      csp_category: 'new-csp-uuid',
    });

    // Identical payee rule created only ONCE
    const ruleAddCalls = sendMock.mock.calls.filter(
      ([name]) => name === 'rule-add',
    );
    expect(ruleAddCalls).toHaveLength(1);
    expect(res).toEqual({
      updatedTransactionIds: ['tx-1', 'tx-2'],
      createdCategoriesCount: 2,
      rulesAppliedCount: 1,
    });
  });

  it('merges into an existing matching rule instead of duplicating it', async () => {
    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(async (name: string) => {
      if (name === 'rules-get') {
        return [
          {
            id: 'rule-existing',
            stage: null,
            conditionsOp: 'and',
            conditions: [
              { field: 'payee', op: 'is', value: 'payee-1', type: 'id' },
            ],
            actions: [
              {
                op: 'set',
                field: 'category',
                value: 'cat-groceries',
                type: 'id',
              },
            ],
          },
        ];
      }
      if (name === 'query') {
        return {
          data: [
            { id: 'tx-1', category: 'cat-groceries', csp_category: null },
            { id: 'tx-other', category: 'cat-groceries', csp_category: null },
          ],
        };
      }
      return undefined;
    });

    const row = buildReviewRowDraft(
      makeTx({ id: 'tx-1', category: 'cat-groceries' }),
      makePrediction({
        standard_category_id: 'cat-groceries',
        csp_category_id: 'csp-groceries',
      }),
      false,
      null,
    );

    const res = await commitAICategorizationBatch([row]);

    expect(
      sendMock.mock.calls.filter(([name]) => name === 'rule-add'),
    ).toHaveLength(0);
    const ruleUpdates = sendMock.mock.calls.filter(
      ([name]) => name === 'rule-update',
    );
    expect(ruleUpdates).toHaveLength(1);
    expect(ruleUpdates[0][1]).toMatchObject({
      id: 'rule-existing',
      actions: [
        { op: 'set', field: 'category', value: 'cat-groceries', type: 'id' },
        {
          op: 'set',
          field: 'csp_category',
          value: 'csp-groceries',
          type: 'id',
        },
      ],
    });

    // tx-1 was updated once, and tx-other was also updated via applyToExisting (without double-updating tx-1)
    const txUpdates = sendMock.mock.calls.filter(
      ([name]) => name === 'transaction-update',
    );
    expect(txUpdates).toHaveLength(2);
    expect(res.updatedTransactionIds).toEqual(['tx-1', 'tx-other']);
  });
});
