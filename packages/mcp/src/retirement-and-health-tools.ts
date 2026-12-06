import { randomUUID } from 'node:crypto';

import {
  ALLOCATION_PRESETS,
  createMonteCarloContribution,
  createMonteCarloIncomeStream,
  createMonteCarloLumpSum,
  createMonteCarloPot,
  createMonteCarloSpendingPhase,
  getMonteCarloHorizonYears,
  monteCarloConfigFromMeta,
  PRESET_ASSET_WEIGHTS,
  runMonteCarloSimulation,
} from '@actual-app/core/shared/monte-carlo';
import type {
  MonteCarloConfig,
  MonteCarloContribution,
  MonteCarloIncomeStream,
  MonteCarloLumpSum,
  MonteCarloPot,
  MonteCarloSpendingPhase,
} from '@actual-app/core/shared/monte-carlo';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { BudgetApi, BudgetRunner } from './budget-engine';
import {
  amountToCents,
  centsToAmount,
  computeCspNetWorth,
  currentMonth,
  getMonthEnd,
  getMonthStart,
  isValidDate,
  roundPct,
  subMonths,
} from './csp-math';
import {
  budgetIdSchema,
  parseCspAccountTypes,
  READ_ONLY_ANNOTATIONS,
  resolveAuthForBudget,
  resolveNamedEntity,
  toErrorContent,
  toJsonContent,
  WRITE_IDEMPOTENT_ANNOTATIONS,
  WRITE_NON_IDEMPOTENT_ANNOTATIONS,
} from './shared-helpers';
import type { AqlResult, McpServerContext } from './shared-helpers';

const ALLOCATION_PRESET_SCHEMA = z.enum([
  'equity-100',
  'equity-80',
  'equity-60',
  'equity-40',
  'cash',
  'custom',
  'custom-mix',
]);

const RETURN_MODEL_SCHEMA = z.enum([
  'normal',
  'historical-bootstrap',
  'historical-block-bootstrap',
  'historical-sequence',
]);

const WITHDRAWAL_STRATEGY_SCHEMA = z.enum([
  'proportional',
  'sequential',
  'best-performer',
  'target-mix',
]);

const TAX_MODEL_SCHEMA = z.enum(['flat', 'bands']);

const TIMEPOINT_SCHEMA = z
  .number()
  .int()
  .min(0)
  .max(2200)
  .describe(
    'Age (e.g. 52) or calendar year (e.g. 2051); automatically converted to match the config timeAxis.',
  );

const SINKING_FUND_REGEX =
  /\b(tuition|tax|taxes|wedding|vehicle|car|auto|travel|vacation|home|house|down\s*payment|repair|repairs|maintenance|medical|health|gift|gifts|sinking|annual|insurance|property|escrow|education|tech|electronics|furniture|baby|pet|moving)\b/i;

const EXCLUDED_EARMARK_CATEGORY_REGEX =
  /\b(transfer|transfers|credit\s*cards?|cc\s*payment|card\s*payment|n\/a|ignored|starting\s*balance|to\s*budget|off\s*budget)\b/i;

const EMERGENCY_OR_GENERAL_CASH_REGEX =
  /\b(emergency|checking|general|unallocated|main\s*savings|core\s*cash|buffer|reserve)\b/i;

const DEFAULT_LOCAL_TIMEZONE = process.env.TZ || 'America/Los_Angeles';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function todayLocalIso(
  now = new Date(),
  timeZone = DEFAULT_LOCAL_TIMEZONE,
): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function isYearAxis(
  config: Pick<MonteCarloConfig, 'timeAxis' | 'currentAge'>,
): boolean {
  return config.timeAxis === 'year' || config.currentAge >= 1900;
}

function toEngineTimepoint(
  value: number,
  config: Pick<MonteCarloConfig, 'timeAxis' | 'currentAge' | 'userBirthYear'>,
  currentCalendarYear: number,
): number {
  const yearMode = isYearAxis(config);
  if (yearMode) {
    if (value >= 1900) return value;
    if (config.userBirthYear != null && config.userBirthYear > 1900) {
      return config.userBirthYear + value;
    }
    return value;
  }
  if (value >= 1900) {
    if (config.userBirthYear != null && config.userBirthYear > 1900) {
      return value - config.userBirthYear;
    }
    return config.currentAge + (value - currentCalendarYear);
  }
  return value;
}

function timepointToDisplay(
  tp: number,
  config: Pick<MonteCarloConfig, 'timeAxis' | 'currentAge' | 'userBirthYear'>,
  currentCalendarYear: number,
): { age: number | null; calendar_year: number } {
  if (isYearAxis(config)) {
    return {
      age:
        config.userBirthYear != null && config.userBirthYear > 1900
          ? tp - config.userBirthYear
          : null,
      calendar_year: tp,
    };
  }
  return {
    age: tp,
    calendar_year:
      config.userBirthYear != null && config.userBirthYear > 1900
        ? config.userBirthYear + tp
        : currentCalendarYear + (tp - config.currentAge),
  };
}

function parseTimestampMs(
  raw: string | number | null | undefined,
): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) return null;
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSavedMonteCarloConfig(prefsRecord: Record<string, unknown>): {
  config: MonteCarloConfig;
  hadSavedConfig: boolean;
} {
  const raw = prefsRecord['csp-monte-carlo-config'];
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as Parameters<
        typeof monteCarloConfigFromMeta
      >[0];
      return {
        config: monteCarloConfigFromMeta(parsed),
        hadSavedConfig: true,
      };
    } catch {
      // Fall back to defaults if stored preference was malformed
    }
  }
  return {
    config: monteCarloConfigFromMeta(undefined),
    hadSavedConfig: false,
  };
}

function findPotByIdOrName(
  pots: MonteCarloPot[],
  ref: string,
): MonteCarloPot | undefined {
  const trimmed = ref.trim();
  const byId = pots.find(p => p.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return pots.find(p => p.name.trim().toLowerCase() === lower);
}

function resolvePotOrThrow(pots: MonteCarloPot[], ref: string): MonteCarloPot {
  const found = findPotByIdOrName(pots, ref);
  if (!found) {
    const available = pots
      .map(p => `${p.name || '(unnamed)'} (${p.id})`)
      .join(', ');
    throw new Error(
      `Unknown Monte Carlo pot "${ref}". Available pots: ${available || 'none'}`,
    );
  }
  return found;
}

function applyAllocationToPot(
  pot: MonteCarloPot,
  input: {
    allocation_preset?: z.infer<typeof ALLOCATION_PRESET_SCHEMA>;
    allocation_stocks?: number;
    allocation_bonds?: number;
    allocation_cash?: number;
    expected_return_mean?: number;
    return_std_dev?: number;
  },
): void {
  const hasExplicitShares =
    input.allocation_stocks !== undefined ||
    input.allocation_bonds !== undefined ||
    input.allocation_cash !== undefined;

  if (input.allocation_preset !== undefined) {
    pot.allocationPreset = input.allocation_preset;
    if (
      input.allocation_preset !== 'custom' &&
      input.allocation_preset !== 'custom-mix'
    ) {
      const weights = PRESET_ASSET_WEIGHTS[input.allocation_preset];
      const preset = ALLOCATION_PRESETS[input.allocation_preset];
      pot.allocationStocks = weights.stocks;
      pot.allocationBonds = weights.bonds;
      pot.allocationCash = weights.cash;
      if (input.expected_return_mean === undefined) {
        pot.expectedReturnMean = preset.mean;
      }
      if (input.return_std_dev === undefined) {
        pot.returnStdDev = preset.stdDev;
      }
    }
  } else if (hasExplicitShares) {
    pot.allocationPreset = 'custom-mix';
  }

  if (input.allocation_stocks !== undefined) {
    pot.allocationStocks = input.allocation_stocks;
  }
  if (input.allocation_bonds !== undefined) {
    pot.allocationBonds = input.allocation_bonds;
  }
  if (input.allocation_cash !== undefined) {
    pot.allocationCash = input.allocation_cash;
  }
  if (input.expected_return_mean !== undefined) {
    pot.expectedReturnMean = input.expected_return_mean;
  }
  if (input.return_std_dev !== undefined) {
    pot.returnStdDev = input.return_std_dev;
  }
}

async function resolveLivePotBalances(
  actualApi: BudgetApi,
  pots: MonteCarloPot[],
): Promise<{
  pots: MonteCarloPot[];
  diffs: Array<{
    pot_id: string;
    pot_name: string;
    account_id: string;
    previous_balance: number;
    live_balance: number;
    delta: number;
  }>;
}> {
  const linkedAccountIds = [
    ...new Set(
      pots
        .filter(
          p => !p.isSurplus && typeof p.accountId === 'string' && p.accountId,
        )
        .map(p => p.accountId as string),
    ),
  ];

  const balanceByAccountId = new Map<string, number>();
  await Promise.all(
    linkedAccountIds.map(async accountId => {
      try {
        const bal = await actualApi.getAccountBalance(accountId);
        balanceByAccountId.set(accountId, Math.max(0, bal ?? 0));
      } catch {
        // Account may have been deleted; leave pot balance untouched
      }
    }),
  );

  const diffs: Array<{
    pot_id: string;
    pot_name: string;
    account_id: string;
    previous_balance: number;
    live_balance: number;
    delta: number;
  }> = [];

  const updatedPots = pots.map(pot => {
    if (pot.isSurplus || !pot.accountId) return { ...pot };
    const liveCents = balanceByAccountId.get(pot.accountId);
    if (liveCents === undefined) return { ...pot };
    if (liveCents !== pot.startingBalance) {
      diffs.push({
        pot_id: pot.id,
        pot_name: pot.name || '(unnamed)',
        account_id: pot.accountId,
        previous_balance: centsToAmount(pot.startingBalance),
        live_balance: centsToAmount(liveCents),
        delta: centsToAmount(liveCents - pot.startingBalance),
      });
    }
    return { ...pot, startingBalance: liveCents };
  });

  return { pots: updatedPots, diffs };
}

function summarizeConfig(config: MonteCarloConfig) {
  return {
    current_age: config.currentAge,
    target_age: config.targetAge,
    horizon_years: getMonteCarloHorizonYears(config),
    retirement_year: config.retirementYear ?? null,
    user_birth_year: config.userBirthYear ?? null,
    spouse_birth_year: config.spouseBirthYear ?? null,
    return_model: config.returnModel,
    withdrawal_strategy: config.withdrawalStrategy,
    tax_model: config.taxModel,
    inflation_mean: config.inflationMean,
    inflation_std_dev: config.inflationStdDev,
    minimum_spending: centsToAmount(config.minimumSpending),
    simulation_count: config.simulationCount,
    pots: config.pots.map(p => ({
      id: p.id,
      name: p.name,
      is_surplus: p.isSurplus,
      account_id: p.accountId,
      starting_balance: centsToAmount(p.startingBalance),
      allocation_preset: p.allocationPreset,
      allocation_stocks: p.allocationStocks,
      allocation_bonds: p.allocationBonds,
      allocation_cash: p.allocationCash,
      expected_return_mean: p.expectedReturnMean,
      return_std_dev: p.returnStdDev,
      access_age: p.accessAge,
      withdrawal_tax_rate: p.withdrawalTaxRate,
      taxable_fraction: p.taxableFraction,
    })),
    contributions: config.contributions.map(c => ({
      id: c.id,
      name: c.name,
      pot_id: c.potId,
      annual_amount: centsToAmount(c.annualAmount),
      from_age: c.fromAge,
      to_age: c.toAge,
      adjusts_with_inflation: c.adjustsWithInflation,
      before_tax: c.beforeTax,
      csp_category_id: c.cspCategoryId ?? null,
    })),
    spending_phases: config.spendingPhases.map(s => ({
      id: s.id,
      name: s.name,
      from_age: s.fromAge,
      annual_withdrawal: centsToAmount(s.annualWithdrawal),
    })),
    income_streams: config.incomeStreams.map(i => ({
      id: i.id,
      name: i.name,
      from_age: i.fromAge,
      to_age: i.toAge,
      annual_amount: centsToAmount(i.annualAmount),
      tax_rate: i.taxRate,
      taxable_fraction: i.taxableFraction,
    })),
    lump_sums: config.lumpSums.map(l => ({
      id: l.id,
      name: l.name,
      age: l.age,
      amount: centsToAmount(l.amount),
      source_pot_id: l.sourcePotId,
      tax_rate: l.taxRate,
      taxable_fraction: l.taxableFraction,
    })),
  };
}

type AccountSyncHealthRow = {
  id: string;
  name: string;
  offbudget?: boolean;
  closed?: boolean;
  account_id?: string | null;
  account_sync_source?: string | null;
  last_sync?: string | number | null;
  bank_sync_status?: string | null;
};

type BudgetMonthCategory = {
  id: string;
  name: string;
  balance?: number;
  budgeted?: number;
  spent?: number;
  is_income?: boolean;
  hidden?: boolean;
};

type BudgetMonthGroup = {
  id: string;
  name: string;
  is_income?: boolean;
  hidden?: boolean;
  categories?: BudgetMonthCategory[];
};

export function registerHealthAndSimulationReadTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // 1. get_sync_health
  server.registerTool(
    'get_sync_health',
    {
      title: 'Get Account Sync Health',
      description:
        'Audits bank-sync health across accounts: sync provider (SimpleFIN, etc.), last sync timestamp, staleness, error status, unlinked accounts, and drift between Actual ledger balance and bank-reported balance.',
      inputSchema: {
        stale_days: z
          .number()
          .min(0)
          .max(365)
          .optional()
          .describe(
            'Flag linked accounts whose last sync is older than this many days (default: 3).',
          ),
        include_closed: z
          .boolean()
          .optional()
          .describe('Include closed accounts (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ stale_days = 3, include_closed = false, budget_id }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const [apiAccounts, aqlAccountsRes] = await Promise.all([
            actualApi.getAccounts(),
            actualApi.aqlQuery(
              actualApi
                .q('accounts')
                .select([
                  'id',
                  'name',
                  'offbudget',
                  'closed',
                  'account_id',
                  'account_sync_source',
                  'last_sync',
                  'bank_sync_status',
                ]),
            ) as Promise<AqlResult<AccountSyncHealthRow>>,
          ]);

          const apiAccountById = new Map(apiAccounts.map(a => [a.id, a]));
          const rawRows =
            (aqlAccountsRes?.data?.length ?? 0) > 0
              ? (aqlAccountsRes.data ?? [])
              : apiAccounts.map(a => ({
                  id: a.id,
                  name: a.name,
                  offbudget: Boolean(a.offbudget),
                  closed: Boolean(a.closed),
                  account_id: null,
                  account_sync_source: null,
                  last_sync: null,
                  bank_sync_status: null,
                }));

          const filtered = include_closed
            ? rawRows
            : rawRows.filter(r => !r.closed);

          const ledgerBalances = await Promise.all(
            filtered.map(r => actualApi.getAccountBalance(r.id)),
          );

          const nowMs = Date.now();
          let linkedCount = 0;
          let unlinkedCount = 0;
          let healthyCount = 0;
          let staleCount = 0;
          let errorCount = 0;
          let driftCount = 0;

          const items = filtered.map((row, idx) => {
            const apiAcct = apiAccountById.get(row.id);
            const ledgerCents = ledgerBalances[idx] ?? 0;
            const bankCurrentCents =
              typeof apiAcct?.balance_current === 'number'
                ? apiAcct.balance_current
                : null;
            const ledgerBalance = centsToAmount(ledgerCents);
            const bankReportedBalance =
              bankCurrentCents !== null
                ? centsToAmount(bankCurrentCents)
                : null;
            const balanceDrift =
              bankReportedBalance !== null
                ? round2(ledgerBalance - bankReportedBalance)
                : null;

            const linked = Boolean(row.account_id && row.account_sync_source);
            const lastSyncMs = parseTimestampMs(row.last_sync);
            const daysSinceSync =
              lastSyncMs !== null
                ? round2(Math.max(0, (nowMs - lastSyncMs) / 86_400_000))
                : null;

            const issues: string[] = [];
            let status: 'healthy' | 'stale' | 'error' | 'unlinked' = 'unlinked';

            if (!linked) {
              unlinkedCount += 1;
              status = 'unlinked';
            } else {
              linkedCount += 1;
              const syncStatus = row.bank_sync_status?.trim() || null;
              const hasError = Boolean(
                syncStatus &&
                syncStatus.toLowerCase() !== 'ok' &&
                syncStatus.toLowerCase() !== 'success',
              );
              const isStale =
                daysSinceSync === null || daysSinceSync > stale_days;

              if (hasError) {
                errorCount += 1;
                status = 'error';
                issues.push(`Bank sync error: ${syncStatus}`);
              } else if (isStale) {
                staleCount += 1;
                status = 'stale';
                issues.push(
                  daysSinceSync === null
                    ? 'Linked account has never completed a sync.'
                    : `Last synced ${daysSinceSync} days ago (> ${stale_days}d threshold).`,
                );
              } else {
                healthyCount += 1;
                status = 'healthy';
              }

              if (balanceDrift !== null && Math.abs(balanceDrift) >= 0.01) {
                driftCount += 1;
                issues.push(
                  `Ledger balance (${ledgerBalance}) differs from bank-reported balance (${bankReportedBalance}) by ${balanceDrift}.`,
                );
              }
            }

            return {
              id: row.id,
              name: row.name,
              offbudget: Boolean(row.offbudget),
              closed: Boolean(row.closed),
              linked,
              sync_source: row.account_sync_source ?? null,
              external_account_id: row.account_id ?? null,
              status,
              last_synced_at:
                lastSyncMs !== null ? new Date(lastSyncMs).toISOString() : null,
              days_since_sync: daysSinceSync,
              bank_sync_status: row.bank_sync_status ?? null,
              ledger_balance: ledgerBalance,
              bank_reported_balance: bankReportedBalance,
              balance_drift: balanceDrift,
              issues,
            };
          });

          return toJsonContent(
            {
              stale_threshold_days: stale_days,
              summary: {
                total_accounts: items.length,
                linked_count: linkedCount,
                unlinked_count: unlinkedCount,
                healthy_count: healthyCount,
                stale_count: staleCount,
                error_count: errorCount,
                drift_count: driftCount,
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

  // 2. get_liquidity_summary
  server.registerTool(
    'get_liquidity_summary',
    {
      title: 'Get Liquidity & Emergency Runway Summary',
      description:
        'Separates gross liquid cash (checking/savings) from short-term on-budget credit card debt, earmarked off-budget sinking-fund savings accounts (e.g. Tuition, Taxes, Wedding, Vehicle), and earmarked on-budget envelopes, then calculates true unencumbered emergency cash and runway in months against trailing CSP living expenses.',
      inputSchema: {
        trailing_months: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe(
            'Number of trailing months to average for CSP Fixed Costs & Guilt-Free living expenses (default: 3).',
          ),
        earmarked_accounts: z
          .array(z.string())
          .optional()
          .describe(
            'Optional list of liquid cash account names or IDs to treat as earmarked sinking funds (e.g. ["Tuition", "Taxes", "Wedding"]). When omitted, automatically treats off-budget savings accounts whose names are not Emergency Fund / general cash as earmarked.',
          ),
        earmarked_categories: z
          .array(z.string())
          .optional()
          .describe(
            'Optional list of on-budget category names or IDs to treat as earmarked sinking funds. When omitted, auto-detects sinking-fund categories by name (excluding Transfers, Credit Cards, and N/A) and also returns all positive-balance categories.',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      trailing_months = 3,
      earmarked_accounts,
      earmarked_categories,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const curMonth = currentMonth();
          const startMonth = subMonths(curMonth, trailing_months - 1);

          const [accounts, prefs, budgetMonth, cspGroups] = await Promise.all([
            actualApi.getAccounts(),
            actualApi.getPreferences(),
            actualApi.getBudgetMonth(curMonth),
            actualApi.getCspCategoryGroups(),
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

          const liquidCashAccounts: Array<{
            id: string;
            name: string;
            offbudget: boolean;
            balance: number;
            balanceCents: number;
          }> = [];
          const shortTermDebtAccounts: Array<{
            id: string;
            name: string;
            balance: number;
            owed: number;
          }> = [];

          let grossLiquidCashCents = 0;
          let shortTermDebtCents = 0;

          openAccounts.forEach((acc, idx) => {
            const balCents = balances[idx] ?? 0;
            const explicitType = accountTypes[acc.id];
            const isExplicitNonCash =
              explicitType === 'investments' ||
              explicitType === 'assets' ||
              explicitType === 'debt';

            if (explicitType === 'savings') {
              if (balCents >= 0) {
                grossLiquidCashCents += balCents;
                liquidCashAccounts.push({
                  id: acc.id,
                  name: acc.name,
                  offbudget: Boolean(acc.offbudget),
                  balance: centsToAmount(balCents),
                  balanceCents: balCents,
                });
              }
            } else if (!acc.offbudget) {
              if (balCents < 0 || explicitType === 'debt') {
                const owedCents = Math.max(0, -balCents);
                shortTermDebtCents += owedCents;
                shortTermDebtAccounts.push({
                  id: acc.id,
                  name: acc.name,
                  balance: centsToAmount(balCents),
                  owed: centsToAmount(owedCents),
                });
              } else if (!isExplicitNonCash && balCents > 0) {
                grossLiquidCashCents += balCents;
                liquidCashAccounts.push({
                  id: acc.id,
                  name: acc.name,
                  offbudget: false,
                  balance: centsToAmount(balCents),
                  balanceCents: balCents,
                });
              }
            }
          });

          // Classify earmarked off-budget savings buckets (e.g. Wealthfront Tuition/Taxes/Wedding/Vehicle/Tech)
          const explicitAcctMatchers = earmarked_accounts?.map(s =>
            s.trim().toLowerCase(),
          );
          const earmarkedAccountItems = liquidCashAccounts.filter(acc => {
            if (explicitAcctMatchers && explicitAcctMatchers.length > 0) {
              return explicitAcctMatchers.some(
                m =>
                  acc.id.toLowerCase() === m ||
                  acc.name.toLowerCase() === m ||
                  acc.name.toLowerCase().includes(m),
              );
            }
            if (!acc.offbudget) return false;
            if (EMERGENCY_OR_GENERAL_CASH_REGEX.test(acc.name)) return false;
            return true;
          });
          const earmarkedAccountsCents = earmarkedAccountItems.reduce(
            (sum, a) => sum + a.balanceCents,
            0,
          );

          // Inspect on-budget envelope balances for earmarked sinking funds
          const monthGroups =
            (budgetMonth as unknown as { categoryGroups?: BudgetMonthGroup[] })
              ?.categoryGroups ?? [];

          const positiveCategories: Array<{
            id: string;
            name: string;
            group_name: string;
            balance: number;
            balanceCents: number;
          }> = [];

          for (const group of monthGroups) {
            if (group.is_income || group.hidden) continue;
            for (const cat of group.categories ?? []) {
              if (cat.is_income || cat.hidden) continue;
              const balCents = cat.balance ?? 0;
              if (balCents > 0) {
                positiveCategories.push({
                  id: cat.id,
                  name: cat.name,
                  group_name: group.name,
                  balance: centsToAmount(balCents),
                  balanceCents: balCents,
                });
              }
            }
          }

          const explicitMatchers = earmarked_categories?.map(s =>
            s.trim().toLowerCase(),
          );
          const earmarkedCategoryItems = positiveCategories.filter(cat => {
            if (explicitMatchers && explicitMatchers.length > 0) {
              return explicitMatchers.some(
                m =>
                  cat.id.toLowerCase() === m ||
                  cat.name.toLowerCase() === m ||
                  cat.name.toLowerCase().includes(m),
              );
            }
            const combined = `${cat.group_name} ${cat.name}`;
            if (EXCLUDED_EARMARK_CATEGORY_REGEX.test(combined)) return false;
            return SINKING_FUND_REGEX.test(combined);
          });

          const earmarkedCategoriesCents = earmarkedCategoryItems.reduce(
            (sum, c) => sum + c.balanceCents,
            0,
          );
          const earmarkedTotalCents =
            earmarkedAccountsCents + earmarkedCategoriesCents;

          // Trailing CSP living expenses
          const txRes = (await actualApi.aqlQuery(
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
              .groupBy('csp_category')
              .select(['csp_category', { sum: { $sum: '$amount' } }]),
          )) as AqlResult<{ csp_category: string | null; sum: number }>;

          const actualByCatCents = new Map<string, number>();
          for (const row of txRes?.data ?? []) {
            if (row.csp_category) {
              actualByCatCents.set(row.csp_category, Math.abs(row.sum));
            }
          }

          let fixedCents = 0;
          let guiltFreeCents = 0;
          for (const group of cspGroups) {
            const lower = group.name.toLowerCase();
            for (const cat of group.categories ?? []) {
              const spent = actualByCatCents.get(cat.id) ?? 0;
              if (lower.includes('fixed')) {
                fixedCents += spent;
              } else if (lower.includes('guilt') || lower.includes('fun')) {
                guiltFreeCents += spent;
              }
            }
          }

          const monthlyFixedAvg = round2(
            centsToAmount(fixedCents) / trailing_months,
          );
          const monthlyGuiltFreeAvg = round2(
            centsToAmount(guiltFreeCents) / trailing_months,
          );
          const monthlyLivingAvg = round2(
            monthlyFixedAvg + monthlyGuiltFreeAvg,
          );

          const grossLiquidCash = centsToAmount(grossLiquidCashCents);
          const shortTermDebt = centsToAmount(shortTermDebtCents);
          const netCashAfterDebt = round2(grossLiquidCash - shortTermDebt);
          const earmarkedAccountsTotal = centsToAmount(earmarkedAccountsCents);
          const earmarkedCategoriesTotal = centsToAmount(
            earmarkedCategoriesCents,
          );
          const earmarkedTotal = centsToAmount(earmarkedTotalCents);
          const unencumberedCash = round2(netCashAfterDebt - earmarkedTotal);

          return toJsonContent(
            {
              as_of_month: curMonth,
              trailing_window: `${startMonth} to ${curMonth} (${trailing_months} months)`,
              liquidity: {
                gross_liquid_cash: grossLiquidCash,
                short_term_on_budget_debt: shortTermDebt,
                net_cash_after_short_term_debt: netCashAfterDebt,
                earmarked_accounts_total: earmarkedAccountsTotal,
                earmarked_categories_total: earmarkedCategoriesTotal,
                earmarked_sinking_funds_total: earmarkedTotal,
                earmarked_selection_mode:
                  (explicitMatchers && explicitMatchers.length > 0) ||
                  (explicitAcctMatchers && explicitAcctMatchers.length > 0)
                    ? 'explicit'
                    : 'auto_detected',
                unencumbered_emergency_cash: unencumberedCash,
                total_net_worth: netWorth.totalNetWorth,
              },
              monthly_burn_trailing_avg: {
                fixed_costs: monthlyFixedAvg,
                guilt_free: monthlyGuiltFreeAvg,
                total_living_expenses: monthlyLivingAvg,
              },
              runway_months: {
                unencumbered_vs_fixed_costs:
                  monthlyFixedAvg > 0
                    ? round2(unencumberedCash / monthlyFixedAvg)
                    : null,
                unencumbered_vs_total_living:
                  monthlyLivingAvg > 0
                    ? round2(unencumberedCash / monthlyLivingAvg)
                    : null,
                net_cash_vs_total_living:
                  monthlyLivingAvg > 0
                    ? round2(netCashAfterDebt / monthlyLivingAvg)
                    : null,
              },
              liquid_cash_accounts: liquidCashAccounts.map(
                ({ id, name, offbudget, balance }) => ({
                  id,
                  name,
                  offbudget,
                  balance,
                }),
              ),
              short_term_debt_accounts: shortTermDebtAccounts,
              earmarked_accounts: earmarkedAccountItems.map(
                ({ id, name, offbudget, balance }) => ({
                  id,
                  name,
                  offbudget,
                  balance,
                }),
              ),
              earmarked_categories: earmarkedCategoryItems.map(
                ({ id, name, group_name, balance }) => ({
                  id,
                  name,
                  group_name,
                  balance,
                }),
              ),
              all_positive_envelope_balances: positiveCategories
                .sort((a, b) => b.balanceCents - a.balanceCents)
                .slice(0, 25)
                .map(({ id, name, group_name, balance }) => ({
                  id,
                  name,
                  group_name,
                  balance,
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

  // 3. run_retirement_simulation
  server.registerTool(
    'run_retirement_simulation',
    {
      title: 'Run Headless Retirement Monte Carlo Simulation',
      description:
        'Executes the NO Finances Monte Carlo retirement simulation engine headlessly using the saved configuration (`csp-monte-carlo-config`), optionally refreshed with live account balances and temporary what-if overrides (retirement age, spending, global 100/0 vs 80/20 allocation, pot tweaks, or one-time lump sums like a house purchase). Read-only: does not modify saved settings.',
      inputSchema: {
        use_live_balances: z
          .boolean()
          .optional()
          .describe(
            'Refresh linked pots with live Actual account balances before simulating (default: true).',
          ),
        deflate_to_todays_money: z
          .boolean()
          .optional()
          .describe(
            "Return balances and withdrawals discounted to today's purchasing power (default: true).",
          ),
        simulation_count: z
          .number()
          .int()
          .min(100)
          .max(5000)
          .optional()
          .describe(
            'Number of Monte Carlo runs (default: saved config count, capped at 2000 for fast response unless explicitly requested).',
          ),
        seed: z
          .number()
          .int()
          .optional()
          .describe(
            'Optional deterministic RNG seed for exact apples-to-apples A/B scenario comparisons.',
          ),
        overrides: z
          .object({
            current_age: TIMEPOINT_SCHEMA.optional(),
            target_age: TIMEPOINT_SCHEMA.optional(),
            retirement_age: z
              .number()
              .int()
              .min(20)
              .max(100)
              .optional()
              .describe(
                'What-if retirement age (e.g. 48 or 52). Updates retirementYear and shifts contributions/spending phases anchored to the previous retirement age/year.',
              ),
            retirement_year: z
              .number()
              .int()
              .min(2020)
              .max(2150)
              .optional()
              .describe(
                'What-if retirement calendar year (e.g. 2047). Updates retirementYear and shifts contributions/spending phases anchored to the previous retirement age/year.',
              ),
            annual_spending: z
              .number()
              .min(0)
              .optional()
              .describe(
                'Override primary retirement spending phase annual withdrawal (in major currency units, e.g. 120000 for $120k/yr).',
              ),
            minimum_spending: z
              .number()
              .min(0)
              .optional()
              .describe(
                'Override minimum annual spending floor (in major currency units).',
              ),
            inflation_mean: z
              .number()
              .min(-0.05)
              .max(0.2)
              .nullable()
              .optional()
              .describe('Decimal fraction (e.g. 0.025 for 2.5%), or null.'),
            return_model: RETURN_MODEL_SCHEMA.optional(),
            withdrawal_strategy: WITHDRAWAL_STRATEGY_SCHEMA.optional(),
            tax_model: TAX_MODEL_SCHEMA.optional(),
            global_allocation: z
              .object({
                stocks: z.number().min(0).max(1),
                bonds: z.number().min(0).max(1),
                cash: z.number().min(0).max(1),
              })
              .optional()
              .describe(
                'Apply a uniform custom-mix asset allocation across all non-surplus pots (e.g. { stocks: 1, bonds: 0, cash: 0 } for 100/0).',
              ),
            pot_overrides: z
              .array(
                z.object({
                  pot: z.string().describe('Pot ID or exact name.'),
                  starting_balance: z
                    .number()
                    .min(0)
                    .optional()
                    .describe('Override balance in major currency units.'),
                  allocation_preset: ALLOCATION_PRESET_SCHEMA.optional(),
                  allocation_stocks: z.number().min(0).max(1).optional(),
                  allocation_bonds: z.number().min(0).max(1).optional(),
                  allocation_cash: z.number().min(0).max(1).optional(),
                  expected_return_mean: z.number().optional(),
                  return_std_dev: z.number().min(0).optional(),
                  withdrawal_tax_rate: z.number().min(0).max(0.8).optional(),
                  taxable_fraction: z.number().min(0).max(1).optional(),
                  access_age: TIMEPOINT_SCHEMA.nullable().optional(),
                }),
              )
              .optional(),
            contribution_overrides: z
              .array(
                z.object({
                  contribution: z
                    .string()
                    .describe('Contribution ID or exact name.'),
                  annual_amount: z
                    .number()
                    .min(0)
                    .optional()
                    .describe('Annual contribution in major currency units.'),
                  from_age: TIMEPOINT_SCHEMA.nullable().optional(),
                  to_age: TIMEPOINT_SCHEMA.nullable().optional(),
                }),
              )
              .optional(),
            extra_lump_sums: z
              .array(
                z.object({
                  name: z.string(),
                  age: TIMEPOINT_SCHEMA.describe(
                    'Age (e.g. 30) or calendar year (e.g. 2029) when the lump sum occurs.',
                  ),
                  amount: z
                    .number()
                    .min(0)
                    .describe(
                      'Net withdrawal amount in major currency units (e.g. 300000 for a $300k down payment).',
                    ),
                  source_pot: z
                    .string()
                    .nullable()
                    .optional()
                    .describe('Optional pot ID or name to draw from first.'),
                  tax_rate: z.number().min(0).max(0.8).optional(),
                  taxable_fraction: z.number().min(0).max(1).optional(),
                  adjusts_with_inflation: z.boolean().optional(),
                }),
              )
              .optional(),
            extra_income_streams: z
              .array(
                z.object({
                  name: z.string(),
                  from_age: TIMEPOINT_SCHEMA.nullable().optional(),
                  to_age: TIMEPOINT_SCHEMA.nullable().optional(),
                  annual_amount: z
                    .number()
                    .min(0)
                    .describe('Annual gross income in major currency units.'),
                  tax_rate: z.number().min(0).max(0.8).optional(),
                  taxable_fraction: z.number().min(0).max(1).optional(),
                  adjusts_with_inflation: z.boolean().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        budget_id: budgetIdSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({
      use_live_balances = true,
      deflate_to_todays_money = true,
      simulation_count,
      seed,
      overrides,
      budget_id,
    }) => {
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(auth, async (actualApi, meta) => {
          const prefs = (await actualApi.getPreferences()) as unknown as Record<
            string,
            unknown
          >;
          const { config: baseConfig, hadSavedConfig } =
            parseSavedMonteCarloConfig(prefs);

          const simConfig: MonteCarloConfig = {
            ...baseConfig,
            pots: baseConfig.pots.map(p => ({ ...p })),
            contributions: baseConfig.contributions.map(c => ({ ...c })),
            spendingPhases: baseConfig.spendingPhases.map(s => ({ ...s })),
            incomeStreams: baseConfig.incomeStreams.map(i => ({ ...i })),
            lumpSums: baseConfig.lumpSums.map(l => ({ ...l })),
            taxBands: baseConfig.taxBands.map(b => ({ ...b })),
            withdrawalRule: { ...baseConfig.withdrawalRule },
          };

          let liveBalanceDiffs: Array<{
            pot_id: string;
            pot_name: string;
            account_id: string;
            previous_balance: number;
            live_balance: number;
            delta: number;
          }> = [];

          if (use_live_balances) {
            const resolved = await resolveLivePotBalances(
              actualApi,
              simConfig.pots,
            );
            simConfig.pots = resolved.pots;
            liveBalanceDiffs = resolved.diffs;
          }

          const appliedOverrides: string[] = [];
          const currentCalendarYear = new Date().getFullYear();
          const yearMode = isYearAxis(simConfig);
          const priorRetTimepoint =
            simConfig.retirementYear != null
              ? toEngineTimepoint(
                  simConfig.retirementYear,
                  simConfig,
                  currentCalendarYear,
                )
              : null;

          if (overrides) {
            if (overrides.current_age !== undefined) {
              simConfig.currentAge = toEngineTimepoint(
                overrides.current_age,
                simConfig,
                currentCalendarYear,
              );
              appliedOverrides.push(`current_age=${overrides.current_age}`);
            }
            if (overrides.target_age !== undefined) {
              simConfig.targetAge = toEngineTimepoint(
                overrides.target_age,
                simConfig,
                currentCalendarYear,
              );
              appliedOverrides.push(`target_age=${overrides.target_age}`);
            }
            if (
              overrides.retirement_age !== undefined ||
              overrides.retirement_year !== undefined
            ) {
              const targetRetTp =
                overrides.retirement_year !== undefined
                  ? toEngineTimepoint(
                      overrides.retirement_year,
                      simConfig,
                      currentCalendarYear,
                    )
                  : toEngineTimepoint(
                      overrides.retirement_age!,
                      simConfig,
                      currentCalendarYear,
                    );
              const { calendar_year: nextRetYear, age: nextRetAge } =
                timepointToDisplay(targetRetTp, simConfig, currentCalendarYear);
              simConfig.retirementYear = nextRetYear;

              if (priorRetTimepoint !== null) {
                for (const contrib of simConfig.contributions) {
                  if (
                    contrib.toAge === priorRetTimepoint ||
                    contrib.toAge === priorRetTimepoint - 1
                  ) {
                    contrib.toAge = targetRetTp;
                  }
                }
                for (const phase of simConfig.spendingPhases) {
                  if (phase.fromAge === priorRetTimepoint) {
                    phase.fromAge = targetRetTp;
                  }
                }
              }
              appliedOverrides.push(
                `retirement=${nextRetAge !== null ? `age ${nextRetAge} / ` : ''}year ${nextRetYear}`,
              );
            }
            if (overrides.annual_spending !== undefined) {
              const cents = amountToCents(overrides.annual_spending);
              const targetPhase =
                simConfig.spendingPhases.find(
                  p => p.annualWithdrawal > 0 && p.fromAge !== null,
                ) ??
                simConfig.spendingPhases.at(-1) ??
                createMonteCarloSpendingPhase('phase-1');
              targetPhase.annualWithdrawal = cents;
              if (!simConfig.spendingPhases.includes(targetPhase)) {
                simConfig.spendingPhases.push(targetPhase);
              }
              appliedOverrides.push(
                `annual_spending=${overrides.annual_spending}`,
              );
            }
            if (overrides.minimum_spending !== undefined) {
              simConfig.minimumSpending = amountToCents(
                overrides.minimum_spending,
              );
              appliedOverrides.push(
                `minimum_spending=${overrides.minimum_spending}`,
              );
            }
            if (overrides.inflation_mean !== undefined) {
              simConfig.inflationMean = overrides.inflation_mean;
              appliedOverrides.push(
                `inflation_mean=${overrides.inflation_mean}`,
              );
            }
            if (overrides.return_model !== undefined) {
              simConfig.returnModel = overrides.return_model;
              appliedOverrides.push(`return_model=${overrides.return_model}`);
            }
            if (overrides.withdrawal_strategy !== undefined) {
              simConfig.withdrawalStrategy = overrides.withdrawal_strategy;
              appliedOverrides.push(
                `withdrawal_strategy=${overrides.withdrawal_strategy}`,
              );
            }
            if (overrides.tax_model !== undefined) {
              simConfig.taxModel = overrides.tax_model;
              appliedOverrides.push(`tax_model=${overrides.tax_model}`);
            }
            if (overrides.global_allocation) {
              const { stocks, bonds, cash } = overrides.global_allocation;
              for (const pot of simConfig.pots) {
                if (!pot.isSurplus) {
                  applyAllocationToPot(pot, {
                    allocation_preset: 'custom-mix',
                    allocation_stocks: stocks,
                    allocation_bonds: bonds,
                    allocation_cash: cash,
                  });
                }
              }
              appliedOverrides.push(
                `global_allocation=${Math.round(stocks * 100)}/${Math.round(bonds * 100)}/${Math.round(cash * 100)}`,
              );
            }
            for (const po of overrides.pot_overrides ?? []) {
              const pot = resolvePotOrThrow(simConfig.pots, po.pot);
              if (po.starting_balance !== undefined) {
                pot.startingBalance = amountToCents(po.starting_balance);
              }
              applyAllocationToPot(pot, po);
              if (po.withdrawal_tax_rate !== undefined) {
                pot.withdrawalTaxRate = po.withdrawal_tax_rate;
              }
              if (po.taxable_fraction !== undefined) {
                pot.taxableFraction = po.taxable_fraction;
              }
              if (po.access_age !== undefined) {
                pot.accessAge =
                  po.access_age !== null
                    ? toEngineTimepoint(
                        po.access_age,
                        simConfig,
                        currentCalendarYear,
                      )
                    : null;
              }
              appliedOverrides.push(`pot_override:${pot.name || pot.id}`);
            }
            for (const co of overrides.contribution_overrides ?? []) {
              const trimmed = co.contribution.trim();
              const lower = trimmed.toLowerCase();
              const contrib = simConfig.contributions.find(
                c => c.id === trimmed || c.name.trim().toLowerCase() === lower,
              );
              if (!contrib) {
                throw new Error(`Unknown contribution "${co.contribution}".`);
              }
              if (co.annual_amount !== undefined) {
                contrib.annualAmount = amountToCents(co.annual_amount);
              }
              if (co.from_age !== undefined) {
                contrib.fromAge =
                  co.from_age !== null
                    ? toEngineTimepoint(
                        co.from_age,
                        simConfig,
                        currentCalendarYear,
                      )
                    : null;
              }
              if (co.to_age !== undefined) {
                contrib.toAge =
                  co.to_age !== null
                    ? toEngineTimepoint(
                        co.to_age,
                        simConfig,
                        currentCalendarYear,
                      )
                    : null;
              }
              appliedOverrides.push(
                `contribution_override:${contrib.name || contrib.id}`,
              );
            }
            for (const ls of overrides.extra_lump_sums ?? []) {
              const lsTp = toEngineTimepoint(
                ls.age,
                simConfig,
                currentCalendarYear,
              );
              const nextLs: MonteCarloLumpSum = {
                ...createMonteCarloLumpSum(`whatif-ls-${randomUUID()}`, lsTp),
                name: ls.name,
                amount: amountToCents(ls.amount),
                sourcePotId: ls.source_pot
                  ? resolvePotOrThrow(simConfig.pots, ls.source_pot).id
                  : null,
                taxRate: ls.tax_rate ?? 0,
                taxableFraction: ls.taxable_fraction ?? 0,
                adjustsWithInflation: ls.adjusts_with_inflation ?? true,
              };
              simConfig.lumpSums.push(nextLs);
              appliedOverrides.push(
                `extra_lump_sum:${ls.name}@${lsTp}(${ls.amount})`,
              );
            }
            for (const inc of overrides.extra_income_streams ?? []) {
              const nextInc: MonteCarloIncomeStream = {
                ...createMonteCarloIncomeStream(`whatif-inc-${randomUUID()}`),
                name: inc.name,
                fromAge:
                  inc.from_age != null
                    ? toEngineTimepoint(
                        inc.from_age,
                        simConfig,
                        currentCalendarYear,
                      )
                    : null,
                toAge:
                  inc.to_age != null
                    ? toEngineTimepoint(
                        inc.to_age,
                        simConfig,
                        currentCalendarYear,
                      )
                    : null,
                annualAmount: amountToCents(inc.annual_amount),
                taxRate: inc.tax_rate ?? 0,
                taxableFraction: inc.taxable_fraction ?? 1,
                adjustsWithInflation: inc.adjusts_with_inflation ?? true,
              };
              simConfig.incomeStreams.push(nextInc);
              appliedOverrides.push(
                `extra_income_stream:${inc.name}(${inc.annual_amount}/yr)`,
              );
            }
          }

          const effectiveSimCount =
            simulation_count ?? Math.min(simConfig.simulationCount, 2000);
          simConfig.simulationCount = effectiveSimCount;

          const horizonYears = getMonteCarloHorizonYears(simConfig);
          const result = runMonteCarloSimulation({
            ...simConfig,
            horizonYears,
            deflateToTodaysMoney: deflate_to_todays_money,
            ...(seed !== undefined ? { seed } : {}),
          });

          const finalBand =
            result.percentileBands[result.percentileBands.length - 1];
          const retTpForMilestone =
            simConfig.retirementYear != null
              ? toEngineTimepoint(
                  simConfig.retirementYear,
                  simConfig,
                  currentCalendarYear,
                )
              : null;

          const milestones = result.percentileBands
            .filter(
              band =>
                band.year === 0 ||
                band.year === horizonYears ||
                band.year % 5 === 0 ||
                (retTpForMilestone !== null &&
                  simConfig.currentAge + band.year === retTpForMilestone),
            )
            .map(band => {
              const tp = simConfig.currentAge + band.year;
              const { age, calendar_year } = timepointToDisplay(
                tp,
                simConfig,
                currentCalendarYear,
              );
              return {
                year_index: band.year,
                age,
                calendar_year,
                p10: centsToAmount(Math.round(band.p10)),
                p25: centsToAmount(Math.round(band.p25)),
                p50: centsToAmount(Math.round(band.p50)),
                p75: centsToAmount(Math.round(band.p75)),
                p90: centsToAmount(Math.round(band.p90)),
                depletion_probability_pct: roundPct(
                  (result.depletionProbabilityByYear[band.year] ?? 0) * 100,
                ),
              };
            });

          const startDisplay = timepointToDisplay(
            simConfig.currentAge,
            simConfig,
            currentCalendarYear,
          );
          const endDisplay = timepointToDisplay(
            simConfig.targetAge,
            simConfig,
            currentCalendarYear,
          );
          const formatDepletion = (yearIdx: number | null) =>
            yearIdx !== null
              ? timepointToDisplay(
                  simConfig.currentAge + yearIdx - 1,
                  simConfig,
                  currentCalendarYear,
                )
              : null;

          const medianDep = formatDepletion(result.medianDepletionYear);
          const earliestDep = formatDepletion(result.earliestDepletionYear);
          const latestDep = formatDepletion(result.latestDepletionYear);

          const startingTotalCents = simConfig.pots.reduce(
            (sum, p) => sum + (p.isSurplus ? 0 : p.startingBalance),
            0,
          );

          return toJsonContent(
            {
              used_saved_config: hadSavedConfig,
              used_live_balances: use_live_balances,
              live_balance_adjustments: liveBalanceDiffs,
              applied_overrides: appliedOverrides,
              assumptions: {
                time_axis: yearMode ? 'year' : 'age',
                start_year: startDisplay.calendar_year,
                end_year: endDisplay.calendar_year,
                current_age: startDisplay.age,
                target_age: endDisplay.age,
                horizon_years: horizonYears,
                retirement_year: simConfig.retirementYear ?? null,
                return_model: simConfig.returnModel,
                withdrawal_strategy: simConfig.withdrawalStrategy,
                tax_model: simConfig.taxModel,
                inflation_mean: simConfig.inflationMean,
                simulation_count: result.simulationCount,
                deflated_to_todays_money: deflate_to_todays_money,
                starting_portfolio_total: centsToAmount(startingTotalCents),
              },
              outcomes: {
                success_rate_pct: roundPct(result.successRate * 100),
                failure_rate_pct: roundPct((1 - result.successRate) * 100),
                median_ending_balance: centsToAmount(
                  Math.round(result.medianEndingBalance),
                ),
                median_total_withdrawn: centsToAmount(
                  Math.round(result.medianTotalWithdrawn),
                ),
                terminal_percentiles: finalBand
                  ? {
                      p5: centsToAmount(Math.round(finalBand.p5)),
                      p10: centsToAmount(Math.round(finalBand.p10)),
                      p25: centsToAmount(Math.round(finalBand.p25)),
                      p50: centsToAmount(Math.round(finalBand.p50)),
                      p75: centsToAmount(Math.round(finalBand.p75)),
                      p90: centsToAmount(Math.round(finalBand.p90)),
                    }
                  : null,
                worst_run_ending_balance: centsToAmount(
                  Math.round(
                    result.worstRunPath[result.worstRunPath.length - 1] ?? 0,
                  ),
                ),
                depletion: {
                  median_depletion_age: medianDep?.age ?? null,
                  median_depletion_year: medianDep?.calendar_year ?? null,
                  earliest_depletion_age: earliestDep?.age ?? null,
                  earliest_depletion_year: earliestDep?.calendar_year ?? null,
                  latest_depletion_age: latestDep?.age ?? null,
                  latest_depletion_year: latestDep?.calendar_year ?? null,
                },
              },
              milestones,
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

export function registerHealthAndRetirementWriteTools(
  server: McpServer,
  runner: BudgetRunner,
  context: McpServerContext,
): void {
  // 1. reconcile_account_balance
  server.registerTool(
    'reconcile_account_balance',
    {
      title: 'Reconcile Account Balance',
      description:
        'Brings an account (especially off-budget investment, 401(k), HSA, or tracking accounts) to an exact target balance by computing the delta and inserting a single reconciliation balance adjustment transaction. Supports `dry_run: true` for a safe before/after preview.',
      inputSchema: {
        account: z.string().describe('Account ID or exact name to reconcile.'),
        target_balance: z
          .number()
          .describe(
            'Desired ending balance in major currency units (e.g. 142500.50 for $142,500.50, or -155.95 for $155.95 owed).',
          ),
        date: z
          .string()
          .optional()
          .describe(
            'Optional YYYY-MM-DD date for the adjustment transaction (default: today in America/Los_Angeles / TZ).',
          ),
        payee_name: z
          .string()
          .optional()
          .describe(
            'Optional payee name for the adjustment (default: "Reconciliation Balance Adjustment").',
          ),
        notes: z
          .string()
          .optional()
          .describe('Optional memo/note on the adjustment transaction.'),
        cleared: z
          .boolean()
          .optional()
          .describe('Mark adjustment transaction cleared (default: true).'),
        dry_run: z
          .boolean()
          .optional()
          .describe(
            'Preview current balance, target balance, and delta without writing any transaction (default: false).',
          ),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_NON_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      account,
      target_balance,
      date,
      payee_name = 'Reconciliation Balance Adjustment',
      notes,
      cleared = true,
      dry_run = false,
      budget_id,
    }) => {
      try {
        const txDate = date ?? todayLocalIso();
        if (!isValidDate(txDate)) {
          throw new Error(`Invalid date "${txDate}". Expected YYYY-MM-DD.`);
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const accounts = await actualApi.getAccounts();
            const target = resolveNamedEntity(accounts, account, 'account');
            const currentCents = await actualApi.getAccountBalance(target.id);
            const targetCents = amountToCents(target_balance);
            const deltaCents = targetCents - currentCents;

            const currentBalance = centsToAmount(currentCents);
            const targetBalance = centsToAmount(targetCents);
            const delta = centsToAmount(deltaCents);

            if (deltaCents === 0) {
              return toJsonContent(
                {
                  adjusted: false,
                  dry_run,
                  reason: 'Account is already at the target balance.',
                  account: { id: target.id, name: target.name },
                  current_balance: currentBalance,
                  target_balance: targetBalance,
                  delta: 0,
                },
                meta,
              );
            }

            const plannedTx = {
              date: txDate,
              amount: delta,
              payee_name:
                payee_name.trim() || 'Reconciliation Balance Adjustment',
              notes:
                notes ??
                `Balance reconciled from ${currentBalance} to ${targetBalance}`,
              cleared,
            };

            if (dry_run) {
              return toJsonContent(
                {
                  adjusted: false,
                  dry_run: true,
                  account: {
                    id: target.id,
                    name: target.name,
                    offbudget: Boolean(target.offbudget),
                  },
                  current_balance: currentBalance,
                  target_balance: targetBalance,
                  delta,
                  planned_transaction: plannedTx,
                },
                meta,
              );
            }

            const result = await actualApi.addTransactions(target.id, [
              {
                date: plannedTx.date,
                amount: deltaCents,
                payee_name: plannedTx.payee_name,
                notes: plannedTx.notes,
                cleared: plannedTx.cleared,
              },
            ]);
            const txId = Array.isArray(result) ? (result[0] ?? null) : null;

            return toJsonContent(
              {
                adjusted: true,
                dry_run: false,
                transaction_id: txId,
                account: {
                  id: target.id,
                  name: target.name,
                  offbudget: Boolean(target.offbudget),
                },
                previous_balance: currentBalance,
                target_balance: targetBalance,
                delta,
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

  // 2. update_retirement_config
  server.registerTool(
    'update_retirement_config',
    {
      title: 'Update Retirement / Monte Carlo Config',
      description:
        'Updates the saved Monte Carlo retirement configuration (`csp-monte-carlo-config`): one-shot `sync_pot_balances` from live account balances, upserting/removing pots (allocations, tax rates, taxable fractions, linked accounts), contributions, spending phases, income streams, lump sums, and top-level parameters. Supports `dry_run: true` for a structured before/after diff preview.',
      inputSchema: {
        dry_run: z
          .boolean()
          .optional()
          .describe(
            'Preview the exact configuration changes without saving (default: false).',
          ),
        sync_pot_balances: z
          .boolean()
          .optional()
          .describe(
            'Refresh every linked Monte Carlo pot startingBalance from live Actual account balances.',
          ),
        current_age: TIMEPOINT_SCHEMA.optional(),
        target_age: TIMEPOINT_SCHEMA.optional(),
        retirement_year: z
          .number()
          .int()
          .min(2020)
          .max(2150)
          .nullable()
          .optional(),
        user_birth_year: z
          .number()
          .int()
          .min(1920)
          .max(2025)
          .nullable()
          .optional(),
        spouse_birth_year: z
          .number()
          .int()
          .min(1920)
          .max(2025)
          .nullable()
          .optional(),
        time_axis: z.enum(['age', 'year']).optional(),
        simulation_count: z.number().int().min(100).max(10000).optional(),
        inflation_mean: z.number().min(-0.05).max(0.2).nullable().optional(),
        inflation_std_dev: z.number().min(0).max(0.2).optional(),
        minimum_spending: z
          .number()
          .min(0)
          .optional()
          .describe('Minimum annual spending floor in major currency units.'),
        return_model: RETURN_MODEL_SCHEMA.optional(),
        withdrawal_strategy: WITHDRAWAL_STRATEGY_SCHEMA.optional(),
        tax_model: TAX_MODEL_SCHEMA.optional(),
        historical_block_length: z.number().int().min(1).max(30).optional(),
        upsert_pots: z
          .array(
            z.object({
              id: z
                .string()
                .optional()
                .describe(
                  'Existing pot ID to update (omit to match by name/account or create new).',
                ),
              match_name: z
                .string()
                .optional()
                .describe('Optional existing pot name to match when renaming.'),
              name: z.string().optional(),
              account: z
                .string()
                .nullable()
                .optional()
                .describe(
                  'Actual account ID or name to link to this pot (or null to unlink).',
                ),
              starting_balance: z
                .number()
                .min(0)
                .optional()
                .describe('Starting balance in major currency units.'),
              allocation_preset: ALLOCATION_PRESET_SCHEMA.optional(),
              allocation_stocks: z.number().min(0).max(1).optional(),
              allocation_bonds: z.number().min(0).max(1).optional(),
              allocation_cash: z.number().min(0).max(1).optional(),
              expected_return_mean: z.number().optional(),
              return_std_dev: z.number().min(0).optional(),
              access_age: TIMEPOINT_SCHEMA.nullable().optional(),
              withdrawal_tax_rate: z.number().min(0).max(0.8).optional(),
              taxable_fraction: z.number().min(0).max(1).optional(),
              annual_fee_fixed: z.number().min(0).optional(),
              fee_adjusts_with_inflation: z.boolean().optional(),
              annual_fee_rate: z.number().min(0).max(0.1).optional(),
            }),
          )
          .optional(),
        remove_pot_ids: z
          .array(z.string())
          .optional()
          .describe('Pot IDs or exact names to remove.'),
        upsert_contributions: z
          .array(
            z.object({
              id: z.string().optional(),
              match_name: z.string().optional(),
              name: z.string().optional(),
              pot: z
                .string()
                .optional()
                .describe('Target Monte Carlo pot ID or exact name.'),
              annual_amount: z
                .number()
                .min(0)
                .optional()
                .describe('Annual contribution in major currency units.'),
              monthly_amount: z
                .number()
                .min(0)
                .optional()
                .describe(
                  'Convenience: monthly contribution in major currency units (multiplied by 12).',
                ),
              from_age: z.number().int().nullable().optional(),
              to_age: z.number().int().nullable().optional(),
              adjusts_with_inflation: z.boolean().optional(),
              before_tax: z.boolean().optional(),
              csp_category: z
                .string()
                .nullable()
                .optional()
                .describe(
                  'Optional CSP category name or ID to link (or null).',
                ),
            }),
          )
          .optional(),
        remove_contribution_ids: z
          .array(z.string())
          .optional()
          .describe('Contribution IDs or exact names to remove.'),
        upsert_spending_phases: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string().optional(),
              from_age: z.number().int().nullable().optional(),
              annual_withdrawal: z
                .number()
                .min(0)
                .optional()
                .describe('Annual spending in major currency units.'),
            }),
          )
          .optional(),
        remove_spending_phase_ids: z.array(z.string()).optional(),
        upsert_income_streams: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string().optional(),
              from_age: z.number().int().nullable().optional(),
              to_age: z.number().int().nullable().optional(),
              annual_amount: z
                .number()
                .min(0)
                .optional()
                .describe('Annual gross amount in major currency units.'),
              adjusts_with_inflation: z.boolean().optional(),
              tax_rate: z.number().min(0).max(0.8).optional(),
              taxable_fraction: z.number().min(0).max(1).optional(),
            }),
          )
          .optional(),
        remove_income_stream_ids: z.array(z.string()).optional(),
        upsert_lump_sums: z
          .array(
            z.object({
              id: z.string().optional(),
              name: z.string().optional(),
              age: TIMEPOINT_SCHEMA.optional(),
              amount: z
                .number()
                .min(0)
                .optional()
                .describe('Net lump sum withdrawal in major currency units.'),
              adjusts_with_inflation: z.boolean().optional(),
              source_pot: z.string().nullable().optional(),
              tax_rate: z.number().min(0).max(0.8).optional(),
              taxable_fraction: z.number().min(0).max(1).optional(),
            }),
          )
          .optional(),
        remove_lump_sum_ids: z.array(z.string()).optional(),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async args => {
      const { dry_run = false, budget_id } = args;
      try {
        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const [prefs, accounts, cspCategories] = await Promise.all([
              actualApi.getPreferences(),
              actualApi.getAccounts(),
              actualApi.getCspCategories(),
            ]);
            const prefsRecord = prefs as unknown as Record<string, unknown>;
            const { config: beforeConfig } =
              parseSavedMonteCarloConfig(prefsRecord);

            const next: MonteCarloConfig = {
              ...beforeConfig,
              pots: beforeConfig.pots.map(p => ({ ...p })),
              contributions: beforeConfig.contributions.map(c => ({ ...c })),
              spendingPhases: beforeConfig.spendingPhases.map(s => ({ ...s })),
              incomeStreams: beforeConfig.incomeStreams.map(i => ({ ...i })),
              lumpSums: beforeConfig.lumpSums.map(l => ({ ...l })),
              taxBands: beforeConfig.taxBands.map(b => ({ ...b })),
              withdrawalRule: { ...beforeConfig.withdrawalRule },
            };

            const changes: string[] = [];

            // Top-level fields
            if (args.current_age !== undefined) {
              next.currentAge = args.current_age;
              changes.push(
                `currentAge: ${beforeConfig.currentAge} -> ${next.currentAge}`,
              );
            }
            if (args.target_age !== undefined) {
              next.targetAge = args.target_age;
              changes.push(
                `targetAge: ${beforeConfig.targetAge} -> ${next.targetAge}`,
              );
            }
            if (args.retirement_year !== undefined) {
              next.retirementYear = args.retirement_year;
              changes.push(
                `retirementYear: ${beforeConfig.retirementYear ?? null} -> ${next.retirementYear ?? null}`,
              );
            }
            if (args.user_birth_year !== undefined) {
              next.userBirthYear = args.user_birth_year;
              changes.push(
                `userBirthYear: ${beforeConfig.userBirthYear ?? null} -> ${next.userBirthYear ?? null}`,
              );
            }
            if (args.spouse_birth_year !== undefined) {
              next.spouseBirthYear = args.spouse_birth_year;
              changes.push(
                `spouseBirthYear: ${beforeConfig.spouseBirthYear ?? null} -> ${next.spouseBirthYear ?? null}`,
              );
            }
            if (args.time_axis !== undefined) {
              next.timeAxis = args.time_axis;
              changes.push(`timeAxis -> ${next.timeAxis}`);
            }
            if (args.simulation_count !== undefined) {
              next.simulationCount = args.simulation_count;
              changes.push(`simulationCount -> ${next.simulationCount}`);
            }
            if (args.inflation_mean !== undefined) {
              next.inflationMean = args.inflation_mean;
              changes.push(`inflationMean -> ${next.inflationMean}`);
            }
            if (args.inflation_std_dev !== undefined) {
              next.inflationStdDev = args.inflation_std_dev;
              changes.push(`inflationStdDev -> ${next.inflationStdDev}`);
            }
            if (args.minimum_spending !== undefined) {
              next.minimumSpending = amountToCents(args.minimum_spending);
              changes.push(`minimumSpending -> ${args.minimum_spending}`);
            }
            if (args.return_model !== undefined) {
              next.returnModel = args.return_model;
              changes.push(`returnModel -> ${next.returnModel}`);
            }
            if (args.withdrawal_strategy !== undefined) {
              next.withdrawalStrategy = args.withdrawal_strategy;
              changes.push(`withdrawalStrategy -> ${next.withdrawalStrategy}`);
            }
            if (args.tax_model !== undefined) {
              next.taxModel = args.tax_model;
              changes.push(`taxModel -> ${next.taxModel}`);
            }
            if (args.historical_block_length !== undefined) {
              next.historicalBlockLength = args.historical_block_length;
              changes.push(
                `historicalBlockLength -> ${next.historicalBlockLength}`,
              );
            }

            // Upsert pots (before sync_pot_balances so newly linked accounts get live balances too)
            for (const p of args.upsert_pots ?? []) {
              const resolvedAccount =
                p.account !== undefined && p.account !== null
                  ? resolveNamedEntity(accounts, p.account, 'account')
                  : null;

              let existing: MonteCarloPot | undefined;
              if (p.id) {
                existing = next.pots.find(x => x.id === p.id);
              }
              if (!existing && p.match_name) {
                existing = findPotByIdOrName(next.pots, p.match_name);
              }
              if (!existing && p.name) {
                existing = findPotByIdOrName(next.pots, p.name);
              }
              if (!existing && resolvedAccount) {
                existing = next.pots.find(
                  x => x.accountId === resolvedAccount.id,
                );
              }

              const target =
                existing ?? createMonteCarloPot(p.id || randomUUID());
              const isNew = !existing;
              if (p.name !== undefined) target.name = p.name.trim();
              if (p.account === null) {
                target.accountId = null;
              } else if (resolvedAccount) {
                target.accountId = resolvedAccount.id;
                if (!target.name) target.name = resolvedAccount.name;
              }
              if (p.starting_balance !== undefined) {
                target.startingBalance = amountToCents(p.starting_balance);
              }
              applyAllocationToPot(target, p);
              if (p.access_age !== undefined) target.accessAge = p.access_age;
              if (p.withdrawal_tax_rate !== undefined) {
                target.withdrawalTaxRate = p.withdrawal_tax_rate;
              }
              if (p.taxable_fraction !== undefined) {
                target.taxableFraction = p.taxable_fraction;
              }
              if (p.annual_fee_fixed !== undefined) {
                target.annualFeeFixed = amountToCents(p.annual_fee_fixed);
              }
              if (p.fee_adjusts_with_inflation !== undefined) {
                target.feeAdjustsWithInflation = p.fee_adjusts_with_inflation;
              }
              if (p.annual_fee_rate !== undefined) {
                target.annualFeeRate = p.annual_fee_rate;
              }

              if (isNew) {
                next.pots.push(target);
                changes.push(`created pot "${target.name || target.id}"`);
              } else {
                changes.push(`updated pot "${target.name || target.id}"`);
              }
            }

            // Remove pots
            for (const ref of args.remove_pot_ids ?? []) {
              const found = resolvePotOrThrow(next.pots, ref);
              next.pots = next.pots.filter(p => p.id !== found.id);
              changes.push(`removed pot "${found.name || found.id}"`);
            }

            // Sync pot balances from live accounts
            let potBalanceSyncDiffs: Array<{
              pot_id: string;
              pot_name: string;
              account_id: string;
              previous_balance: number;
              live_balance: number;
              delta: number;
            }> = [];
            if (args.sync_pot_balances) {
              const synced = await resolveLivePotBalances(actualApi, next.pots);
              next.pots = synced.pots;
              potBalanceSyncDiffs = synced.diffs;
              for (const diff of potBalanceSyncDiffs) {
                changes.push(
                  `synced pot "${diff.pot_name}": ${diff.previous_balance} -> ${diff.live_balance} (delta ${diff.delta})`,
                );
              }
            }

            // Upsert contributions
            for (const c of args.upsert_contributions ?? []) {
              let existing: MonteCarloContribution | undefined;
              if (c.id) {
                existing = next.contributions.find(x => x.id === c.id);
              }
              if (!existing && c.match_name) {
                const lower = c.match_name.trim().toLowerCase();
                existing = next.contributions.find(
                  x => x.name.trim().toLowerCase() === lower,
                );
              }
              if (!existing && c.name) {
                const lower = c.name.trim().toLowerCase();
                existing = next.contributions.find(
                  x => x.name.trim().toLowerCase() === lower,
                );
              }

              const potId = c.pot
                ? resolvePotOrThrow(next.pots, c.pot).id
                : (existing?.potId ??
                  next.pots.find(p => !p.isSurplus)?.id ??
                  next.pots[0]?.id);
              if (!potId) {
                throw new Error(
                  'Cannot upsert contribution: no target pot available.',
                );
              }

              const target =
                existing ??
                createMonteCarloContribution(c.id || randomUUID(), potId);
              const isNew = !existing;
              target.potId = potId;
              if (c.name !== undefined) target.name = c.name.trim();
              if (c.annual_amount !== undefined) {
                target.annualAmount = amountToCents(c.annual_amount);
              } else if (c.monthly_amount !== undefined) {
                target.annualAmount = amountToCents(c.monthly_amount * 12);
              }
              if (c.from_age !== undefined) target.fromAge = c.from_age;
              if (c.to_age !== undefined) target.toAge = c.to_age;
              if (c.adjusts_with_inflation !== undefined) {
                target.adjustsWithInflation = c.adjusts_with_inflation;
              }
              if (c.before_tax !== undefined) target.beforeTax = c.before_tax;
              if (c.csp_category === null) {
                target.cspCategoryId = null;
              } else if (c.csp_category !== undefined) {
                const matchedCat = resolveNamedEntity(
                  cspCategories,
                  c.csp_category,
                  'CSP category',
                );
                target.cspCategoryId = matchedCat.id;
              }

              if (isNew) {
                next.contributions.push(target);
                changes.push(
                  `created contribution "${target.name || target.id}"`,
                );
              } else {
                changes.push(
                  `updated contribution "${target.name || target.id}"`,
                );
              }
            }

            for (const ref of args.remove_contribution_ids ?? []) {
              const lower = ref.trim().toLowerCase();
              const found = next.contributions.find(
                c =>
                  c.id === ref.trim() || c.name.trim().toLowerCase() === lower,
              );
              if (!found) {
                throw new Error(`Unknown contribution "${ref}".`);
              }
              next.contributions = next.contributions.filter(
                c => c.id !== found.id,
              );
              changes.push(`removed contribution "${found.name || found.id}"`);
            }

            // Upsert / remove spending phases
            for (const s of args.upsert_spending_phases ?? []) {
              let existing: MonteCarloSpendingPhase | undefined;
              if (s.id) {
                existing = next.spendingPhases.find(x => x.id === s.id);
              }
              if (!existing && s.name) {
                const lower = s.name.trim().toLowerCase();
                existing = next.spendingPhases.find(
                  x => x.name.trim().toLowerCase() === lower,
                );
              }
              const target =
                existing ??
                createMonteCarloSpendingPhase(
                  s.id || randomUUID(),
                  s.from_age ?? null,
                );
              const isNew = !existing;
              if (s.name !== undefined) target.name = s.name.trim();
              if (s.from_age !== undefined) target.fromAge = s.from_age;
              if (s.annual_withdrawal !== undefined) {
                target.annualWithdrawal = amountToCents(s.annual_withdrawal);
              }
              if (isNew) {
                next.spendingPhases.push(target);
                changes.push(
                  `created spending phase "${target.name || target.id}"`,
                );
              } else {
                changes.push(
                  `updated spending phase "${target.name || target.id}"`,
                );
              }
            }

            for (const ref of args.remove_spending_phase_ids ?? []) {
              const lower = ref.trim().toLowerCase();
              const found = next.spendingPhases.find(
                s =>
                  s.id === ref.trim() || s.name.trim().toLowerCase() === lower,
              );
              if (!found) throw new Error(`Unknown spending phase "${ref}".`);
              next.spendingPhases = next.spendingPhases.filter(
                s => s.id !== found.id,
              );
              changes.push(
                `removed spending phase "${found.name || found.id}"`,
              );
            }

            // Upsert / remove income streams
            for (const inc of args.upsert_income_streams ?? []) {
              let existing: MonteCarloIncomeStream | undefined;
              if (inc.id) {
                existing = next.incomeStreams.find(x => x.id === inc.id);
              }
              if (!existing && inc.name) {
                const lower = inc.name.trim().toLowerCase();
                existing = next.incomeStreams.find(
                  x => x.name.trim().toLowerCase() === lower,
                );
              }
              const target =
                existing ??
                createMonteCarloIncomeStream(inc.id || randomUUID());
              const isNew = !existing;
              if (inc.name !== undefined) target.name = inc.name.trim();
              if (inc.from_age !== undefined) target.fromAge = inc.from_age;
              if (inc.to_age !== undefined) target.toAge = inc.to_age;
              if (inc.annual_amount !== undefined) {
                target.annualAmount = amountToCents(inc.annual_amount);
              }
              if (inc.adjusts_with_inflation !== undefined) {
                target.adjustsWithInflation = inc.adjusts_with_inflation;
              }
              if (inc.tax_rate !== undefined) target.taxRate = inc.tax_rate;
              if (inc.taxable_fraction !== undefined) {
                target.taxableFraction = inc.taxable_fraction;
              }
              if (isNew) {
                next.incomeStreams.push(target);
                changes.push(
                  `created income stream "${target.name || target.id}"`,
                );
              } else {
                changes.push(
                  `updated income stream "${target.name || target.id}"`,
                );
              }
            }

            for (const ref of args.remove_income_stream_ids ?? []) {
              const lower = ref.trim().toLowerCase();
              const found = next.incomeStreams.find(
                i =>
                  i.id === ref.trim() || i.name.trim().toLowerCase() === lower,
              );
              if (!found) throw new Error(`Unknown income stream "${ref}".`);
              next.incomeStreams = next.incomeStreams.filter(
                i => i.id !== found.id,
              );
              changes.push(`removed income stream "${found.name || found.id}"`);
            }

            // Upsert / remove lump sums
            for (const ls of args.upsert_lump_sums ?? []) {
              let existing: MonteCarloLumpSum | undefined;
              if (ls.id) {
                existing = next.lumpSums.find(x => x.id === ls.id);
              }
              if (!existing && ls.name) {
                const lower = ls.name.trim().toLowerCase();
                existing = next.lumpSums.find(
                  x => x.name.trim().toLowerCase() === lower,
                );
              }
              const age = ls.age ?? existing?.age;
              if (age === undefined) {
                throw new Error(
                  `Lump sum "${ls.name || ls.id || 'new'}" requires an age.`,
                );
              }
              const target =
                existing ?? createMonteCarloLumpSum(ls.id || randomUUID(), age);
              const isNew = !existing;
              target.age = age;
              if (ls.name !== undefined) target.name = ls.name.trim();
              if (ls.amount !== undefined) {
                target.amount = amountToCents(ls.amount);
              }
              if (ls.adjusts_with_inflation !== undefined) {
                target.adjustsWithInflation = ls.adjusts_with_inflation;
              }
              if (ls.source_pot === null) {
                target.sourcePotId = null;
              } else if (ls.source_pot !== undefined) {
                target.sourcePotId = resolvePotOrThrow(
                  next.pots,
                  ls.source_pot,
                ).id;
              }
              if (ls.tax_rate !== undefined) target.taxRate = ls.tax_rate;
              if (ls.taxable_fraction !== undefined) {
                target.taxableFraction = ls.taxable_fraction;
              }
              if (isNew) {
                next.lumpSums.push(target);
                changes.push(`created lump sum "${target.name || target.id}"`);
              } else {
                changes.push(`updated lump sum "${target.name || target.id}"`);
              }
            }

            for (const ref of args.remove_lump_sum_ids ?? []) {
              const lower = ref.trim().toLowerCase();
              const found = next.lumpSums.find(
                l =>
                  l.id === ref.trim() || l.name.trim().toLowerCase() === lower,
              );
              if (!found) throw new Error(`Unknown lump sum "${ref}".`);
              next.lumpSums = next.lumpSums.filter(l => l.id !== found.id);
              changes.push(`removed lump sum "${found.name || found.id}"`);
            }

            if (changes.length === 0 && !args.sync_pot_balances) {
              throw new Error(
                'Provide at least one field, upsert/remove array, or sync_pot_balances: true.',
              );
            }

            if (!dry_run && changes.length > 0) {
              await actualApi.setPreference(
                'csp-monte-carlo-config',
                JSON.stringify(next),
              );
            }

            return toJsonContent(
              {
                saved: !dry_run && changes.length > 0,
                dry_run,
                change_count: changes.length,
                changes,
                pot_balance_sync_diffs: potBalanceSyncDiffs,
                config: summarizeConfig(next),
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

  // 3. update_household_profile
  server.registerTool(
    'update_household_profile',
    {
      title: 'Update Household Profile',
      description:
        'Updates household profile preferences (`csp-user-birth-date`, `csp-user-birth-year`, `csp-spouse-name`, `csp-spouse-birth-date`, `csp-spouse-birth-year`) and optionally syncs birth years into the saved Monte Carlo config so retirement tools and CSP stay in sync.',
      inputSchema: {
        user_birth_date: z
          .string()
          .nullable()
          .optional()
          .describe('Primary user birth date in YYYY-MM-DD format (or null).'),
        user_birth_year: z
          .number()
          .int()
          .min(1920)
          .max(2025)
          .nullable()
          .optional()
          .describe(
            'Primary user birth year (auto-derived if user_birth_date is provided).',
          ),
        spouse_name: z
          .string()
          .nullable()
          .optional()
          .describe('Spouse/partner display name (e.g. "Nicole").'),
        spouse_birth_date: z
          .string()
          .nullable()
          .optional()
          .describe(
            'Spouse/partner birth date in YYYY-MM-DD format (or null).',
          ),
        spouse_birth_year: z
          .number()
          .int()
          .min(1920)
          .max(2025)
          .nullable()
          .optional()
          .describe(
            'Spouse/partner birth year (auto-derived if spouse_birth_date is provided).',
          ),
        sync_to_monte_carlo: z
          .boolean()
          .optional()
          .describe(
            'Also sync userBirthYear and spouseBirthYear into `csp-monte-carlo-config` when a config exists (default: true).',
          ),
        dry_run: z
          .boolean()
          .optional()
          .describe('Preview updates without saving (default: false).'),
        budget_id: budgetIdSchema,
      },
      annotations: WRITE_IDEMPOTENT_ANNOTATIONS,
    },
    async ({
      user_birth_date,
      user_birth_year,
      spouse_name,
      spouse_birth_date,
      spouse_birth_year,
      sync_to_monte_carlo = true,
      dry_run = false,
      budget_id,
    }) => {
      try {
        if (
          user_birth_date !== undefined &&
          user_birth_date !== null &&
          !isValidDate(user_birth_date)
        ) {
          throw new Error(
            `Invalid user_birth_date "${user_birth_date}". Expected YYYY-MM-DD.`,
          );
        }
        if (
          spouse_birth_date !== undefined &&
          spouse_birth_date !== null &&
          !isValidDate(spouse_birth_date)
        ) {
          throw new Error(
            `Invalid spouse_birth_date "${spouse_birth_date}". Expected YYYY-MM-DD.`,
          );
        }

        const effectiveUserYear =
          user_birth_date !== undefined
            ? user_birth_date
              ? Number(user_birth_date.slice(0, 4))
              : null
            : user_birth_year;

        const effectiveSpouseYear =
          spouse_birth_date !== undefined
            ? spouse_birth_date
              ? Number(spouse_birth_date.slice(0, 4))
              : null
            : spouse_birth_year;

        if (
          user_birth_date === undefined &&
          user_birth_year === undefined &&
          spouse_name === undefined &&
          spouse_birth_date === undefined &&
          spouse_birth_year === undefined
        ) {
          throw new Error(
            'Provide at least one household field to update (user_birth_date, user_birth_year, spouse_name, spouse_birth_date, or spouse_birth_year).',
          );
        }

        const auth = resolveAuthForBudget(context, budget_id);
        return await runner.withBudget(
          auth,
          async (actualApi, meta) => {
            const prefs =
              (await actualApi.getPreferences()) as unknown as Record<
                string,
                unknown
              >;
            const updates: Array<{
              key:
                | 'csp-user-birth-date'
                | 'csp-user-birth-year'
                | 'csp-spouse-name'
                | 'csp-spouse-birth-date'
                | 'csp-spouse-birth-year';
              value: string;
            }> = [];

            if (user_birth_date !== undefined) {
              updates.push({
                key: 'csp-user-birth-date',
                value: user_birth_date ?? '',
              });
            }
            if (effectiveUserYear !== undefined) {
              updates.push({
                key: 'csp-user-birth-year',
                value:
                  effectiveUserYear !== null ? String(effectiveUserYear) : '',
              });
            }
            if (spouse_name !== undefined) {
              updates.push({
                key: 'csp-spouse-name',
                value: spouse_name?.trim() ?? '',
              });
            }
            if (spouse_birth_date !== undefined) {
              updates.push({
                key: 'csp-spouse-birth-date',
                value: spouse_birth_date ?? '',
              });
            }
            if (effectiveSpouseYear !== undefined) {
              updates.push({
                key: 'csp-spouse-birth-year',
                value:
                  effectiveSpouseYear !== null
                    ? String(effectiveSpouseYear)
                    : '',
              });
            }

            let syncedMonteCarlo = false;
            const { config: mcConfig, hadSavedConfig } =
              parseSavedMonteCarloConfig(prefs);
            if (
              sync_to_monte_carlo &&
              hadSavedConfig &&
              (effectiveUserYear !== undefined ||
                effectiveSpouseYear !== undefined)
            ) {
              if (effectiveUserYear !== undefined) {
                mcConfig.userBirthYear = effectiveUserYear;
              }
              if (effectiveSpouseYear !== undefined) {
                mcConfig.spouseBirthYear = effectiveSpouseYear;
              }
              syncedMonteCarlo = true;
            }

            if (!dry_run) {
              for (const u of updates) {
                await actualApi.setPreference(u.key, u.value);
              }
              if (syncedMonteCarlo) {
                await actualApi.setPreference(
                  'csp-monte-carlo-config',
                  JSON.stringify(mcConfig),
                );
              }
            }

            return toJsonContent(
              {
                saved: !dry_run,
                dry_run,
                synced_to_monte_carlo: syncedMonteCarlo,
                updated_preferences: Object.fromEntries(
                  updates.map(u => [u.key, u.value || null]),
                ),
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
}
