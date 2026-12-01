import http from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import type { BudgetApi, BudgetRunner } from './budget-engine';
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

function createFakeRunner(): BudgetRunner {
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
  ];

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
      categoryGroups: [],
    }),
    getAccounts: async () => [
      { id: 'acc-checking', name: 'Checking', offbudget: false, closed: false },
      { id: 'acc-vanguard', name: 'Vanguard', offbudget: true, closed: false },
    ],
    getAccountBalance: async (id: string) =>
      id === 'acc-checking' ? 450000 : 2500000,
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
        id: 'cspg-gf',
        name: 'Guilt-Free Spending',
        sort_order: 3,
        categories: [{ id: 'csp-gf', name: 'Guilt-Free', group: 'cspg-gf' }],
      },
    ],
    getCspTargets: async () => ({
      'csp-income': 500000,
      'csp-rent': 200000,
      'csp-ins': 10000,
    }),
    getPayees: async () => [
      { id: 'payee-amazon', name: 'Amazon' },
      { id: 'payee-employer', name: 'Employer' },
      { id: 'payee-landlord', name: 'Landlord' },
      { id: 'payee-insurer', name: 'Insurer' },
    ],
    getPreferences: async () => ({
      defaultCurrencyCode: 'USD',
      numberFormat: 'comma-dot',
      'csp-account-types': JSON.stringify({
        'acc-checking': 'savings',
        'acc-vanguard': 'investments',
      }),
    }),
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
    aqlQuery: async (query: { serialize: () => Record<string, unknown> }) => {
      const state = query.serialize();
      const filter = (state.filter ?? {}) as Record<string, unknown>;
      const dateFilter = filter.date as
        | { $gte?: string; $lte?: string }
        | undefined;
      let rows = [...transactions];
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

  return {
    async withBudget(auth, fn) {
      return await fn(fakeApi, {
        syncId: auth.syncId,
        lastSyncedAt: Date.now(),
      });
    },
    shutdown() {
      return Promise.resolve();
    },
  };
}

describe('MCP tools', () => {
  async function createConnectedClient() {
    const runner = createFakeRunner();
    const server = createActualMcpServer(runner, {
      defaultAuth: {
        serverURL: 'http://127.0.0.1:5006',
        sessionToken: 'tok',
        syncId: 'sync-1',
      },
      availableBudgets: [{ syncId: 'sync-1', name: 'Personal Budget' }],
      enableWrite: false,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return { client, server };
  }

  it('registers all 11 read-only tools with readOnlyHint annotations', async () => {
    const { client, server } = await createConnectedClient();
    const { tools } = await client.listTools();

    expect(tools.map(t => t.name).sort()).toEqual([
      'get_budget_info',
      'get_budget_month',
      'get_csp_month',
      'get_net_worth',
      'get_spending_summary',
      'list_accounts',
      'list_categories',
      'list_rules',
      'list_schedules',
      'run_aql_query',
      'search_transactions',
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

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

  it('computes CSP month summary including forward amortization and auto guilt-free target', async () => {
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
    expect(gf.planned).toBe(2900); // $5,000 - $2,000 - $100
    expect(parsed.netCashFlow.actualNet).toBe(2900);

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

  it('handles stateless Streamable HTTP POST and returns 405 on GET', async () => {
    const runner = createFakeRunner();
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
        result?: { serverInfo?: { name?: string } };
      };
      expect(json.result?.serverInfo?.name).toBe('actual-budget');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
