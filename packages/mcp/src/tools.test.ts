import http from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import type { BudgetApi, BudgetRunner } from './budget-engine';
import { currentMonth, subMonths } from './csp-math';
import { handleMcpHttpRequest } from './http';
import { createActualMcpServer } from './tools';

function createFakeQueryBuilder(table: string) {
  const state: Record<string, unknown> = { table };
  const builder = {
    filter(f: Record<string, unknown>) {
      state.filter = f;
      return builder;
    },
    select(s: unknown) {
      state.select = s;
      return builder;
    },
    groupBy(g: unknown) {
      state.groupBy = g;
      return builder;
    },
    orderBy(o: unknown) {
      state.orderBy = o;
      return builder;
    },
    limit(n: number) {
      state.limit = n;
      return builder;
    },
    offset(n: number) {
      state.offset = n;
      return builder;
    },
    serialize() {
      return state;
    },
  };
  return builder;
}

type MutationRecord = {
  op: string;
  args: unknown[];
};

function createFakeRunner() {
  const mutations: MutationRecord[] = [];
  const mutatesFlags: boolean[] = [];

  const transactions = [
    {
      id: 'tx-1',
      date: '2026-03-10',
      amount: -8550,
      account: 'acc-checking',
      payee: 'payee-amazon',
      imported_payee: 'AMZN Mktp US',
      category: 'cat-shopping',
      csp_category: 'csp-gf',
      notes: 'Headphones',
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-2',
      date: '2026-03-15',
      amount: 8550,
      account: 'acc-checking',
      payee: 'payee-amazon',
      imported_payee: 'AMZN Mktp US REFUND',
      category: 'cat-shopping',
      csp_category: 'csp-gf',
      notes: 'Returned headphones refund',
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-3',
      date: '2026-03-01',
      amount: 500000,
      account: 'acc-checking',
      payee: 'payee-employer',
      imported_payee: 'DIRECT DEPOSIT',
      category: 'cat-income',
      csp_category: 'csp-income',
      notes: 'Paycheck',
      cleared: true,
      reconciled: true,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-4',
      date: '2026-03-02',
      amount: -200000,
      account: 'acc-checking',
      payee: 'payee-landlord',
      imported_payee: 'RENT',
      category: 'cat-rent',
      csp_category: 'csp-rent',
      notes: null,
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-5',
      date: '2026-01-15',
      amount: -60000,
      account: 'acc-checking',
      payee: 'payee-insurer',
      imported_payee: 'AUTO INSURANCE',
      category: 'cat-ins',
      csp_category: 'csp-ins',
      notes: '6 month policy',
      cleared: true,
      reconciled: true,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    // Monthly recurring subscription with slight price increase (recent dates)
    {
      id: 'tx-sub-1',
      date: `${subMonths(currentMonth(), 2)}-05`,
      amount: -1599,
      account: 'acc-checking',
      payee: 'payee-stream',
      imported_payee: 'STREAMING CO',
      category: 'cat-shopping',
      csp_category: 'csp-gf',
      notes: null,
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-sub-2',
      date: `${subMonths(currentMonth(), 1)}-05`,
      amount: -1599,
      account: 'acc-checking',
      payee: 'payee-stream',
      imported_payee: 'STREAMING CO',
      category: 'cat-shopping',
      csp_category: 'csp-gf',
      notes: null,
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    {
      id: 'tx-sub-3',
      date: `${currentMonth()}-05`,
      amount: -1999,
      account: 'acc-checking',
      payee: 'payee-stream',
      imported_payee: 'STREAMING CO',
      category: 'cat-shopping',
      csp_category: 'csp-gf',
      notes: null,
      cleared: true,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
    // Uncategorized transaction missing csp_category
    {
      id: 'tx-uncat-1',
      date: '2026-03-20',
      amount: -2450,
      account: 'acc-checking',
      payee: 'payee-coffee',
      imported_payee: 'LOCAL COFFEE',
      category: 'cat-shopping',
      csp_category: null,
      notes: 'Latte',
      cleared: false,
      reconciled: false,
      transfer_id: null,
      is_child: false,
      is_parent: false,
    },
  ];

  const notes = [
    { id: 'csp-rent-2026-01', note: 'Lease renewed through Dec 2026' },
    { id: 'budget-2026-03', note: 'March CSP looks on track' },
  ];

  const staleSyncIso = new Date(Date.now() - 10 * 86_400_000).toISOString();

  const accounts = [
    {
      id: 'acc-checking',
      name: 'Checking',
      offbudget: false,
      closed: false,
      account_id: 'sf-checking-1',
      account_sync_source: 'simpleFin',
      last_sync: staleSyncIso,
      bank_sync_status: null as string | null,
      balance_current: 445000 as number | null,
    },
    {
      id: 'acc-vanguard',
      name: 'Vanguard',
      offbudget: true,
      closed: false,
      account_id: null as string | null,
      account_sync_source: null as string | null,
      last_sync: null as string | null,
      bank_sync_status: null as string | null,
      balance_current: null as number | null,
    },
  ];

  const simpleFinAccounts = [
    {
      id: 'sf-checking-1',
      name: 'Chase Checking',
      balance: '4500.00',
      org: { id: 'org-chase', name: 'Chase', domain: 'chase.com' },
    },
    {
      id: 'sf-target-2472',
      name: 'Target Circle Card (2472)',
      balance: '-155.95',
      org: { id: 'org-target', name: 'TD Bank / Target', domain: 'target.com' },
    },
    {
      id: 'sf-vanguard-1',
      name: 'Vanguard Brokerage',
      balance: '25000.00',
      org: { id: 'org-vanguard', name: 'Vanguard', domain: 'vanguard.com' },
    },
  ];

  const preferences: Record<string, unknown> = {
    defaultCurrencyCode: 'USD',
    numberFormat: 'comma-dot',
    'csp-account-types': JSON.stringify({
      'acc-checking': 'savings',
      'acc-vanguard': 'investments',
    }),
    'csp-user-birth-date': '1992-06-15',
    'csp-monte-carlo-config': JSON.stringify({
      retirementAge: 55,
      expectedReturn: 0.07,
      currentAge: 34,
      targetAge: 85,
      simulationCount: 500,
      retirementYear: 2047,
      userBirthYear: 1992,
      spouseBirthYear: 1994,
      pots: [
        {
          id: 'pot-vanguard',
          name: 'Vanguard',
          accountId: 'acc-vanguard',
          startingBalance: 2000000, // stale $20,000 vs live $25,000
          allocationPreset: 'equity-80',
          allocationStocks: 0.8,
          allocationBonds: 0.2,
          allocationCash: 0,
          expectedReturnMean: 0.065,
          returnStdDev: 0.12,
          withdrawalTaxRate: 0.15,
          taxableFraction: 1,
        },
      ],
      spendingPhases: [
        {
          id: 'phase-pre',
          name: 'Pre-retirement',
          fromAge: null,
          annualWithdrawal: 0,
        },
        {
          id: 'phase-ret',
          name: 'Retirement',
          fromAge: 55,
          annualWithdrawal: 6000000, // $60,000/yr
        },
      ],
      contributions: [
        {
          id: 'contrib-1',
          name: 'Vanguard Monthly',
          potId: 'pot-vanguard',
          fromAge: 34,
          toAge: 55,
          annualAmount: 3600000, // $36,000/yr
          adjustsWithInflation: true,
        },
      ],
    }),
  };

  const fakeApi = {
    q: createFakeQueryBuilder,
    getBudgetMonths: async () => ['2026-01', '2026-02', '2026-03'],
    getBudgetMonth: async (month: string) => ({
      month,
      incomeAvailable: 500000,
      lastMonthOverspent: 0,
      forNextMonth: 0,
      totalBudgeted: 200000,
      toBudget: 300000,
      fromLastMonth: 0,
      totalIncome: 500000,
      totalSpent: -200000,
      totalBalance: 300000,
      categoryGroups: [
        {
          id: 'grp-sinking',
          name: 'Sinking Funds',
          is_income: false,
          categories: [{ id: 'cat-taxes', name: 'Taxes', balance: 100000 }],
        },
        {
          id: 'grp-everyday',
          name: 'Everyday Expenses',
          is_income: false,
          categories: [
            { id: 'cat-groceries', name: 'Groceries', balance: 25000 },
            { id: 'cat-transfer', name: 'Transfer', balance: 515700 },
            {
              id: 'cat-cc-pay',
              name: 'Credit Card Payment',
              balance: 80000,
            },
          ],
        },
      ],
    }),
    getAccounts: async () =>
      accounts.map(({ id, name, offbudget, closed, balance_current }) => ({
        id,
        name,
        offbudget,
        closed,
        balance_current,
      })),
    getAccountBalance: async (id: string) =>
      id === 'acc-checking' ? 450000 : id === 'acc-vanguard' ? 2500000 : -15595,
    getCategories: async () => [
      { id: 'cat-shopping', name: 'Shopping', group_id: 'grp-fun' },
      { id: 'cat-rent', name: 'Rent', group_id: 'grp-bills' },
      { id: 'cat-ins', name: 'Insurance', group_id: 'grp-bills' },
      {
        id: 'cat-income',
        name: 'Income',
        group_id: 'grp-inc',
        is_income: true,
      },
    ],
    getCategoryGroups: async () => [
      {
        id: 'grp-fun',
        name: 'Fun',
        categories: [
          { id: 'cat-shopping', name: 'Shopping', group_id: 'grp-fun' },
        ],
      },
      {
        id: 'grp-bills',
        name: 'Bills',
        categories: [
          { id: 'cat-rent', name: 'Rent', group_id: 'grp-bills' },
          { id: 'cat-ins', name: 'Insurance', group_id: 'grp-bills' },
        ],
      },
    ],
    getCspCategoryGroups: async () => [
      {
        id: 'cspg-inc',
        name: 'Income',
        sort_order: 1,
        categories: [{ id: 'csp-income', name: 'Salary', group: 'cspg-inc' }],
      },
      {
        id: 'cspg-fixed',
        name: 'Fixed Costs',
        sort_order: 2,
        categories: [
          { id: 'csp-rent', name: 'Housing', group: 'cspg-fixed' },
          {
            id: 'csp-ins',
            name: 'Insurance',
            group: 'cspg-fixed',
            moving_average_months: 6,
          },
        ],
      },
      {
        id: 'cspg-invest',
        name: 'Investments',
        sort_order: 3,
        categories: [{ id: 'csp-ira', name: 'Roth IRA', group: 'cspg-invest' }],
      },
      {
        id: 'cspg-gf',
        name: 'Guilt-Free Spending',
        sort_order: 4,
        categories: [{ id: 'csp-gf', name: 'Guilt-Free', group: 'cspg-gf' }],
      },
    ],
    getCspTargets: async () => ({
      'csp-income': 500000,
      'csp-rent': 200000,
      'csp-ins': 10000,
      'csp-ira': 50000,
    }),
    getPayees: async () => [
      { id: 'payee-amazon', name: 'Amazon' },
      { id: 'payee-employer', name: 'Employer' },
      { id: 'payee-landlord', name: 'Landlord' },
      { id: 'payee-insurer', name: 'Insurer' },
      { id: 'payee-stream', name: 'Streaming Co' },
      { id: 'payee-coffee', name: 'Local Coffee' },
    ],
    getPreferences: async () => ({ ...preferences }),
    getSchedules: async () => [
      {
        id: 'sched-1',
        name: 'Monthly Rent',
        next_date: '2026-04-01',
        amount: -200000,
        account: 'acc-checking',
        payee: 'payee-landlord',
        completed: false,
        posts_transaction: true,
      },
    ],
    getRules: async () => [
      {
        id: 'rule-1',
        stage: null,
        conditionsOp: 'and',
        conditions: [{ field: 'payee', op: 'is', value: 'payee-amazon' }],
        actions: [{ op: 'set', field: 'csp_category', value: 'csp-gf' }],
      },
    ],
    updateTransaction: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updateTransaction', args: [id, fields] });
      const tx = transactions.find(t => t.id === id);
      if (tx) Object.assign(tx, fields);
      return [tx];
    },
    addTransactions: async (
      accountId: string,
      txs: Array<Record<string, unknown>>,
    ) => {
      mutations.push({ op: 'addTransactions', args: [accountId, txs] });
      return ['tx-new-1'];
    },
    setCspTarget: async (catId: string, month: string, amount: number) => {
      mutations.push({ op: 'setCspTarget', args: [catId, month, amount] });
    },
    updateNote: async (id: string, note: string) => {
      mutations.push({ op: 'updateNote', args: [id, note] });
    },
    createRule: async (rule: Record<string, unknown>) => {
      mutations.push({ op: 'createRule', args: [rule] });
      return { id: 'rule-new-1', ...rule };
    },
    createPayee: async (payee: { name: string }) => {
      mutations.push({ op: 'createPayee', args: [payee] });
      return 'payee-new-1';
    },
    runBankSync: async (args?: { accountId?: string }) => {
      mutations.push({ op: 'runBankSync', args: [args] });
    },
    getAccountGroups: async () => [{ id: 'ag-1', name: 'Bank Accounts' }],
    getTags: async () => [
      { id: 'tag-1', tag: 'vacation', color: '#6b5ce7', description: 'Trips' },
    ],
    getCspCategories: async () => [
      { id: 'csp-income', name: 'Salary', group: 'cspg-inc' },
      { id: 'csp-rent', name: 'Housing', group: 'cspg-fixed' },
      {
        id: 'csp-ins',
        name: 'Insurance',
        group: 'cspg-fixed',
        moving_average_months: 6,
      },
      { id: 'csp-ira', name: 'Roth IRA', group: 'cspg-invest' },
      { id: 'csp-gf', name: 'Guilt-Free', group: 'cspg-gf' },
    ],
    setPreference: async (key: string, value: unknown) => {
      mutations.push({ op: 'setPreference', args: [key, value] });
      preferences[key] = value;
    },
    createAccount: async (
      account: Record<string, unknown>,
      initialBalance?: number,
    ) => {
      mutations.push({ op: 'createAccount', args: [account, initialBalance] });
      return 'acc-new-1';
    },
    updateAccount: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updateAccount', args: [id, fields] });
    },
    closeAccount: async (
      id: string,
      transferAccountId?: string,
      transferCategoryId?: string,
    ) => {
      mutations.push({
        op: 'closeAccount',
        args: [id, transferAccountId, transferCategoryId],
      });
    },
    reopenAccount: async (id: string) => {
      mutations.push({ op: 'reopenAccount', args: [id] });
    },
    deleteAccount: async (id: string) => {
      mutations.push({ op: 'deleteAccount', args: [id] });
    },
    getSimpleFinStatus: async () => ({ configured: true }),
    getSimpleFinAccounts: async () => ({ accounts: [...simpleFinAccounts] }),
    linkSimpleFinAccount: async (params: {
      externalAccount: {
        account_id: string;
        name: string;
        institution?: string;
        orgDomain?: string;
        orgId?: string;
        balance: number;
      };
      upgradingId?: string;
      offBudget?: boolean;
      startingDate?: string;
      startingBalance?: number;
      cspAccountType?: string;
    }) => {
      mutations.push({ op: 'linkSimpleFinAccount', args: [params] });
      if (params.upgradingId) {
        const existing = accounts.find(a => a.id === params.upgradingId);
        if (existing) {
          existing.account_id = params.externalAccount.account_id;
          existing.account_sync_source = 'simpleFin';
        }
      } else {
        accounts.push({
          id: 'acc-sf-linked-1',
          name: params.externalAccount.name,
          offbudget: Boolean(params.offBudget),
          closed: false,
          account_id: params.externalAccount.account_id,
          account_sync_source: 'simpleFin',
          last_sync: new Date().toISOString(),
          bank_sync_status: null,
          balance_current: null,
        });
      }
      return 'ok';
    },
    unlinkAccount: async (id: string) => {
      mutations.push({ op: 'unlinkAccount', args: [id] });
      const existing = accounts.find(a => a.id === id);
      if (existing) {
        existing.account_id = null;
        existing.account_sync_source = null;
      }
      return 'ok';
    },
    deleteTransaction: async (id: string) => {
      mutations.push({ op: 'deleteTransaction', args: [id] });
    },
    mergeTransactions: async (ids: [string, string]) => {
      mutations.push({ op: 'mergeTransactions', args: [ids] });
      return ids[0];
    },
    updatePayee: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updatePayee', args: [id, fields] });
    },
    mergePayees: async (targetId: string, mergeIds: string[]) => {
      mutations.push({ op: 'mergePayees', args: [targetId, mergeIds] });
    },
    deletePayee: async (id: string) => {
      mutations.push({ op: 'deletePayee', args: [id] });
    },
    setBudgetAmount: async (month: string, catId: string, amount: number) => {
      mutations.push({ op: 'setBudgetAmount', args: [month, catId, amount] });
    },
    setBudgetCarryover: async (
      month: string,
      catId: string,
      carryover: boolean,
    ) => {
      mutations.push({
        op: 'setBudgetCarryover',
        args: [month, catId, carryover],
      });
    },
    createCategory: async (cat: Record<string, unknown>) => {
      mutations.push({ op: 'createCategory', args: [cat] });
      return 'cat-new-1';
    },
    updateCategory: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updateCategory', args: [id, fields] });
    },
    deleteCategory: async (id: string, transferCategoryId?: string) => {
      mutations.push({
        op: 'deleteCategory',
        args: [id, transferCategoryId],
      });
    },
    createCategoryGroup: async (group: Record<string, unknown>) => {
      mutations.push({ op: 'createCategoryGroup', args: [group] });
      return 'cg-new-1';
    },
    updateCategoryGroup: async (
      id: string,
      fields: Record<string, unknown>,
    ) => {
      mutations.push({ op: 'updateCategoryGroup', args: [id, fields] });
    },
    deleteCategoryGroup: async (id: string, transferCategoryId?: string) => {
      mutations.push({
        op: 'deleteCategoryGroup',
        args: [id, transferCategoryId],
      });
    },
    createCspCategory: async (params: { name: string; groupId: string }) => {
      mutations.push({ op: 'createCspCategory', args: [params] });
      return 'csp-new-1';
    },
    updateCspCategory: async (cat: Record<string, unknown>) => {
      mutations.push({ op: 'updateCspCategory', args: [cat] });
    },
    deleteCspCategory: async (id: string) => {
      mutations.push({ op: 'deleteCspCategory', args: [id] });
    },
    createCspCategoryGroup: async (params: { name: string }) => {
      mutations.push({ op: 'createCspCategoryGroup', args: [params] });
      return 'cspg-new-1';
    },
    updateCspCategoryGroup: async (group: Record<string, unknown>) => {
      mutations.push({ op: 'updateCspCategoryGroup', args: [group] });
    },
    deleteCspCategoryGroup: async (id: string) => {
      mutations.push({ op: 'deleteCspCategoryGroup', args: [id] });
    },
    updateRule: async (rule: Record<string, unknown>) => {
      mutations.push({ op: 'updateRule', args: [rule] });
      return rule;
    },
    deleteRule: async (id: string) => {
      mutations.push({ op: 'deleteRule', args: [id] });
    },
    createSchedule: async (schedule: Record<string, unknown>) => {
      mutations.push({ op: 'createSchedule', args: [schedule] });
      return 'sched-new-1';
    },
    updateSchedule: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updateSchedule', args: [id, fields] });
    },
    deleteSchedule: async (id: string) => {
      mutations.push({ op: 'deleteSchedule', args: [id] });
    },
    createTag: async (tag: Record<string, unknown>) => {
      mutations.push({ op: 'createTag', args: [tag] });
      return 'tag-new-1';
    },
    updateTag: async (id: string, fields: Record<string, unknown>) => {
      mutations.push({ op: 'updateTag', args: [id, fields] });
    },
    deleteTag: async (id: string) => {
      mutations.push({ op: 'deleteTag', args: [id] });
    },
    aqlQuery: async (query: { serialize: () => Record<string, unknown> }) => {
      const state = query.serialize();
      if (state.table === 'notes') {
        return { data: [...notes] };
      }
      if (state.table === 'accounts') {
        return { data: accounts.map(a => ({ ...a })) };
      }

      const filter = (state.filter ?? {}) as Record<string, unknown>;
      const dateFilter = filter.date as
        | { $gte?: string; $lte?: string }
        | undefined;
      let rows = [...transactions];
      if (filter.id && typeof filter.id === 'string') {
        rows = rows.filter(r => r.id === filter.id);
      } else if (filter.id && typeof filter.id === 'object') {
        const oneof = (filter.id as { $oneof?: string[] }).$oneof;
        if (oneof) {
          rows = rows.filter(r => oneof.includes(r.id));
        }
      }
      if (dateFilter?.$gte) {
        rows = rows.filter(r => r.date >= dateFilter.$gte!);
      }
      if (dateFilter?.$lte) {
        rows = rows.filter(r => r.date <= dateFilter.$lte!);
      }
      if (filter.csp_category && typeof filter.csp_category === 'object') {
        const oneof = (filter.csp_category as { $oneof?: string[] }).$oneof;
        if (oneof) {
          rows = rows.filter(
            r => r.csp_category && oneof.includes(r.csp_category),
          );
        }
      }
      if (state.groupBy === 'csp_category') {
        const grouped = new Map<string, number>();
        for (const r of rows) {
          if (r.csp_category) {
            grouped.set(
              r.csp_category,
              (grouped.get(r.csp_category) ?? 0) + r.amount,
            );
          }
        }
        return {
          data: [...grouped.entries()].map(([csp_category, sum]) => ({
            csp_category,
            sum,
          })),
        };
      }
      if (state.groupBy === 'account') {
        const grouped = new Map<string, number>();
        for (const r of rows) {
          grouped.set(r.account, (grouped.get(r.account) ?? 0) + r.amount);
        }
        return {
          data: [...grouped.entries()].map(([account, sum]) => ({
            account,
            sum,
          })),
        };
      }
      return { data: rows };
    },
  } as unknown as BudgetApi;

  const runner: BudgetRunner = {
    async withBudget(auth, fn, opts) {
      mutatesFlags.push(Boolean(opts?.mutates));
      return await fn(fakeApi, {
        syncId: auth.syncId,
        lastSyncedAt: Date.now(),
      });
    },
    shutdown() {
      return Promise.resolve();
    },
  };

  return { runner, mutations, mutatesFlags };
}

describe('MCP tools', () => {
  async function createConnectedClient(enableWrite = false) {
    const { runner, mutations, mutatesFlags } = createFakeRunner();
    const server = createActualMcpServer(runner, {
      defaultAuth: {
        serverURL: 'http://127.0.0.1:5006',
        sessionToken: 'tok',
        syncId: 'sync-1',
      },
      availableBudgets: [{ syncId: 'sync-1', name: 'Personal Budget' }],
      enableWrite,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return { client, server, mutations, mutatesFlags };
  }

  it('registers all 22 read-only tools, 4 prompts, and 2 MCP App UI resources when enableWrite=false', async () => {
    const { client, server } = await createConnectedClient(false);
    const { tools } = await client.listTools();

    expect(tools.map(t => t.name).sort()).toEqual([
      'detect_recurring_charges',
      'get_budget_info',
      'get_budget_month',
      'get_category_notes',
      'get_csp_month',
      'get_csp_trends',
      'get_liquidity_summary',
      'get_net_worth',
      'get_retirement_context',
      'get_spending_summary',
      'get_sync_health',
      'list_accounts',
      'list_categories',
      'list_payees',
      'list_rules',
      'list_schedules',
      'list_simplefin_accounts',
      'list_tags',
      'list_uncategorized_transactions',
      'run_aql_query',
      'run_retirement_simulation',
      'search_transactions',
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    const cspTool = tools.find(t => t.name === 'get_csp_month');
    expect(
      (cspTool?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui
        ?.resourceUri,
    ).toBe('ui://actual-budget/csp-month.html');

    const { prompts } = await client.listPrompts();
    expect(prompts.map(p => p.name).sort()).toEqual([
      'monthly_csp_review',
      'refund_check',
      'retirement_what_if',
      'triage_uncategorized',
    ]);

    const promptRes = await client.getPrompt({
      name: 'monthly_csp_review',
      arguments: { month: '2026-03' },
    });
    expect(promptRes.messages.length).toBe(1);

    const { resources } = await client.listResources();
    expect(resources.map(r => r.uri).sort()).toEqual([
      'ui://actual-budget/csp-month.html',
      'ui://actual-budget/net-worth.html',
    ]);

    const uiRes = await client.readResource({
      uri: 'ui://actual-budget/csp-month.html',
    });
    expect(uiRes.contents[0].mimeType).toBe('text/html;profile=mcp-app');

    expect(client.getInstructions()).toContain('READ-ONLY');

    await client.close();
    await server.close();
  });

  it('finds refunds via search_transactions with direction=inflow and query', async () => {
    const { client, server } = await createConnectedClient();
    const res = await client.callTool({
      name: 'search_transactions',
      arguments: {
        query: 'amazon',
        direction: 'inflow',
      },
    });

    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.total_matches).toBe(1);
    expect(parsed.transactions[0]).toMatchObject({
      id: 'tx-2',
      payee_name: 'Amazon',
      amount: 85.5,
      csp_category_name: 'Guilt-Free',
    });

    await client.close();
    await server.close();
  });

  it('computes CSP month summary including forward amortization, auto guilt-free target, and structuredContent', async () => {
    const { client, server } = await createConnectedClient();
    const res = await client.callTool({
      name: 'get_csp_month',
      arguments: { month: '2026-03' },
    });

    const content = res.content as Array<{ type: string; text: string }>;
    const parsed = JSON.parse(content[0].text);
    expect(parsed.month).toBe('2026-03');
    expect(parsed.income.planned).toBe(5000);
    expect(parsed.income.actual).toBe(5000);

    const fixed = parsed.groups.find(
      (g: { name: string }) => g.name === 'Fixed Costs',
    );
    expect(fixed.actual).toBe(2100); // $2,000 rent + $100 amortized insurance
    const gf = parsed.groups.find(
      (g: { name: string }) => g.name === 'Guilt-Free Spending',
    );
    expect(gf.planned).toBe(2400); // $5,000 - $2,000 rent - $100 ins - $500 Roth IRA
    expect(res.structuredContent).toBeDefined();

    await client.close();
    await server.close();
  });

  it('resolves CSP net worth and schedules/rules', async () => {
    const { client, server } = await createConnectedClient();

    const nwRes = await client.callTool({
      name: 'get_net_worth',
      arguments: {},
    });
    const nw = JSON.parse((nwRes.content as Array<{ text: string }>)[0].text);
    expect(nw.savings).toBe(4500);
    expect(nw.investments).toBe(25000);
    expect(nw.totalNetWorth).toBe(29500);
    expect(nwRes.structuredContent).toBeDefined();

    const rulesRes = await client.callTool({
      name: 'list_rules',
      arguments: { search: 'amazon' },
    });
    const rules = JSON.parse(
      (rulesRes.content as Array<{ text: string }>)[0].text,
    );
    expect(rules.returned).toBe(1);
    expect(rules.rules[0].actions[0].resolved_value).toBe('Guilt-Free');

    await client.close();
    await server.close();
  });

  it('runs analytics tools (trends, retirement context, uncategorized, recurring, category notes)', async () => {
    const { client, server } = await createConnectedClient();

    // 1. get_csp_trends
    const trendsRes = await client.callTool({
      name: 'get_csp_trends',
      arguments: { end_month: '2026-03', months: 3 },
    });
    const trends = JSON.parse(
      (trendsRes.content as Array<{ text: string }>)[0].text,
    );
    expect(trends.month_count).toBe(3);
    expect(trends.monthly).toHaveLength(3);

    // 2. get_retirement_context
    const retRes = await client.callTool({
      name: 'get_retirement_context',
      arguments: {},
    });
    const ret = JSON.parse((retRes.content as Array<{ text: string }>)[0].text);
    expect(ret.portfolio.investments_total).toBe(25000);
    expect(ret.household.user_birth_date).toBe('1992-06-15');
    expect(ret.saved_monte_carlo_config).toMatchObject({ retirementAge: 55 });
    expect(
      ret.annual_cash_flow_trailing_12m.investments_planned_annualized,
    ).toBe(6000);

    // 3. list_uncategorized_transactions
    const uncatRes = await client.callTool({
      name: 'list_uncategorized_transactions',
      arguments: { missing: 'csp' },
    });
    const uncat = JSON.parse(
      (uncatRes.content as Array<{ text: string }>)[0].text,
    );
    expect(uncat.total_uncategorized).toBe(1);
    expect(uncat.transactions[0].id).toBe('tx-uncat-1');

    // 4. detect_recurring_charges
    const recRes = await client.callTool({
      name: 'detect_recurring_charges',
      arguments: { months: 6, min_occurrences: 3 },
    });
    const rec = JSON.parse((recRes.content as Array<{ text: string }>)[0].text);
    const stream = rec.recurring_charges.find(
      (r: { payee: string }) => r.payee === 'Streaming Co',
    );
    expect(stream).toBeDefined();
    expect(stream.estimated_cadence).toBe('monthly');
    expect(stream.first_amount).toBe(15.99);
    expect(stream.latest_amount).toBe(19.99);
    expect(stream.amount_change).toBe(4);

    // 5. get_category_notes (carry-forward from 2026-01 to 2026-03)
    const notesRes = await client.callTool({
      name: 'get_category_notes',
      arguments: { month: '2026-03' },
    });
    const notesData = JSON.parse(
      (notesRes.content as Array<{ text: string }>)[0].text,
    );
    expect(notesData.budget_summary_note).toBe('March CSP looks on track');
    expect(notesData.category_notes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category_id: 'csp-rent',
          note: 'Lease renewed through Dec 2026',
          source_month: '2026-01',
          is_inherited: true,
        }),
      ]),
    );

    await client.close();
    await server.close();
  });

  it('registers all 50 tools when enableWrite=true and executes write tools with mutates=true', async () => {
    const { client, server, mutations, mutatesFlags } =
      await createConnectedClient(true);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(50);
    expect(client.getInstructions()).toContain('Write access is ENABLED');
    expect(client.getInstructions()).toContain('Nicole & Ofek Gila');

    // 1. bulk_categorize_transactions dry_run does not mutate
    const dryRes = await client.callTool({
      name: 'bulk_categorize_transactions',
      arguments: {
        dry_run: true,
        updates: [{ transaction_id: 'tx-uncat-1', csp_category: 'Guilt-Free' }],
      },
    });
    const dryJson = JSON.parse(
      (dryRes.content as Array<{ text: string }>)[0].text,
    );
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.planned_count).toBe(1);
    expect(mutations).toHaveLength(0);
    expect(mutatesFlags.at(-1)).toBe(false);

    // 2. bulk_categorize_transactions apply mutates
    const applyRes = await client.callTool({
      name: 'bulk_categorize_transactions',
      arguments: {
        dry_run: false,
        updates: [{ transaction_id: 'tx-uncat-1', csp_category: 'Guilt-Free' }],
      },
    });
    const applyJson = JSON.parse(
      (applyRes.content as Array<{ text: string }>)[0].text,
    );
    expect(applyJson.updated_count).toBe(1);
    expect(mutations.at(-1)).toEqual({
      op: 'updateTransaction',
      args: ['tx-uncat-1', { csp_category: 'csp-gf' }],
    });
    expect(mutatesFlags.at(-1)).toBe(true);

    // 3. update_transaction
    const updRes = await client.callTool({
      name: 'update_transaction',
      arguments: {
        transaction_id: 'tx-1',
        notes: 'Updated headphones note',
        csp_category: 'Housing',
      },
    });
    expect(updRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updateTransaction',
      args: [
        'tx-1',
        { csp_category: 'csp-rent', notes: 'Updated headphones note' },
      ],
    });

    // 4. add_transaction
    const addRes = await client.callTool({
      name: 'add_transaction',
      arguments: {
        account: 'Checking',
        date: '2026-03-22',
        amount: -12.5,
        payee_name: 'New Bakery',
        category: 'Shopping',
        csp_category: 'Guilt-Free',
      },
    });
    expect(addRes.isError).not.toBe(true);
    expect(mutations.some(m => m.op === 'addTransactions')).toBe(true);

    // 5. set_csp_target
    const targetRes = await client.callTool({
      name: 'set_csp_target',
      arguments: {
        csp_category: 'Housing',
        month: '2026-04',
        amount: 2100,
      },
    });
    expect(targetRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'setCspTarget',
      args: ['csp-rent', '2026-04', 210000],
    });

    // 6. set_category_note
    const noteRes = await client.callTool({
      name: 'set_category_note',
      arguments: {
        category: 'Housing',
        month: '2026-04',
        note: 'Rent increased by $100',
      },
    });
    expect(noteRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updateNote',
      args: ['csp-rent-2026-04', 'Rent increased by $100'],
    });

    // 7. create_rule
    const ruleRes = await client.callTool({
      name: 'create_rule',
      arguments: {
        conditions: [
          { field: 'imported_payee', op: 'contains', value: 'COFFEE' },
        ],
        actions: [{ op: 'set', field: 'csp_category', value: 'Guilt-Free' }],
      },
    });
    expect(ruleRes.isError).not.toBe(true);
    expect(mutations.at(-1)?.op).toBe('createRule');

    // 8. run_bank_sync
    const syncRes = await client.callTool({
      name: 'run_bank_sync',
      arguments: { account: 'Checking' },
    });
    expect(syncRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'runBankSync',
      args: [{ accountId: 'acc-checking' }],
    });

    await client.close();
    await server.close();
  });

  it('executes extra read tools and full management write tools', async () => {
    const { client, server, mutations } = await createConnectedClient(true);

    // list_payees + list_tags
    const payeesRes = await client.callTool({
      name: 'list_payees',
      arguments: { query: 'ama' },
    });
    const payeesJson = JSON.parse(
      (payeesRes.content as Array<{ text: string }>)[0].text,
    );
    expect(payeesJson.payees).toEqual([
      { id: 'payee-amazon', name: 'Amazon', transfer_acct: null },
    ]);

    const tagsRes = await client.callTool({ name: 'list_tags', arguments: {} });
    const tagsJson = JSON.parse(
      (tagsRes.content as Array<{ text: string }>)[0].text,
    );
    expect(tagsJson.count).toBe(1);
    expect(tagsJson.tags[0].tag).toBe('vacation');

    // create_account + update_account (rename + csp_account_type)
    const createAccRes = await client.callTool({
      name: 'create_account',
      arguments: {
        name: 'High Yield Savings',
        initial_balance: 15000,
        csp_account_type: 'savings',
      },
    });
    expect(createAccRes.isError).not.toBe(true);
    expect(mutations.some(m => m.op === 'createAccount')).toBe(true);
    expect(mutations.at(-1)?.op).toBe('setPreference');

    const renameAccRes = await client.callTool({
      name: 'update_account',
      arguments: {
        account: 'Checking',
        new_name: 'Joint Checking',
        account_group: 'Bank Accounts',
        csp_account_type: 'assets',
      },
    });
    expect(renameAccRes.isError).not.toBe(true);
    expect(mutations).toContainEqual({
      op: 'updateAccount',
      args: [
        'acc-checking',
        { name: 'Joint Checking', account_group_id: 'ag-1' },
      ],
    });
    expect(mutations.at(-1)?.op).toBe('setPreference');

    // close_or_reopen_account + delete_account
    const closeRes = await client.callTool({
      name: 'close_or_reopen_account',
      arguments: { account: 'Checking', action: 'close' },
    });
    expect(closeRes.isError).not.toBe(true);
    expect(mutations.at(-1)?.op).toBe('closeAccount');

    const reopenRes = await client.callTool({
      name: 'close_or_reopen_account',
      arguments: { account: 'Checking', action: 'reopen' },
    });
    expect(reopenRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'reopenAccount',
      args: ['acc-checking'],
    });

    const delAccRes = await client.callTool({
      name: 'delete_account',
      arguments: { account: 'Checking' },
    });
    expect(delAccRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'deleteAccount',
      args: ['acc-checking'],
    });

    // delete_transaction + merge_transactions
    const delTxRes = await client.callTool({
      name: 'delete_transaction',
      arguments: { transaction_id: 'tx-1' },
    });
    expect(delTxRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'deleteTransaction',
      args: ['tx-1'],
    });

    const mergeTxRes = await client.callTool({
      name: 'merge_transactions',
      arguments: { transaction_ids: ['tx-1', 'tx-2'] },
    });
    expect(mergeTxRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'mergeTransactions',
      args: [['tx-1', 'tx-2']],
    });

    // save_payee + merge_payees + delete_payee
    const renamePayeeRes = await client.callTool({
      name: 'save_payee',
      arguments: { payee: 'Amazon', name: 'Amazon.com' },
    });
    expect(renamePayeeRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updatePayee',
      args: ['payee-amazon', { name: 'Amazon.com' }],
    });

    const mergePayeesRes = await client.callTool({
      name: 'merge_payees',
      arguments: { target_payee: 'Amazon', merge_payees: ['Local Coffee'] },
    });
    expect(mergePayeesRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'mergePayees',
      args: ['payee-amazon', ['payee-coffee']],
    });

    const delPayeeRes = await client.callTool({
      name: 'delete_payee',
      arguments: { payee: 'Local Coffee' },
    });
    expect(delPayeeRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'deletePayee',
      args: ['payee-coffee'],
    });

    // set_budget_amount
    const budgetAmtRes = await client.callTool({
      name: 'set_budget_amount',
      arguments: {
        category: 'Shopping',
        month: '2026-04',
        amount: 450,
        carryover: true,
      },
    });
    expect(budgetAmtRes.isError).not.toBe(true);
    expect(mutations).toContainEqual({
      op: 'setBudgetAmount',
      args: ['2026-04', 'cat-shopping', 45000],
    });
    expect(mutations.at(-1)).toEqual({
      op: 'setBudgetCarryover',
      args: ['2026-04', 'cat-shopping', true],
    });

    // save_category + save_csp_category + delete_category
    const saveCatRes = await client.callTool({
      name: 'save_category',
      arguments: {
        entity: 'category',
        target: 'Shopping',
        name: 'General Shopping',
      },
    });
    expect(saveCatRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updateCategory',
      args: ['cat-shopping', { name: 'General Shopping' }],
    });

    const saveCspCatRes = await client.callTool({
      name: 'save_csp_category',
      arguments: {
        entity: 'category',
        target: 'Insurance',
        name: 'Auto & Home Insurance',
        amortized_over_months: 12,
      },
    });
    expect(saveCspCatRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updateCspCategory',
      args: [
        {
          id: 'csp-ins',
          name: 'Auto & Home Insurance',
          group: 'cspg-fixed',
          moving_average_months: 12,
        },
      ],
    });

    const delCspCatRes = await client.callTool({
      name: 'delete_category',
      arguments: { taxonomy: 'csp', entity: 'category', target: 'Insurance' },
    });
    expect(delCspCatRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'deleteCspCategory',
      args: ['csp-ins'],
    });

    // update_or_delete_rule
    const delRuleRes = await client.callTool({
      name: 'update_or_delete_rule',
      arguments: { action: 'delete', rule_id: 'rule-1' },
    });
    expect(delRuleRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({ op: 'deleteRule', args: ['rule-1'] });

    // manage_schedule
    const createSchedRes = await client.callTool({
      name: 'manage_schedule',
      arguments: {
        action: 'create',
        name: 'Internet Bill',
        account: 'Checking',
        payee: 'ISP',
        amount: -80,
        date: { frequency: 'monthly', start: '2026-04-15' },
        posts_transaction: true,
      },
    });
    expect(createSchedRes.isError).not.toBe(true);
    expect(mutations.at(-1)?.op).toBe('createSchedule');

    // manage_tag
    const updateTagRes = await client.callTool({
      name: 'manage_tag',
      arguments: { action: 'update', tag: 'vacation', color: '#3ab58d' },
    });
    expect(updateTagRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'updateTag',
      args: ['tag-1', { color: '#3ab58d' }],
    });

    await client.close();
    await server.close();
  });

  it('discovers, links (existing & new), guards duplicates, and unlinks SimpleFIN accounts', async () => {
    const { client, server, mutations } = await createConnectedClient(true);

    // 1. list_simplefin_accounts shows linked vs unlinked accounts
    const allRes = await client.callTool({
      name: 'list_simplefin_accounts',
      arguments: {},
    });
    expect(allRes.isError).not.toBe(true);
    const allJson = JSON.parse(
      (allRes.content as Array<{ text: string }>)[0].text,
    );
    expect(allJson.total_simplefin_accounts).toBe(3);
    expect(allJson.unlinked_count).toBe(2);
    expect(allJson.accounts[0]).toMatchObject({
      simplefin_account_id: 'sf-checking-1',
      already_linked: true,
      linked_account_id: 'acc-checking',
      linked_account_name: 'Checking',
    });

    const unlinkedRes = await client.callTool({
      name: 'list_simplefin_accounts',
      arguments: { include_already_linked: false },
    });
    const unlinkedJson = JSON.parse(
      (unlinkedRes.content as Array<{ text: string }>)[0].text,
    );
    expect(unlinkedJson.returned).toBe(2);
    expect(
      unlinkedJson.accounts.map(
        (a: { simplefin_account_id: string }) => a.simplefin_account_id,
      ),
    ).toEqual(['sf-target-2472', 'sf-vanguard-1']);

    // 2. link_simplefin_account attaches to an existing account via target_account
    const linkExistingRes = await client.callTool({
      name: 'link_simplefin_account',
      arguments: {
        simplefin_account_id: 'sf-vanguard-1',
        target_account: 'Vanguard',
      },
    });
    expect(linkExistingRes.isError).not.toBe(true);
    const linkExistingJson = JSON.parse(
      (linkExistingRes.content as Array<{ text: string }>)[0].text,
    );
    expect(linkExistingJson).toMatchObject({
      linked: true,
      created_new_account: false,
      account: {
        id: 'acc-vanguard',
        name: 'Vanguard',
        sync_source: 'simpleFin',
        simplefin_account_id: 'sf-vanguard-1',
      },
    });
    expect(mutations.at(-1)).toEqual({
      op: 'linkSimpleFinAccount',
      args: [
        {
          externalAccount: {
            account_id: 'sf-vanguard-1',
            name: 'Vanguard Brokerage',
            institution: 'Vanguard',
            orgDomain: 'vanguard.com',
            orgId: 'org-vanguard',
            balance: 25000,
          },
          upgradingId: 'acc-vanguard',
          offBudget: false,
        },
      ],
    });

    // 3. link_simplefin_account creates a brand-new linked account with custom name & CSP type
    const linkNewRes = await client.callTool({
      name: 'link_simplefin_account',
      arguments: {
        simplefin_account_id: 'sf-target-2472',
        name: 'Target Circle Card (2472) - Joint',
        offbudget: false,
        csp_account_type: 'debt',
        starting_date: '2026-03-01',
        starting_balance: -155.95,
      },
    });
    expect(linkNewRes.isError).not.toBe(true);
    const linkNewJson = JSON.parse(
      (linkNewRes.content as Array<{ text: string }>)[0].text,
    );
    expect(linkNewJson).toMatchObject({
      linked: true,
      created_new_account: true,
      account: {
        id: 'acc-sf-linked-1',
        name: 'Target Circle Card (2472) - Joint',
        csp_type: 'debt',
        sync_source: 'simpleFin',
        simplefin_account_id: 'sf-target-2472',
        institution: 'TD Bank / Target',
      },
    });
    expect(mutations).toContainEqual({
      op: 'updateAccount',
      args: ['acc-sf-linked-1', { name: 'Target Circle Card (2472) - Joint' }],
    });

    // 4. Rejects linking an already-linked SimpleFIN account
    const dupRes = await client.callTool({
      name: 'link_simplefin_account',
      arguments: { simplefin_account_id: 'sf-checking-1' },
    });
    expect(dupRes.isError).toBe(true);
    expect((dupRes.content as Array<{ text: string }>)[0].text).toContain(
      'already linked',
    );

    // 5. unlink_account disconnects the account cleanly
    const unlinkRes = await client.callTool({
      name: 'unlink_account',
      arguments: { account: 'Vanguard' },
    });
    expect(unlinkRes.isError).not.toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'unlinkAccount',
      args: ['acc-vanguard'],
    });

    await client.close();
    await server.close();
  });

  it('runs sync health, liquidity, balance reconciliation, headless Monte Carlo simulation, retirement config writes, and household profile updates', async () => {
    const { client, server, mutations, mutatesFlags } =
      await createConnectedClient(true);

    // 1. get_sync_health detects stale linked account, balance drift, and unlinked account
    const syncHealthRes = await client.callTool({
      name: 'get_sync_health',
      arguments: { stale_days: 3 },
    });
    expect(syncHealthRes.isError).not.toBe(true);
    const syncHealth = JSON.parse(
      (syncHealthRes.content as Array<{ text: string }>)[0].text,
    );
    expect(syncHealth.summary).toMatchObject({
      total_accounts: 2,
      linked_count: 1,
      unlinked_count: 1,
      stale_count: 1,
      drift_count: 1,
    });
    const checkingHealth = syncHealth.accounts.find(
      (a: { id: string }) => a.id === 'acc-checking',
    );
    expect(checkingHealth.status).toBe('stale');
    expect(checkingHealth.balance_drift).toBe(50);

    // 2. get_liquidity_summary separates gross cash, earmarked sinking funds, and runway
    const liqRes = await client.callTool({
      name: 'get_liquidity_summary',
      arguments: { trailing_months: 3 },
    });
    expect(liqRes.isError).not.toBe(true);
    const liq = JSON.parse((liqRes.content as Array<{ text: string }>)[0].text);
    expect(liq.liquidity.gross_liquid_cash).toBe(4500);
    expect(liq.liquidity.earmarked_sinking_funds_total).toBe(1000);
    expect(liq.liquidity.unencumbered_emergency_cash).toBe(3500);

    // 3. reconcile_account_balance dry_run does not mutate; apply posts exact delta
    const recDryRes = await client.callTool({
      name: 'reconcile_account_balance',
      arguments: {
        account: 'Vanguard',
        target_balance: 27500,
        date: '2026-03-25',
        dry_run: true,
      },
    });
    expect(recDryRes.isError).not.toBe(true);
    const recDry = JSON.parse(
      (recDryRes.content as Array<{ text: string }>)[0].text,
    );
    expect(recDry).toMatchObject({
      adjusted: false,
      dry_run: true,
      current_balance: 25000,
      target_balance: 27500,
      delta: 2500,
    });
    expect(mutatesFlags.at(-1)).toBe(false);
    expect(mutations).toHaveLength(0);

    const recApplyRes = await client.callTool({
      name: 'reconcile_account_balance',
      arguments: {
        account: 'Vanguard',
        target_balance: 27500,
        date: '2026-03-25',
        dry_run: false,
      },
    });
    expect(recApplyRes.isError).not.toBe(true);
    expect(mutatesFlags.at(-1)).toBe(true);
    expect(mutations.at(-1)).toEqual({
      op: 'addTransactions',
      args: [
        'acc-vanguard',
        [
          expect.objectContaining({
            date: '2026-03-25',
            amount: 250000,
            payee_name: 'Reconciliation Balance Adjustment',
            cleared: true,
          }),
        ],
      ],
    });

    // 4. run_retirement_simulation executes real Monte Carlo engine headlessly with live balances & what-if overrides
    const simRes = await client.callTool({
      name: 'run_retirement_simulation',
      arguments: {
        use_live_balances: true,
        simulation_count: 250,
        seed: 42,
        overrides: {
          retirement_age: 52,
          global_allocation: { stocks: 1, bonds: 0, cash: 0 },
          extra_lump_sums: [
            { name: 'CA House Down Payment', age: 38, amount: 250000 },
          ],
        },
      },
    });
    expect(simRes.isError).not.toBe(true);
    const sim = JSON.parse((simRes.content as Array<{ text: string }>)[0].text);
    expect(sim.used_saved_config).toBe(true);
    expect(sim.assumptions.starting_portfolio_total).toBe(25000);
    expect(sim.live_balance_adjustments).toEqual([
      expect.objectContaining({
        pot_id: 'pot-vanguard',
        previous_balance: 20000,
        live_balance: 25000,
        delta: 5000,
      }),
    ]);
    expect(sim.outcomes.success_rate_pct).toBeGreaterThanOrEqual(0);
    expect(sim.outcomes.success_rate_pct).toBeLessThanOrEqual(100);
    expect(sim.outcomes.terminal_percentiles.p50).toBeTypeOf('number');
    expect(sim.milestones.length).toBeGreaterThan(2);

    // 5. update_retirement_config dry_run preview + actual save with sync_pot_balances & pot/contribution upserts
    const prevMutationCount = mutations.length;
    const mcDryRes = await client.callTool({
      name: 'update_retirement_config',
      arguments: {
        dry_run: true,
        sync_pot_balances: true,
        upsert_pots: [
          {
            id: 'pot-vanguard',
            withdrawal_tax_rate: 0,
            taxable_fraction: 0,
            allocation_stocks: 1,
            allocation_bonds: 0,
            allocation_cash: 0,
          },
        ],
      },
    });
    expect(mcDryRes.isError).not.toBe(true);
    const mcDry = JSON.parse(
      (mcDryRes.content as Array<{ text: string }>)[0].text,
    );
    expect(mcDry.saved).toBe(false);
    expect(mcDry.dry_run).toBe(true);
    expect(mcDry.pot_balance_sync_diffs).toHaveLength(1);
    expect(mutations).toHaveLength(prevMutationCount);

    const mcSaveRes = await client.callTool({
      name: 'update_retirement_config',
      arguments: {
        dry_run: false,
        sync_pot_balances: true,
        upsert_pots: [
          {
            id: 'pot-vanguard',
            withdrawal_tax_rate: 0,
            taxable_fraction: 0,
          },
        ],
        upsert_contributions: [
          {
            id: 'contrib-1',
            monthly_amount: 4000,
          },
        ],
      },
    });
    expect(mcSaveRes.isError).not.toBe(true);
    const mcSave = JSON.parse(
      (mcSaveRes.content as Array<{ text: string }>)[0].text,
    );
    expect(mcSave.saved).toBe(true);
    expect(mcSave.config.pots[0]).toMatchObject({
      starting_balance: 25000,
      withdrawal_tax_rate: 0,
      taxable_fraction: 0,
    });
    expect(mcSave.config.contributions[0].annual_amount).toBe(48000);

    // 6. update_household_profile updates prefs AND syncs birth years into Monte Carlo config
    const hhRes = await client.callTool({
      name: 'update_household_profile',
      arguments: {
        user_birth_date: '1999-04-10',
        spouse_name: 'Nicole',
        spouse_birth_date: '2001-08-22',
      },
    });
    expect(hhRes.isError).not.toBe(true);
    const hh = JSON.parse((hhRes.content as Array<{ text: string }>)[0].text);
    expect(hh.saved).toBe(true);
    expect(hh.synced_to_monte_carlo).toBe(true);
    expect(hh.updated_preferences).toMatchObject({
      'csp-user-birth-date': '1999-04-10',
      'csp-user-birth-year': '1999',
      'csp-spouse-name': 'Nicole',
      'csp-spouse-birth-date': '2001-08-22',
      'csp-spouse-birth-year': '2001',
    });

    // Verify get_retirement_context reflects the unified household profile
    const ctxAfterRes = await client.callTool({
      name: 'get_retirement_context',
      arguments: {},
    });
    const ctxAfter = JSON.parse(
      (ctxAfterRes.content as Array<{ text: string }>)[0].text,
    );
    expect(ctxAfter.household).toMatchObject({
      user_birth_date: '1999-04-10',
      user_birth_year: 1999,
      spouse_name: 'Nicole',
      spouse_birth_date: '2001-08-22',
      spouse_birth_year: 2001,
    });

    await client.close();
    await server.close();
  });

  it('handles timeAxis=year milestones/overrides, off-budget earmarked savings buckets, and local TZ reconciliation dates', async () => {
    // 1. timeAxis === 'year' (currentAge: 2026, userBirthYear: 1999 -> age 27, calendar_year 2026, NOT 4025)
    const { client, server } = await createConnectedClient(true);

    const cfgRes = await client.callTool({
      name: 'update_retirement_config',
      arguments: {
        time_axis: 'year',
        current_age: 2026,
        target_age: 2089,
        user_birth_year: 1999,
        spouse_birth_year: 2001,
        retirement_year: 2051,
        upsert_contributions: [
          { id: 'contrib-1', from_age: 2026, to_age: 2051 },
        ],
        upsert_spending_phases: [{ id: 'phase-ret', from_age: 2051 }],
      },
    });
    expect(cfgRes.isError).not.toBe(true);

    const yearSimRes = await client.callTool({
      name: 'run_retirement_simulation',
      arguments: {
        use_live_balances: true,
        simulation_count: 200,
        seed: 7,
        overrides: {
          retirement_age: 48, // 1999 + 48 = 2047
          extra_lump_sums: [{ name: 'CA House', age: 2029, amount: 200000 }],
        },
      },
    });
    expect(yearSimRes.isError).not.toBe(true);
    const yearSim = JSON.parse(
      (yearSimRes.content as Array<{ text: string }>)[0].text,
    );
    expect(yearSim.assumptions).toMatchObject({
      time_axis: 'year',
      start_year: 2026,
      end_year: 2089,
      current_age: 27,
      target_age: 90,
      retirement_year: 2047,
    });
    expect(yearSim.milestones[0]).toMatchObject({
      year_index: 0,
      age: 27,
      calendar_year: 2026,
    });
    expect(
      yearSim.milestones.some(
        (m: { calendar_year: number; age: number }) =>
          m.calendar_year === 2047 && m.age === 48,
      ),
    ).toBe(true);

    // 2. reconcile_account_balance defaults to local Pacific date (America/Los_Angeles / TZ)
    const recDefaultDateRes = await client.callTool({
      name: 'reconcile_account_balance',
      arguments: {
        account: 'Vanguard',
        target_balance: 26000,
        dry_run: true,
      },
    });
    expect(recDefaultDateRes.isError).not.toBe(true);
    const recDefaultDate = JSON.parse(
      (recDefaultDateRes.content as Array<{ text: string }>)[0].text,
    );
    const expectedLocalDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: process.env.TZ || 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    expect(recDefaultDate.planned_transaction.date).toBe(expectedLocalDate);

    await client.close();
    await server.close();

    // 3. get_liquidity_summary earmarks off-budget non-emergency savings buckets and excludes Transfer/Credit Card categories
    const customApi = {
      q: createFakeQueryBuilder,
      getAccounts: async () => [
        { id: 'a-chk', name: 'Checking', offbudget: false, closed: false },
        {
          id: 'a-ef',
          name: 'Wealthfront - Emergency Fund',
          offbudget: true,
          closed: false,
        },
        {
          id: 'a-tuition',
          name: 'Wealthfront - Tuition',
          offbudget: true,
          closed: false,
        },
        {
          id: 'a-tech',
          name: 'Wealthfront - Tech',
          offbudget: true,
          closed: false,
        },
        { id: 'a-cc', name: 'Chase Sapphire', offbudget: false, closed: false },
      ],
      getAccountBalance: async (id: string) =>
        ({
          'a-chk': 500000, // $5,000
          'a-ef': 2000000, // $20,000 (unencumbered emergency fund)
          'a-tuition': 1000000, // $10,000 (off-budget earmarked)
          'a-tech': 15800, // $158 (off-budget earmarked)
          'a-cc': -200000, // -$2,000 credit card debt
        })[id] ?? 0,
      getPreferences: async () => ({
        'csp-account-types': JSON.stringify({
          'a-chk': 'savings',
          'a-ef': 'savings',
          'a-tuition': 'savings',
          'a-tech': 'savings',
          'a-cc': 'debt',
        }),
      }),
      getBudgetMonth: async () => ({
        categoryGroups: [
          {
            id: 'g-1',
            name: 'System',
            is_income: false,
            categories: [
              { id: 'c-tr', name: 'Transfer', balance: 515700 },
              { id: 'c-cc', name: 'Credit Card Payment', balance: 120000 },
              { id: 'c-tax', name: 'Taxes', balance: 100000 },
            ],
          },
        ],
      }),
      getCspCategoryGroups: async () => [],
      aqlQuery: async () => ({ data: [] }),
    } as unknown as BudgetApi;

    const customRunner: BudgetRunner = {
      async withBudget(auth, fn) {
        return await fn(customApi, {
          syncId: auth.syncId,
          lastSyncedAt: Date.now(),
        });
      },
      shutdown: () => Promise.resolve(),
    };
    const liqServer = createActualMcpServer(customRunner, {
      defaultAuth: {
        serverURL: 'http://127.0.0.1:5006',
        sessionToken: 'tok',
        syncId: 'sync-1',
      },
      enableWrite: false,
    });
    const liqClient = new Client({ name: 'liq-test', version: '1.0.0' });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await Promise.all([liqServer.connect(sT), liqClient.connect(cT)]);

    const liqRes = await liqClient.callTool({
      name: 'get_liquidity_summary',
      arguments: {},
    });
    expect(liqRes.isError).not.toBe(true);
    const liq = JSON.parse((liqRes.content as Array<{ text: string }>)[0].text);
    // Gross cash = 5000 + 20000 + 10000 + 158 = 35158
    // Short-term debt = 2000 -> Net cash = 33158
    // Earmarked accounts = 10000 + 158 = 10158 (Emergency Fund NOT earmarked!)
    // Earmarked categories = 1000 (Taxes only; Transfer & Credit Card Payment excluded!)
    // Unencumbered = 33158 - 11158 = 22000
    expect(liq.liquidity).toMatchObject({
      gross_liquid_cash: 35158,
      short_term_on_budget_debt: 2000,
      net_cash_after_short_term_debt: 33158,
      earmarked_accounts_total: 10158,
      earmarked_categories_total: 1000,
      earmarked_sinking_funds_total: 11158,
      unencumbered_emergency_cash: 22000,
    });
    expect(liq.earmarked_accounts.map((a: { id: string }) => a.id)).toEqual([
      'a-tuition',
      'a-tech',
    ]);
    expect(liq.earmarked_categories.map((c: { id: string }) => c.id)).toEqual([
      'c-tax',
    ]);

    await liqClient.close();
    await liqServer.close();
  });

  it('handles stateless Streamable HTTP POST and returns 405 on GET', async () => {
    const { runner } = createFakeRunner();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        const body = raw ? JSON.parse(raw) : undefined;
        const reqWithBody = Object.assign(req, { body });
        void handleMcpHttpRequest(reqWithBody, res, runner, {
          defaultAuth: {
            serverURL: 'http://127.0.0.1:5006',
            sessionToken: 'tok',
            syncId: 'sync-1',
          },
          publicBaseUrl: 'https://budget.example.com',
        });
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const getResp = await fetch(`http://127.0.0.1:${port}/`);
      expect(getResp.status).toBe(405);

      const postResp = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'http-test', version: '1.0.0' },
          },
        }),
      });
      expect(postResp.status).toBe(200);
      const json = (await postResp.json()) as {
        result?: {
          serverInfo?: {
            name?: string;
            title?: string;
            icons?: Array<{
              src?: string;
              mimeType?: string;
              sizes?: string[];
              theme?: string;
            }>;
          };
        };
      };
      expect(json.result?.serverInfo?.name).toBe('NO Finances');
      expect(json.result?.serverInfo?.title).toBe('NO Finances');
      const icons = json.result?.serverInfo?.icons ?? [];
      expect(icons.length).toBeGreaterThanOrEqual(4);
      expect(icons[0]?.mimeType).toBe('image/png');
      expect(icons[0]?.src).toBe('https://budget.example.com/mcp/icon.png');
      expect(icons.every(i => i.src?.startsWith('https://'))).toBe(true);
      expect(icons.some(i => i.theme === 'light')).toBe(true);
      expect(icons.some(i => i.theme === 'dark')).toBe(true);
      expect(icons.some(i => i.mimeType === 'image/svg+xml')).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
