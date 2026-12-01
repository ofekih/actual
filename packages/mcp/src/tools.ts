import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type {
  BudgetApi,
  BudgetAuthConfig,
  BudgetExecutionMeta,
  BudgetRunner,
} from './budget-engine';
import {
  amountToCents,
  centsToAmount,
  computeCspMonthSummary,
  computeCspNetWorth,
  currentMonth,
  getMonthEnd,
  getMonthStart,
  isHiddenCspName,
  isValidDate,
  isValidMonth,
  monthRange,
  roundPct,
  subMonths,
} from './csp-math';
import type { CspAccountTypeMap, CspCategoryGroupInput } from './csp-math';

declare const __MCP_VERSION__: string | undefined;

export type AvailableBudget = {
  syncId: string;
  name: string;
  encrypted?: boolean;
};

export type McpServerContext = {
  defaultAuth: BudgetAuthConfig;
  availableBudgets?: AvailableBudget[];
  /**
   * Reserved for Phase 2 write tools. Currently strictly read-only.
   */
  enableWrite?: boolean;
};

type AqlResult<T> = {
  data?: T[];
};

type TxRow = {
  id: string;
  date: string;
  amount: number;
  account: string;
  payee?: string | null;
  imported_payee?: string | null;
  category?: string | null;
  csp_category?: string | null;
  notes?: string | null;
  cleared?: boolean;
  reconciled?: boolean;
  transfer_id?: string | null;
  is_child?: boolean;
  is_parent?: boolean;
};

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ALLOWED_AQL_TABLES = [
  'transactions',
  'accounts',
  'categories',
  'category_groups',
  'csp_categories',
  'csp_category_groups',
  'csp_targets',
  'payees',
  'schedules',
  'rules',
  'tags',
] as const;

function parseCspAccountTypes(
  prefs: Record<string, unknown>,
): CspAccountTypeMap {
  const raw = prefs['csp-account-types'];
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as CspAccountTypeMap)
      : {};
  } catch {
    return {};
  }
}

function resolveAuthForBudget(
  context: McpServerContext,
  requestedBudget?: string,
): BudgetAuthConfig {
  if (!requestedBudget) {
    return context.defaultAuth;
  }

  const trimmed = requestedBudget.trim();
  if (!trimmed || trimmed === context.defaultAuth.syncId) {
    return context.defaultAuth;
  }

  const available = context.availableBudgets ?? [];
  const lower = trimmed.toLowerCase();
  const match = available.find(
    b => b.syncId === trimmed || b.name.toLowerCase() === lower,
  );
  if (!match) {
    const names = available.map(b => `${b.name} (${b.syncId})`).join(', ');
    throw new Error(
      `Unknown or unauthorized budget "${requestedBudget}". Available budgets: ${names || context.defaultAuth.syncId}`,
    );
  }

  return {
    ...context.defaultAuth,
    syncId: match.syncId,
  };
}

function toJsonContent(
  payload: Record<string, unknown>,
  meta?: BudgetExecutionMeta,
) {
  const output = meta?.syncWarning
    ? { ...payload, sync_warning: meta.syncWarning }
    : payload;
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(output, null, 2),
      },
    ],
  };
}

function toErrorContent(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

async function loadLookupMaps(actualApi: BudgetApi) {
  const [accounts, categories, categoryGroups, cspGroups, payees, prefs] =
    await Promise.all([
      actualApi.getAccounts(),
      actualApi.getCategories(),
      actualApi.getCategoryGroups(),
      actualApi.getCspCategoryGroups(),
      actualApi.getPayees(),
      actualApi.getPreferences(),
    ]);

  const accountById = new Map(accounts.map(a => [a.id, a]));
  const categoryById = new Map(categories.map(c => [c.id, c]));
  const categoryGroupById = new Map(categoryGroups.map(g => [g.id, g]));
  const payeeById = new Map(payees.map(p => [p.id, p]));

  const cspGroupById = new Map(cspGroups.map(g => [g.id, g]));
  const cspCategoryById = new Map<
    string,
    {
      id: string;
      name: string;
      group: string;
      moving_average_months?: number | null;
    }
  >();
  for (const group of cspGroups) {
    for (const cat of group.categories ?? []) {
      cspCategoryById.set(cat.id, cat);
    }
  }

  const cspAccountTypes = parseCspAccountTypes(
    prefs as unknown as Record<string, unknown>,
  );

  return {
    accounts,
    categories,
    categoryGroups,
    cspGroups,
    payees,
    prefs,
    accountById,
    categoryById,
    categoryGroupById,
    cspGroupById,
    cspCategoryById,
    payeeById,
    cspAccountTypes,
  };
}

export function createActualMcpServer(
  runner: BudgetRunner,
  context: McpServerContext,
): McpServer {
  const version =
    typeof __MCP_VERSION__ === 'string' ? __MCP_VERSION__ : '26.11.0';

  const server = new McpServer({
    name: 'actual-budget',
    version,
  });

  const budgetIdSchema = z
    .string()
    .optional()
    .describe(
      'Optional budget sync ID or budget name (only needed if you have multiple budgets).',
    );

  // 1. get_budget_info
  server.registerTool(
    'get_budget_info',
    {
      title: 'Get Budget Info',
      description:
        'Returns active budget metadata, available budgets, budget month range, currency/number format preferences, and last sync time.',
      inputSchema: {
        budget_id: budgetIdSchema,
        refresh: z
          .boolean()
          .optional()
          .describe('Force an immediate sync from the Actual server.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ budget_id, refresh }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const [months, prefs] = await Promise.all([
              actualApi.getBudgetMonths(),
              actualApi.getPreferences(),
            ]);
            const prefsRecord = prefs as unknown as Record<string, unknown>;
            return toJsonContent(
              {
                active_sync_id: meta.syncId,
                available_budgets: context.availableBudgets ?? [
                  { syncId: context.defaultAuth.syncId, name: 'Default' },
                ],
                months_range:
                  months.length > 0
                    ? {
                        start: months[0],
                        end: months[months.length - 1],
                        count: months.length,
                      }
                    : null,
                currency: prefsRecord.defaultCurrencyCode ?? 'USD',
                number_format: prefsRecord.numberFormat ?? 'comma-dot',
                date_format: prefsRecord.dateFormat ?? 'MM/dd/yyyy',
                last_synced_at: meta.lastSyncedAt
                  ? new Date(meta.lastSyncedAt).toISOString()
                  : null,
                read_only: !context.enableWrite,
              },
              meta,
            );
          },
          { forceRefresh: refresh },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 2. list_accounts
  server.registerTool(
    'list_accounts',
    {
      title: 'List Accounts',
      description:
        'Lists all budget accounts with current balances (in major currency units, e.g. dollars), on/off-budget status, closed status, and CSP account type (savings, investments, assets, auto, debt).',
      inputSchema: {
        include_closed: z
          .boolean()
          .optional()
          .describe('Include closed accounts (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ include_closed = false, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [accounts, prefs] = await Promise.all([
            actualApi.getAccounts(),
            actualApi.getPreferences(),
          ]);
          const cspTypes = parseCspAccountTypes(
            prefs as unknown as Record<string, unknown>,
          );

          const filtered = include_closed
            ? accounts
            : accounts.filter(a => !a.closed);

          const balances = await Promise.all(
            filtered.map(a => actualApi.getAccountBalance(a.id)),
          );

          let onBudgetTotalCents = 0;
          let offBudgetTotalCents = 0;

          const items = filtered.map((account, idx) => {
            const balCents = balances[idx] ?? 0;
            if (!account.closed) {
              if (account.offbudget) offBudgetTotalCents += balCents;
              else onBudgetTotalCents += balCents;
            }
            return {
              id: account.id,
              name: account.name,
              offbudget: Boolean(account.offbudget),
              closed: Boolean(account.closed),
              balance: centsToAmount(balCents),
              csp_type: cspTypes[account.id] ?? null,
            };
          });

          return toJsonContent(
            {
              count: items.length,
              summary: {
                on_budget_total: centsToAmount(onBudgetTotalCents),
                off_budget_total: centsToAmount(offBudgetTotalCents),
                overall_total: centsToAmount(
                  onBudgetTotalCents + offBudgetTotalCents,
                ),
              },
              accounts: items,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 3. search_transactions
  server.registerTool(
    'search_transactions',
    {
      title: 'Search Transactions',
      description:
        'Search and filter transactions across accounts. Great for checking whether a refund came through (set direction="inflow" and query="merchant"), finding specific purchases, or auditing uncategorized transactions. Amounts are in major currency units (negative = outflow/expense, positive = inflow/refund/income).',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'Case-insensitive text search across payee name, imported payee, and notes.',
          ),
        start_date: z
          .string()
          .optional()
          .describe('Inclusive start date in YYYY-MM-DD format.'),
        end_date: z
          .string()
          .optional()
          .describe('Inclusive end date in YYYY-MM-DD format.'),
        account: z
          .string()
          .optional()
          .describe('Filter by account ID or case-insensitive name substring.'),
        category: z
          .string()
          .optional()
          .describe(
            'Filter by standard category ID/name substring, or "uncategorized".',
          ),
        csp_category: z
          .string()
          .optional()
          .describe(
            'Filter by CSP category ID/name substring, or "uncategorized".',
          ),
        payee: z
          .string()
          .optional()
          .describe('Filter by payee ID or case-insensitive name substring.'),
        direction: z
          .enum(['all', 'inflow', 'outflow'])
          .optional()
          .describe(
            'Filter by sign: "inflow" (positive amounts, e.g. refunds/income), "outflow" (negative amounts, e.g. spending), or "all" (default).',
          ),
        min_amount: z
          .number()
          .optional()
          .describe(
            'Minimum signed amount in major currency units (e.g. 10 for >= +$10).',
          ),
        max_amount: z
          .number()
          .optional()
          .describe(
            'Maximum signed amount in major currency units (e.g. -50 for <= -$50).',
          ),
        cleared: z
          .boolean()
          .optional()
          .describe('Filter by cleared status (true/false).'),
        include_offbudget: z
          .boolean()
          .optional()
          .describe('Include off-budget accounts (default: true).'),
        include_transfers: z
          .boolean()
          .optional()
          .describe('Include inter-account transfers (default: true).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Maximum number of transactions to return (default: 50).'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Pagination offset (default: 0).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async params => {
      try {
        if (params.start_date && !isValidDate(params.start_date)) {
          throw new Error('start_date must be in YYYY-MM-DD format.');
        }
        if (params.end_date && !isValidDate(params.end_date)) {
          throw new Error('end_date must be in YYYY-MM-DD format.');
        }

        const auth = resolveAuthForBudget(context, params.budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const lookups = await loadLookupMaps(actualApi);

          const filter: Record<string, unknown> = { tombstone: false };
          if (params.include_offbudget === false) {
            filter['account.offbudget'] = false;
          }
          if (params.start_date && params.end_date) {
            filter.date = { $gte: params.start_date, $lte: params.end_date };
          } else if (params.start_date) {
            filter.date = { $gte: params.start_date };
          } else if (params.end_date) {
            filter.date = { $lte: params.end_date };
          }
          if (params.cleared !== undefined) {
            filter.cleared = params.cleared;
          }

          const aql = actualApi
            .q('transactions')
            .filter(filter)
            .select([
              'id',
              'date',
              'amount',
              'account',
              'payee',
              'imported_payee',
              'category',
              'csp_category',
              'notes',
              'cleared',
              'reconciled',
              'transfer_id',
              'is_child',
              'is_parent',
            ])
            .orderBy([{ date: 'desc' }, { id: 'desc' }]);

          const res = (await actualApi.aqlQuery(aql)) as AqlResult<TxRow>;
          const rows = res?.data ?? [];

          const queryLower = params.query?.trim().toLowerCase();
          const accountLower = params.account?.trim().toLowerCase();
          const categoryLower = params.category?.trim().toLowerCase();
          const cspCategoryLower = params.csp_category?.trim().toLowerCase();
          const payeeLower = params.payee?.trim().toLowerCase();
          const minCents =
            params.min_amount !== undefined
              ? amountToCents(params.min_amount)
              : undefined;
          const maxCents =
            params.max_amount !== undefined
              ? amountToCents(params.max_amount)
              : undefined;
          const direction = params.direction ?? 'all';
          const includeTransfers = params.include_transfers ?? true;

          const matched = [];
          let totalAmountCents = 0;

          for (const row of rows) {
            if (!includeTransfers && row.transfer_id) continue;
            if (direction === 'inflow' && row.amount <= 0) continue;
            if (direction === 'outflow' && row.amount >= 0) continue;
            if (minCents !== undefined && row.amount < minCents) continue;
            if (maxCents !== undefined && row.amount > maxCents) continue;

            const account = lookups.accountById.get(row.account);
            const payee = row.payee
              ? lookups.payeeById.get(row.payee)
              : undefined;
            const category = row.category
              ? lookups.categoryById.get(row.category)
              : undefined;
            const categoryGroup = category?.group_id
              ? lookups.categoryGroupById.get(category.group_id)
              : undefined;
            const cspCategory = row.csp_category
              ? lookups.cspCategoryById.get(row.csp_category)
              : undefined;
            const cspGroup = cspCategory?.group
              ? lookups.cspGroupById.get(cspCategory.group)
              : undefined;

            const accountName = account?.name ?? null;
            const payeeName = payee?.name ?? null;
            const categoryName = category?.name ?? null;
            const cspCategoryName = cspCategory?.name ?? null;

            if (accountLower) {
              const matchesAccount =
                row.account.toLowerCase() === accountLower ||
                (accountName?.toLowerCase().includes(accountLower) ?? false);
              if (!matchesAccount) continue;
            }

            if (payeeLower) {
              const matchesPayee =
                row.payee?.toLowerCase() === payeeLower ||
                (payeeName?.toLowerCase().includes(payeeLower) ?? false) ||
                (row.imported_payee?.toLowerCase().includes(payeeLower) ??
                  false);
              if (!matchesPayee) continue;
            }

            if (categoryLower) {
              if (categoryLower === 'uncategorized') {
                if (row.category) continue;
              } else {
                const matchesCat =
                  row.category?.toLowerCase() === categoryLower ||
                  (categoryName?.toLowerCase().includes(categoryLower) ??
                    false) ||
                  (categoryGroup?.name.toLowerCase().includes(categoryLower) ??
                    false);
                if (!matchesCat) continue;
              }
            }

            if (cspCategoryLower) {
              if (cspCategoryLower === 'uncategorized') {
                if (row.csp_category) continue;
              } else {
                const matchesCsp =
                  row.csp_category?.toLowerCase() === cspCategoryLower ||
                  (cspCategoryName?.toLowerCase().includes(cspCategoryLower) ??
                    false) ||
                  (cspGroup?.name.toLowerCase().includes(cspCategoryLower) ??
                    false);
                if (!matchesCsp) continue;
              }
            }

            if (queryLower) {
              const haystack = [
                payeeName,
                row.imported_payee,
                row.notes,
                categoryName,
                cspCategoryName,
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              if (!haystack.includes(queryLower)) continue;
            }

            totalAmountCents += row.amount;
            matched.push({
              id: row.id,
              date: row.date,
              amount: centsToAmount(row.amount),
              account_id: row.account,
              account_name: accountName,
              payee_id: row.payee ?? null,
              payee_name: payeeName,
              imported_payee: row.imported_payee ?? null,
              category_id: row.category ?? null,
              category_name: categoryName,
              category_group_name: categoryGroup?.name ?? null,
              csp_category_id: row.csp_category ?? null,
              csp_category_name: cspCategoryName,
              csp_category_group_name: cspGroup?.name ?? null,
              notes: row.notes ?? null,
              cleared: Boolean(row.cleared),
              reconciled: Boolean(row.reconciled),
              is_transfer: Boolean(row.transfer_id),
              is_split_child: Boolean(row.is_child),
            });
          }

          const limit = params.limit ?? 50;
          const offset = params.offset ?? 0;
          const page = matched.slice(offset, offset + limit);

          return toJsonContent(
            {
              total_matches: matched.length,
              returned: page.length,
              offset,
              total_amount: centsToAmount(totalAmountCents),
              transactions: page,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 4. get_spending_summary
  server.registerTool(
    'get_spending_summary',
    {
      title: 'Get Spending Summary',
      description:
        'Aggregates inflows, outflows, and net totals over a date range grouped by CSP category, CSP group, standard category, standard category group, payee, account, or month. Excludes off-budget accounts and inter-account transfers by default.',
      inputSchema: {
        start_date: z
          .string()
          .describe('Inclusive start date in YYYY-MM-DD format.'),
        end_date: z
          .string()
          .describe('Inclusive end date in YYYY-MM-DD format.'),
        group_by: z
          .enum([
            'csp_category',
            'csp_group',
            'category',
            'category_group',
            'payee',
            'account',
            'month',
          ])
          .optional()
          .describe('Grouping dimension (default: "csp_category").'),
        include_offbudget: z
          .boolean()
          .optional()
          .describe('Include off-budget accounts (default: false).'),
        include_transfers: z
          .boolean()
          .optional()
          .describe(
            'Include inter-account transfers and N/A/Ignored CSP categories (default: false).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      start_date,
      end_date,
      group_by = 'csp_category',
      include_offbudget = false,
      include_transfers = false,
      budget_id,
    }) => {
      try {
        if (!isValidDate(start_date) || !isValidDate(end_date)) {
          throw new Error(
            'start_date and end_date must be in YYYY-MM-DD format.',
          );
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const lookups = await loadLookupMaps(actualApi);

          const filter: Record<string, unknown> = {
            tombstone: false,
            date: { $gte: start_date, $lte: end_date },
          };
          if (!include_offbudget) {
            filter['account.offbudget'] = false;
          }

          const res = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter(filter)
              .select([
                'id',
                'date',
                'amount',
                'account',
                'payee',
                'category',
                'csp_category',
                'transfer_id',
              ]),
          )) as AqlResult<TxRow>;
          const rows = res?.data ?? [];

          type Bucket = {
            key: string;
            name: string;
            group: string | null;
            count: number;
            inflowsCents: number;
            outflowsCents: number;
            netCents: number;
          };

          const buckets = new Map<string, Bucket>();
          let totalInflowsCents = 0;
          let totalOutflowsCents = 0;
          let txCount = 0;

          for (const row of rows) {
            if (!include_transfers && row.transfer_id) continue;

            const cspCat = row.csp_category
              ? lookups.cspCategoryById.get(row.csp_category)
              : undefined;
            const cspGroup = cspCat?.group
              ? lookups.cspGroupById.get(cspCat.group)
              : undefined;

            if (
              !include_transfers &&
              (group_by === 'csp_category' || group_by === 'csp_group')
            ) {
              if (
                (cspCat && isHiddenCspName(cspCat.name)) ||
                (cspGroup && isHiddenCspName(cspGroup.name))
              ) {
                continue;
              }
            }

            let key = 'uncategorized';
            let name = 'Uncategorized';
            let group: string | null = null;

            switch (group_by) {
              case 'csp_category':
                key = row.csp_category ?? 'uncategorized';
                name = cspCat?.name ?? 'Uncategorized';
                group = cspGroup?.name ?? null;
                break;
              case 'csp_group':
                key = cspGroup?.id ?? 'uncategorized';
                name = cspGroup?.name ?? 'Uncategorized';
                break;
              case 'category': {
                const cat = row.category
                  ? lookups.categoryById.get(row.category)
                  : undefined;
                const catGroup = cat?.group_id
                  ? lookups.categoryGroupById.get(cat.group_id)
                  : undefined;
                key = row.category ?? 'uncategorized';
                name = cat?.name ?? 'Uncategorized';
                group = catGroup?.name ?? null;
                break;
              }
              case 'category_group': {
                const cat = row.category
                  ? lookups.categoryById.get(row.category)
                  : undefined;
                const catGroup = cat?.group_id
                  ? lookups.categoryGroupById.get(cat.group_id)
                  : undefined;
                key = catGroup?.id ?? 'uncategorized';
                name = catGroup?.name ?? 'Uncategorized';
                break;
              }
              case 'payee': {
                const payee = row.payee
                  ? lookups.payeeById.get(row.payee)
                  : undefined;
                key = row.payee ?? 'no-payee';
                name = payee?.name ?? 'No Payee';
                break;
              }
              case 'account': {
                const account = lookups.accountById.get(row.account);
                key = row.account;
                name = account?.name ?? row.account;
                break;
              }
              case 'month':
                key = row.date.slice(0, 7);
                name = key;
                break;
              default:
                break;
            }

            let bucket = buckets.get(key);
            if (!bucket) {
              bucket = {
                key,
                name,
                group,
                count: 0,
                inflowsCents: 0,
                outflowsCents: 0,
                netCents: 0,
              };
              buckets.set(key, bucket);
            }

            bucket.count += 1;
            bucket.netCents += row.amount;
            if (row.amount > 0) {
              bucket.inflowsCents += row.amount;
              totalInflowsCents += row.amount;
            } else if (row.amount < 0) {
              bucket.outflowsCents += Math.abs(row.amount);
              totalOutflowsCents += Math.abs(row.amount);
            }
            txCount += 1;
          }

          const items = [...buckets.values()]
            .sort((a, b) =>
              group_by === 'month'
                ? a.key.localeCompare(b.key)
                : b.outflowsCents - a.outflowsCents ||
                  b.inflowsCents - a.inflowsCents,
            )
            .map(b => ({
              id: b.key,
              name: b.name,
              ...(b.group ? { group: b.group } : {}),
              transaction_count: b.count,
              inflows: centsToAmount(b.inflowsCents),
              outflows: centsToAmount(b.outflowsCents),
              net: centsToAmount(b.netCents),
              pct_of_outflows:
                totalOutflowsCents > 0
                  ? roundPct((b.outflowsCents / totalOutflowsCents) * 100)
                  : 0,
            }));

          return toJsonContent(
            {
              start_date,
              end_date,
              group_by,
              transaction_count: txCount,
              totals: {
                inflows: centsToAmount(totalInflowsCents),
                outflows: centsToAmount(totalOutflowsCents),
                net: centsToAmount(totalInflowsCents - totalOutflowsCents),
              },
              breakdown: items,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 5. get_csp_month
  server.registerTool(
    'get_csp_month',
    {
      title: 'Get Conscious Spending Plan (CSP) Month',
      description:
        'Returns the complete Conscious Spending Plan (CSP) view for a given month (YYYY-MM, default current month): planned targets (including automatic Guilt-Free remainder), actual spending (on-budget, with forward amortization applied for amortized categories), % of income, Net Cash Flow breakdown, and CSP Net Worth snapshot.',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe('Month in YYYY-MM format (defaults to current month).'),
        include_net_worth_accounts: z
          .boolean()
          .optional()
          .describe(
            'Include per-account breakdown in the CSP net worth snapshot (default: false).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ month, include_net_worth_accounts = false, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [cspGroupsRaw, targetsCents, accounts, prefs, budgetMonths] =
            await Promise.all([
              actualApi.getCspCategoryGroups(),
              actualApi.getCspTargets(targetMonth),
              actualApi.getAccounts(),
              actualApi.getPreferences(),
              actualApi.getBudgetMonths(),
            ]);

          const groups: CspCategoryGroupInput[] = cspGroupsRaw.map(g => ({
            id: g.id,
            name: g.name,
            sort_order: g.sort_order,
            categories: (g.categories ?? []).map(c => ({
              id: c.id,
              name: c.name,
              group: c.group,
              moving_average_months: c.moving_average_months,
              sort_order: c.sort_order,
            })),
          }));

          // 1. Raw month actuals for on-budget transactions
          const monthTxRes = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                'account.offbudget': false,
                date: {
                  $gte: getMonthStart(targetMonth),
                  $lte: getMonthEnd(targetMonth),
                },
              })
              .groupBy('csp_category')
              .select(['csp_category', { sum: { $sum: '$amount' } }]),
          )) as AqlResult<{ csp_category: string | null; sum: number }>;

          const rawMonthActualsCents: Record<string, number> = {};
          for (const row of monthTxRes?.data ?? []) {
            if (row.csp_category) {
              rawMonthActualsCents[row.csp_category] = row.sum;
            }
          }

          // 2. Forward amortization lookback for categories with moving_average_months > 0
          const amortizedCats = groups
            .flatMap(g => g.categories)
            .filter(
              c =>
                c.moving_average_months != null && c.moving_average_months > 0,
            );

          const amortizedCategoryMonthlySumsCents: Record<
            string,
            Record<string, number>
          > = {};

          if (amortizedCats.length > 0) {
            let maxWindow = 12;
            for (const cat of amortizedCats) {
              if (
                cat.moving_average_months &&
                cat.moving_average_months > maxWindow
              ) {
                maxWindow = cat.moving_average_months;
              }
            }
            const earliestMonth =
              budgetMonths.length > 0
                ? budgetMonths[0]
                : subMonths(targetMonth, maxWindow * 2);

            const amortizedRes = (await actualApi.aqlQuery(
              actualApi
                .q('transactions')
                .filter({
                  tombstone: false,
                  'account.offbudget': false,
                  csp_category: { $oneof: amortizedCats.map(c => c.id) },
                  date: {
                    $gte: getMonthStart(earliestMonth),
                    $lte: getMonthEnd(targetMonth),
                  },
                })
                .select(['csp_category', 'date', 'amount']),
            )) as AqlResult<{
              csp_category: string;
              date: string;
              amount: number;
            }>;

            for (const row of amortizedRes?.data ?? []) {
              const rowMonth = row.date.slice(0, 7);
              if (!amortizedCategoryMonthlySumsCents[row.csp_category]) {
                amortizedCategoryMonthlySumsCents[row.csp_category] = {};
              }
              amortizedCategoryMonthlySumsCents[row.csp_category][rowMonth] =
                (amortizedCategoryMonthlySumsCents[row.csp_category][
                  rowMonth
                ] ?? 0) + row.amount;
            }
          }

          // 3. Account balances as of month end for CSP Net Worth
          const balRes = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                date: { $lte: getMonthEnd(targetMonth) },
              })
              .groupBy('account')
              .select(['account', { sum: { $sum: '$amount' } }]),
          )) as AqlResult<{ account: string; sum: number }>;

          const balanceByAccount = new Map<string, number>();
          for (const row of balRes?.data ?? []) {
            balanceByAccount.set(row.account, row.sum);
          }

          const accountsAtMonthEnd = accounts.map(a => ({
            id: a.id,
            name: a.name,
            closed: Boolean(a.closed),
            offbudget: Boolean(a.offbudget),
            balanceCents: balanceByAccount.get(a.id) ?? 0,
          }));

          const accountTypes = parseCspAccountTypes(
            prefs as unknown as Record<string, unknown>,
          );

          const summary = computeCspMonthSummary({
            month: targetMonth,
            groups,
            targetsCents,
            rawMonthActualsCents,
            amortizedCategoryMonthlySumsCents,
            accountsAtMonthEnd,
            accountTypes,
            includeNetWorthAccounts: include_net_worth_accounts,
          });

          return toJsonContent(
            summary as unknown as Record<string, unknown>,
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 6. get_net_worth
  server.registerTool(
    'get_net_worth',
    {
      title: 'Get Net Worth',
      description:
        'Returns current net worth or a monthly net worth time series grouped by CSP account types (assets, investments, savings, debt, plus any unclassified open accounts).',
      inputSchema: {
        start_month: z
          .string()
          .optional()
          .describe(
            'Optional start month (YYYY-MM) for a monthly time series.',
          ),
        end_month: z
          .string()
          .optional()
          .describe(
            'Optional end month (YYYY-MM) for a monthly time series (defaults to current month if start_month is set).',
          ),
        include_accounts: z
          .boolean()
          .optional()
          .describe(
            'Include per-account balances per bucket (default: true for single snapshot, false for series).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ start_month, end_month, include_accounts, budget_id }) => {
      try {
        if (start_month && !isValidMonth(start_month)) {
          throw new Error('start_month must be in YYYY-MM format.');
        }
        if (end_month && !isValidMonth(end_month)) {
          throw new Error('end_month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [accounts, prefs] = await Promise.all([
            actualApi.getAccounts(),
            actualApi.getPreferences(),
          ]);
          const accountTypes = parseCspAccountTypes(
            prefs as unknown as Record<string, unknown>,
          );

          if (!start_month && !end_month) {
            const openAccounts = accounts.filter(a => !a.closed);
            const balances = await Promise.all(
              openAccounts.map(a => actualApi.getAccountBalance(a.id)),
            );
            const snapshot = computeCspNetWorth(
              openAccounts.map((a, idx) => ({
                id: a.id,
                name: a.name,
                closed: false,
                offbudget: Boolean(a.offbudget),
                balanceCents: balances[idx] ?? 0,
              })),
              accountTypes,
              include_accounts ?? true,
            );
            return toJsonContent(
              {
                as_of: new Date().toISOString().slice(0, 10),
                ...snapshot,
              },
              meta,
            );
          }

          const effectiveEnd = end_month ?? currentMonth();
          const effectiveStart = start_month ?? effectiveEnd;
          const months = monthRange(effectiveStart, effectiveEnd);
          if (months.length === 0) {
            throw new Error('start_month must be <= end_month.');
          }
          if (months.length > 120) {
            throw new Error('Requested range exceeds 120 months.');
          }

          // Fetch all non-tombstoned transactions up to end_month in one query
          // and accumulate running balances per account month-by-month.
          const txRes = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                date: { $lte: getMonthEnd(effectiveEnd) },
              })
              .select(['account', 'date', 'amount']),
          )) as AqlResult<{ account: string; date: string; amount: number }>;

          const openAccountIds = new Set(
            accounts.filter(a => !a.closed).map(a => a.id),
          );
          const beforeStart = new Map<string, number>();
          const deltaByMonthAccount = new Map<string, Map<string, number>>();

          for (const row of txRes?.data ?? []) {
            if (!openAccountIds.has(row.account)) continue;
            const rowMonth = row.date.slice(0, 7);
            if (rowMonth < effectiveStart) {
              beforeStart.set(
                row.account,
                (beforeStart.get(row.account) ?? 0) + row.amount,
              );
            } else if (rowMonth <= effectiveEnd) {
              let monthMap = deltaByMonthAccount.get(rowMonth);
              if (!monthMap) {
                monthMap = new Map();
                deltaByMonthAccount.set(rowMonth, monthMap);
              }
              monthMap.set(
                row.account,
                (monthMap.get(row.account) ?? 0) + row.amount,
              );
            }
          }

          const running = new Map<string, number>(beforeStart);
          const showAccounts = include_accounts ?? false;
          const series = months.map(m => {
            const deltas = deltaByMonthAccount.get(m);
            if (deltas) {
              for (const [accId, delta] of deltas) {
                running.set(accId, (running.get(accId) ?? 0) + delta);
              }
            }
            const breakdown = computeCspNetWorth(
              accounts.map(a => ({
                id: a.id,
                name: a.name,
                closed: Boolean(a.closed),
                offbudget: Boolean(a.offbudget),
                balanceCents: running.get(a.id) ?? 0,
              })),
              accountTypes,
              showAccounts,
            );
            return { month: m, ...breakdown };
          });

          return toJsonContent(
            {
              start_month: effectiveStart,
              end_month: effectiveEnd,
              months: series,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 7. list_categories
  server.registerTool(
    'list_categories',
    {
      title: 'List Categories (Standard & CSP)',
      description:
        'Lists standard Actual Budget category groups/categories and/or Conscious Spending Plan (CSP) category groups/categories (including amortization periods and effective targets).',
      inputSchema: {
        taxonomy: z
          .enum(['all', 'standard', 'csp'])
          .optional()
          .describe('Which taxonomy to return (default: "all").'),
        month: z
          .string()
          .optional()
          .describe(
            'Month (YYYY-MM) for resolving carry-forward CSP targets (default: current month).',
          ),
        include_hidden: z
          .boolean()
          .optional()
          .describe('Include hidden standard categories (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ taxonomy = 'all', month, include_hidden = false, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const result: Record<string, unknown> = {};

          if (taxonomy === 'all' || taxonomy === 'standard') {
            const groups = await actualApi.getCategoryGroups();
            result.standard = groups
              .filter(g => include_hidden || !g.hidden)
              .map(g => ({
                id: g.id,
                name: g.name,
                is_income: Boolean(g.is_income),
                hidden: Boolean(g.hidden),
                categories: (g.categories ?? [])
                  .filter(c => include_hidden || !c.hidden)
                  .map(c => ({
                    id: c.id,
                    name: c.name,
                    is_income: Boolean(c.is_income),
                    hidden: Boolean(c.hidden),
                  })),
              }));
          }

          if (taxonomy === 'all' || taxonomy === 'csp') {
            const [cspGroups, targets] = await Promise.all([
              actualApi.getCspCategoryGroups(),
              actualApi.getCspTargets(targetMonth),
            ]);
            result.csp_month = targetMonth;
            result.csp = cspGroups.map(g => ({
              id: g.id,
              name: g.name,
              hidden_from_csp_table: isHiddenCspName(g.name),
              categories: (g.categories ?? []).map(c => ({
                id: c.id,
                name: c.name,
                hidden_from_csp_table: isHiddenCspName(c.name),
                amortized_over_months: c.moving_average_months ?? null,
                target:
                  targets[c.id] !== undefined
                    ? centsToAmount(targets[c.id])
                    : null,
              })),
            }));
          }

          return toJsonContent(result, meta);
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 8. get_budget_month (standard Actual budget view)
  server.registerTool(
    'get_budget_month',
    {
      title: 'Get Standard Budget Month',
      description:
        'Returns Actual Budget standard envelope/tracking budget numbers for a month (YYYY-MM) in major currency units.',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe('Month in YYYY-MM format (defaults to current month).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ month, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const data = await actualApi.getBudgetMonth(targetMonth);
          return toJsonContent(
            {
              month: data.month,
              income_available: centsToAmount(data.incomeAvailable ?? 0),
              last_month_overspent: centsToAmount(data.lastMonthOverspent ?? 0),
              for_next_month: centsToAmount(data.forNextMonth ?? 0),
              total_budgeted: centsToAmount(data.totalBudgeted ?? 0),
              to_budget: centsToAmount(data.toBudget ?? 0),
              from_last_month: centsToAmount(data.fromLastMonth ?? 0),
              total_income: centsToAmount(data.totalIncome ?? 0),
              total_spent: centsToAmount(data.totalSpent ?? 0),
              total_balance: centsToAmount(data.totalBalance ?? 0),
              category_groups: (data.categoryGroups ?? []).map(group => ({
                id: group.id,
                name: group.name,
                is_income: Boolean(group.is_income),
                budgeted:
                  typeof group.budgeted === 'number'
                    ? centsToAmount(group.budgeted)
                    : 0,
                spent:
                  typeof group.spent === 'number'
                    ? centsToAmount(group.spent)
                    : 0,
                balance:
                  typeof group.balance === 'number'
                    ? centsToAmount(group.balance)
                    : 0,
                categories: (group.categories ?? []).map(cat => ({
                  id: cat.id,
                  name: cat.name,
                  budgeted:
                    typeof cat.budgeted === 'number'
                      ? centsToAmount(cat.budgeted)
                      : 0,
                  spent:
                    typeof cat.spent === 'number'
                      ? centsToAmount(cat.spent)
                      : 0,
                  balance:
                    typeof cat.balance === 'number'
                      ? centsToAmount(cat.balance)
                      : 0,
                })),
              })),
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 9. list_schedules
  server.registerTool(
    'list_schedules',
    {
      title: 'List Scheduled Transactions',
      description:
        'Lists scheduled/recurring transactions (bills, paychecks, subscriptions) with next date, amount, payee, account, and recurrence config.',
      inputSchema: {
        include_completed: z
          .boolean()
          .optional()
          .describe('Include completed schedules (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ include_completed = false, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [schedules, accounts, payees] = await Promise.all([
            actualApi.getSchedules(),
            actualApi.getAccounts(),
            actualApi.getPayees(),
          ]);
          const accountById = new Map(accounts.map(a => [a.id, a.name]));
          const payeeById = new Map(payees.map(p => [p.id, p.name]));

          const filtered = include_completed
            ? schedules
            : schedules.filter(s => !s.completed);

          const items = filtered.map(s => {
            let formattedAmount:
              | number
              | { num1: number; num2: number }
              | null = null;
            if (typeof s.amount === 'number') {
              formattedAmount = centsToAmount(s.amount);
            } else if (s.amount && typeof s.amount === 'object') {
              formattedAmount = {
                num1: centsToAmount(s.amount.num1),
                num2: centsToAmount(s.amount.num2),
              };
            }
            return {
              id: s.id,
              name: s.name ?? null,
              next_date: s.next_date ?? null,
              amount: formattedAmount,
              amount_op: s.amountOp ?? null,
              account_id: s.account ?? null,
              account_name: s.account
                ? (accountById.get(s.account) ?? null)
                : null,
              payee_id: s.payee ?? null,
              payee_name: s.payee ? (payeeById.get(s.payee) ?? null) : null,
              date: s.date ?? null,
              posts_transaction: Boolean(s.posts_transaction),
              completed: Boolean(s.completed),
            };
          });

          return toJsonContent({ count: items.length, schedules: items }, meta);
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 10. list_rules
  server.registerTool(
    'list_rules',
    {
      title: 'List Transaction Rules',
      description:
        'Lists transaction categorization/automation rules (including CSP category rules), optionally filtered by search text.',
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe(
            'Optional case-insensitive substring to filter rules by condition/action values.',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum number of rules to return (default: 50).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ search, limit = 50, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [rules, lookups] = await Promise.all([
            actualApi.getRules(),
            loadLookupMaps(actualApi),
          ]);

          const resolveFieldValue = (field: string, value: unknown) => {
            if (typeof value !== 'string') return value;
            if (field === 'payee') {
              return lookups.payeeById.get(value)?.name ?? value;
            }
            if (field === 'category') {
              return lookups.categoryById.get(value)?.name ?? value;
            }
            if (field === 'csp_category') {
              return lookups.cspCategoryById.get(value)?.name ?? value;
            }
            if (field === 'account') {
              return lookups.accountById.get(value)?.name ?? value;
            }
            return value;
          };

          const searchLower = search?.trim().toLowerCase();
          const enriched = rules
            .map(rule => ({
              id: rule.id,
              stage: rule.stage,
              conditions_op: rule.conditionsOp,
              conditions: (rule.conditions ?? []).map(c => ({
                field: c.field,
                op: c.op,
                value: c.value,
                resolved_value: resolveFieldValue(c.field, c.value),
              })),
              actions: (rule.actions ?? []).map(a => {
                const actionRecord = a as Record<string, unknown>;
                const field =
                  typeof actionRecord.field === 'string'
                    ? actionRecord.field
                    : '';
                return {
                  op: a.op,
                  field: field || undefined,
                  value: actionRecord.value,
                  resolved_value: field
                    ? resolveFieldValue(field, actionRecord.value)
                    : undefined,
                };
              }),
            }))
            .filter(rule => {
              if (!searchLower) return true;
              return JSON.stringify(rule).toLowerCase().includes(searchLower);
            });

          return toJsonContent(
            {
              total_matches: enriched.length,
              returned: Math.min(enriched.length, limit),
              rules: enriched.slice(0, limit),
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 11. run_aql_query (safe read-only escape hatch)
  server.registerTool(
    'run_aql_query',
    {
      title: 'Run Read-Only ActualQL Query',
      description:
        'Executes a read-only ActualQL SELECT query against budget tables (transactions, accounts, categories, category_groups, csp_categories, csp_category_groups, csp_targets, payees, schedules, rules, tags). Note: raw AQL amounts are integer cents (100 = $1.00). Prefer the higher-level tools first.',
      inputSchema: {
        table: z.enum(ALLOWED_AQL_TABLES),
        select: z
          .array(z.union([z.string(), z.record(z.string(), z.unknown())]))
          .optional()
          .describe('Fields or aggregations to select (defaults to ["*"]).'),
        filter: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('ActualQL filter object (e.g. { tombstone: false }).'),
        group_by: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe('Field(s) to group by.'),
        order_by: z
          .union([
            z.string(),
            z.record(z.string(), z.enum(['asc', 'desc'])),
            z.array(
              z.union([
                z.string(),
                z.record(z.string(), z.enum(['asc', 'desc'])),
              ]),
            ),
          ])
          .optional()
          .describe('Order by field(s).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Row limit (default: 100, max: 500).'),
        offset: z.number().int().min(0).optional(),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      table,
      select,
      filter,
      group_by,
      order_by,
      limit = 100,
      offset,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          let query = actualApi.q(table);
          if (filter && Object.keys(filter).length > 0) {
            query = query.filter(filter);
          }
          if (group_by) {
            query = query.groupBy(group_by);
          }
          query = query.select(select && select.length > 0 ? select : ['*']);
          if (order_by) {
            query = query.orderBy(order_by);
          }
          query = query.limit(Math.min(limit, 500));
          if (offset !== undefined) {
            query = query.offset(offset);
          }

          const res = (await actualApi.aqlQuery(query)) as AqlResult<unknown>;
          const rows = res?.data ?? [];

          return toJsonContent(
            {
              table,
              row_count: rows.length,
              note: 'Raw ActualQL amounts are integer cents (divide by 100 for major currency units).',
              rows,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  return server;
}
