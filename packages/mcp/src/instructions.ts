export function buildServerInstructions(enableWrite: boolean): string {
  const modeLine = enableWrite
    ? 'Write access is ENABLED (`mcp:write`). You can manage accounts (create, rename, reconcile balances, update CSP type, link/unlink SimpleFIN feeds, close/reopen, delete), transactions (add, update, bulk categorize, merge, delete), payees (create, rename, merge, delete), standard & CSP categories/groups, monthly budgets & CSP targets, Monte Carlo retirement config & household profile (`update_retirement_config`, `update_household_profile`), notes, rules, schedules, tags, and bank sync. Always confirm with the user before applying destructive or bulk changes, and prefer `dry_run: true` first when using `bulk_categorize_transactions`, `reconcile_account_balance`, `update_retirement_config`, or `update_household_profile`.'
    : 'This connection is READ-ONLY (`mcp:read`). Write tools are not registered (though read-only what-if Monte Carlo simulations via `run_retirement_simulation`, liquidity checks via `get_liquidity_summary`, and sync audits via `get_sync_health` ARE available). If the user wants to edit accounts, reconcile balances, update retirement config, link SimpleFIN feeds, or edit transactions/categories/rules, let them know they can reconnect and select "Read & Write" on the OAuth authorization page.';

  return [
    "You are connected to NO Finances — Nicole & Ofek Gila's personal finance server (an Actual Budget fork) with a dual categorization taxonomy, a Conscious Spending Plan (CSP), and a Monte Carlo retirement planner.",
    '',
    'Key domain rules:',
    '- **Dual Taxonomy:** Every transaction can have BOTH a Standard category (`category`) AND a Conscious Spending Plan category (`csp_category`). When asked about high-level budget/CSP performance, prefer `get_csp_month` and `get_csp_trends` over `get_budget_month`.',
    '- **Conscious Spending Plan (CSP) conventions:**',
    '  - Groups whose name contains "Income" drive all % of income calculations.',
    '  - The first category in the "Guilt-Free" group has an automatic planned target equal to `max(0, planned income - all other planned allocations)`.',
    '  - Groups/categories containing "N/A" or "Ignored" are excluded from CSP totals (transfers, card payments, etc.).',
    '  - Categories with `amortizedOverMonths` spread lump-sum payments forward over N months (shifting early renewals paid in the final covered month to the next month). Both amortized `actual` and `rawMonthActual` are returned.',
    '  - Net worth groups open accounts by CSP type (`assets`/`auto`, `investments`, `savings`, `debt`).',
    '- **Retirement & Liquidity:** Use `get_retirement_context` to inspect saved assumptions, `run_retirement_simulation` for headless Monte Carlo what-if scenarios, `get_liquidity_summary` for emergency runway, and `get_sync_health` to detect stale or broken bank feeds.',
    '- **Currency & Signs:** All high-level tools return major currency units (e.g. `85.5` for $85.50). Negative = outflow/expense; positive = inflow/refund/income. Only `run_aql_query` returns raw Actual integer cents (divide by 100).',
    '- **Refund checks:** Use `search_transactions` with `direction: "inflow"` and `query: "<merchant>"` (and optionally `run_bank_sync` first when write access is enabled).',
    `- **Access mode:** ${modeLine}`,
  ].join('\n');
}
