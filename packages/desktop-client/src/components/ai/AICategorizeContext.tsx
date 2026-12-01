import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';

import { listen, send } from '@actual-app/core/platform/client/connection';
import type { CategorizeResult } from '@actual-app/core/server/ai/categorize';

import { useMetadataPref } from '#hooks/useMetadataPref';
import { useSheetValue } from '#hooks/useSheetValue';
import { useSyncedPref } from '#hooks/useSyncedPref';
import * as bindings from '#spreadsheet/bindings';

import {
  ACTIVE_CONCURRENCY,
  BACKGROUND_BATCH_CAP,
  BACKGROUND_CONCURRENCY,
  buildReviewRowDraft,
  canReuseSiblingPrediction,
  getErrorMessage,
  getPayeeSiblingKey,
  getTransactionFingerprint,
  isNeedsReview,
  loadPredictionCache,
  prunePredictionCache,
  savePredictionCache,
  uncategorizedTransactionsQuery,
} from './aiCategorizeUtils';
import type {
  PredictionCacheMap,
  ReviewRowDraft,
  RowUserOverride,
  UncategorizedTransaction,
} from './aiCategorizeUtils';

export type AICategorizeContextValue = {
  hasApiKey: boolean;
  isBackgroundEnabled: boolean;
  isInitialLoading: boolean;
  isRunning: boolean;
  transactions: UncategorizedTransaction[];
  rows: ReviewRowDraft[];
  totalCount: number;
  readyCount: number;
  needsReviewCount: number;
  queuedCount: number;
  fetchingCount: number;
  batchTargetCount: number;
  setRowOverride: (txId: string, patch: Partial<RowUserOverride>) => void;
  setRowsOverride: (txIds: string[], patch: Partial<RowUserOverride>) => void;
  categorizeNextBatch: (limit?: number) => void;
  rerunAll: () => void;
  retryTransaction: (txId: string) => Promise<void>;
  refineTransaction: (txId: string, followUpMessage: string) => Promise<void>;
  stop: () => void;
  evictTransactions: (txIds: string[]) => void;
  refreshUncategorized: () => Promise<void>;
};

const AICategorizeContext = createContext<AICategorizeContextValue | null>(
  null,
);

export function AICategorizeProvider({ children }: { children: ReactNode }) {
  const [budgetId] = useMetadataPref('id');
  const [apiKey] = useSyncedPref('geminiApiKey');
  const [bgPref] = useSyncedPref('aiBackgroundCategorize');
  const sheetUncatCount: number | null = useSheetValue(
    bindings.uncategorizedCount(),
  );

  const hasApiKey = Boolean(apiKey && apiKey.trim().length > 0);
  const isBackgroundEnabled = hasApiKey && bgPref !== 'false';

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [transactions, setTransactions] = useState<UncategorizedTransaction[]>(
    [],
  );
  const [cache, setCache] = useState<PredictionCacheMap>(() =>
    loadPredictionCache(budgetId),
  );
  const [fetchingIds, setFetchingIds] = useState<Set<string>>(() => new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [overrides, setOverrides] = useState<Record<string, RowUserOverride>>(
    {},
  );
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [batchTargetCount, setBatchTargetCount] = useState(0);

  // Refs for async worker coordination without stale closures
  const budgetIdRef = useRef<string | undefined>(budgetId);
  const transactionsRef = useRef<UncategorizedTransaction[]>([]);
  const cacheRef = useRef<PredictionCacheMap>(cache);
  const fetchingIdsRef = useRef<Set<string>>(new Set());
  const errorsRef = useRef<Record<string, string>>({});
  const lifecycleRef = useRef({ mounted: true, epoch: 0 });
  const activeRunPromiseRef = useRef<Promise<void> | null>(null);

  useEffect(() => {
    const lifecycle = lifecycleRef.current;
    lifecycle.mounted = true;
    return () => {
      lifecycle.mounted = false;
      lifecycle.epoch++;
    };
  }, []);

  // Re-hydrate cache when switching budgets
  useEffect(() => {
    if (budgetIdRef.current !== budgetId) {
      budgetIdRef.current = budgetId;
      lifecycleRef.current.epoch++;
      const loaded = loadPredictionCache(budgetId);
      cacheRef.current = loaded;
      setCache(loaded);
      errorsRef.current = {};
      setErrors({});
      setOverrides({});
      fetchingIdsRef.current = new Set();
      setFetchingIds(new Set());
      setIsBatchRunning(false);
    }
  }, [budgetId]);

  function updateCache(
    updater: (prev: PredictionCacheMap) => PredictionCacheMap,
  ) {
    const next = updater(cacheRef.current);
    cacheRef.current = next;
    savePredictionCache(budgetIdRef.current, next);
    if (lifecycleRef.current.mounted) {
      setCache(next);
    }
  }

  function markFetching(txId: string, active: boolean) {
    const next = new Set(fetchingIdsRef.current);
    if (active) {
      next.add(txId);
    } else {
      next.delete(txId);
    }
    fetchingIdsRef.current = next;
    if (lifecycleRef.current.mounted) {
      setFetchingIds(next);
    }
  }

  function setTxError(txId: string, message: string | null) {
    const next = { ...errorsRef.current };
    if (message == null) {
      delete next[txId];
    } else {
      next[txId] = message;
    }
    errorsRef.current = next;
    if (lifecycleRef.current.mounted) {
      setErrors(next);
    }
  }

  async function fetchSinglePrediction(
    tx: UncategorizedTransaction,
    epoch: number,
  ): Promise<CategorizeResult | null> {
    if (!lifecycleRef.current.mounted || lifecycleRef.current.epoch !== epoch) {
      return null;
    }
    if (fetchingIdsRef.current.has(tx.id)) {
      return null;
    }

    markFetching(tx.id, true);
    setTxError(tx.id, null);

    try {
      const res = await send('ai-categorize-transaction', {
        transactionId: tx.id,
        payeeName: tx['payee.name'] ?? undefined,
      });

      if (
        !lifecycleRef.current.mounted ||
        lifecycleRef.current.epoch !== epoch
      ) {
        return null;
      }

      const entry = {
        fingerprint: getTransactionFingerprint(tx),
        result: res,
        cachedAt: Date.now(),
      };
      updateCache(prev => ({ ...prev, [tx.id]: entry }));
      return res;
    } catch (err) {
      if (
        lifecycleRef.current.mounted &&
        lifecycleRef.current.epoch === epoch
      ) {
        setTxError(tx.id, getErrorMessage(err));
      }
      return null;
    } finally {
      markFetching(tx.id, false);
    }
  }

  function startBatchWorker(
    targetTxs: UncategorizedTransaction[],
    concurrency: number,
  ) {
    if (!hasApiKey || targetTxs.length === 0) {
      return;
    }

    const epoch = ++lifecycleRef.current.epoch;

    // Leader/follower deduplication for identical (payee, account) with empty notes
    const leaders: UncategorizedTransaction[] = [];
    const followersByKey = new Map<string, UncategorizedTransaction[]>();

    for (const tx of targetTxs) {
      const siblingKey = getPayeeSiblingKey(tx);
      if (!siblingKey) {
        leaders.push(tx);
        continue;
      }
      const existingFollowers = followersByKey.get(siblingKey);
      if (existingFollowers) {
        existingFollowers.push(tx);
      } else {
        leaders.push(tx);
        followersByKey.set(siblingKey, []);
      }
    }

    const queue: UncategorizedTransaction[] = [...leaders];
    setIsBatchRunning(true);
    setBatchTargetCount(prev => Math.max(prev, targetTxs.length));

    const runWorker = async () => {
      while (queue.length > 0) {
        if (
          !lifecycleRef.current.mounted ||
          lifecycleRef.current.epoch !== epoch
        ) {
          return;
        }
        const tx = queue.shift();
        if (!tx) break;

        // Skip if already resolved with matching fingerprint
        const cached = cacheRef.current[tx.id];
        if (cached && cached.fingerprint === getTransactionFingerprint(tx)) {
          continue;
        }

        const res = await fetchSinglePrediction(tx, epoch);
        if (
          !lifecycleRef.current.mounted ||
          lifecycleRef.current.epoch !== epoch
        ) {
          return;
        }

        const siblingKey = getPayeeSiblingKey(tx);
        if (siblingKey) {
          const followers = followersByKey.get(siblingKey);
          if (followers && followers.length > 0) {
            followersByKey.delete(siblingKey);
            if (res && canReuseSiblingPrediction(res)) {
              const now = Date.now();
              updateCache(prev => {
                const next = { ...prev };
                for (const follower of followers) {
                  next[follower.id] = {
                    fingerprint: getTransactionFingerprint(follower),
                    result: res,
                    cachedAt: now,
                  };
                }
                return next;
              });
            } else {
              // Ambiguous/multi-purpose merchant — categorize each follower individually
              queue.push(...followers);
            }
          }
        }
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, queue.length));
    const runPromise = Promise.all(
      Array.from({ length: workerCount }, () => runWorker()),
    )
      .then(() => {
        if (
          lifecycleRef.current.mounted &&
          lifecycleRef.current.epoch === epoch
        ) {
          setIsBatchRunning(false);
          setBatchTargetCount(0);
        }
      })
      .finally(() => {
        if (activeRunPromiseRef.current === runPromise) {
          activeRunPromiseRef.current = null;
        }
      });

    activeRunPromiseRef.current = runPromise;
  }

  async function refreshUncategorized() {
    try {
      const { data } = await send('query', uncategorizedTransactionsQuery);
      if (!lifecycleRef.current.mounted) return;

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
      const typedData = (data ?? []) as UncategorizedTransaction[];
      transactionsRef.current = typedData;
      setTransactions(typedData);

      // Prune cache & errors for transactions that were categorized elsewhere or modified
      const prunedCache = prunePredictionCache(cacheRef.current, typedData);
      cacheRef.current = prunedCache;
      savePredictionCache(budgetIdRef.current, prunedCache);
      setCache(prunedCache);

      const activeIds = new Set(typedData.map(tx => tx.id));
      const nextErrors: Record<string, string> = {};
      for (const [id, msg] of Object.entries(errorsRef.current)) {
        if (activeIds.has(id)) {
          nextErrors[id] = msg;
        }
      }
      errorsRef.current = nextErrors;
      setErrors(nextErrors);

      setOverrides(prev => {
        const next: Record<string, RowUserOverride> = {};
        for (const [id, ov] of Object.entries(prev)) {
          if (activeIds.has(id)) {
            next[id] = ov;
          }
        }
        return next;
      });

      // Automatically pre-categorize the most recent BACKGROUND_BATCH_CAP uncategorized rows
      if (isBackgroundEnabled && !activeRunPromiseRef.current) {
        const recentWindow = typedData.slice(0, BACKGROUND_BATCH_CAP);
        const missing = recentWindow.filter(
          tx =>
            !prunedCache[tx.id] &&
            !errorsRef.current[tx.id] &&
            !fetchingIdsRef.current.has(tx.id),
        );
        if (missing.length > 0) {
          startBatchWorker(missing, BACKGROUND_CONCURRENCY);
        }
      }
    } finally {
      if (lifecycleRef.current.mounted) {
        setIsInitialLoading(false);
      }
    }
  }

  const triggerAutoRefresh = useEffectEvent((_triggerKey?: string) => {
    void refreshUncategorized();
  });

  // Refresh whenever uncategorized count, budget, or background setting changes
  const refreshTriggerKey = `${budgetId ?? ''}:${sheetUncatCount ?? ''}:${isBackgroundEnabled}`;
  useEffect(() => {
    const timer = setTimeout(() => {
      triggerAutoRefresh(refreshTriggerKey);
    }, 150);
    return () => clearTimeout(timer);
  }, [refreshTriggerKey]);

  // Also refresh after bank sync / server sync events apply new transactions
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unlisten = listen('sync-event', event => {
      if (event.type === 'success' || event.type === 'applied') {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          triggerAutoRefresh();
        }, 300);
      }
    });
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unlisten();
    };
  }, []);

  const stop = () => {
    lifecycleRef.current.epoch++;
    fetchingIdsRef.current = new Set();
    setFetchingIds(new Set());
    setIsBatchRunning(false);
    setBatchTargetCount(0);
  };

  const categorizeNextBatch = (limit = BACKGROUND_BATCH_CAP) => {
    if (!hasApiKey) return;
    const missing = transactionsRef.current
      .filter(
        tx => !cacheRef.current[tx.id] && !fetchingIdsRef.current.has(tx.id),
      )
      .slice(0, limit);
    if (missing.length > 0) {
      startBatchWorker(missing, ACTIVE_CONCURRENCY);
    }
  };

  const rerunAll = () => {
    if (!hasApiKey) return;
    stop();
    const target = transactionsRef.current.slice(0, BACKGROUND_BATCH_CAP);
    if (target.length === 0) return;

    const targetIds = new Set(target.map(t => t.id));
    updateCache(prev => {
      const next = { ...prev };
      for (const id of targetIds) {
        delete next[id];
      }
      return next;
    });
    errorsRef.current = {};
    setErrors({});
    setOverrides(prev => {
      const next = { ...prev };
      for (const id of targetIds) {
        delete next[id];
      }
      return next;
    });

    startBatchWorker(target, ACTIVE_CONCURRENCY);
  };

  const retryTransaction = async (txId: string) => {
    if (!hasApiKey) return;
    const tx = transactionsRef.current.find(t => t.id === txId);
    if (!tx) return;
    const epoch = lifecycleRef.current.epoch;
    await fetchSinglePrediction(tx, epoch);
  };

  const refineTransaction = async (txId: string, followUpMessage: string) => {
    if (!hasApiKey || fetchingIdsRef.current.has(txId)) return;
    const tx = transactionsRef.current.find(t => t.id === txId);
    if (!tx) return;

    const previousResult = cacheRef.current[txId]?.result ?? null;
    markFetching(txId, true);
    setTxError(txId, null);

    try {
      const res = await send('ai-categorize-transaction', {
        transactionId: txId,
        payeeName: tx['payee.name'] ?? undefined,
        previousResult,
        followUpMessage,
      });

      if (!lifecycleRef.current.mounted) return;

      updateCache(prev => ({
        ...prev,
        [txId]: {
          fingerprint: getTransactionFingerprint(tx),
          result: res,
          cachedAt: Date.now(),
        },
      }));

      // Reset manual category override so the refined AI suggestion takes effect
      setOverrides(prev => ({
        ...prev,
        [txId]: {
          ...prev[txId],
          selectedStandardId: undefined,
          selectedCspId: undefined,
          checked: true,
          edited: true,
        },
      }));
    } catch (err) {
      if (lifecycleRef.current.mounted) {
        setTxError(txId, getErrorMessage(err));
      }
    } finally {
      markFetching(txId, false);
    }
  };

  const setRowOverride = (txId: string, patch: Partial<RowUserOverride>) => {
    setOverrides(prev => ({
      ...prev,
      [txId]: {
        ...prev[txId],
        ...patch,
      },
    }));
  };

  const setRowsOverride = (
    txIds: string[],
    patch: Partial<RowUserOverride>,
  ) => {
    setOverrides(prev => {
      const next = { ...prev };
      for (const id of txIds) {
        next[id] = {
          ...next[id],
          ...patch,
        };
      }
      return next;
    });
  };

  const evictTransactions = (txIds: string[]) => {
    if (txIds.length === 0) return;
    const idSet = new Set(txIds);

    const remaining = transactionsRef.current.filter(tx => !idSet.has(tx.id));
    transactionsRef.current = remaining;
    setTransactions(remaining);

    updateCache(prev => {
      const next = { ...prev };
      for (const id of idSet) {
        delete next[id];
      }
      return next;
    });

    const nextErrors = { ...errorsRef.current };
    for (const id of idSet) {
      delete nextErrors[id];
    }
    errorsRef.current = nextErrors;
    setErrors(nextErrors);

    setOverrides(prev => {
      const next = { ...prev };
      for (const id of idSet) {
        delete next[id];
      }
      return next;
    });
  };

  const rows: ReviewRowDraft[] = transactions.map(tx => {
    const cached = cache[tx.id];
    const validPrediction =
      cached && cached.fingerprint === getTransactionFingerprint(tx)
        ? cached.result
        : null;
    return buildReviewRowDraft(
      tx,
      validPrediction,
      fetchingIds.has(tx.id),
      errors[tx.id] ?? null,
      overrides[tx.id],
    );
  });

  const totalCount = rows.length;
  const readyCount = rows.filter(r => r.status === 'ready').length;
  const needsReviewCount = rows.filter(r => isNeedsReview(r)).length;
  const queuedCount = rows.filter(r => r.status === 'queued').length;
  const fetchingCount = fetchingIds.size;
  const isRunning = isBatchRunning || fetchingCount > 0;

  return (
    <AICategorizeContext.Provider
      value={{
        hasApiKey,
        isBackgroundEnabled,
        isInitialLoading,
        isRunning,
        transactions,
        rows,
        totalCount,
        readyCount,
        needsReviewCount,
        queuedCount,
        fetchingCount,
        batchTargetCount,
        setRowOverride,
        setRowsOverride,
        categorizeNextBatch,
        rerunAll,
        retryTransaction,
        refineTransaction,
        stop,
        evictTransactions,
        refreshUncategorized,
      }}
    >
      {children}
    </AICategorizeContext.Provider>
  );
}

export function useAICategorize(): AICategorizeContextValue {
  const ctx = useContext(AICategorizeContext);
  if (!ctx) {
    throw new Error(
      'useAICategorize must be used within an AICategorizeProvider',
    );
  }
  return ctx;
}

export function useOptionalAICategorize(): AICategorizeContextValue | null {
  return useContext(AICategorizeContext);
}
