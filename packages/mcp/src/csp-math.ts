export type CspAccountType =
  | 'savings'
  | 'investments'
  | 'assets'
  | 'auto'
  | 'debt';

export type CspAccountTypeMap = Record<string, CspAccountType | string>;

export type CspCategoryInput = {
  id: string;
  name: string;
  group: string;
  moving_average_months?: number | null;
  sort_order?: number;
};

export type CspCategoryGroupInput = {
  id: string;
  name: string;
  sort_order?: number;
  categories: CspCategoryInput[];
};

export type AccountSnapshotInput = {
  id: string;
  name: string;
  closed?: boolean;
  offbudget?: boolean;
  balanceCents: number;
};

export type CspCategoryMonthLine = {
  id: string;
  name: string;
  planned: number;
  actual: number;
  rawMonthActual: number;
  amortizedOverMonths: number | null;
  isAutomaticGuiltFree: boolean;
  plannedPctOfIncome: number | null;
  actualPctOfIncome: number | null;
  variance: number;
};

export type CspGroupMonthLine = {
  id: string;
  name: string;
  isIncome: boolean;
  isGuiltFree: boolean;
  planned: number;
  actual: number;
  plannedPctOfIncome: number | null;
  actualPctOfIncome: number | null;
  variance: number;
  categories: CspCategoryMonthLine[];
};

export type CspNetWorthBreakdown = {
  assets: number;
  investments: number;
  savings: number;
  debt: number;
  totalNetWorth: number;
  unclassifiedOpenTotal: number;
  accountsByBucket?: {
    assets: Array<{ id: string; name: string; type: string; balance: number }>;
    investments: Array<{
      id: string;
      name: string;
      type: string;
      balance: number;
    }>;
    savings: Array<{ id: string; name: string; type: string; balance: number }>;
    debt: Array<{ id: string; name: string; type: string; balance: number }>;
    unclassified: Array<{ id: string; name: string; balance: number }>;
  };
};

export type CspMonthSummary = {
  month: string;
  income: {
    planned: number;
    actual: number;
    variance: number;
  };
  groups: CspGroupMonthLine[];
  netCashFlow: {
    plannedNet: number;
    actualNet: number;
    plannedPctOfIncome: number | null;
    actualPctOfIncome: number | null;
    totalPlannedExpenses: number;
    totalActualExpenses: number;
    availableForGuiltFree: number;
    guiltFreePlanned: number;
    guiltFreeSpent: number;
  };
  netWorth: CspNetWorthBreakdown;
};

export function centsToAmount(cents: number): number {
  return Math.round(cents) / 100;
}

export function amountToCents(amount: number): number {
  return Math.round(amount * 100);
}

export function roundPct(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatMonthFromDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function currentMonth(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

export function isValidMonth(month: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
}

export function isValidDate(date: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(date);
}

export function addMonths(month: string, delta: number): string {
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const monthIndex = Number(monthStr) - 1;
  const total = year * 12 + monthIndex + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth + 1).padStart(2, '0')}`;
}

export function subMonths(month: string, delta: number): string {
  return addMonths(month, -delta);
}

export function getMonthStart(month: string): string {
  return `${month}-01`;
}

export function getMonthEnd(month: string): string {
  const [yearStr, monthStr] = month.split('-');
  const year = Number(yearStr);
  const monthNum = Number(monthStr);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  return `${month}-${String(lastDay).padStart(2, '0')}`;
}

export function monthRange(startMonth: string, endMonth: string): string[] {
  if (startMonth > endMonth) return [];
  const result: string[] = [];
  let cursor = startMonth;
  while (cursor <= endMonth && result.length < 600) {
    result.push(cursor);
    cursor = addMonths(cursor, 1);
  }
  return result;
}

export function isHiddenCspName(name: string): boolean {
  return name.includes('N/A') || name.includes('Ignored');
}

export function isIncomeGroupName(name: string): boolean {
  return name.toLowerCase().includes('income');
}

export function isGuiltFreeGroupName(name: string): boolean {
  return name.toLowerCase().includes('guilt-free');
}

export function filterVisibleCspGroups(
  groups: CspCategoryGroupInput[],
): CspCategoryGroupInput[] {
  return groups
    .filter(group => !isHiddenCspName(group.name))
    .map(group => ({
      ...group,
      categories: [...group.categories]
        .filter(cat => !isHiddenCspName(cat.name))
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
    }))
    .filter(group => group.categories.length > 0)
    .sort((a, b) => {
      const aIncome = isIncomeGroupName(a.name) ? 0 : 1;
      const bIncome = isIncomeGroupName(b.name) ? 0 : 1;
      if (aIncome !== bIncome) return aIncome - bIncome;
      return (a.sort_order ?? 0) - (b.sort_order ?? 0);
    });
}

/**
 * Mirrors `calculateForwardAmortization` in desktop-client CSP view:
 * each month's total for an amortized category is spread evenly over the next
 * `periodMonths` months starting in the month paid. If a payment lands in the
 * final month of the previous coverage period (early renewal), it shifts to
 * start the following month so it does not double-count.
 */
export function calculateForwardAmortization(
  monthlySums: Record<string, number>,
  periodMonths: number,
): Record<string, number> {
  const sortedMonths = Object.keys(monthlySums).sort();

  let lastCoveredMonth: string | null = null;
  const monthlyAllocation: Record<string, number> = {};

  for (const month of sortedMonths) {
    const totalAmount = Math.abs(monthlySums[month] || 0);
    if (totalAmount === 0) continue;

    const monthlyAmount = Math.round(totalAmount / periodMonths);

    let startMonth = month;
    if (lastCoveredMonth && month === lastCoveredMonth) {
      startMonth = addMonths(lastCoveredMonth, 1);
    }

    const endMonth = addMonths(startMonth, periodMonths - 1);
    if (!lastCoveredMonth || endMonth > lastCoveredMonth) {
      lastCoveredMonth = endMonth;
    }

    let cursor = startMonth;
    for (let i = 0; i < periodMonths; i++) {
      monthlyAllocation[cursor] =
        (monthlyAllocation[cursor] || 0) + monthlyAmount;
      cursor = addMonths(cursor, 1);
    }
  }

  return monthlyAllocation;
}

export function getAutomaticGuiltFreeCategoryId(
  visibleGroups: CspCategoryGroupInput[],
): string | null {
  const guiltFreeGroup = visibleGroups.find(g => isGuiltFreeGroupName(g.name));
  if (!guiltFreeGroup || guiltFreeGroup.categories.length === 0) {
    return null;
  }
  return guiltFreeGroup.categories[0].id;
}

export function getCspTargetAmountCents(
  cat: CspCategoryInput,
  visibleGroups: CspCategoryGroupInput[],
  targetsCents: Record<string, number>,
): number {
  const automaticCategoryId = getAutomaticGuiltFreeCategoryId(visibleGroups);

  if (cat.id === automaticCategoryId) {
    let totalIncome = 0;
    let totalOtherAllocated = 0;

    for (const group of visibleGroups) {
      const groupIsIncome = isIncomeGroupName(group.name);
      for (const c of group.categories) {
        const target = Math.abs(targetsCents[c.id] ?? 0);
        if (groupIsIncome) {
          totalIncome += target;
        } else if (c.id !== automaticCategoryId) {
          totalOtherAllocated += target;
        }
      }
    }

    return Math.max(0, totalIncome - totalOtherAllocated);
  }

  const planned = targetsCents[cat.id];
  return planned != null ? Math.abs(planned) : 0;
}

export function computeCspNetWorth(
  accounts: AccountSnapshotInput[],
  accountTypes: CspAccountTypeMap,
  includeAccounts = false,
): CspNetWorthBreakdown {
  let assetsCents = 0;
  let investmentsCents = 0;
  let savingsCents = 0;
  let debtCents = 0;
  let unclassifiedOpenCents = 0;

  const assetsList: Array<{
    id: string;
    name: string;
    type: string;
    balance: number;
  }> = [];
  const investmentsList: Array<{
    id: string;
    name: string;
    type: string;
    balance: number;
  }> = [];
  const savingsList: Array<{
    id: string;
    name: string;
    type: string;
    balance: number;
  }> = [];
  const debtList: Array<{
    id: string;
    name: string;
    type: string;
    balance: number;
  }> = [];
  const unclassifiedList: Array<{ id: string; name: string; balance: number }> =
    [];

  for (const account of accounts) {
    if (account.closed) continue;
    const type = accountTypes[account.id];
    const balance = centsToAmount(account.balanceCents);

    if (type === 'savings') {
      savingsCents += account.balanceCents;
      savingsList.push({ id: account.id, name: account.name, type, balance });
    } else if (type === 'investments') {
      investmentsCents += account.balanceCents;
      investmentsList.push({
        id: account.id,
        name: account.name,
        type,
        balance,
      });
    } else if (type === 'assets' || type === 'auto') {
      assetsCents += account.balanceCents;
      assetsList.push({ id: account.id, name: account.name, type, balance });
    } else if (type === 'debt') {
      debtCents += account.balanceCents;
      debtList.push({ id: account.id, name: account.name, type, balance });
    } else {
      unclassifiedOpenCents += account.balanceCents;
      unclassifiedList.push({ id: account.id, name: account.name, balance });
    }
  }

  const totalNetWorthCents =
    savingsCents + investmentsCents + assetsCents + debtCents;

  const result: CspNetWorthBreakdown = {
    assets: centsToAmount(assetsCents),
    investments: centsToAmount(investmentsCents),
    savings: centsToAmount(savingsCents),
    debt: centsToAmount(debtCents),
    totalNetWorth: centsToAmount(totalNetWorthCents),
    unclassifiedOpenTotal: centsToAmount(unclassifiedOpenCents),
  };

  if (includeAccounts) {
    result.accountsByBucket = {
      assets: assetsList,
      investments: investmentsList,
      savings: savingsList,
      debt: debtList,
      unclassified: unclassifiedList,
    };
  }

  return result;
}

export function computeCspMonthSummary(params: {
  month: string;
  groups: CspCategoryGroupInput[];
  targetsCents: Record<string, number>;
  rawMonthActualsCents: Record<string, number>;
  amortizedCategoryMonthlySumsCents: Record<string, Record<string, number>>;
  accountsAtMonthEnd: AccountSnapshotInput[];
  accountTypes: CspAccountTypeMap;
  includeNetWorthAccounts?: boolean;
}): CspMonthSummary {
  const {
    month,
    groups,
    targetsCents,
    rawMonthActualsCents,
    amortizedCategoryMonthlySumsCents,
    accountsAtMonthEnd,
    accountTypes,
    includeNetWorthAccounts = false,
  } = params;

  const visibleGroups = filterVisibleCspGroups(groups);
  const automaticCategoryId = getAutomaticGuiltFreeCategoryId(visibleGroups);

  // Precompute amortized values for any category with moving_average_months > 0
  const amortizedForMonthCents: Record<string, number> = {};
  for (const group of visibleGroups) {
    for (const cat of group.categories) {
      if (cat.moving_average_months != null && cat.moving_average_months > 0) {
        const schedule = calculateForwardAmortization(
          amortizedCategoryMonthlySumsCents[cat.id] ?? {},
          cat.moving_average_months,
        );
        amortizedForMonthCents[cat.id] = Math.abs(schedule[month] ?? 0);
      }
    }
  }

  let plannedIncomeCents = 0;
  let actualIncomeCents = 0;

  for (const group of visibleGroups) {
    if (!isIncomeGroupName(group.name)) continue;
    for (const cat of group.categories) {
      plannedIncomeCents += getCspTargetAmountCents(
        cat,
        visibleGroups,
        targetsCents,
      );
      const isAmortized =
        cat.moving_average_months != null && cat.moving_average_months > 0;
      actualIncomeCents += isAmortized
        ? (amortizedForMonthCents[cat.id] ?? 0)
        : Math.abs(rawMonthActualsCents[cat.id] ?? 0);
    }
  }

  let otherPlannedCents = 0;
  let otherActualCents = 0;
  let guiltFreePlannedCents = 0;
  let guiltFreeActualCents = 0;

  const groupLines: CspGroupMonthLine[] = visibleGroups.map(group => {
    const isIncome = isIncomeGroupName(group.name);
    const isGuiltFree = isGuiltFreeGroupName(group.name);

    let groupPlannedCents = 0;
    let groupActualCents = 0;

    const categoryLines: CspCategoryMonthLine[] = group.categories.map(cat => {
      const plannedCents = getCspTargetAmountCents(
        cat,
        visibleGroups,
        targetsCents,
      );
      const rawCents = Math.abs(rawMonthActualsCents[cat.id] ?? 0);
      const isAmortized =
        cat.moving_average_months != null && cat.moving_average_months > 0;
      const actualCents = isAmortized
        ? (amortizedForMonthCents[cat.id] ?? 0)
        : rawCents;

      groupPlannedCents += plannedCents;
      groupActualCents += actualCents;

      return {
        id: cat.id,
        name: cat.name,
        planned: centsToAmount(plannedCents),
        actual: centsToAmount(actualCents),
        rawMonthActual: centsToAmount(rawCents),
        amortizedOverMonths: isAmortized
          ? (cat.moving_average_months ?? null)
          : null,
        isAutomaticGuiltFree: cat.id === automaticCategoryId,
        plannedPctOfIncome:
          plannedIncomeCents > 0
            ? roundPct((plannedCents / plannedIncomeCents) * 100)
            : null,
        actualPctOfIncome:
          actualIncomeCents > 0
            ? roundPct((actualCents / actualIncomeCents) * 100)
            : null,
        variance: centsToAmount(actualCents - plannedCents),
      };
    });

    if (!isIncome) {
      if (isGuiltFree) {
        guiltFreePlannedCents += groupPlannedCents;
        guiltFreeActualCents += groupActualCents;
      } else {
        otherPlannedCents += groupPlannedCents;
        otherActualCents += groupActualCents;
      }
    }

    return {
      id: group.id,
      name: group.name,
      isIncome,
      isGuiltFree,
      planned: centsToAmount(groupPlannedCents),
      actual: centsToAmount(groupActualCents),
      plannedPctOfIncome:
        plannedIncomeCents > 0
          ? roundPct((groupPlannedCents / plannedIncomeCents) * 100)
          : null,
      actualPctOfIncome:
        actualIncomeCents > 0
          ? roundPct((groupActualCents / actualIncomeCents) * 100)
          : null,
      variance: centsToAmount(groupActualCents - groupPlannedCents),
      categories: categoryLines,
    };
  });

  const totalPlannedExpensesCents = otherPlannedCents + guiltFreePlannedCents;
  const totalActualExpensesCents = otherActualCents + guiltFreeActualCents;
  const plannedNetCents = plannedIncomeCents - totalPlannedExpensesCents;
  const actualNetCents = actualIncomeCents - totalActualExpensesCents;
  const availableForGuiltFreeCents = Math.max(
    0,
    actualIncomeCents - otherActualCents,
  );

  const netWorth = computeCspNetWorth(
    accountsAtMonthEnd,
    accountTypes,
    includeNetWorthAccounts,
  );

  return {
    month,
    income: {
      planned: centsToAmount(plannedIncomeCents),
      actual: centsToAmount(actualIncomeCents),
      variance: centsToAmount(actualIncomeCents - plannedIncomeCents),
    },
    groups: groupLines,
    netCashFlow: {
      plannedNet: centsToAmount(plannedNetCents),
      actualNet: centsToAmount(actualNetCents),
      plannedPctOfIncome:
        plannedIncomeCents > 0
          ? roundPct((plannedNetCents / plannedIncomeCents) * 100)
          : null,
      actualPctOfIncome:
        actualIncomeCents > 0
          ? roundPct((actualNetCents / actualIncomeCents) * 100)
          : null,
      totalPlannedExpenses: centsToAmount(totalPlannedExpensesCents),
      totalActualExpenses: centsToAmount(totalActualExpensesCents),
      availableForGuiltFree: centsToAmount(availableForGuiltFreeCents),
      guiltFreePlanned: centsToAmount(guiltFreePlannedCents),
      guiltFreeSpent: centsToAmount(guiltFreeActualCents),
    },
    netWorth,
  };
}
