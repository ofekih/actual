import type { ReactNode } from 'react';

import { listen, send } from '@actual-app/core/platform/client/connection';
import type { CategorizeResult } from '@actual-app/core/server/ai/categorize';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AICategorizeProvider, useAICategorize } from './AICategorizeContext';
import type { UncategorizedTransaction } from './aiCategorizeUtils';

vi.mock('@actual-app/core/platform/client/connection', () => ({
  send: vi.fn(),
  listen: vi.fn(() => vi.fn()),
}));

const mockPrefs: Record<string, string | undefined> = {
  geminiApiKey: 'test-key',
  aiBackgroundCategorize: 'true',
};

vi.mock('#hooks/useSyncedPref', () => ({
  useSyncedPref: (key: string) => [mockPrefs[key], vi.fn()],
}));

vi.mock('#hooks/useMetadataPref', () => ({
  useMetadataPref: () => ['budget-test', vi.fn()],
}));

vi.mock('#hooks/useSheetValue', () => ({
  useSheetValue: () => 2,
}));

function wrapper({ children }: { children: ReactNode }) {
  return <AICategorizeProvider>{children}</AICategorizeProvider>;
}

const certainGroceries: CategorizeResult = {
  standard_category_id: 'cat-groceries',
  csp_category_id: 'csp-groceries',
  suggested_new_standard_category: null,
  suggested_standard_category_group_id: null,
  suggested_new_csp_category: null,
  suggested_csp_category_group_id: null,
  confidence: 'certain',
  suggest_rule_condition: 'payee',
  reasoning: 'Consistent grocery store.',
};

const unsureAmazon: CategorizeResult = {
  standard_category_id: 'cat-shopping',
  csp_category_id: 'csp-fun',
  suggested_new_standard_category: null,
  suggested_standard_category_group_id: null,
  suggested_new_csp_category: null,
  suggested_csp_category_group_id: null,
  confidence: 'unsure',
  suggest_rule_condition: 'payee',
  reasoning: 'Mixed Amazon purchases.',
};

describe('AICategorizeProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockPrefs.geminiApiKey = 'test-key';
    mockPrefs.aiBackgroundCategorize = 'true';
    vi.mocked(listen).mockReturnValue(vi.fn());
  });

  it('auto-categorizes in background and deduplicates identical certain sibling payees', async () => {
    const txs: UncategorizedTransaction[] = [
      {
        id: 'tx-tj-1',
        account: 'acct-1',
        date: '2026-11-29',
        amount: -6400,
        payee: 'payee-tj',
        'payee.name': "Trader Joe's",
        'account.name': 'Sapphire',
        notes: '',
      },
      {
        id: 'tx-tj-2',
        account: 'acct-1',
        date: '2026-11-26',
        amount: -4200,
        payee: 'payee-tj',
        'payee.name': "Trader Joe's",
        'account.name': 'Sapphire',
        notes: '',
      },
    ];

    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(async (name: string) => {
      if (name === 'query') return { data: txs };
      if (name === 'ai-categorize-transaction') return certainGroceries;
      return undefined;
    });

    const { result } = renderHook(() => useAICategorize(), { wrapper });

    await waitFor(() => {
      expect(result.current.readyCount).toBe(2);
    });

    // Only 1 Gemini call made for both identical Trader Joe's transactions
    const aiCalls = sendMock.mock.calls.filter(
      ([name]) => name === 'ai-categorize-transaction',
    );
    expect(aiCalls).toHaveLength(1);
    expect(result.current.needsReviewCount).toBe(0);
    expect(result.current.rows.every(r => r.checked)).toBe(true);
  });

  it('calls AI individually for sibling payees when leader prediction is unsure', async () => {
    const txs: UncategorizedTransaction[] = [
      {
        id: 'tx-amz-1',
        account: 'acct-1',
        date: '2026-11-29',
        amount: -8400,
        payee: 'payee-amz',
        'payee.name': 'Amazon',
        'account.name': 'Sapphire',
        notes: '',
      },
      {
        id: 'tx-amz-2',
        account: 'acct-1',
        date: '2026-11-25',
        amount: -1900,
        payee: 'payee-amz',
        'payee.name': 'Amazon',
        'account.name': 'Sapphire',
        notes: '',
      },
    ];

    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(async (name: string) => {
      if (name === 'query') return { data: txs };
      if (name === 'ai-categorize-transaction') return unsureAmazon;
      return undefined;
    });

    const { result } = renderHook(() => useAICategorize(), { wrapper });

    await waitFor(() => {
      expect(result.current.readyCount).toBe(2);
    });

    const aiCalls = sendMock.mock.calls.filter(
      ([name]) => name === 'ai-categorize-transaction',
    );
    expect(aiCalls).toHaveLength(2);
    expect(result.current.needsReviewCount).toBe(2);
    expect(result.current.rows.every(r => !r.checked)).toBe(true);
  });

  it('skips automatic background calls when background categorization is disabled', async () => {
    mockPrefs.aiBackgroundCategorize = 'false';

    const txs: UncategorizedTransaction[] = [
      {
        id: 'tx-1',
        account: 'acct-1',
        date: '2026-11-29',
        amount: -1200,
        payee: 'payee-spotify',
        'payee.name': 'Spotify',
        'account.name': 'Sapphire',
        notes: '',
      },
    ];

    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(async (name: string) => {
      if (name === 'query') return { data: txs };
      if (name === 'ai-categorize-transaction') return certainGroceries;
      return undefined;
    });

    const { result } = renderHook(() => useAICategorize(), { wrapper });

    await waitFor(() => {
      expect(result.current.isInitialLoading).toBe(false);
    });

    expect(result.current.totalCount).toBe(1);
    expect(result.current.readyCount).toBe(0);
    expect(
      sendMock.mock.calls.filter(
        ([name]) => name === 'ai-categorize-transaction',
      ),
    ).toHaveLength(0);

    // Manual trigger still categorizes on demand
    act(() => {
      result.current.categorizeNextBatch();
    });

    await waitFor(() => {
      expect(result.current.readyCount).toBe(1);
    });
  });

  it('refines a prediction and evicts confirmed transactions cleanly', async () => {
    const txs: UncategorizedTransaction[] = [
      {
        id: 'tx-amz-1',
        account: 'acct-1',
        date: '2026-11-29',
        amount: -8400,
        payee: 'payee-amz',
        'payee.name': 'Amazon',
        'account.name': 'Sapphire',
        notes: '',
      },
    ];

    const sendMock = vi.mocked(send);
    sendMock.mockImplementation(
      async (name: string, args?: { followUpMessage?: string }) => {
        if (name === 'query') return { data: txs };
        if (name === 'ai-categorize-transaction') {
          if (args?.followUpMessage) {
            return certainGroceries;
          }
          return unsureAmazon;
        }
        return undefined;
      },
    );

    const { result } = renderHook(() => useAICategorize(), { wrapper });

    await waitFor(() => {
      expect(result.current.readyCount).toBe(1);
    });
    expect(result.current.rows[0].selectedStandardId).toBe('cat-shopping');

    await act(async () => {
      await result.current.refineTransaction(
        'tx-amz-1',
        'This was actually groceries',
      );
    });

    expect(result.current.rows[0].selectedStandardId).toBe('cat-groceries');
    expect(result.current.rows[0].checked).toBe(true);

    act(() => {
      result.current.evictTransactions(['tx-amz-1']);
    });

    expect(result.current.totalCount).toBe(0);
    expect(result.current.readyCount).toBe(0);
  });
});
