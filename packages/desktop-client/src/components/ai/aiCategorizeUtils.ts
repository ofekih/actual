import type { CategorizeResult } from '@actual-app/core/server/ai/categorize';
import { q } from '@actual-app/core/shared/query';
import type {
  NewRuleEntity,
  TransactionEntity,
} from '@actual-app/core/types/models';

export const NEW_STANDARD_CATEGORY_PLACEHOLDER =
  'new-standard-category-placeholder';
export const NEW_CSP_CATEGORY_PLACEHOLDER = 'new-csp-category-placeholder';
export const BACKGROUND_BATCH_CAP = 30;
export const BACKGROUND_CONCURRENCY = 3;
export const ACTIVE_CONCURRENCY = 5;

const CACHE_STORAGE_PREFIX = 'actual-ai-categorize-cache:v1:';
const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export type UncategorizedTransaction = TransactionEntity & {
  'payee.name'?: string;
  'account.name'?: string;
  'account.offbudget'?: boolean;
};

export type CachedPredictionEntry = {
  fingerprint: string;
  result: CategorizeResult;
  cachedAt: number;
};

export type PredictionCacheMap = Record<string, CachedPredictionEntry>;

export type ReviewRowStatus = 'queued' | 'fetching' | 'ready' | 'error';

export type ReviewRowDraft = {
  tx: UncategorizedTransaction;
  status: ReviewRowStatus;
  prediction: CategorizeResult | null;
  error: string | null;
  checked: boolean;
  selectedStandardId: string | null;
  selectedCspId: string | null;
  createRule: boolean;
  conditionPayee: boolean;
  conditionAccount: boolean;
  applyToExisting: boolean;
  edited: boolean;
};

export type RowUserOverride = {
  checked?: boolean;
  selectedStandardId?: string | null;
  selectedCspId?: string | null;
  createRule?: boolean;
  conditionPayee?: boolean;
  conditionAccount?: boolean;
  applyToExisting?: boolean;
  edited?: boolean;
};

export const uncategorizedTransactionsQuery = q('transactions')
  .filter({
    'account.offbudget': false,
    $and: [
      {
        $or: [{ category: null }, { csp_category: null }],
      },
      {
        $or: [
          {
            'payee.transfer_acct.offbudget': true,
            'payee.transfer_acct': null,
          },
        ],
      },
    ],
  })
  .orderBy({ date: 'desc' })
  .select(['*', 'payee.name', 'account.name', 'account.offbudget'])
  .serialize();

export function getTransactionFingerprint(
  tx: Pick<
    UncategorizedTransaction,
    | 'payee'
    | 'account'
    | 'amount'
    | 'notes'
    | 'date'
    | 'category'
    | 'csp_category'
    | 'imported_payee'
  >,
): string {
  return JSON.stringify([
    tx.payee ?? null,
    tx.account,
    tx.amount,
    tx.notes ?? null,
    tx.date,
    tx.category ?? null,
    tx.csp_category ?? null,
    tx.imported_payee ?? null,
  ]);
}

/**
 * Returns a deduplication key for sibling transactions that share the same
 * payee and account and have no per-transaction notes (notes often carry
 * differentiating context like "Thai food Friday" on Venmo).
 */
export function getPayeeSiblingKey(
  tx: Pick<UncategorizedTransaction, 'payee' | 'account' | 'notes'>,
): string | null {
  if (!tx.payee || (tx.notes && tx.notes.trim().length > 0)) {
    return null;
  }
  return `${tx.payee}::${tx.account}`;
}

export function canReuseSiblingPrediction(
  prediction: CategorizeResult,
): boolean {
  return (
    prediction.confidence === 'certain' &&
    !prediction.suggested_new_standard_category &&
    !prediction.suggested_new_csp_category &&
    (prediction.suggest_rule_condition === 'payee' ||
      prediction.suggest_rule_condition === 'account' ||
      prediction.suggest_rule_condition === 'both')
  );
}

export function getPredictedStandardCategoryId(
  res: CategorizeResult,
): string | null {
  if (
    res.suggested_new_standard_category &&
    res.suggested_standard_category_group_id &&
    !res.standard_category_id
  ) {
    return NEW_STANDARD_CATEGORY_PLACEHOLDER;
  }
  return res.standard_category_id ?? null;
}

export function getPredictedCspCategoryId(
  res: CategorizeResult,
): string | null {
  if (
    res.suggested_new_csp_category &&
    res.suggested_csp_category_group_id &&
    !res.csp_category_id
  ) {
    return NEW_CSP_CATEGORY_PLACEHOLDER;
  }
  return res.csp_category_id ?? null;
}

export function buildReviewRowDraft(
  tx: UncategorizedTransaction,
  prediction: CategorizeResult | null,
  isFetching: boolean,
  error: string | null,
  override?: RowUserOverride,
): ReviewRowDraft {
  const status: ReviewRowStatus = isFetching
    ? 'fetching'
    : error
      ? 'error'
      : prediction
        ? 'ready'
        : 'queued';

  const predictedStd = prediction
    ? getPredictedStandardCategoryId(prediction)
    : null;
  const predictedCsp = prediction
    ? getPredictedCspCategoryId(prediction)
    : null;

  // Preserve pre-existing category on partially categorized rows unless user edited
  const defaultStandardId =
    tx.category != null ? tx.category : (predictedStd ?? null);
  const defaultCspId =
    tx.csp_category != null ? tx.csp_category : (predictedCsp ?? null);

  const defaultChecked =
    status === 'ready' && prediction?.confidence !== 'unsure';
  const defaultCreateRule =
    status === 'ready' && prediction?.confidence === 'certain';
  const defaultConditionPayee = prediction
    ? prediction.suggest_rule_condition !== 'account'
    : Boolean(tx.payee);
  const defaultConditionAccount = prediction
    ? prediction.suggest_rule_condition !== 'payee'
    : !tx.payee;

  return {
    tx,
    status,
    prediction,
    error,
    checked: override?.checked ?? defaultChecked,
    selectedStandardId:
      override?.selectedStandardId !== undefined
        ? override.selectedStandardId
        : defaultStandardId,
    selectedCspId:
      override?.selectedCspId !== undefined
        ? override.selectedCspId
        : defaultCspId,
    createRule: override?.createRule ?? defaultCreateRule,
    conditionPayee: override?.conditionPayee ?? defaultConditionPayee,
    conditionAccount: override?.conditionAccount ?? defaultConditionAccount,
    applyToExisting: override?.applyToExisting ?? true,
    edited: override?.edited ?? false,
  };
}

export function isNeedsReview(row: ReviewRowDraft): boolean {
  if (row.status === 'error') {
    return true;
  }
  if (row.status !== 'ready') {
    return false;
  }
  if (row.prediction?.confidence !== 'certain') {
    return true;
  }
  if (
    row.selectedStandardId === NEW_STANDARD_CATEGORY_PLACEHOLDER ||
    row.selectedCspId === NEW_CSP_CATEGORY_PLACEHOLDER
  ) {
    return true;
  }
  return false;
}

export function partitionReviewRows(rows: ReviewRowDraft[]): {
  needsReview: ReviewRowDraft[];
  highConfidence: ReviewRowDraft[];
  pending: ReviewRowDraft[];
} {
  const needsReview: ReviewRowDraft[] = [];
  const highConfidence: ReviewRowDraft[] = [];
  const pending: ReviewRowDraft[] = [];

  for (const row of rows) {
    if (row.status === 'fetching' || row.status === 'queued') {
      pending.push(row);
    } else if (isNeedsReview(row)) {
      needsReview.push(row);
    } else {
      highConfidence.push(row);
    }
  }

  return { needsReview, highConfidence, pending };
}

export function getRuleConditionKey(row: ReviewRowDraft): string | null {
  if (!row.createRule) {
    return null;
  }
  const parts: string[] = [];
  if (row.conditionPayee && row.tx.payee) {
    parts.push(`p:${row.tx.payee}`);
  }
  if (row.conditionAccount && row.tx.account) {
    parts.push(`a:${row.tx.account}`);
  }
  return parts.length > 0 ? parts.join('|') : null;
}

export function getEffectiveCategoryKey(
  row: ReviewRowDraft,
  kind: 'standard' | 'csp',
): string {
  if (kind === 'standard') {
    if (row.selectedStandardId === NEW_STANDARD_CATEGORY_PLACEHOLDER) {
      const name =
        row.prediction?.suggested_new_standard_category?.trim().toLowerCase() ??
        '';
      const group = row.prediction?.suggested_standard_category_group_id ?? '';
      return `new:std:${group}:${name}`;
    }
    return row.selectedStandardId ?? '';
  }

  if (row.selectedCspId === NEW_CSP_CATEGORY_PLACEHOLDER) {
    const name =
      row.prediction?.suggested_new_csp_category?.trim().toLowerCase() ?? '';
    const group = row.prediction?.suggested_csp_category_group_id ?? '';
    return `new:csp:${group}:${name}`;
  }
  return row.selectedCspId ?? '';
}

export type RuleConflict = {
  ruleKey: string;
  label: string;
  rowIds: string[];
};

/**
 * Detects checked rows that would create/update a rule with identical conditions
 * but conflicting target categories.
 */
export function findRuleConflicts(rows: ReviewRowDraft[]): RuleConflict[] {
  const byRuleKey = new Map<
    string,
    { label: string; targets: Set<string>; rowIds: string[] }
  >();

  for (const row of rows) {
    if (!row.checked || row.status !== 'ready') continue;
    const ruleKey = getRuleConditionKey(row);
    if (!ruleKey) continue;

    const target = `${getEffectiveCategoryKey(row, 'standard')}|${getEffectiveCategoryKey(row, 'csp')}`;
    const labelParts: string[] = [];
    if (row.conditionPayee && row.tx.payee) {
      labelParts.push(row.tx['payee.name'] || row.tx.payee);
    }
    if (row.conditionAccount && row.tx.account) {
      labelParts.push(row.tx['account.name'] || row.tx.account);
    }
    const label = labelParts.join(' + ');

    const entry = byRuleKey.get(ruleKey);
    if (entry) {
      entry.targets.add(target);
      entry.rowIds.push(row.tx.id);
    } else {
      byRuleKey.set(ruleKey, {
        label,
        targets: new Set([target]),
        rowIds: [row.tx.id],
      });
    }
  }

  const conflicts: RuleConflict[] = [];
  for (const [ruleKey, entry] of byRuleKey) {
    if (entry.targets.size > 1) {
      conflicts.push({
        ruleKey,
        label: entry.label,
        rowIds: entry.rowIds,
      });
    }
  }
  return conflicts;
}

export function countUniquePlannedRules(rows: ReviewRowDraft[]): number {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.checked || row.status !== 'ready') continue;
    const key = getRuleConditionKey(row);
    if (key) keys.add(key);
  }
  return keys.size;
}

export function countUniquePlannedNewCategories(
  rows: ReviewRowDraft[],
): number {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.checked || row.status !== 'ready') continue;
    if (
      row.selectedStandardId === NEW_STANDARD_CATEGORY_PLACEHOLDER &&
      row.prediction?.suggested_new_standard_category &&
      row.prediction.suggested_standard_category_group_id
    ) {
      keys.add(getEffectiveCategoryKey(row, 'standard'));
    }
    if (
      row.selectedCspId === NEW_CSP_CATEGORY_PLACEHOLDER &&
      row.prediction?.suggested_new_csp_category &&
      row.prediction.suggested_csp_category_group_id
    ) {
      keys.add(getEffectiveCategoryKey(row, 'csp'));
    }
  }
  return keys.size;
}

export function buildRuleFromDraft(
  row: Pick<ReviewRowDraft, 'tx' | 'conditionPayee' | 'conditionAccount'>,
  standardId: string | null,
  cspId: string | null,
): NewRuleEntity {
  const actions: NewRuleEntity['actions'] = [];
  if (standardId && standardId !== NEW_STANDARD_CATEGORY_PLACEHOLDER) {
    actions.push({
      op: 'set',
      field: 'category',
      value: standardId,
      type: 'id',
    });
  }
  if (cspId && cspId !== NEW_CSP_CATEGORY_PLACEHOLDER) {
    actions.push({
      op: 'set',
      field: 'csp_category',
      value: cspId,
      type: 'id',
    });
  }
  const conditions: NewRuleEntity['conditions'] = [];
  if (row.conditionPayee && row.tx.payee) {
    conditions.push({
      field: 'payee',
      op: 'is',
      value: row.tx.payee,
      type: 'id',
    });
  }
  if (row.conditionAccount && row.tx.account) {
    conditions.push({
      field: 'account',
      op: 'is',
      value: row.tx.account,
      type: 'id',
    });
  }
  return { stage: null, conditionsOp: 'and', conditions, actions };
}

function getStorageKey(budgetId: string): string {
  return `${CACHE_STORAGE_PREFIX}${budgetId}`;
}

export function loadPredictionCache(
  budgetId: string | undefined,
): PredictionCacheMap {
  if (!budgetId || typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(getStorageKey(budgetId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};

    const now = Date.now();
    const result: PredictionCacheMap = {};
    for (const [txId, entry] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        entry &&
        typeof entry === 'object' &&
        'fingerprint' in entry &&
        'result' in entry &&
        'cachedAt' in entry &&
        typeof entry.fingerprint === 'string' &&
        typeof entry.cachedAt === 'number' &&
        now - entry.cachedAt <= MAX_CACHE_AGE_MS
      ) {
        result[txId] = entry as CachedPredictionEntry;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function savePredictionCache(
  budgetId: string | undefined,
  cache: PredictionCacheMap,
): void {
  if (!budgetId || typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(getStorageKey(budgetId), JSON.stringify(cache));
  } catch {
    // Ignore storage quota or private-mode errors gracefully
  }
}

/**
 * Keeps only cache entries whose transaction is still uncategorized AND whose
 * fingerprint still matches the current transaction fields.
 */
export function prunePredictionCache(
  cache: PredictionCacheMap,
  activeTransactions: UncategorizedTransaction[],
): PredictionCacheMap {
  const next: PredictionCacheMap = {};
  for (const tx of activeTransactions) {
    const entry = cache[tx.id];
    if (entry && entry.fingerprint === getTransactionFingerprint(tx)) {
      next[tx.id] = entry;
    }
  }
  return next;
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}
