import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BudgetRunner } from './budget-engine';
import {
  amountToCents,
  centsToAmount,
  currentMonth,
  isValidDate,
  isValidMonth,
} from './csp-math';
import {
  budgetIdSchema,
  loadLookupMaps,
  resolveAuthForBudget,
  resolveNamedEntity,
  toErrorContent,
  toJsonContent,
  WRITE_IDEMPOTENT_ANNOTATIONS,
  WRITE_NON_IDEMPOTENT_ANNOTATIONS,
} from './shared-helpers';
import type { AqlResult, McpServerContext, TxRow } from './shared-helpers';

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

export function registerWriteTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // 1. update_transaction
  server.registerTool(
    'update_transaction',
    {
      title: 'Update Transaction',
      description:
        'Updates fields on an existing transaction: standard category (ID or name, or null to clear), CSP category (ID or name, or null to clear), payee name, notes, cleared status, date, or amount (in major currency units). Syncs changes back to the server immediately.',
      inputSchema: {
        transaction_id: z.string().describe('Transaction ID to update.'),
        category: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Standard category ID or name (pass null to clear category).',
          ),
        csp_category: z
          .string()
          .nullable()
          .optional()
          .describe(
            'CSP category ID or name (pass null to clear csp_category).',
          ),
        payee_name: z
          .string()
          .optional()
          .describe('Payee name (will match existing or create a new payee).'),
        notes: z.string().nullable().optional(),
        cleared: z.boolean().optional(),
        date: z.string().optional().describe('New date in YYYY-MM-DD format.'),
        amount: z
          .number()
          .optional()
          .describe(
            'New signed amount in major currency units (negative = outflow, positive = inflow).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async params => {
      try {
        if (params.date && !isValidDate(params.date)) {
          throw new Error('date must be in YYYY-MM-DD format.');
        }

        const auth = resolveAuthForBudget(context, params.budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const lookups = await loadLookupMaps(actualApi);
            const existingRes = (await actualApi.aqlQuery(
              actualApi
                .q('transactions')
                .filter({ id: params.transaction_id })
                .select([
                  'id',
                  'date',
                  'amount',
                  'account',
                  'payee',
                  'category',
                  'csp_category',
                  'notes',
                  'cleared',
                ]),
            )) as AqlResult<TxRow>;
            const before = existingRes?.data?.[0];
            if (!before) {
              throw new Error(
                `Transaction "${params.transaction_id}" was not found.`,
              );
            }

            const fields: Record<string, unknown> = {};

            if (params.category !== undefined) {
              if (params.category === null || params.category === '') {
                fields.category = null;
              } else {
                const resolved = resolveNamedEntity(
                  lookups.categories,
                  params.category,
                  'standard category',
                );
                fields.category = resolved.id;
              }
            }

            if (params.csp_category !== undefined) {
              if (params.csp_category === null || params.csp_category === '') {
                fields.csp_category = null;
              } else {
                const resolved = resolveNamedEntity(
                  [...lookups.cspCategoryById.values()],
                  params.csp_category,
                  'CSP category',
                );
                fields.csp_category = resolved.id;
              }
            }

            if (params.payee_name !== undefined) {
              const trimmed = params.payee_name.trim();
              const existingPayee = lookups.payees.find(
                p => p.name.toLowerCase() === trimmed.toLowerCase(),
              );
              if (existingPayee) {
                fields.payee = existingPayee.id;
              } else {
                fields.payee = await actualApi.createPayee({ name: trimmed });
              }
            }

            if (params.notes !== undefined) {
              fields.notes = params.notes ?? '';
            }
            if (params.cleared !== undefined) {
              fields.cleared = params.cleared;
            }
            if (params.date !== undefined) {
              fields.date = params.date;
            }
            if (params.amount !== undefined) {
              fields.amount = amountToCents(params.amount);
            }

            if (Object.keys(fields).length === 0) {
              throw new Error('At least one field to update must be provided.');
            }

            await actualApi.updateTransaction(params.transaction_id, fields);

            return toJsonContent(
              {
                updated: true,
                transaction_id: params.transaction_id,
                before: {
                  date: before.date,
                  amount: centsToAmount(before.amount),
                  category: before.category
                    ? (lookups.categoryById.get(before.category)?.name ??
                      before.category)
                    : null,
                  csp_category: before.csp_category
                    ? (lookups.cspCategoryById.get(before.csp_category)?.name ??
                      before.csp_category)
                    : null,
                  notes: before.notes ?? null,
                  cleared: Boolean(before.cleared),
                },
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

  // 2. bulk_categorize_transactions
  server.registerTool(
    'bulk_categorize_transactions',
    {
      title: 'Bulk Categorize Transactions',
      description:
        'Batch-updates standard category, CSP category, and/or notes on multiple transactions at once. Supports `dry_run: true` to preview every change before committing.',
      inputSchema: {
        updates: z
          .array(
            z.object({
              transaction_id: z.string(),
              category: z.string().nullable().optional(),
              csp_category: z.string().nullable().optional(),
              notes: z.string().nullable().optional(),
            }),
          )
          .min(1)
          .max(100)
          .describe('List of transaction categorization updates (max 100).'),
        dry_run: z
          .boolean()
          .optional()
          .describe(
            'When true, validates and previews all changes without modifying the budget (default: false).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ updates, dry_run = false, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const lookups = await loadLookupMaps(actualApi);
            const cspList = [...lookups.cspCategoryById.values()];

            const resolvedPlan = updates.map(item => {
              const fields: Record<string, unknown> = {};
              let categoryName: string | null | undefined;
              let cspCategoryName: string | null | undefined;

              if (item.category !== undefined) {
                if (item.category === null || item.category === '') {
                  fields.category = null;
                  categoryName = null;
                } else {
                  const cat = resolveNamedEntity(
                    lookups.categories,
                    item.category,
                    'standard category',
                  );
                  fields.category = cat.id;
                  categoryName = cat.name;
                }
              }

              if (item.csp_category !== undefined) {
                if (item.csp_category === null || item.csp_category === '') {
                  fields.csp_category = null;
                  cspCategoryName = null;
                } else {
                  const cspCat = resolveNamedEntity(
                    cspList,
                    item.csp_category,
                    'CSP category',
                  );
                  fields.csp_category = cspCat.id;
                  cspCategoryName = cspCat.name;
                }
              }

              if (item.notes !== undefined) {
                fields.notes = item.notes ?? '';
              }

              return {
                transaction_id: item.transaction_id,
                fields,
                category_name: categoryName,
                csp_category_name: cspCategoryName,
              };
            });

            if (dry_run) {
              return toJsonContent(
                {
                  dry_run: true,
                  planned_count: resolvedPlan.length,
                  preview: resolvedPlan,
                },
                meta,
              );
            }

            for (const entry of resolvedPlan) {
              if (Object.keys(entry.fields).length > 0) {
                await actualApi.updateTransaction(
                  entry.transaction_id,
                  entry.fields,
                );
              }
            }

            return toJsonContent(
              {
                dry_run: false,
                updated_count: resolvedPlan.length,
                updates: resolvedPlan,
              },
              meta,
            );
          },
          { mutates: !dry_run },
        );
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 3. add_transaction
  server.registerTool(
    'add_transaction',
    {
      title: 'Add Transaction',
      description:
        'Adds a new transaction to an account (resolving account, standard category, and CSP category by ID or name). Amount is in major currency units (negative = outflow/expense, positive = inflow/refund/income).',
      inputSchema: {
        account: z.string().describe('Account ID or name.'),
        date: z.string().describe('Transaction date in YYYY-MM-DD format.'),
        amount: z
          .number()
          .describe(
            'Signed amount in major currency units (e.g. -24.50 for a $24.50 expense, +50 for a $50 refund).',
          ),
        payee_name: z.string().optional().describe('Merchant or payee name.'),
        category: z
          .string()
          .optional()
          .describe('Optional standard category ID or name.'),
        csp_category: z
          .string()
          .optional()
          .describe('Optional CSP category ID or name.'),
        notes: z.string().optional(),
        cleared: z
          .boolean()
          .optional()
          .describe('Whether the transaction is cleared (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_NON_IDEMPOTENT_ANNOTATIONS,
    },
    async params => {
      try {
        if (!isValidDate(params.date)) {
          throw new Error('date must be in YYYY-MM-DD format.');
        }

        const auth = resolveAuthForBudget(context, params.budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const lookups = await loadLookupMaps(actualApi);
            const account = resolveNamedEntity(
              lookups.accounts,
              params.account,
              'account',
            );

            const category = params.category
              ? resolveNamedEntity(
                  lookups.categories,
                  params.category,
                  'standard category',
                )
              : null;

            const cspCategory = params.csp_category
              ? resolveNamedEntity(
                  [...lookups.cspCategoryById.values()],
                  params.csp_category,
                  'CSP category',
                )
              : null;

            const txInput: Record<string, unknown> = {
              date: params.date,
              amount: amountToCents(params.amount),
              payee_name: params.payee_name?.trim() || undefined,
              category: category?.id,
              csp_category: cspCategory?.id,
              notes: params.notes,
              cleared: params.cleared ?? false,
            };

            await actualApi.addTransactions(account.id, [
              txInput as Parameters<
                typeof actualApi.addTransactions
              >[1][number],
            ]);

            return toJsonContent(
              {
                added: true,
                account_id: account.id,
                account_name: account.name,
                date: params.date,
                amount: params.amount,
                payee_name: params.payee_name ?? null,
                category_name: category?.name ?? null,
                csp_category_name: cspCategory?.name ?? null,
                notes: params.notes ?? null,
                cleared: params.cleared ?? false,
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

  // 4. set_csp_target
  server.registerTool(
    'set_csp_target',
    {
      title: 'Set CSP Planned Target',
      description:
        'Sets (or clears with null) the Conscious Spending Plan planned target for a CSP category starting in a given month (YYYY-MM). CSP targets carry forward to future months until changed. Amount is a non-negative number in major currency units.',
      inputSchema: {
        csp_category: z.string().describe('CSP category ID or name.'),
        month: z
          .string()
          .optional()
          .describe('Month in YYYY-MM format (defaults to current month).'),
        amount: z
          .number()
          .min(0)
          .nullable()
          .describe(
            'Planned monthly target in major currency units (e.g. 600 for $600), or null to remove the override for this month.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ csp_category, month, amount, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const lookups = await loadLookupMaps(actualApi);
            const resolved = resolveNamedEntity(
              [...lookups.cspCategoryById.values()],
              csp_category,
              'CSP category',
            );

            const previousTargets = await actualApi.getCspTargets(targetMonth);
            const previousAmount =
              previousTargets[resolved.id] !== undefined
                ? centsToAmount(previousTargets[resolved.id])
                : null;

            const cents =
              amount === null ? null : amountToCents(Math.abs(amount));
            await actualApi.setCspTarget(resolved.id, targetMonth, cents);

            return toJsonContent(
              {
                updated: true,
                month: targetMonth,
                csp_category_id: resolved.id,
                csp_category_name: resolved.name,
                previous_target: previousAmount,
                new_target: amount,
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

  // 5. set_category_note
  server.registerTool(
    'set_category_note',
    {
      title: 'Set Category or Budget Month Note',
      description:
        'Sets a note for a standard/CSP category in a given month (YYYY-MM, carries forward to later months) or for the monthly budget summary (when `category` is omitted).',
      inputSchema: {
        note: z.string().describe('Note text (pass empty string to clear).'),
        month: z
          .string()
          .optional()
          .describe('Month in YYYY-MM format (defaults to current month).'),
        category: z
          .string()
          .optional()
          .describe(
            'Standard or CSP category ID/name. Omit to update the monthly budget summary note (`budget-YYYY-MM`).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({ note, month, category, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            let noteId = `budget-${targetMonth}`;
            let targetLabel = `Budget summary (${targetMonth})`;

            if (category) {
              const lookups = await loadLookupMaps(actualApi);
              const allEntities = [
                ...lookups.categories.map(c => ({ id: c.id, name: c.name })),
                ...[...lookups.cspCategoryById.values()].map(c => ({
                  id: c.id,
                  name: c.name,
                })),
              ];
              const resolved = resolveNamedEntity(
                allEntities,
                category,
                'category',
              );
              noteId = `${resolved.id}-${targetMonth}`;
              targetLabel = `${resolved.name} (${targetMonth})`;
            }

            await actualApi.updateNote(noteId, note);

            return toJsonContent(
              {
                updated: true,
                note_id: noteId,
                target: targetLabel,
                note,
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

  // 6. create_rule
  server.registerTool(
    'create_rule',
    {
      title: 'Create Transaction Rule',
      description:
        'Creates a new Actual Budget categorization/automation rule. Supports both standard `category` and `csp_category` actions, and automatically resolves payee, account, category, and CSP category names to IDs.',
      inputSchema: {
        stage: z
          .enum(['pre', 'post'])
          .nullable()
          .optional()
          .describe('Rule stage: "pre", "post", or null for default (null).'),
        conditions_op: z
          .enum(['and', 'or'])
          .optional()
          .describe('Combine conditions with "and" (default) or "or".'),
        conditions: z
          .array(
            z.object({
              field: z.enum([
                'imported_payee',
                'payee',
                'account',
                'notes',
                'amount',
                'category',
                'csp_category',
                'date',
              ]),
              op: RULE_CONDITION_OP,
              value: z.union([z.string(), z.number(), z.array(z.string())]),
            }),
          )
          .min(1),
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
          .min(1),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_NON_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      stage = null,
      conditions_op = 'and',
      conditions,
      actions,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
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
                const existing = lookups.payees.find(
                  p =>
                    p.id === value ||
                    p.name.toLowerCase() === value.trim().toLowerCase(),
                );
                if (existing) return existing.id;
                if (createPayeeIfMissing) {
                  return await actualApi.createPayee({ name: value.trim() });
                }
                throw new Error(`No payee found matching "${value}".`);
              }
              return value;
            };

            const resolvedConditions = await Promise.all(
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
            );

            const resolvedActions = await Promise.all(
              actions.map(async a => ({
                op: a.op ?? 'set',
                field: a.field,
                value: await resolveFieldValue(a.field, a.value, true),
              })),
            );

            const created = await actualApi.createRule({
              stage,
              conditionsOp: conditions_op,
              conditions: resolvedConditions,
              actions: resolvedActions,
            } as unknown as Parameters<typeof actualApi.createRule>[0]);

            return toJsonContent(
              {
                created: true,
                rule: created,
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

  // 7. run_bank_sync
  server.registerTool(
    'run_bank_sync',
    {
      title: 'Run Bank Sync',
      description:
        'Triggers a live bank sync (SimpleFIN / GoCardless / Plaid / Enable Banking) for one account (by ID or name) or all linked accounts, then pushes any newly imported transactions to the server.',
      inputSchema: {
        account: z
          .string()
          .optional()
          .describe(
            'Optional account ID or name. Omit to sync all linked accounts.',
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
    async ({ account, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            let accountId: string | undefined;
            let accountName: string | undefined;
            if (account) {
              const accounts = await actualApi.getAccounts();
              const resolved = resolveNamedEntity(accounts, account, 'account');
              accountId = resolved.id;
              accountName = resolved.name;
            }

            const result = await actualApi.runBankSync(
              accountId ? { accountId } : undefined,
            );

            return toJsonContent(
              {
                synced: true,
                account: accountName ?? 'all linked accounts',
                result: result ?? null,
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
