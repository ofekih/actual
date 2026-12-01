import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export function registerMcpPrompts(
  server: McpServer,
  enableWrite: boolean,
): void {
  server.registerPrompt(
    'monthly_csp_review',
    {
      title: 'Monthly Conscious Spending Plan Review',
      description:
        'Run a complete monthly Conscious Spending Plan check-in: planned vs. amortized actuals, guilt-free burn, net cash flow, net worth, and standout movers.',
      argsSchema: {
        month: z
          .string()
          .optional()
          .describe(
            'Target month in YYYY-MM format (defaults to current month).',
          ),
      },
    },
    ({ month }) => {
      const target = month?.trim() || 'the current month';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Please run a Conscious Spending Plan (CSP) review for ${target}.`,
                '1. Call `get_csp_month` (with `include_net_worth_accounts: false`) and `get_csp_trends` (last 6 months).',
                '2. Summarize Income, Fixed Costs, Investments, Guilt-Free Spending, and Net Cash Flow (with % of income vs. plan).',
                '3. Highlight any categories significantly over or under plan, noting amortized categories where raw spend differs from amortized actual.',
                '4. Note our Net Worth snapshot and 6-month trend, plus 2–3 concrete takeaways.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'refund_check',
    {
      title: 'Check If a Refund Landed',
      description:
        'Check whether a refund or credit from a merchant has posted (optionally syncing banks first when write access is enabled).',
      argsSchema: {
        merchant: z.string().describe('Merchant or payee name to search for.'),
        days: z
          .string()
          .optional()
          .describe('How many days back to look (default: 60).'),
      },
    },
    ({ merchant, days }) => {
      const lookback = days?.trim() || '60';
      const syncStep = enableWrite
        ? '1. First ask if I want to run `run_bank_sync`, or search existing transactions immediately and offer to sync if nothing recent appears.\n'
        : '';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Did my refund from "${merchant}" come through in the last ${lookback} days?`,
                `${syncStep}Search both inflows (` +
                  '`direction: "inflow"`' +
                  `) and outflows (` +
                  '`direction: "outflow"`' +
                  `) matching "${merchant}" via ` +
                  '`search_transactions`' +
                  ', compare the original charge(s) against any refund credits, and tell me clearly whether the refund posted, for how much, and whether it is cleared.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'triage_uncategorized',
    {
      title: 'Triage Uncategorized Transactions',
      description:
        'Review transactions missing a standard category or CSP category and propose categorizations.',
      argsSchema: {
        limit: z
          .string()
          .optional()
          .describe(
            'Maximum uncategorized transactions to inspect (default: 25).',
          ),
      },
    },
    ({ limit }) => {
      const maxCount = limit?.trim() || '25';
      const applyHint = enableWrite
        ? 'Wait for my confirmation before calling `bulk_categorize_transactions` or `update_transaction`.'
        : 'Since this session is read-only, present a clean table of recommendations I can review.';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `Fetch up to ${maxCount} uncategorized transactions using \`list_uncategorized_transactions\` and fetch both taxonomies with \`list_categories\`.`,
                'For each transaction, propose both the best Standard Category and CSP Category (using recent transactions for the same payee via `search_transactions` when helpful).',
                applyHint,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'retirement_what_if',
    {
      title: 'Retirement / Monte Carlo What-If',
      description:
        'Pull your CSP retirement & Monte Carlo context (investments, contributions, living expenses, ages) and model a financial what-if scenario.',
      argsSchema: {
        scenario: z
          .string()
          .optional()
          .describe(
            'Optional scenario to model (e.g. "increase guilt-free spending by $500/mo" or "retire at 55").',
          ),
      },
    },
    ({ scenario }) => {
      const question =
        scenario?.trim() ||
        'summarize our current retirement readiness and key levers (savings rate, living expenses, target retirement age)';
      return {
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                'Call `get_retirement_context` and `get_net_worth` to gather our live CSP investments, annual contributions, trailing-12-month living expenses (Fixed Costs + Guilt-Free), household ages, and saved Monte Carlo settings.',
                `Then analyze this scenario: ${question}. Show your assumptions clearly (expected return, inflation, safe withdrawal rate).`,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );
}
