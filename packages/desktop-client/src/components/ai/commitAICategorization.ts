import { send } from '@actual-app/core/platform/client/connection';
import { q } from '@actual-app/core/shared/query';
import type {
  NewRuleEntity,
  RuleEntity,
  TransactionEntity,
} from '@actual-app/core/types/models';

import {
  buildRuleFromDraft,
  getRuleConditionKey,
  NEW_CSP_CATEGORY_PLACEHOLDER,
  NEW_STANDARD_CATEGORY_PLACEHOLDER,
} from './aiCategorizeUtils';
import type { ReviewRowDraft } from './aiCategorizeUtils';

export type BatchCommitProgress = {
  current: number;
  total: number;
  phase: 'categories' | 'transactions' | 'rules';
};

export type BatchCommitResult = {
  updatedTransactionIds: string[];
  createdCategoriesCount: number;
  rulesAppliedCount: number;
};

function findMatchingCategoryRule(
  existingRules: RuleEntity[],
  candidateRule: NewRuleEntity,
): RuleEntity | undefined {
  return existingRules.find(
    rule =>
      rule.stage === candidateRule.stage &&
      rule.conditionsOp === candidateRule.conditionsOp &&
      rule.conditions.length === candidateRule.conditions.length &&
      candidateRule.conditions.every(c =>
        rule.conditions.some(
          rc => rc.field === c.field && rc.op === c.op && rc.value === c.value,
        ),
      ) &&
      rule.actions.length >= 1 &&
      rule.actions.every(
        a =>
          a.op === 'set' &&
          (a.field === 'category' || a.field === 'csp_category'),
      ),
  );
}

/**
 * Commits a batch of reviewed AI categorization rows:
 * 1. Creates any suggested new Standard / CSP categories (deduplicated by group + name).
 * 2. Updates each transaction's category & csp_category.
 * 3. Creates or merges deduplicated rules and optionally applies them to matching uncategorized rows.
 */
export async function commitAICategorizationBatch(
  rows: ReviewRowDraft[],
  onProgress?: (progress: BatchCommitProgress) => void,
): Promise<BatchCommitResult> {
  const readyRows = rows.filter(
    r =>
      r.status === 'ready' &&
      (r.selectedStandardId != null || r.selectedCspId != null),
  );
  if (readyRows.length === 0) {
    return {
      updatedTransactionIds: [],
      createdCategoriesCount: 0,
      rulesAppliedCount: 0,
    };
  }

  // 1. Resolve & deduplicate new categories
  const createdStandardMap = new Map<string, string>();
  const createdCspMap = new Map<string, string>();
  let createdCategoriesCount = 0;

  const resolvedRows: Array<{
    row: ReviewRowDraft;
    standardId: string | null;
    cspId: string | null;
  }> = [];

  onProgress?.({ current: 0, total: readyRows.length, phase: 'categories' });

  for (const row of readyRows) {
    let standardId = row.selectedStandardId;
    let cspId = row.selectedCspId;

    const wantsNewStd =
      standardId === NEW_STANDARD_CATEGORY_PLACEHOLDER &&
      Boolean(row.prediction?.suggested_new_standard_category) &&
      Boolean(row.prediction?.suggested_standard_category_group_id);

    const wantsNewCsp =
      cspId === NEW_CSP_CATEGORY_PLACEHOLDER &&
      Boolean(row.prediction?.suggested_new_csp_category) &&
      Boolean(row.prediction?.suggested_csp_category_group_id);

    const stdKey = wantsNewStd
      ? `${row.prediction!.suggested_standard_category_group_id}:${row.prediction!.suggested_new_standard_category!.trim().toLowerCase()}`
      : null;
    const cspKey = wantsNewCsp
      ? `${row.prediction!.suggested_csp_category_group_id}:${row.prediction!.suggested_new_csp_category!.trim().toLowerCase()}`
      : null;

    const needsStdCreate = Boolean(stdKey && !createdStandardMap.has(stdKey));
    const needsCspCreate = Boolean(cspKey && !createdCspMap.has(cspKey));

    if (needsStdCreate || needsCspCreate) {
      const applied = await send('ai-apply-categorization', {
        standard_category_id: wantsNewStd ? null : standardId,
        csp_category_id: wantsNewCsp ? null : cspId,
        is_income: row.tx.amount > 0,
        suggested_new_standard_category: needsStdCreate
          ? {
              name: row.prediction!.suggested_new_standard_category!.trim(),
              groupId: row.prediction!.suggested_standard_category_group_id!,
            }
          : null,
        suggested_new_csp_category: needsCspCreate
          ? {
              name: row.prediction!.suggested_new_csp_category!.trim(),
              groupId: row.prediction!.suggested_csp_category_group_id!,
            }
          : null,
      });

      if (needsStdCreate && stdKey && applied.standard_category_id) {
        createdStandardMap.set(stdKey, applied.standard_category_id);
        createdCategoriesCount++;
      }
      if (needsCspCreate && cspKey && applied.csp_category_id) {
        createdCspMap.set(cspKey, applied.csp_category_id);
        createdCategoriesCount++;
      }
    }

    if (wantsNewStd && stdKey) {
      standardId = createdStandardMap.get(stdKey) ?? null;
    }
    if (wantsNewCsp && cspKey) {
      cspId = createdCspMap.get(cspKey) ?? null;
    }

    resolvedRows.push({ row, standardId, cspId });
  }

  // 2. Update transactions
  const updatedIds = new Set<string>();
  for (let i = 0; i < resolvedRows.length; i++) {
    const { row, standardId, cspId } = resolvedRows[i];
    const updates: Partial<TransactionEntity> & { id: string } = {
      id: row.tx.id,
    };
    if (standardId != null) {
      updates.category = standardId;
    }
    if (cspId != null) {
      updates.csp_category = cspId;
    }

    if (updates.category !== undefined || updates.csp_category !== undefined) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      await send('transaction-update', updates as unknown as TransactionEntity);
      updatedIds.add(row.tx.id);
    }

    onProgress?.({
      current: i + 1,
      total: resolvedRows.length,
      phase: 'transactions',
    });
  }

  // 3. Deduplicate & create/merge rules
  const uniqueRules = new Map<
    string,
    {
      row: ReviewRowDraft;
      standardId: string | null;
      cspId: string | null;
      applyToExisting: boolean;
    }
  >();

  for (const item of resolvedRows) {
    const ruleKey = getRuleConditionKey(item.row);
    if (!ruleKey) continue;
    if (!item.standardId && !item.cspId) continue;

    const existing = uniqueRules.get(ruleKey);
    if (existing) {
      existing.applyToExisting =
        existing.applyToExisting || item.row.applyToExisting;
    } else {
      uniqueRules.set(ruleKey, {
        row: item.row,
        standardId: item.standardId,
        cspId: item.cspId,
        applyToExisting: item.row.applyToExisting,
      });
    }
  }

  let rulesAppliedCount = 0;
  if (uniqueRules.size > 0) {
    const existingRules = (await send('rules-get')) ?? [];
    const ruleEntries = [...uniqueRules.values()];

    onProgress?.({ current: 0, total: ruleEntries.length, phase: 'rules' });

    for (let i = 0; i < ruleEntries.length; i++) {
      const { row, standardId, cspId, applyToExisting } = ruleEntries[i];
      const candidateRule = buildRuleFromDraft(row, standardId, cspId);
      if (
        candidateRule.conditions.length === 0 ||
        candidateRule.actions.length === 0
      ) {
        continue;
      }

      const matchingRule = findMatchingCategoryRule(
        existingRules,
        candidateRule,
      );

      if (matchingRule) {
        const mergedActions = matchingRule.actions.map(a => ({ ...a }));
        for (const newAction of candidateRule.actions) {
          if (newAction.op === 'set') {
            const existingAction = mergedActions.find(
              a => a.op === 'set' && a.field === newAction.field,
            );
            if (existingAction && existingAction.op === 'set') {
              existingAction.value = newAction.value;
            } else {
              mergedActions.push(newAction);
            }
          }
        }
        const updatedRule = { ...matchingRule, actions: mergedActions };
        await send('rule-update', updatedRule);
        // Keep local snapshot fresh if another iteration inspects rules
        matchingRule.actions = mergedActions;
      } else {
        const created = await send('rule-add', candidateRule);
        if (created && 'id' in created) {
          existingRules.push(created);
        }
      }

      rulesAppliedCount++;

      if (applyToExisting) {
        const filters: Record<string, unknown> = { is_parent: false };
        if (row.conditionPayee && row.tx.payee) {
          filters.payee = row.tx.payee;
        }
        if (row.conditionAccount && row.tx.account) {
          filters.account = row.tx.account;
        }

        const missingConditions: Array<Record<string, null>> = [];
        if (standardId) {
          missingConditions.push({ category: null });
        }
        if (cspId) {
          missingConditions.push({ csp_category: null });
        }
        if (missingConditions.length > 0) {
          filters.$or = missingConditions;
        }

        const { data: matchingTxs } = (await send(
          'query',
          q('transactions')
            .filter(filters)
            .select(['id', 'category', 'csp_category'])
            .serialize(),
        )) as {
          data?: Array<{
            id: string;
            category: string | null;
            csp_category: string | null;
          }>;
        };

        for (const tx of matchingTxs ?? []) {
          if (updatedIds.has(tx.id)) continue;
          const txUpdates: Partial<TransactionEntity> & { id: string } = {
            id: tx.id,
          };
          if (standardId && tx.category == null) {
            txUpdates.category = standardId;
          }
          if (cspId && tx.csp_category == null) {
            txUpdates.csp_category = cspId;
          }
          if (
            txUpdates.category !== undefined ||
            txUpdates.csp_category !== undefined
          ) {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
            await send(
              'transaction-update',
              txUpdates as unknown as TransactionEntity,
            );
            updatedIds.add(tx.id);
          }
        }
      }

      onProgress?.({
        current: i + 1,
        total: ruleEntries.length,
        phase: 'rules',
      });
    }
  }

  return {
    updatedTransactionIds: [...updatedIds],
    createdCategoriesCount,
    rulesAppliedCount,
  };
}
