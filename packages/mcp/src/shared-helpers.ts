import { z } from 'zod';

import type {
  BudgetApi,
  BudgetAuthConfig,
  BudgetExecutionMeta,
} from './budget-engine';
import type { CspAccountTypeMap } from './csp-math';

export type AvailableBudget = {
  syncId: string;
  name: string;
  encrypted?: boolean;
};

export type McpServerContext = {
  defaultAuth: BudgetAuthConfig;
  availableBudgets?: AvailableBudget[];
  enableWrite?: boolean;
  publicBaseUrl?: string;
};

export type AqlResult<T> = {
  data?: T[];
};

export type TxRow = {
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

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const WRITE_IDEMPOTENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const WRITE_NON_IDEMPOTENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const WRITE_DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const budgetIdSchema = z
  .string()
  .optional()
  .describe(
    'Optional budget sync ID or budget name (only needed if you have multiple budgets).',
  );

export function parseCspAccountTypes(
  prefs: Record<string, unknown>,
): CspAccountTypeMap {
  const raw = prefs['csp-account-types'];
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as CspAccountTypeMap)
      : {};
  } catch {
    return {};
  }
}

export function resolveAuthForBudget(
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

export function toJsonContent(
  payload: Record<string, unknown>,
  meta?: BudgetExecutionMeta,
  opts?: { includeStructuredContent?: boolean },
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
    ...(opts?.includeStructuredContent ? { structuredContent: output } : {}),
  };
}

export function toErrorContent(error: unknown) {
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

export async function loadLookupMaps(actualApi: BudgetApi) {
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

/**
 * Resolves an entity by exact ID, exact case-insensitive name, or unique
 * substring match; throws a clear disambiguation error when ambiguous.
 */
export function resolveNamedEntity<T extends { id: string; name: string }>(
  items: T[],
  input: string,
  entityLabel: string,
): T {
  const trimmed = input.trim();
  const byId = items.find(item => item.id === trimmed);
  if (byId) return byId;

  const lower = trimmed.toLowerCase();
  const exact = items.filter(item => item.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(
      `Multiple ${entityLabel} entries match "${input}": ${exact.map(e => `${e.name} (${e.id})`).join(', ')}. Please specify the exact ID.`,
    );
  }

  const partial = items.filter(item => item.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(
      `Ambiguous ${entityLabel} "${input}" matches: ${partial
        .slice(0, 6)
        .map(e => `${e.name} (${e.id})`)
        .join(', ')}. Please be more specific or pass the exact ID.`,
    );
  }

  throw new Error(`No ${entityLabel} found matching "${input}".`);
}
