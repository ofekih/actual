import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BudgetApi, BudgetRunner } from './budget-engine';
import {
  amountToCents,
  centsToAmount,
  isValidDate,
  isValidMonth,
} from './csp-math';
import type { CspAccountType } from './csp-math';
import {
  budgetIdSchema,
  loadLookupMaps,
  parseCspAccountTypes,
  READ_ONLY_ANNOTATIONS,
  resolveAuthForBudget,
  resolveNamedEntity,
  toErrorContent,
  toJsonContent,
  WRITE_DESTRUCTIVE_ANNOTATIONS,
  WRITE_IDEMPOTENT_ANNOTATIONS,
  WRITE_NON_IDEMPOTENT_ANNOTATIONS,
} from './shared-helpers';
import type { AqlResult, McpServerContext, TxRow } from './shared-helpers';

const CSP_ACCOUNT_TYPE_SCHEMA = z.enum([
  'assets',
  'investments',
  'savings',
  'debt',
  'auto',
]);

const RULE_CONDITION_OP = z.enum([
  'is',
  'isNot',
  'contains',
  'doesNotContain',
  'matches',
  'oneOf',
  'notOneOf',
  'gt',
  'gte',
  'lt',
  'lte',
  'isapprox',
]);

const RECUR_CONFIG_SCHEMA = z.object({
  frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: z.number().int().min(1).optional(),
  start: z.string().describe('Start date in YYYY-MM-DD format.'),
  endMode: z.enum(['never', 'after_n_occurrences', 'on_date']).optional(),
  endOccurrences: z.number().int().min(1).optional(),
  endDate: z.string().optional(),
  weekendSolveMode: z.enum(['before', 'after']).optional(),
  skipWeekend: z.boolean().optional(),
});

async function updateCspAccountTypePref(
  actualApi: BudgetApi,
  accountId: string,
  cspAccountType: CspAccountType | null,
): Promise<CspAccountType | null> {
  const prefs = (await actualApi.getPreferences()) as unknown as Record<
    string,
    unknown
  >;
  const currentMap = { ...parseCspAccountTypes(prefs) };
  if (cspAccountType === null || cspAccountType === 'auto') {
    delete currentMap[accountId];
  } else {
    currentMap[accountId] = cspAccountType;
  }
  await actualApi.setPreference(
    'csp-account-types',
    JSON.stringify(currentMap),
  );
  return cspAccountType === null || cspAccountType === 'auto'
    ? null
    : cspAccountType;
}

export function registerExtraReadTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // list_payees
  server.registerTool(
    'list_payees',
    {
      title: 'List Payees',
      description:
        'Lists payees in the budget with optional name search. Useful before renaming or merging duplicate payees.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'Optional case-insensitive substring filter on payee name.',
          ),
        include_transfers: z
          .boolean()
          .optional()
          .describe(
            'Include internal account transfer payees (default: false).',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe('Maximum number of payees to return (default: 100).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query, include_transfers = false, limit = 100, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const payees = await actualApi.getPayees();
          const qLower = query?.trim().toLowerCase() ?? '';
          const filtered = payees
            .filter(p => include_transfers || !p.transfer_acct)
            .filter(p => !qLower || p.name.toLowerCase().includes(qLower))
            .sort((a, b) => a.name.localeCompare(b.name));

          const sliced = filtered.slice(0, limit).map(p => ({
            id: p.id,
            name: p.name,
            transfer_acct: p.transfer_acct ?? null,
          }));

          return toJsonContent(
            {
              total_matching: filtered.length,
              returned: sliced.length,
              payees: sliced,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // list_tags
  server.registerTool(
    'list_tags',
    {
      title: 'List Tags',
      description:
        'Lists all hashtag labels (#tags) defined in the budget along with their color and description.',
      inputSchema: {
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const tags = await actualApi.getTags();
          return toJsonContent(
            {
              count: tags.length,
              tags: tags.map(t => ({
                id: t.id,
                tag: t.tag,
                color: t.color ?? null,
                description: t.description ?? null,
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

  // list_simplefin_accounts
  server.registerTool(
    'list_simplefin_accounts',
    {
      title: 'List SimpleFIN Accounts',
      description:
        'Lists all bank and credit card accounts currently available in the configured SimpleFIN Bridge, along with whether each one is already linked to a NO Finances account. Note: SimpleFIN Bridge rate-limits API requests (~24/day), so only call this when discovering accounts to link or diagnosing bank sync.',
      inputSchema: {
        include_already_linked: z
          .boolean()
          .optional()
          .describe(
            'Include SimpleFIN accounts already linked to a NO Finances account (default: true). Set false to show only unlinked accounts.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ include_already_linked = true, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [sfAccounts, accountRows] = await Promise.all([
            fetchSimpleFinAccounts(actualApi),
            loadAccountLinkRows(actualApi),
          ]);

          const linkedByExternalId = new Map<string, AccountLinkRow>();
          for (const row of accountRows) {
            if (row.account_id) {
              linkedByExternalId.set(row.account_id, row);
            }
          }

          const mapped = sfAccounts.map(acc => {
            const linked = linkedByExternalId.get(acc.id);
            const parsedBalance = parseSimpleFinBalance(acc.balance);
            return {
              simplefin_account_id: acc.id,
              name: acc.name,
              institution: acc.org?.name ?? null,
              org_domain: acc.org?.domain ?? null,
              org_id: acc.org?.id ?? null,
              balance: parsedBalance,
              already_linked: Boolean(linked),
              linked_account_id: linked?.id ?? null,
              linked_account_name: linked?.name ?? null,
            };
          });

          const unlinkedCount = mapped.filter(a => !a.already_linked).length;
          const accounts = include_already_linked
            ? mapped
            : mapped.filter(a => !a.already_linked);

          return toJsonContent(
            {
              total_simplefin_accounts: mapped.length,
              unlinked_count: unlinkedCount,
              returned: accounts.length,
              accounts,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );
}

type RawSimpleFinAccount = {
  id: string;
  name: string;
  balance?: number | string | null;
  org?: {
    id?: string;
    name?: string;
    domain?: string;
  } | null;
};

type SimpleFinAccountsResponse = {
  accounts?: RawSimpleFinAccount[];
  error_code?: string;
  error?: string;
  reason?: string;
};

type AccountLinkRow = {
  id: string;
  name: string;
  account_id?: string | null;
  account_sync_source?: string | null;
  offbudget?: boolean;
  closed?: boolean;
};

function parseSimpleFinBalance(
  value: number | string | null | undefined,
): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function fetchSimpleFinAccounts(
  actualApi: BudgetApi,
): Promise<RawSimpleFinAccount[]> {
  const status = await actualApi.getSimpleFinStatus();
  if (!status?.configured) {
    throw new Error(
      'SimpleFIN is not configured on this server. Add a SimpleFIN Bridge setup token in the web app first.',
    );
  }

  const res =
    (await actualApi.getSimpleFinAccounts()) as SimpleFinAccountsResponse;
  if (res?.error_code === 'INVALID_ACCESS_TOKEN') {
    throw new Error(
      'SimpleFIN access token is invalid or expired. Re-enter a SimpleFIN setup token in the web app.',
    );
  }
  if (res?.error_code) {
    throw new Error(
      `SimpleFIN error (${res.error_code}): ${res.reason || res.error_code}`,
    );
  }
  if (res?.error) {
    throw new Error(`SimpleFIN error: ${res.reason || res.error}`);
  }

  return Array.isArray(res?.accounts) ? res.accounts : [];
}

async function loadAccountLinkRows(
  actualApi: BudgetApi,
): Promise<AccountLinkRow[]> {
  const res = (await actualApi.aqlQuery(
    actualApi
      .q('accounts')
      .select([
        'id',
        'name',
        'account_id',
        'account_sync_source',
        'offbudget',
        'closed',
      ]),
  )) as AqlResult<AccountLinkRow>;
  return res?.data ?? [];
}

export function registerManagementWriteTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // 1. create_account
  server.registerTool(
    'create_account',
    {
      title: 'Create Account',
      description:
        'Creates a new on-budget or off-budget account with an optional starting balance (in major currency units) and optional CSP Net Worth bucket (`assets`, `investments`, `savings`, `debt`, or `auto`).',
      inputSchema: {
        name: z.string().min(1).describe('Account display name.'),
        offbudget: z
          .boolean()
          .optional()
          .describe(
            'True for tracking/investment/mortgage off-budget accounts; false for on-budget checking/savings/cards (default: false).',
          ),
        initial_balance: z
          .number()
          .optional()
          .describe(
            'Optional starting balance in major currency units (e.g. 5000 for $5,000, -1200 for -$1,200 debt).',
          ),
        csp_account_type: CSP_ACCOUNT_TYPE_SCHEMA.optional().describe(
          'Optional CSP Net Worth classification (`assets`, `investments`, `savings`, `debt`, or `auto`).',
        ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_NON_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      name,
      offbudget = false,
      initial_balance,
      csp_account_type,
      budget_id,
    }) => {
      try {
        const trimmed = name.trim();
        if (!trimmed) {
          throw new Error('Account name must not be empty.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const initialBalanceCents =
              initial_balance !== undefined
                ? amountToCents(initial_balance)
                : undefined;
            const id = await actualApi.createAccount(
              { name: trimmed, offbudget },
              initialBalanceCents,
            );

            let savedCspType: CspAccountType | null = null;
            if (csp_account_type) {
              savedCspType = await updateCspAccountTypePref(
                actualApi,
                id,
                csp_account_type,
              );
            }

            return toJsonContent(
              {
                created: true,
                account: {
                  id,
                  name: trimmed,
                  offbudget,
                  initial_balance: initial_balance ?? 0,
                  csp_account_type: savedCspType ?? 'auto',
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 2. update_account
  server.registerTool(
    'update_account',
    {
      title: 'Update Account',
      description:
        'Renames an account, toggles on-budget vs. off-budget, assigns/clears its account group, or updates its CSP Net Worth type (`assets`, `investments`, `savings`, `debt`, `auto`).',
      inputSchema: {
        account: z
          .string()
          .describe('Existing account ID or exact current account name.'),
        new_name: z
          .string()
          .min(1)
          .optional()
          .describe('New display name for the account.'),
        offbudget: z
          .boolean()
          .optional()
          .describe('Set true for off-budget or false for on-budget.'),
        account_group: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Account group ID or name to move the account into (pass null to ungroup).',
          ),
        csp_account_type: CSP_ACCOUNT_TYPE_SCHEMA.nullable()
          .optional()
          .describe(
            'CSP Net Worth bucket (`assets`, `investments`, `savings`, `debt`, or `auto`/null to use automatic inference).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      account,
      new_name,
      offbudget,
      account_group,
      csp_account_type,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const accounts = await actualApi.getAccounts();
            const target = resolveNamedEntity(accounts, account, 'account');

            const fields: {
              name?: string;
              offbudget?: boolean;
              account_group_id?: string | null;
            } = {};

            if (new_name !== undefined) {
              const trimmed = new_name.trim();
              if (!trimmed) {
                throw new Error('new_name must not be empty.');
              }
              fields.name = trimmed;
            }
            if (offbudget !== undefined) {
              fields.offbudget = offbudget;
            }
            if (account_group !== undefined) {
              if (account_group === null || account_group === '') {
                fields.account_group_id = null;
              } else {
                const groups = await actualApi.getAccountGroups();
                const resolvedGroup = resolveNamedEntity(
                  groups,
                  account_group,
                  'account group',
                );
                fields.account_group_id = resolvedGroup.id;
              }
            }

            if (
              Object.keys(fields).length === 0 &&
              csp_account_type === undefined
            ) {
              throw new Error(
                'Provide at least one field to update (new_name, offbudget, account_group, or csp_account_type).',
              );
            }

            if (Object.keys(fields).length > 0) {
              await actualApi.updateAccount(target.id, fields);
            }

            let updatedCspType: CspAccountType | null | undefined;
            if (csp_account_type !== undefined) {
              updatedCspType = await updateCspAccountTypePref(
                actualApi,
                target.id,
                csp_account_type,
              );
            }

            return toJsonContent(
              {
                updated: true,
                account_id: target.id,
                previous_name: target.name,
                name: fields.name ?? target.name,
                applied_fields: {
                  ...fields,
                  ...(updatedCspType !== undefined
                    ? { csp_account_type: updatedCspType ?? 'auto' }
                    : {}),
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 3. close_or_reopen_account
  server.registerTool(
    'close_or_reopen_account',
    {
      title: 'Close or Reopen Account',
      description:
        'Closes an open account (optionally transferring any remaining balance to another account/category) or reopens a previously closed account.',
      inputSchema: {
        account: z.string().describe('Account ID or name.'),
        action: z.enum(['close', 'reopen']),
        transfer_account: z
          .string()
          .optional()
          .describe(
            'When closing an account with a non-zero balance, optional target account ID or name to transfer the remaining balance to.',
          ),
        transfer_category: z
          .string()
          .optional()
          .describe(
            'Optional standard category ID or name when transferring an on-budget account balance to an off-budget account.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({
      account,
      action,
      transfer_account,
      transfer_category,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const accounts = await actualApi.getAccounts();
            const target = resolveNamedEntity(accounts, account, 'account');

            if (action === 'reopen') {
              await actualApi.reopenAccount(target.id);
              return toJsonContent(
                {
                  reopened: true,
                  account_id: target.id,
                  account_name: target.name,
                },
                meta,
              );
            }

            let transferAccountId: string | undefined;
            if (transfer_account) {
              transferAccountId = resolveNamedEntity(
                accounts,
                transfer_account,
                'transfer account',
              ).id;
            }
            let transferCategoryId: string | undefined;
            if (transfer_category) {
              const categories = await actualApi.getCategories();
              transferCategoryId = resolveNamedEntity(
                categories,
                transfer_category,
                'standard category',
              ).id;
            }

            await actualApi.closeAccount(
              target.id,
              transferAccountId,
              transferCategoryId,
            );
            return toJsonContent(
              {
                closed: true,
                account_id: target.id,
                account_name: target.name,
                transfer_account_id: transferAccountId ?? null,
                transfer_category_id: transferCategoryId ?? null,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 4. delete_account
  server.registerTool(
    'delete_account',
    {
      title: 'Delete Account',
      description:
        'Permanently deletes an account and its transactions from the budget. Prefer `close_or_reopen_account` if you want to preserve transaction history.',
      inputSchema: {
        account: z.string().describe('Account ID or exact name to delete.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ account, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const accounts = await actualApi.getAccounts();
            const target = resolveNamedEntity(accounts, account, 'account');
            await actualApi.deleteAccount(target.id);
            return toJsonContent(
              {
                deleted: true,
                account_id: target.id,
                account_name: target.name,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // link_simplefin_account
  server.registerTool(
    'link_simplefin_account',
    {
      title: 'Link SimpleFIN Account',
      description:
        'Links a SimpleFIN Bridge bank or credit card feed to either an existing NO Finances account (via `target_account`) or creates a brand-new linked account in one step, then runs an initial bank sync to pull transactions and set the opening balance. Call `list_simplefin_accounts` first to discover `simplefin_account_id`.',
      inputSchema: {
        simplefin_account_id: z
          .string()
          .min(1)
          .describe(
            'The SimpleFIN account ID returned by `list_simplefin_accounts`.',
          ),
        target_account: z
          .string()
          .optional()
          .describe(
            'Optional existing NO Finances account name or ID to attach this SimpleFIN feed to. Omit to create a brand-new linked account.',
          ),
        name: z
          .string()
          .optional()
          .describe(
            'Optional display name to set on the newly created or linked account. Omit to keep the existing account name (or SimpleFIN name for new accounts).',
          ),
        offbudget: z
          .boolean()
          .optional()
          .describe(
            'For newly created accounts only: true for off-budget tracking accounts (investments, loans, property), false for on-budget checking/savings/cards (default: false).',
          ),
        csp_account_type: CSP_ACCOUNT_TYPE_SCHEMA.optional().describe(
          'Optional CSP Net Worth classification (`assets`, `investments`, `savings`, `debt`, or `auto`).',
        ),
        starting_date: z
          .string()
          .optional()
          .describe(
            'Optional YYYY-MM-DD start date for the initial transaction import.',
          ),
        starting_balance: z
          .number()
          .optional()
          .describe(
            'Optional custom starting balance in major currency units (e.g. -155.95 for $155.95 owed). Omit to let Actual compute the opening balance automatically from SimpleFIN.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({
      simplefin_account_id,
      target_account,
      name,
      offbudget = false,
      csp_account_type,
      starting_date,
      starting_balance,
      budget_id,
    }) => {
      try {
        if (starting_date !== undefined && !isValidDate(starting_date)) {
          throw new Error(
            `Invalid starting_date "${starting_date}". Expected YYYY-MM-DD.`,
          );
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const trimmedSfId = simplefin_account_id.trim();
            const [sfAccounts, accounts, linkRows] = await Promise.all([
              fetchSimpleFinAccounts(actualApi),
              actualApi.getAccounts(),
              loadAccountLinkRows(actualApi),
            ]);

            const sfAccount = sfAccounts.find(a => a.id === trimmedSfId);
            if (!sfAccount) {
              const available = sfAccounts
                .map(
                  a =>
                    `${a.name}${a.org?.name ? ` (${a.org.name})` : ''} [${a.id}]`,
                )
                .join(', ');
              throw new Error(
                `SimpleFIN account "${trimmedSfId}" not found. Available SimpleFIN accounts: ${available || 'none'}`,
              );
            }

            const alreadyLinkedRow = linkRows.find(
              row => row.account_id === sfAccount.id,
            );
            if (alreadyLinkedRow) {
              throw new Error(
                `SimpleFIN account "${sfAccount.name}" (${sfAccount.id}) is already linked to "${alreadyLinkedRow.name}" (${alreadyLinkedRow.id}). Call unlink_account on that account first if you want to relink it.`,
              );
            }

            let targetAcct: (typeof accounts)[number] | undefined;
            if (target_account !== undefined) {
              targetAcct = resolveNamedEntity(
                accounts,
                target_account,
                'account',
              );
              const existingTargetLink = linkRows.find(
                row => row.id === targetAcct?.id,
              );
              if (existingTargetLink?.account_id) {
                throw new Error(
                  `Account "${targetAcct.name}" (${targetAcct.id}) is already linked to another bank sync feed (${existingTargetLink.account_id}). Call unlink_account first before relinking.`,
                );
              }
            }

            const preLinkIds = new Set(accounts.map(a => a.id));
            const sfBalance = parseSimpleFinBalance(sfAccount.balance) ?? 0;

            await actualApi.linkSimpleFinAccount({
              externalAccount: {
                account_id: sfAccount.id,
                name: sfAccount.name,
                institution: sfAccount.org?.name,
                orgDomain: sfAccount.org?.domain,
                orgId: sfAccount.org?.id,
                balance: sfBalance,
              },
              ...(targetAcct ? { upgradingId: targetAcct.id } : {}),
              offBudget: offbudget,
              ...(starting_date !== undefined
                ? { startingDate: starting_date }
                : {}),
              ...(starting_balance !== undefined
                ? { startingBalance: amountToCents(starting_balance) }
                : {}),
              ...(csp_account_type !== undefined
                ? { cspAccountType: csp_account_type }
                : {}),
            });

            let linkedId = targetAcct?.id ?? null;
            let linkedName = targetAcct?.name ?? sfAccount.name;
            let linkedOffbudget = targetAcct
              ? Boolean(targetAcct.offbudget)
              : offbudget;

            if (!linkedId) {
              const [updatedRows, updatedAccounts] = await Promise.all([
                loadAccountLinkRows(actualApi),
                actualApi.getAccounts(),
              ]);
              const matchedRow = updatedRows.find(
                row => row.account_id === sfAccount.id,
              );
              const matchedAcct =
                (matchedRow
                  ? updatedAccounts.find(a => a.id === matchedRow.id)
                  : undefined) ??
                updatedAccounts.find(a => !preLinkIds.has(a.id));
              if (matchedAcct) {
                linkedId = matchedAcct.id;
                linkedName = matchedAcct.name;
                linkedOffbudget = Boolean(matchedAcct.offbudget);
              } else if (matchedRow) {
                linkedId = matchedRow.id;
                linkedName = matchedRow.name;
                linkedOffbudget = Boolean(matchedRow.offbudget);
              }
            }

            const desiredName = name?.trim();
            if (linkedId && desiredName && desiredName !== linkedName) {
              await actualApi.updateAccount(linkedId, { name: desiredName });
              linkedName = desiredName;
            }

            if (linkedId && targetAcct && csp_account_type === 'auto') {
              await updateCspAccountTypePref(actualApi, linkedId, 'auto');
            }

            const balanceCents = linkedId
              ? await actualApi.getAccountBalance(linkedId)
              : null;

            return toJsonContent(
              {
                linked: true,
                created_new_account: !targetAcct,
                account: {
                  id: linkedId,
                  name: linkedName,
                  offbudget: linkedOffbudget,
                  balance:
                    balanceCents !== null ? centsToAmount(balanceCents) : null,
                  csp_type:
                    csp_account_type === 'auto'
                      ? null
                      : (csp_account_type ?? null),
                  sync_source: 'simpleFin',
                  simplefin_account_id: sfAccount.id,
                  institution: sfAccount.org?.name ?? null,
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // unlink_account
  server.registerTool(
    'unlink_account',
    {
      title: 'Unlink Bank Sync Account',
      description:
        'Unlinks a NO Finances account from bank sync (SimpleFIN, GoCardless, etc.). Existing transactions and balances are preserved; future bank syncs will skip this account.',
      inputSchema: {
        account: z
          .string()
          .describe('Account ID or exact name to unlink from bank sync.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ account, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const accounts = await actualApi.getAccounts();
            const target = resolveNamedEntity(accounts, account, 'account');
            await actualApi.unlinkAccount(target.id);
            return toJsonContent(
              {
                unlinked: true,
                account: {
                  id: target.id,
                  name: target.name,
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 5. delete_transaction
  server.registerTool(
    'delete_transaction',
    {
      title: 'Delete Transaction',
      description:
        'Deletes a single transaction by its ID and returns a summary of the deleted record.',
      inputSchema: {
        transaction_id: z.string().describe('Transaction ID to delete.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ transaction_id, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const lookups = await loadLookupMaps(actualApi);
            const existingRes = (await actualApi.aqlQuery(
              actualApi
                .q('transactions')
                .filter({ id: transaction_id })
                .select(['id', 'date', 'amount', 'account', 'payee', 'notes']),
            )) as AqlResult<TxRow>;
            const before = existingRes?.data?.[0];
            if (!before) {
              throw new Error(`Transaction "${transaction_id}" was not found.`);
            }

            await actualApi.deleteTransaction(transaction_id);

            return toJsonContent(
              {
                deleted: true,
                transaction: {
                  id: before.id,
                  date: before.date,
                  amount: centsToAmount(before.amount),
                  account:
                    lookups.accountById.get(before.account)?.name ??
                    before.account,
                  payee: before.payee
                    ? (lookups.payeeById.get(before.payee)?.name ??
                      before.payee)
                    : null,
                  notes: before.notes ?? null,
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 6. merge_transactions
  server.registerTool(
    'merge_transactions',
    {
      title: 'Merge Duplicate Transactions',
      description:
        'Merges two duplicate transactions into a single transaction. Provide the two transaction IDs to combine.',
      inputSchema: {
        transaction_ids: z
          .tuple([z.string(), z.string()])
          .describe('Exactly two transaction IDs to merge.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ transaction_ids, budget_id }) => {
      try {
        if (transaction_ids[0] === transaction_ids[1]) {
          throw new Error('transaction_ids must contain two distinct IDs.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const mergedId = await actualApi.mergeTransactions(transaction_ids);
            return toJsonContent(
              {
                merged: true,
                input_ids: transaction_ids,
                kept_transaction_id: mergedId ?? transaction_ids[0],
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 7. save_payee
  server.registerTool(
    'save_payee',
    {
      title: 'Create or Rename Payee',
      description:
        'Creates a new payee (when `payee` is omitted) or renames an existing payee (looked up by ID or current name).',
      inputSchema: {
        payee: z
          .string()
          .optional()
          .describe(
            'Existing payee ID or current name to rename. Omit to create a new payee.',
          ),
        name: z.string().min(1).describe('New display name for the payee.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ payee, name, budget_id }) => {
      try {
        const trimmed = name.trim();
        if (!trimmed) {
          throw new Error('Payee name must not be empty.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            if (!payee) {
              const id = await actualApi.createPayee({ name: trimmed });
              return toJsonContent(
                { created: true, payee: { id, name: trimmed } },
                meta,
              );
            }

            const payees = await actualApi.getPayees();
            const target = resolveNamedEntity(payees, payee, 'payee');
            await actualApi.updatePayee(target.id, { name: trimmed });
            return toJsonContent(
              {
                updated: true,
                payee: {
                  id: target.id,
                  previous_name: target.name,
                  name: trimmed,
                },
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 8. merge_payees
  server.registerTool(
    'merge_payees',
    {
      title: 'Merge Duplicate Payees',
      description:
        'Merges one or more duplicate payees into a single target payee (reassigning all their transactions and rules to the target).',
      inputSchema: {
        target_payee: z.string().describe('Target payee ID or name to keep.'),
        merge_payees: z
          .array(z.string())
          .min(1)
          .max(50)
          .describe(
            'List of duplicate payee IDs or names to merge into target.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ target_payee, merge_payees, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const payees = await actualApi.getPayees();
            const target = resolveNamedEntity(
              payees,
              target_payee,
              'target payee',
            );
            const sources = merge_payees.map(p =>
              resolveNamedEntity(payees, p, 'source payee'),
            );
            const mergeIds = sources
              .map(s => s.id)
              .filter(id => id !== target.id);
            if (mergeIds.length === 0) {
              throw new Error(
                'merge_payees must include at least one payee different from target_payee.',
              );
            }

            await actualApi.mergePayees(target.id, mergeIds);

            return toJsonContent(
              {
                merged: true,
                target_payee: { id: target.id, name: target.name },
                merged_payees: sources
                  .filter(s => s.id !== target.id)
                  .map(s => ({ id: s.id, name: s.name })),
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 9. delete_payee
  server.registerTool(
    'delete_payee',
    {
      title: 'Delete Payee',
      description: 'Deletes a payee by ID or name.',
      inputSchema: {
        payee: z.string().describe('Payee ID or exact name to delete.'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ payee, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const payees = await actualApi.getPayees();
            const target = resolveNamedEntity(payees, payee, 'payee');
            await actualApi.deletePayee(target.id);
            return toJsonContent(
              { deleted: true, payee_id: target.id, payee_name: target.name },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 10. set_budget_amount
  server.registerTool(
    'set_budget_amount',
    {
      title: 'Set Monthly Envelope Budget',
      description:
        'Sets the budgeted amount (in major currency units) and/or carryover flag for a standard budget category in a given YYYY-MM month. For Conscious Spending Plan (CSP) targets, use `set_csp_target` instead.',
      inputSchema: {
        category: z.string().describe('Standard category ID or name.'),
        month: z.string().describe('Budget month in YYYY-MM format.'),
        amount: z
          .number()
          .optional()
          .describe(
            'Budgeted amount in major currency units (e.g. 600 for $600).',
          ),
        carryover: z
          .boolean()
          .optional()
          .describe(
            'Optional: set true to roll negative category balance over into next month, false to reset.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ category, month, amount, carryover, budget_id }) => {
      try {
        if (!isValidMonth(month)) {
          throw new Error('month must be in YYYY-MM format.');
        }
        if (amount === undefined && carryover === undefined) {
          throw new Error('Provide at least one of amount or carryover.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const categories = await actualApi.getCategories();
            const resolved = resolveNamedEntity(
              categories,
              category,
              'standard category',
            );

            if (amount !== undefined) {
              await actualApi.setBudgetAmount(
                month,
                resolved.id,
                amountToCents(amount),
              );
            }
            if (carryover !== undefined) {
              await actualApi.setBudgetCarryover(month, resolved.id, carryover);
            }

            return toJsonContent(
              {
                updated: true,
                month,
                category_id: resolved.id,
                category_name: resolved.name,
                ...(amount !== undefined ? { budgeted: amount } : {}),
                ...(carryover !== undefined ? { carryover } : {}),
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 11. save_category
  server.registerTool(
    'save_category',
    {
      title: 'Create or Update Standard Category / Group',
      description:
        'Creates or updates a standard budget category or category group (rename, move to another group, toggle hidden or is_income). For CSP categories/groups, use `save_csp_category`.',
      inputSchema: {
        entity: z.enum(['category', 'group']),
        target: z
          .string()
          .optional()
          .describe(
            'Existing category or group ID/name to update. Omit to create a new one.',
          ),
        name: z.string().min(1).optional().describe('Category or group name.'),
        group: z
          .string()
          .optional()
          .describe(
            'Parent standard category group ID or name (required when creating a category; optional when moving an existing category).',
          ),
        is_income: z.boolean().optional(),
        hidden: z.boolean().optional(),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ entity, target, name, group, is_income, hidden, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const groups = await actualApi.getCategoryGroups({ hidden: true });

            if (entity === 'group') {
              if (!target) {
                const trimmed = name?.trim();
                if (!trimmed) {
                  throw new Error('name is required when creating a group.');
                }
                const id = await actualApi.createCategoryGroup({
                  name: trimmed,
                  ...(is_income !== undefined ? { is_income } : {}),
                  ...(hidden !== undefined ? { hidden } : {}),
                });
                return toJsonContent(
                  { created: true, entity: 'group', id, name: trimmed },
                  meta,
                );
              }

              const existing = resolveNamedEntity(
                groups,
                target,
                'category group',
              );
              const fields: Record<string, unknown> = {};
              if (name !== undefined) fields.name = name.trim();
              if (is_income !== undefined) fields.is_income = is_income;
              if (hidden !== undefined) fields.hidden = hidden;
              if (Object.keys(fields).length === 0) {
                throw new Error('Provide at least one field to update.');
              }
              await actualApi.updateCategoryGroup(existing.id, fields);
              return toJsonContent(
                {
                  updated: true,
                  entity: 'group',
                  id: existing.id,
                  previous_name: existing.name,
                  applied_fields: fields,
                },
                meta,
              );
            }

            // entity === 'category'
            if (!target) {
              const trimmed = name?.trim();
              if (!trimmed) {
                throw new Error('name is required when creating a category.');
              }
              if (!group) {
                throw new Error('group is required when creating a category.');
              }
              const resolvedGroup = resolveNamedEntity(
                groups,
                group,
                'category group',
              );
              const id = await actualApi.createCategory({
                name: trimmed,
                group_id: resolvedGroup.id,
                ...(is_income !== undefined ? { is_income } : {}),
                ...(hidden !== undefined ? { hidden } : {}),
              });
              return toJsonContent(
                {
                  created: true,
                  entity: 'category',
                  id,
                  name: trimmed,
                  group_id: resolvedGroup.id,
                  group_name: resolvedGroup.name,
                },
                meta,
              );
            }

            const categories = await actualApi.getCategories({ hidden: true });
            const existing = resolveNamedEntity(
              categories,
              target,
              'standard category',
            );
            const fields: Record<string, unknown> = {};
            if (name !== undefined) fields.name = name.trim();
            if (group !== undefined) {
              fields.group_id = resolveNamedEntity(
                groups,
                group,
                'category group',
              ).id;
            }
            if (is_income !== undefined) fields.is_income = is_income;
            if (hidden !== undefined) fields.hidden = hidden;
            if (Object.keys(fields).length === 0) {
              throw new Error('Provide at least one field to update.');
            }
            await actualApi.updateCategory(existing.id, fields);
            return toJsonContent(
              {
                updated: true,
                entity: 'category',
                id: existing.id,
                previous_name: existing.name,
                applied_fields: fields,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 12. save_csp_category
  server.registerTool(
    'save_csp_category',
    {
      title: 'Create or Update CSP Category / Group',
      description:
        'Creates or updates a Conscious Spending Plan (CSP) category or CSP group (rename, move between CSP groups, or configure `amortized_over_months` for lump-sum amortization).',
      inputSchema: {
        entity: z.enum(['category', 'group']),
        target: z
          .string()
          .optional()
          .describe(
            'Existing CSP category or CSP group ID/name to update. Omit to create a new one.',
          ),
        name: z.string().min(1).optional().describe('CSP category/group name.'),
        group: z
          .string()
          .optional()
          .describe(
            'Parent CSP category group ID or name (required when creating a CSP category; optional when moving one).',
          ),
        amortized_over_months: z
          .number()
          .int()
          .min(1)
          .max(60)
          .nullable()
          .optional()
          .describe(
            'Number of months to spread lump-sum payments forward over (pass null to disable amortization).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      entity,
      target,
      name,
      group,
      amortized_over_months,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const cspGroups = await actualApi.getCspCategoryGroups();

            if (entity === 'group') {
              if (!target) {
                const trimmed = name?.trim();
                if (!trimmed) {
                  throw new Error(
                    'name is required when creating a CSP group.',
                  );
                }
                const id = await actualApi.createCspCategoryGroup({
                  name: trimmed,
                });
                return toJsonContent(
                  { created: true, entity: 'csp_group', id, name: trimmed },
                  meta,
                );
              }

              const existing = resolveNamedEntity(
                cspGroups,
                target,
                'CSP category group',
              );
              const nextName = name?.trim();
              if (!nextName) {
                throw new Error('name is required when updating a CSP group.');
              }
              await actualApi.updateCspCategoryGroup({
                ...existing,
                name: nextName,
              });
              return toJsonContent(
                {
                  updated: true,
                  entity: 'csp_group',
                  id: existing.id,
                  previous_name: existing.name,
                  name: nextName,
                },
                meta,
              );
            }

            // entity === 'category'
            if (!target) {
              const trimmed = name?.trim();
              if (!trimmed) {
                throw new Error(
                  'name is required when creating a CSP category.',
                );
              }
              if (!group) {
                throw new Error(
                  'group is required when creating a CSP category.',
                );
              }
              const resolvedGroup = resolveNamedEntity(
                cspGroups,
                group,
                'CSP category group',
              );
              const id = await actualApi.createCspCategory({
                name: trimmed,
                groupId: resolvedGroup.id,
              });
              if (amortized_over_months !== undefined) {
                await actualApi.updateCspCategory({
                  id,
                  name: trimmed,
                  group: resolvedGroup.id,
                  moving_average_months: amortized_over_months,
                });
              }
              return toJsonContent(
                {
                  created: true,
                  entity: 'csp_category',
                  id,
                  name: trimmed,
                  group_id: resolvedGroup.id,
                  group_name: resolvedGroup.name,
                  amortized_over_months: amortized_over_months ?? null,
                },
                meta,
              );
            }

            const cspCategories = await actualApi.getCspCategories();
            const existing = resolveNamedEntity(
              cspCategories,
              target,
              'CSP category',
            );
            const nextGroupId = group
              ? resolveNamedEntity(cspGroups, group, 'CSP category group').id
              : existing.group;
            const nextName = name !== undefined ? name.trim() : existing.name;
            const nextMovingAvg =
              amortized_over_months !== undefined
                ? amortized_over_months
                : (existing.moving_average_months ?? null);

            await actualApi.updateCspCategory({
              ...existing,
              name: nextName,
              group: nextGroupId,
              moving_average_months: nextMovingAvg,
            });

            return toJsonContent(
              {
                updated: true,
                entity: 'csp_category',
                id: existing.id,
                previous_name: existing.name,
                name: nextName,
                group_id: nextGroupId,
                amortized_over_months: nextMovingAvg,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 13. delete_category
  server.registerTool(
    'delete_category',
    {
      title: 'Delete Category or Group (Standard or CSP)',
      description:
        'Deletes a standard or Conscious Spending Plan (CSP) category or category group. For standard categories/groups, optionally provide `transfer_category` to reassign existing transactions.',
      inputSchema: {
        taxonomy: z.enum(['standard', 'csp']),
        entity: z.enum(['category', 'group']),
        target: z.string().describe('Category or group ID or exact name.'),
        transfer_category: z
          .string()
          .optional()
          .describe(
            'Optional target standard category ID or name to reassign transactions to (only applies to `taxonomy: "standard"`).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ taxonomy, entity, target, transfer_category, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            if (taxonomy === 'csp') {
              if (entity === 'group') {
                const groups = await actualApi.getCspCategoryGroups();
                const resolved = resolveNamedEntity(
                  groups,
                  target,
                  'CSP category group',
                );
                await actualApi.deleteCspCategoryGroup(resolved.id);
                return toJsonContent(
                  {
                    deleted: true,
                    taxonomy,
                    entity,
                    id: resolved.id,
                    name: resolved.name,
                  },
                  meta,
                );
              }

              const cats = await actualApi.getCspCategories();
              const resolved = resolveNamedEntity(cats, target, 'CSP category');
              await actualApi.deleteCspCategory(resolved.id);
              return toJsonContent(
                {
                  deleted: true,
                  taxonomy,
                  entity,
                  id: resolved.id,
                  name: resolved.name,
                },
                meta,
              );
            }

            const stdCategories = await actualApi.getCategories({
              hidden: true,
            });
            let transferCategoryId: string | undefined;
            if (transfer_category) {
              transferCategoryId = resolveNamedEntity(
                stdCategories,
                transfer_category,
                'transfer category',
              ).id;
            }

            if (entity === 'group') {
              const groups = await actualApi.getCategoryGroups({
                hidden: true,
              });
              const resolved = resolveNamedEntity(
                groups,
                target,
                'category group',
              );
              await actualApi.deleteCategoryGroup(
                resolved.id,
                transferCategoryId,
              );
              return toJsonContent(
                {
                  deleted: true,
                  taxonomy,
                  entity,
                  id: resolved.id,
                  name: resolved.name,
                  transfer_category_id: transferCategoryId ?? null,
                },
                meta,
              );
            }

            const resolved = resolveNamedEntity(
              stdCategories,
              target,
              'standard category',
            );
            await actualApi.deleteCategory(resolved.id, transferCategoryId);
            return toJsonContent(
              {
                deleted: true,
                taxonomy,
                entity,
                id: resolved.id,
                name: resolved.name,
                transfer_category_id: transferCategoryId ?? null,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 14. update_or_delete_rule
  server.registerTool(
    'update_or_delete_rule',
    {
      title: 'Update or Delete Transaction Rule',
      description:
        'Updates an existing transaction rule by ID (replacing its stage/conditions/actions) or deletes a rule by ID. Use `list_rules` first to inspect existing rule IDs.',
      inputSchema: {
        action: z.enum(['update', 'delete']),
        rule_id: z.string().describe('Rule ID from `list_rules`.'),
        stage: z.enum(['pre', 'post']).nullable().optional(),
        conditions_op: z.enum(['and', 'or']).optional(),
        conditions: z
          .array(
            z.object({
              field: z.enum([
                'imported_payee',
                'payee',
                'notes',
                'category',
                'csp_category',
                'account',
                'amount',
                'date',
              ]),
              op: RULE_CONDITION_OP,
              value: z.union([
                z.string(),
                z.number(),
                z.array(z.string()),
                z.null(),
              ]),
            }),
          )
          .min(1)
          .optional(),
        actions: z
          .array(
            z.object({
              op: z.enum(['set', 'append-notes', 'prepend-notes']).optional(),
              field: z.enum([
                'payee',
                'category',
                'csp_category',
                'notes',
                'cleared',
              ]),
              value: z.union([z.string(), z.boolean(), z.null()]),
            }),
          )
          .min(1)
          .optional(),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({
      action,
      rule_id,
      stage,
      conditions_op,
      conditions,
      actions,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            if (action === 'delete') {
              await actualApi.deleteRule(rule_id);
              return toJsonContent({ deleted: true, rule_id }, meta);
            }

            const rules = await actualApi.getRules();
            const existing = rules.find(r => r.id === rule_id);
            if (!existing) {
              throw new Error(`Rule "${rule_id}" was not found.`);
            }

            const lookups = await loadLookupMaps(actualApi);
            const cspList = [...lookups.cspCategoryById.values()];

            const resolveFieldValue = async (
              field: string,
              value: unknown,
              createPayeeIfMissing: boolean,
            ): Promise<unknown> => {
              if (value === null || typeof value !== 'string') {
                if (field === 'amount' && typeof value === 'number') {
                  return amountToCents(value);
                }
                return value;
              }
              if (field === 'category') {
                return resolveNamedEntity(
                  lookups.categories,
                  value,
                  'standard category',
                ).id;
              }
              if (field === 'csp_category') {
                return resolveNamedEntity(cspList, value, 'CSP category').id;
              }
              if (field === 'account') {
                return resolveNamedEntity(lookups.accounts, value, 'account')
                  .id;
              }
              if (field === 'payee') {
                const match = lookups.payees.find(
                  p =>
                    p.id === value ||
                    p.name.toLowerCase() === value.trim().toLowerCase(),
                );
                if (match) return match.id;
                if (createPayeeIfMissing) {
                  return await actualApi.createPayee({ name: value.trim() });
                }
                throw new Error(`No payee found matching "${value}".`);
              }
              return value;
            };

            const nextConditions = conditions
              ? await Promise.all(
                  conditions.map(async c => ({
                    field: c.field,
                    op: c.op,
                    value:
                      c.op === 'is' || c.op === 'isNot'
                        ? await resolveFieldValue(c.field, c.value, false)
                        : c.field === 'amount' && typeof c.value === 'number'
                          ? amountToCents(c.value)
                          : c.value,
                  })),
                )
              : existing.conditions;

            const nextActions = actions
              ? await Promise.all(
                  actions.map(async a => ({
                    op: a.op ?? 'set',
                    field: a.field,
                    value: await resolveFieldValue(a.field, a.value, true),
                  })),
                )
              : existing.actions;

            const updated = await actualApi.updateRule({
              id: rule_id,
              stage: stage !== undefined ? stage : existing.stage,
              conditionsOp: conditions_op ?? existing.conditionsOp,
              conditions: nextConditions,
              actions: nextActions,
            } as unknown as Parameters<typeof actualApi.updateRule>[0]);

            return toJsonContent({ updated: true, rule: updated }, meta);
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 15. manage_schedule
  server.registerTool(
    'manage_schedule',
    {
      title: 'Create, Update, or Delete Schedule',
      description:
        'Creates, updates, or deletes a recurring bill/income schedule. Amounts are signed major currency units (negative = outflow, positive = inflow).',
      inputSchema: {
        action: z.enum(['create', 'update', 'delete']),
        schedule_id: z
          .string()
          .optional()
          .describe('Schedule ID (required for `update` and `delete`).'),
        name: z.string().optional().describe('Schedule display name.'),
        account: z
          .string()
          .nullable()
          .optional()
          .describe('Account ID or name.'),
        payee: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Payee ID or name (creates payee if missing on create/update).',
          ),
        amount: z
          .union([z.number(), z.object({ num1: z.number(), num2: z.number() })])
          .optional()
          .describe(
            'Signed amount in major currency units (or `{ num1, num2 }` range when `amount_op` is `isbetween`).',
          ),
        amount_op: z.enum(['is', 'isapprox', 'isbetween']).optional(),
        date: z
          .union([z.string(), RECUR_CONFIG_SCHEMA])
          .optional()
          .describe(
            'Single date (`YYYY-MM-DD`) or recurrence object `{ frequency, start, interval?, endMode?, ... }` (required for `create`).',
          ),
        posts_transaction: z
          .boolean()
          .optional()
          .describe('Whether Actual auto-posts the transaction on due dates.'),
        completed: z
          .boolean()
          .optional()
          .describe('Mark schedule completed (only on `update`).'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async params => {
      try {
        if (typeof params.date === 'string' && !isValidDate(params.date)) {
          throw new Error('date string must be in YYYY-MM-DD format.');
        }

        const auth = resolveAuthForBudget(context, params.budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            if (params.action === 'delete') {
              if (!params.schedule_id) {
                throw new Error(
                  'schedule_id is required to delete a schedule.',
                );
              }
              await actualApi.deleteSchedule(params.schedule_id);
              return toJsonContent(
                { deleted: true, schedule_id: params.schedule_id },
                meta,
              );
            }

            const [accounts, payees] = await Promise.all([
              actualApi.getAccounts(),
              actualApi.getPayees(),
            ]);

            let accountId: string | null | undefined;
            if (params.account !== undefined) {
              accountId =
                params.account === null || params.account === ''
                  ? null
                  : resolveNamedEntity(accounts, params.account, 'account').id;
            }

            let payeeId: string | null | undefined;
            if (params.payee !== undefined) {
              if (params.payee === null || params.payee === '') {
                payeeId = null;
              } else {
                const match = payees.find(
                  p =>
                    p.id === params.payee ||
                    p.name.toLowerCase() === params.payee!.trim().toLowerCase(),
                );
                payeeId = match
                  ? match.id
                  : await actualApi.createPayee({ name: params.payee.trim() });
              }
            }

            const resolvedAmount =
              params.amount === undefined
                ? undefined
                : typeof params.amount === 'number'
                  ? amountToCents(params.amount)
                  : {
                      num1: amountToCents(params.amount.num1),
                      num2: amountToCents(params.amount.num2),
                    };

            if (params.action === 'create') {
              if (!params.date) {
                throw new Error('date is required when creating a schedule.');
              }
              const payload = {
                ...(params.name ? { name: params.name.trim() } : {}),
                ...(accountId !== undefined ? { account: accountId } : {}),
                ...(payeeId !== undefined ? { payee: payeeId } : {}),
                ...(resolvedAmount !== undefined
                  ? { amount: resolvedAmount }
                  : {}),
                amountOp: params.amount_op ?? 'is',
                date: params.date,
                posts_transaction: params.posts_transaction ?? false,
              };
              const id = await actualApi.createSchedule(
                payload as unknown as Parameters<
                  typeof actualApi.createSchedule
                >[0],
              );
              return toJsonContent(
                { created: true, schedule_id: id, schedule: payload },
                meta,
              );
            }

            // action === 'update'
            if (!params.schedule_id) {
              throw new Error('schedule_id is required to update a schedule.');
            }
            const fields: Record<string, unknown> = {};
            if (params.name !== undefined) fields.name = params.name.trim();
            if (accountId !== undefined) fields.account = accountId;
            if (payeeId !== undefined) fields.payee = payeeId;
            if (resolvedAmount !== undefined) fields.amount = resolvedAmount;
            if (params.amount_op !== undefined) {
              fields.amountOp = params.amount_op;
            }
            if (params.date !== undefined) fields.date = params.date;
            if (params.posts_transaction !== undefined) {
              fields.posts_transaction = params.posts_transaction;
            }
            if (params.completed !== undefined) {
              fields.completed = params.completed;
            }
            if (Object.keys(fields).length === 0) {
              throw new Error('Provide at least one field to update.');
            }

            await actualApi.updateSchedule(
              params.schedule_id,
              fields as unknown as Parameters<
                typeof actualApi.updateSchedule
              >[1],
            );
            return toJsonContent(
              {
                updated: true,
                schedule_id: params.schedule_id,
                applied_fields: fields,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 16. manage_tag
  server.registerTool(
    'manage_tag',
    {
      title: 'Create, Update, or Delete Tag',
      description:
        'Creates, updates (color/description/name), or deletes a `#tag` label.',
      inputSchema: {
        action: z.enum(['create', 'update', 'delete']),
        tag: z
          .string()
          .min(1)
          .describe('Tag ID or tag name (without leading `#`).'),
        new_tag: z
          .string()
          .min(1)
          .optional()
          .describe('New tag name when renaming via `update`.'),
        color: z
          .string()
          .nullable()
          .optional()
          .describe('Hex color (e.g. `#6b5ce7`) or null to clear.'),
        description: z.string().nullable().optional(),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_DESTRUCTIVE_ANNOTATIONS,
    },
    async ({ action, tag, new_tag, color, description, budget_id }) => {
      try {
        const cleanTag = tag.trim().replace(/^#/, '');
        if (!cleanTag) {
          throw new Error('tag must not be empty.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            if (action === 'create') {
              const id = await actualApi.createTag({
                tag: cleanTag,
                color: color ?? null,
                description: description ?? null,
              });
              return toJsonContent(
                {
                  created: true,
                  tag: {
                    id,
                    tag: cleanTag,
                    color: color ?? null,
                    description: description ?? null,
                  },
                },
                meta,
              );
            }

            const tags = await actualApi.getTags();
            const existing = tags.find(
              t =>
                t.id === cleanTag ||
                t.tag.toLowerCase() === cleanTag.toLowerCase(),
            );
            if (!existing) {
              throw new Error(`No tag found matching "${tag}".`);
            }

            if (action === 'delete') {
              await actualApi.deleteTag(existing.id);
              return toJsonContent(
                { deleted: true, tag_id: existing.id, tag: existing.tag },
                meta,
              );
            }

            const fields: {
              tag?: string;
              color?: string | null;
              description?: string | null;
            } = {};
            if (new_tag !== undefined) {
              fields.tag = new_tag.trim().replace(/^#/, '');
            }
            if (color !== undefined) fields.color = color;
            if (description !== undefined) fields.description = description;
            if (Object.keys(fields).length === 0) {
              throw new Error('Provide at least one field to update.');
            }
            await actualApi.updateTag(existing.id, fields);
            return toJsonContent(
              {
                updated: true,
                tag_id: existing.id,
                previous_tag: existing.tag,
                applied_fields: fields,
              },
              meta,
            );
          },
          { mutates: true },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );
}
