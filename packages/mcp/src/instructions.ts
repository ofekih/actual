export function buildServerInstructions(enableWrite: boolean): string {
  const modeLine = enableWrite
    ? 'Write access is ENABLED (`mcp:write`). Always confirm with the user before applying bulk or high-impact changes, and prefer `dry_run: true` first when using `bulk_categorize_transactions`.'
    : 'This connection is READ-ONLY (`mcp:read`). Write tools are not registered; if the user wants to edit transactions, targets, rules, or run bank sync, let them know they can reconnect and select "Read & Write" on the OAuth authorization page.';

  return [
    'You are connected to an Actual Budget instance (NO Finances personal fork) with a dual categorization taxonomy and a Conscious Spending Plan (CSP).',
    '',
    'Key domain rules:',
    '- **Dual Taxonomy:** Every transaction can have BOTH a Standard category (`category`) AND a Conscious Spending Plan category (`csp_category`). When asked about high-level budget/CSP performance, prefer `get_csp_month` and `get_csp_trends` over `get_budget_month`.',
    '- **Conscious Spending Plan (CSP) conventions:**',
    '  - Groups whose name contains "Income" drive all % of income calculations.',
    '  - The first category in the "Guilt-Free" group has an automatic planned target equal to `max(0, planned income - all other planned allocations)`.',
    '  - Groups/categories containing "N/A" or "Ignored" are excluded from CSP totals (transfers, card payments, etc.).',
    '  - Categories with `amortizedOverMonths` spread lump-sum payments forward over N months (shifting early renewals paid in the final covered month to the next month). Both amortized `actual` and `rawMonthActual` are returned.',
    '  - Net worth groups open accounts by CSP type (`assets`/`auto`, `investments`, `savings`, `debt`).',
    '- **Currency & Signs:** All high-level tools return major currency units (e.g. `85.5` for $85.50). Negative = outflow/expense; positive = inflow/refund/income. Only `run_aql_query` returns raw Actual integer cents (divide by 100).',
    '- **Refund checks:** Use `search_transactions` with `direction: "inflow"` and `query: "<merchant>"` (and optionally `run_bank_sync` first when write access is enabled).',
    `- **Access mode:** ${modeLine}`,
  ].join('\n');
}
