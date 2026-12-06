import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BudgetRunner } from './budget-engine';
import {
  centsToAmount,
  computeCspMonthSummary,
  computeCspNetWorth,
  currentMonth,
  getMonthEnd,
  getMonthStart,
  isValidMonth,
  monthRange,
  roundPct,
  subMonths,
} from './csp-math';
import type { CspCategoryGroupInput } from './csp-math';
import {
  budgetIdSchema,
  loadLookupMaps,
  parseCspAccountTypes,
  READ_ONLY_ANNOTATIONS,
  resolveAuthForBudget,
  resolveNamedEntity,
  toErrorContent,
  toJsonContent,
} from './shared-helpers';
import type { AqlResult, McpServerContext, TxRow } from './shared-helpers';

const MONTHLY_NOTE_REGEX = /^(.*)-(\d{4}-\d{2})$/;

function calculateAgeYears(birthDate: string | undefined): number | null {
  if (!birthDate) return null;
  const parsed = new Date(birthDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - parsed.getUTCFullYear();
  const monthDiff = now.getUTCMonth() - parsed.getUTCMonth();
  if (
    monthDiff < 0 ||
    (monthDiff === 0 && now.getUTCDate() < parsed.getUTCDate())
  ) {
    age--;
  }
  return age;
}

function daysBetween(dateA: string, dateB: string): number {
  const a = Date.parse(`${dateA}T00:00:00Z`);
  const b = Date.parse(`${dateB}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round(Math.abs(b - a) / 86_400_000);
}

function classifyCadence(avgGapDays: number): string {
  if (avgGapDays >= 5 && avgGapDays <= 9) return 'weekly';
  if (avgGapDays >= 12 && avgGapDays <= 17) return 'biweekly';
  if (avgGapDays >= 25 && avgGapDays <= 36) return 'monthly';
  if (avgGapDays >= 80 && avgGapDays <= 105) return 'quarterly';
  if (avgGapDays >= 165 && avgGapDays <= 200) return 'semiannual';
  if (avgGapDays >= 340 && avgGapDays <= 390) return 'annual';
  return `every ~${Math.round(avgGapDays)} days`;
}

export function registerAnalyticsTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // 1. get_csp_trends
  server.registerTool(
    'get_csp_trends',
    {
      title: 'Get Conscious Spending Plan Trends',
      description:
        'Compares multiple months of Conscious Spending Plan (CSP) performance (default: last 6 months, max 24): monthly income, group planned vs. amortized actual totals, net cash flow, savings/investment rate %, and top over/under-plan categories across the period.',
      inputSchema: {
        end_month: z
          .string()
          .optional()
          .describe(
            'Final month in YYYY-MM format (defaults to current month).',
          ),
        months: z
          .number()
          .int()
          .min(2)
          .max(24)
          .optional()
          .describe('Number of months to include (default: 6, max: 24).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ end_month, months = 6, budget_id }) => {
      try {
        const effectiveEnd = end_month ?? currentMonth();
        if (!isValidMonth(effectiveEnd)) {
          throw new Error('end_month must be in YYYY-MM format.');
        }
        const effectiveStart = subMonths(effectiveEnd, months - 1);
        const targetMonths = monthRange(effectiveStart, effectiveEnd);

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [cspGroupsRaw, accounts, prefs, budgetMonths, targetsByMonth] =
            await Promise.all([
              actualApi.getCspCategoryGroups(),
              actualApi.getAccounts(),
              actualApi.getPreferences(),
              actualApi.getBudgetMonths(),
              Promise.all(targetMonths.map(m => actualApi.getCspTargets(m))),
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

          const amortizedCats = groups
            .flatMap(g => g.categories)
            .filter(
              c =>
                c.moving_average_months != null && c.moving_average_months > 0,
            );

          let maxWindow = 12;
          for (const cat of amortizedCats) {
            if (
              cat.moving_average_months &&
              cat.moving_average_months > maxWindow
            ) {
              maxWindow = cat.moving_average_months;
            }
          }
          const earliestLookback =
            budgetMonths.length > 0
              ? budgetMonths[0]
              : subMonths(effectiveStart, maxWindow * 2);

          // Fetch all on-budget transactions from earliestLookback to end_month once
          const txRes = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                'account.offbudget': false,
                date: {
                  $gte: getMonthStart(earliestLookback),
                  $lte: getMonthEnd(effectiveEnd),
                },
              })
              .select(['csp_category', 'date', 'amount']),
          )) as AqlResult<{
            csp_category: string | null;
            date: string;
            amount: number;
          }>;

          const rawActualsByMonth = new Map<string, Record<string, number>>();
          const amortizedCategoryMonthlySumsCents: Record<
            string,
            Record<string, number>
          > = {};
          const amortizedCatIdSet = new Set(amortizedCats.map(c => c.id));

          for (const row of txRes?.data ?? []) {
            if (!row.csp_category) continue;
            const rowMonth = row.date.slice(0, 7);

            if (rowMonth >= effectiveStart && rowMonth <= effectiveEnd) {
              let monthMap = rawActualsByMonth.get(rowMonth);
              if (!monthMap) {
                monthMap = {};
                rawActualsByMonth.set(rowMonth, monthMap);
              }
              monthMap[row.csp_category] =
                (monthMap[row.csp_category] ?? 0) + row.amount;
            }

            if (amortizedCatIdSet.has(row.csp_category)) {
              if (!amortizedCategoryMonthlySumsCents[row.csp_category]) {
                amortizedCategoryMonthlySumsCents[row.csp_category] = {};
              }
              amortizedCategoryMonthlySumsCents[row.csp_category][rowMonth] =
                (amortizedCategoryMonthlySumsCents[row.csp_category][
                  rowMonth
                ] ?? 0) + row.amount;
            }
          }

          const accountTypes = parseCspAccountTypes(
            prefs as unknown as Record<string, unknown>,
          );

          const categoryAgg = new Map<
            string,
            {
              id: string;
              name: string;
              groupName: string;
              isIncome: boolean;
              totalPlanned: number;
              totalActual: number;
              monthsOverPlan: number;
            }
          >();

          const monthlySeries = targetMonths.map((month, idx) => {
            const summary = computeCspMonthSummary({
              month,
              groups,
              targetsCents: targetsByMonth[idx] ?? {},
              rawMonthActualsCents: rawActualsByMonth.get(month) ?? {},
              amortizedCategoryMonthlySumsCents,
              accountsAtMonthEnd: accounts.map(a => ({
                id: a.id,
                name: a.name,
                closed: Boolean(a.closed),
                offbudget: Boolean(a.offbudget),
                balanceCents: 0,
              })),
              accountTypes,
            });

            const groupTotals: Record<
              string,
              { planned: number; actual: number; pctOfIncome: number | null }
            > = {};

            for (const g of summary.groups) {
              groupTotals[g.name] = {
                planned: g.planned,
                actual: g.actual,
                pctOfIncome: g.actualPctOfIncome,
              };
              for (const c of g.categories) {
                let agg = categoryAgg.get(c.id);
                if (!agg) {
                  agg = {
                    id: c.id,
                    name: c.name,
                    groupName: g.name,
                    isIncome: g.isIncome,
                    totalPlanned: 0,
                    totalActual: 0,
                    monthsOverPlan: 0,
                  };
                  categoryAgg.set(c.id, agg);
                }
                agg.totalPlanned += c.planned;
                agg.totalActual += c.actual;
                if (!g.isIncome && c.planned > 0 && c.actual > c.planned) {
                  agg.monthsOverPlan += 1;
                }
              }
            }

            const investGroup = summary.groups.find(g =>
              g.name.toLowerCase().includes('invest'),
            );
            const investmentRatePct =
              summary.income.actual > 0 && investGroup
                ? roundPct((investGroup.actual / summary.income.actual) * 100)
                : null;

            return {
              month,
              income_planned: summary.income.planned,
              income_actual: summary.income.actual,
              net_cash_flow_planned: summary.netCashFlow.plannedNet,
              net_cash_flow_actual: summary.netCashFlow.actualNet,
              guilt_free_available: summary.netCashFlow.availableForGuiltFree,
              guilt_free_spent: summary.netCashFlow.guiltFreeSpent,
              investment_rate_pct: investmentRatePct,
              groups: groupTotals,
            };
          });

          const count = targetMonths.length;
          const expenseCategoryTrends = [...categoryAgg.values()]
            .filter(c => !c.isIncome)
            .map(c => {
              const avgPlanned =
                Math.round((c.totalPlanned / count) * 100) / 100;
              const avgActual = Math.round((c.totalActual / count) * 100) / 100;
              return {
                id: c.id,
                name: c.name,
                group: c.groupName,
                avg_planned: avgPlanned,
                avg_actual: avgActual,
                total_variance:
                  Math.round((c.totalActual - c.totalPlanned) * 100) / 100,
                months_over_plan: c.monthsOverPlan,
              };
            })
            .sort((a, b) => b.total_variance - a.total_variance);

          const avgIncome =
            Math.round(
              (monthlySeries.reduce((s, m) => s + m.income_actual, 0) / count) *
                100,
            ) / 100;
          const avgNetCashFlow =
            Math.round(
              (monthlySeries.reduce((s, m) => s + m.net_cash_flow_actual, 0) /
                count) *
                100,
            ) / 100;

          return toJsonContent(
            {
              start_month: effectiveStart,
              end_month: effectiveEnd,
              month_count: count,
              averages: {
                monthly_income_actual: avgIncome,
                monthly_net_cash_flow_actual: avgNetCashFlow,
              },
              monthly: monthlySeries,
              top_over_plan_categories: expenseCategoryTrends
                .filter(c => c.total_variance > 0)
                .slice(0, 8),
              top_under_plan_categories: [...expenseCategoryTrends]
                .filter(c => c.total_variance < 0)
                .sort((a, b) => a.total_variance - b.total_variance)
                .slice(0, 8),
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 2. get_retirement_context
  server.registerTool(
    'get_retirement_context',
    {
      title: 'Get Retirement & Monte Carlo Context',
      description:
        'Surfaces saved Monte Carlo retirement settings (`csp-monte-carlo-config`), household ages (from birthday prefs), current CSP investment & savings account balances, annual investment contributions (planned and trailing 12-month actual), and trailing 12-month living expenses (Fixed Costs + Guilt-Free) for retirement what-if modeling.',
      inputSchema: {
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const curMonth = currentMonth();
          const start12m = subMonths(curMonth, 11);

          const [accounts, prefs, cspGroups, curTargets] = await Promise.all([
            actualApi.getAccounts(),
            actualApi.getPreferences(),
            actualApi.getCspCategoryGroups(),
            actualApi.getCspTargets(curMonth),
          ]);

          const prefsRecord = prefs as unknown as Record<string, unknown>;
          const accountTypes = parseCspAccountTypes(prefsRecord);

          const openAccounts = accounts.filter(a => !a.closed);
          const balances = await Promise.all(
            openAccounts.map(a => actualApi.getAccountBalance(a.id)),
          );
          const netWorth = computeCspNetWorth(
            openAccounts.map((a, idx) => ({
              id: a.id,
              name: a.name,
              closed: false,
              offbudget: Boolean(a.offbudget),
              balanceCents: balances[idx] ?? 0,
            })),
            accountTypes,
            true,
          );

          // Trailing 12m on-budget transactions by CSP category
          const txRes = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                'account.offbudget': false,
                date: {
                  $gte: getMonthStart(start12m),
                  $lte: getMonthEnd(curMonth),
                },
              })
              .groupBy('csp_category')
              .select(['csp_category', { sum: { $sum: '$amount' } }]),
          )) as AqlResult<{ csp_category: string | null; sum: number }>;

          const actual12mByCatCents = new Map<string, number>();
          for (const row of txRes?.data ?? []) {
            if (row.csp_category) {
              actual12mByCatCents.set(row.csp_category, Math.abs(row.sum));
            }
          }

          let trailing12mFixedCents = 0;
          let trailing12mGuiltFreeCents = 0;
          let trailing12mInvestmentsCents = 0;
          let trailing12mIncomeCents = 0;
          let plannedAnnualInvestmentsCents = 0;

          for (const group of cspGroups) {
            const lower = group.name.toLowerCase();
            for (const cat of group.categories ?? []) {
              const actual12m = actual12mByCatCents.get(cat.id) ?? 0;
              if (lower.includes('income')) {
                trailing12mIncomeCents += actual12m;
              } else if (lower.includes('invest')) {
                trailing12mInvestmentsCents += actual12m;
                plannedAnnualInvestmentsCents +=
                  Math.abs(curTargets[cat.id] ?? 0) * 12;
              } else if (lower.includes('fixed')) {
                trailing12mFixedCents += actual12m;
              } else if (lower.includes('guilt') || lower.includes('fun')) {
                trailing12mGuiltFreeCents += actual12m;
              }
            }
          }

          let monteCarloConfig: unknown = null;
          const rawMc = prefsRecord['csp-monte-carlo-config'];
          if (typeof rawMc === 'string' && rawMc) {
            try {
              monteCarloConfig = JSON.parse(rawMc);
            } catch {
              monteCarloConfig = rawMc;
            }
          }

          const userBirthDate =
            typeof prefsRecord['csp-user-birth-date'] === 'string' &&
            prefsRecord['csp-user-birth-date'].trim()
              ? prefsRecord['csp-user-birth-date'].trim()
              : undefined;
          const spouseBirthDate =
            typeof prefsRecord['csp-spouse-birth-date'] === 'string' &&
            prefsRecord['csp-spouse-birth-date'].trim()
              ? prefsRecord['csp-spouse-birth-date'].trim()
              : undefined;
          const spouseName =
            typeof prefsRecord['csp-spouse-name'] === 'string' &&
            prefsRecord['csp-spouse-name'].trim()
              ? prefsRecord['csp-spouse-name'].trim()
              : undefined;

          const mcRecord =
            monteCarloConfig && typeof monteCarloConfig === 'object'
              ? (monteCarloConfig as Record<string, unknown>)
              : null;

          const parseBirthYear = (val: unknown): number | null => {
            if (typeof val === 'number' && Number.isFinite(val) && val > 1900) {
              return Math.trunc(val);
            }
            if (typeof val === 'string' && /^\d{4}/.test(val.trim())) {
              const n = Number(val.trim().slice(0, 4));
              return Number.isFinite(n) && n > 1900 ? n : null;
            }
            return null;
          };

          const userBirthYear =
            parseBirthYear(userBirthDate) ??
            parseBirthYear(prefsRecord['csp-user-birth-year']) ??
            parseBirthYear(mcRecord?.userBirthYear);
          const spouseBirthYear =
            parseBirthYear(spouseBirthDate) ??
            parseBirthYear(prefsRecord['csp-spouse-birth-year']) ??
            parseBirthYear(mcRecord?.spouseBirthYear);

          const currentCalendarYear = new Date().getFullYear();
          const userAge =
            calculateAgeYears(userBirthDate) ??
            (userBirthYear !== null
              ? currentCalendarYear - userBirthYear
              : null);
          const spouseAge =
            calculateAgeYears(spouseBirthDate) ??
            (spouseBirthYear !== null
              ? currentCalendarYear - spouseBirthYear
              : null);

          const trailingLivingExpenses = centsToAmount(
            trailing12mFixedCents + trailing12mGuiltFreeCents,
          );

          return toJsonContent(
            {
              as_of_month: curMonth,
              trailing_window: `${start12m} to ${curMonth}`,
              household: {
                user_birth_date: userBirthDate ?? null,
                user_birth_year: userBirthYear,
                user_age: userAge,
                spouse_name: spouseName ?? null,
                spouse_birth_date: spouseBirthDate ?? null,
                spouse_birth_year: spouseBirthYear,
                spouse_age: spouseAge,
              },
              portfolio: {
                investments_total: netWorth.investments,
                savings_total: netWorth.savings,
                assets_total: netWorth.assets,
                debt_total: netWorth.debt,
                total_net_worth: netWorth.totalNetWorth,
                investment_accounts:
                  netWorth.accountsByBucket?.investments ?? [],
              },
              annual_cash_flow_trailing_12m: {
                income: centsToAmount(trailing12mIncomeCents),
                fixed_costs: centsToAmount(trailing12mFixedCents),
                guilt_free: centsToAmount(trailing12mGuiltFreeCents),
                living_expenses_total: trailingLivingExpenses,
                monthly_living_expenses_avg:
                  Math.round((trailingLivingExpenses / 12) * 100) / 100,
                investments_actual: centsToAmount(trailing12mInvestmentsCents),
                investments_planned_annualized: centsToAmount(
                  plannedAnnualInvestmentsCents,
                ),
              },
              saved_monte_carlo_config: monteCarloConfig,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 3. list_uncategorized_transactions
  server.registerTool(
    'list_uncategorized_transactions',
    {
      title: 'List Uncategorized Transactions',
      description:
        'Lists non-transfer transactions missing a standard category, missing a CSP category, or missing either — ideal for quick triage in chat.',
      inputSchema: {
        missing: z
          .enum(['either', 'standard', 'csp', 'both'])
          .optional()
          .describe(
            'Which category field must be missing (default: "either").',
          ),
        include_offbudget: z
          .boolean()
          .optional()
          .describe('Include off-budget accounts (default: false).'),
        start_date: z
          .string()
          .optional()
          .describe('Optional inclusive start date (YYYY-MM-DD).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum rows to return (default: 50).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      missing = 'either',
      include_offbudget = false,
      start_date,
      limit = 50,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const lookups = await loadLookupMaps(actualApi);
          const filter: Record<string, unknown> = { tombstone: false };
          if (!include_offbudget) {
            filter['account.offbudget'] = false;
          }
          if (start_date) {
            filter.date = { $gte: start_date };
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
                'imported_payee',
                'category',
                'csp_category',
                'notes',
                'cleared',
                'transfer_id',
              ])
              .orderBy([{ date: 'desc' }, { id: 'desc' }]),
          )) as AqlResult<TxRow>;

          const matched = [];
          for (const row of res?.data ?? []) {
            if (row.transfer_id) continue;
            const missingStd = !row.category;
            const missingCsp = !row.csp_category;

            let matches = false;
            if (missing === 'either') matches = missingStd || missingCsp;
            else if (missing === 'standard') matches = missingStd;
            else if (missing === 'csp') matches = missingCsp;
            else if (missing === 'both') matches = missingStd && missingCsp;

            if (!matches) continue;

            const account = lookups.accountById.get(row.account);
            const payee = row.payee
              ? lookups.payeeById.get(row.payee)
              : undefined;
            const category = row.category
              ? lookups.categoryById.get(row.category)
              : undefined;
            const cspCategory = row.csp_category
              ? lookups.cspCategoryById.get(row.csp_category)
              : undefined;

            matched.push({
              id: row.id,
              date: row.date,
              amount: centsToAmount(row.amount),
              account_name: account?.name ?? null,
              payee_name: payee?.name ?? null,
              imported_payee: row.imported_payee ?? null,
              category_name: category?.name ?? null,
              csp_category_name: cspCategory?.name ?? null,
              missing_standard: missingStd,
              missing_csp: missingCsp,
              notes: row.notes ?? null,
              cleared: Boolean(row.cleared),
            });
          }

          return toJsonContent(
            {
              missing_filter: missing,
              total_uncategorized: matched.length,
              returned: Math.min(matched.length, limit),
              transactions: matched.slice(0, limit),
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 4. detect_recurring_charges
  server.registerTool(
    'detect_recurring_charges',
    {
      title: 'Detect Recurring Charges & Potential Duplicates',
      description:
        'Analyzes recent outflows (default: last 6 months) to identify recurring subscriptions/bills (with estimated cadence, average amount, and price drift) and flag potential duplicate charges (same payee & exact amount within 3 days).',
      inputSchema: {
        months: z
          .number()
          .int()
          .min(2)
          .max(24)
          .optional()
          .describe('Lookback window in months (default: 6).'),
        min_occurrences: z
          .number()
          .int()
          .min(2)
          .max(12)
          .optional()
          .describe(
            'Minimum charges from a payee to qualify as recurring (default: 2).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ months = 6, min_occurrences = 2, budget_id }) => {
      try {
        const curMonth = currentMonth();
        const startMonth = subMonths(curMonth, months - 1);
        const auth = resolveAuthForBudget(context, budget_id);

        return await runner.withBudget(auth, async (actualApi, meta) => {
          const lookups = await loadLookupMaps(actualApi);
          const res = (await actualApi.aqlQuery(
            actualApi
              .q('transactions')
              .filter({
                tombstone: false,
                'account.offbudget': false,
                date: {
                  $gte: getMonthStart(startMonth),
                  $lte: getMonthEnd(curMonth),
                },
              })
              .select([
                'id',
                'date',
                'amount',
                'account',
                'payee',
                'imported_payee',
                'category',
                'csp_category',
                'transfer_id',
              ])
              .orderBy([{ date: 'asc' }]),
          )) as AqlResult<TxRow>;

          const byPayee = new Map<string, TxRow[]>();
          for (const row of res?.data ?? []) {
            if (row.transfer_id || row.amount >= 0) continue;
            const payeeName =
              (row.payee ? lookups.payeeById.get(row.payee)?.name : null) ??
              row.imported_payee ??
              null;
            if (!payeeName) continue;
            const key = payeeName.trim().toLowerCase();
            const list = byPayee.get(key) ?? [];
            list.push(row);
            byPayee.set(key, list);
          }

          const recurring: Array<{
            payee: string;
            occurrences: number;
            estimated_cadence: string;
            avg_amount: number;
            latest_amount: number;
            first_amount: number;
            amount_change: number;
            latest_date: string;
            csp_category: string | null;
          }> = [];

          const potentialDuplicates: Array<{
            payee: string;
            amount: number;
            dates: [string, string];
            transaction_ids: [string, string];
          }> = [];

          for (const rows of byPayee.values()) {
            const firstRow = rows[0];
            const payeeName =
              (firstRow.payee
                ? lookups.payeeById.get(firstRow.payee)?.name
                : null) ??
              firstRow.imported_payee ??
              'Unknown';

            // Flag potential duplicates (exact same amount within 3 days)
            for (let i = 1; i < rows.length; i++) {
              const prev = rows[i - 1];
              const curr = rows[i];
              if (
                prev.amount === curr.amount &&
                daysBetween(prev.date, curr.date) <= 3
              ) {
                potentialDuplicates.push({
                  payee: payeeName,
                  amount: centsToAmount(Math.abs(curr.amount)),
                  dates: [prev.date, curr.date],
                  transaction_ids: [prev.id, curr.id],
                });
              }
            }

            // Distinct-date charges for recurring subscription detection
            const distinctDates = rows.filter(
              (r, idx) =>
                idx === 0 || daysBetween(rows[idx - 1].date, r.date) >= 5,
            );
            if (distinctDates.length < min_occurrences) continue;

            const gaps: number[] = [];
            for (let i = 1; i < distinctDates.length; i++) {
              gaps.push(
                daysBetween(distinctDates[i - 1].date, distinctDates[i].date),
              );
            }
            const avgGap =
              gaps.reduce((sum, g) => sum + g, 0) / Math.max(1, gaps.length);
            const maxGapDeviation = Math.max(
              ...gaps.map(g => Math.abs(g - avgGap)),
            );

            // Consistent amount (within 25% of average) OR regular cadence (deviation <= 8 days)
            const amounts = distinctDates.map(r => Math.abs(r.amount));
            const avgCents =
              amounts.reduce((s, a) => s + a, 0) / amounts.length;
            const maxAmtRatio = Math.max(
              ...amounts.map(
                a => Math.abs(a - avgCents) / Math.max(1, avgCents),
              ),
            );

            const isRegularInterval =
              avgGap >= 6 && (gaps.length === 1 || maxGapDeviation <= 10);
            const isConsistentAmount = maxAmtRatio <= 0.25;

            if (isRegularInterval && isConsistentAmount) {
              const latest = distinctDates[distinctDates.length - 1];
              const first = distinctDates[0];
              const latestAmt = centsToAmount(Math.abs(latest.amount));
              const firstAmt = centsToAmount(Math.abs(first.amount));
              const cspName = latest.csp_category
                ? (lookups.cspCategoryById.get(latest.csp_category)?.name ??
                  null)
                : null;

              recurring.push({
                payee: payeeName,
                occurrences: distinctDates.length,
                estimated_cadence: classifyCadence(avgGap),
                avg_amount: centsToAmount(avgCents),
                latest_amount: latestAmt,
                first_amount: firstAmt,
                amount_change: Math.round((latestAmt - firstAmt) * 100) / 100,
                latest_date: latest.date,
                csp_category: cspName,
              });
            }
          }

          recurring.sort((a, b) => b.avg_amount - a.avg_amount);

          return toJsonContent(
            {
              window: `${startMonth} to ${curMonth}`,
              recurring_count: recurring.length,
              recurring_charges: recurring,
              potential_duplicates_count: potentialDuplicates.length,
              potential_duplicates: potentialDuplicates,
            },
            meta,
          );
        });
      } catch (err) {
        return toErrorContent(err);
      }
    },
  );

  // 5. get_category_notes
  server.registerTool(
    'get_category_notes',
    {
      title: 'Get Category & Budget Notes',
      description:
        'Reads monthly category notes (supporting carry-forward inheritance from prior months, just like the CSP/Budget UI) for a standard or CSP category, or reads the monthly budget summary note.',
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe(
            'Target month in YYYY-MM format (defaults to current month).',
          ),
        category: z
          .string()
          .optional()
          .describe(
            'Optional category ID or name (standard or CSP). If omitted, returns all active notes for the month plus the budget summary note.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ month, category, budget_id }) => {
      try {
        const targetMonth = month ?? currentMonth();
        if (!isValidMonth(targetMonth)) {
          throw new Error('month must be in YYYY-MM format.');
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const lookups = await loadLookupMaps(actualApi);
          const notesRes = (await actualApi.aqlQuery(
            actualApi.q('notes').select(['id', 'note']),
          )) as AqlResult<{ id: string; note: string | null }>;
          const allNotes = notesRes?.data ?? [];

          const resolveEffectiveMonthlyNote = (prefix: string) => {
            const matching = allNotes
              .map(n => {
                const match = MONTHLY_NOTE_REGEX.exec(n.id);
                if (!match || match[1] !== prefix) return null;
                return { month: match[2], note: n.note ?? '' };
              })
              .filter(
                (item): item is { month: string; note: string } =>
                  item !== null && item.month <= targetMonth,
              )
              .sort((a, b) => b.month.localeCompare(a.month));

            if (matching.length > 0 && matching[0].note.trim()) {
              return {
                note: matching[0].note,
                source_month: matching[0].month,
                is_inherited: matching[0].month !== targetMonth,
              };
            }

            const direct = allNotes.find(
              n => n.id === prefix && n.note?.trim(),
            );
            if (direct?.note) {
              return {
                note: direct.note,
                source_month: null,
                is_inherited: false,
              };
            }
            return null;
          };

          if (category) {
            const allEntities = [
              ...lookups.categories.map(c => ({
                id: c.id,
                name: c.name,
                taxonomy: 'standard' as const,
              })),
              ...[...lookups.cspCategoryById.values()].map(c => ({
                id: c.id,
                name: c.name,
                taxonomy: 'csp' as const,
              })),
            ];
            const resolved = resolveNamedEntity(
              allEntities,
              category,
              'category',
            );
            const effective = resolveEffectiveMonthlyNote(resolved.id);
            return toJsonContent(
              {
                month: targetMonth,
                category_id: resolved.id,
                category_name: resolved.name,
                taxonomy: resolved.taxonomy,
                ...(effective ?? {
                  note: null,
                  source_month: null,
                  is_inherited: false,
                }),
              },
              meta,
            );
          }

          const budgetNote =
            allNotes.find(n => n.id === `budget-${targetMonth}`)?.note ?? null;

          const categoryNotes: Array<{
            category_id: string;
            category_name: string;
            taxonomy: 'standard' | 'csp';
            note: string;
            source_month: string | null;
            is_inherited: boolean;
          }> = [];

          for (const cat of lookups.categories) {
            const eff = resolveEffectiveMonthlyNote(cat.id);
            if (eff) {
              categoryNotes.push({
                category_id: cat.id,
                category_name: cat.name,
                taxonomy: 'standard',
                ...eff,
              });
            }
          }
          for (const cat of lookups.cspCategoryById.values()) {
            const eff = resolveEffectiveMonthlyNote(cat.id);
            if (eff) {
              categoryNotes.push({
                category_id: cat.id,
                category_name: cat.name,
                taxonomy: 'csp',
                ...eff,
              });
            }
          }

          return toJsonContent(
            {
              month: targetMonth,
              budget_summary_note: budgetNote,
              category_notes_count: categoryNotes.length,
              category_notes: categoryNotes,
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
