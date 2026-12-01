import { describe, expect, it } from 'vitest';

import {
  calculateForwardAmortization,
  computeCspMonthSummary,
  computeCspNetWorth,
} from './csp-math';

describe('csp-math', () => {
  describe('calculateForwardAmortization', () => {
    it('spreads a payment evenly over N months starting in the payment month', () => {
      const result = calculateForwardAmortization({ '2026-01': -60000 }, 6);
      expect(result).toEqual({
        '2026-01': 10000,
        '2026-02': 10000,
        '2026-03': 10000,
        '2026-04': 10000,
        '2026-05': 10000,
        '2026-06': 10000,
      });
    });

    it('shifts an early renewal paid in the last month of the prior window to the next month', () => {
      const result = calculateForwardAmortization(
        {
          '2026-01': -60000,
          '2026-06': -66000,
        },
        6,
      );
      expect(result['2026-06']).toBe(10000);
      expect(result['2026-07']).toBe(11000);
      expect(result['2026-12']).toBe(11000);
    });
  });

  describe('computeCspNetWorth', () => {
    it('classifies open accounts by CSP type, merges auto into assets, and excludes closed accounts', () => {
      const result = computeCspNetWorth(
        [
          { id: 'a1', name: 'Checking', balanceCents: 500000 },
          { id: 'a2', name: 'Brokerage', balanceCents: 2000000 },
          { id: 'a3', name: 'Home', balanceCents: 30000000 },
          { id: 'a4', name: 'Car', balanceCents: 1500000 },
          { id: 'a5', name: 'Mortgage', balanceCents: -20000000 },
          { id: 'a6', name: 'Closed Card', closed: true, balanceCents: -10000 },
          { id: 'a7', name: 'Unmapped Cash', balanceCents: 25000 },
        ],
        {
          a1: 'savings',
          a2: 'investments',
          a3: 'assets',
          a4: 'auto',
          a5: 'debt',
          a6: 'debt',
        },
        true,
      );

      expect(result.savings).toBe(5000);
      expect(result.investments).toBe(20000);
      expect(result.assets).toBe(315000);
      expect(result.debt).toBe(-200000);
      expect(result.totalNetWorth).toBe(140000);
      expect(result.unclassifiedOpenTotal).toBe(250);
      expect(result.accountsByBucket?.assets).toHaveLength(2);
      expect(result.accountsByBucket?.debt).toHaveLength(1);
      expect(result.accountsByBucket?.unclassified).toHaveLength(1);
    });
  });

  describe('computeCspMonthSummary', () => {
    it('computes automatic guilt-free planned remainder, amortization, and net cash flow', () => {
      const summary = computeCspMonthSummary({
        month: '2026-03',
        groups: [
          {
            id: 'g-inc',
            name: 'Income',
            sort_order: 2,
            categories: [{ id: 'c-salary', name: 'Salary', group: 'g-inc' }],
          },
          {
            id: 'g-fixed',
            name: 'Fixed Costs',
            sort_order: 1,
            categories: [
              { id: 'c-rent', name: 'Housing', group: 'g-fixed' },
              {
                id: 'c-ins',
                name: 'Car Insurance',
                group: 'g-fixed',
                moving_average_months: 6,
              },
            ],
          },
          {
            id: 'g-invest',
            name: 'Investments',
            sort_order: 3,
            categories: [
              { id: 'c-401k', name: 'Retirement', group: 'g-invest' },
            ],
          },
          {
            id: 'g-guilt',
            name: 'Guilt-Free Spending',
            sort_order: 4,
            categories: [
              {
                id: 'c-gf-auto',
                name: 'Guilt-Free',
                group: 'g-guilt',
                sort_order: 1,
              },
            ],
          },
          {
            id: 'g-ignored',
            name: 'N/A Ignored',
            sort_order: 5,
            categories: [
              { id: 'c-xfer', name: 'Transfers', group: 'g-ignored' },
            ],
          },
        ],
        targetsCents: {
          'c-salary': 1000000, // $10,000
          'c-rent': 300000, // $3,000
          'c-ins': 20000, // $200
          'c-401k': 200000, // $2,000
        },
        rawMonthActualsCents: {
          'c-salary': 1000000,
          'c-rent': -300000,
          'c-ins': 0, // paid in Jan, amortized into Mar
          'c-401k': -200000,
          'c-gf-auto': -250000,
        },
        amortizedCategoryMonthlySumsCents: {
          'c-ins': {
            '2026-01': -120000, // $1,200 / 6 = $200/mo Jan-Jun
          },
        },
        accountsAtMonthEnd: [
          { id: 'acc-1', name: 'Checking', balanceCents: 1000000 },
        ],
        accountTypes: { 'acc-1': 'savings' },
      });

      // Hidden group filtered out, Income sorted first
      expect(summary.groups.map(g => g.name)).toEqual([
        'Income',
        'Fixed Costs',
        'Investments',
        'Guilt-Free Spending',
      ]);

      expect(summary.income).toEqual({
        planned: 10000,
        actual: 10000,
        variance: 0,
      });

      // Fixed Costs: Housing $3,000 + Amortized Car Insurance $200
      const fixedGroup = summary.groups.find(g => g.id === 'g-fixed');
      expect(fixedGroup?.actual).toBe(3200);
      const insCat = fixedGroup?.categories.find(c => c.id === 'c-ins');
      expect(insCat?.actual).toBe(200);
      expect(insCat?.rawMonthActual).toBe(0);
      expect(insCat?.amortizedOverMonths).toBe(6);

      // Automatic Guilt-Free planned = 10,000 - (3,000 + 200 + 2,000) = 4,800
      const gfGroup = summary.groups.find(g => g.id === 'g-guilt');
      expect(gfGroup?.planned).toBe(4800);
      expect(gfGroup?.categories[0].isAutomaticGuiltFree).toBe(true);

      // Net Cash Flow: actual income $10,000 - ($3,200 + $2,000 + $2,500) = $2,300
      expect(summary.netCashFlow.plannedNet).toBe(0);
      expect(summary.netCashFlow.actualNet).toBe(2300);
      expect(summary.netCashFlow.availableForGuiltFree).toBe(4800);
      expect(summary.netCashFlow.guiltFreeSpent).toBe(2500);
      expect(summary.netWorth.totalNetWorth).toBe(10000);
    });
  });
});
