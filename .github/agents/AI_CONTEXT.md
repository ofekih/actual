# AI Context & Vision for Actual Budget (NO Finances fork)

This file serves as a persistent context guide for future AI agents working on this Actual Budget repository. It outlines the user's overarching vision for transaction categorization, AI integration, and the Conscious Spending Plan (CSP), and documents how the CSP is actually implemented today.

This repo is a personal fork of `actualbudget/actual` (web app branded **NO Finances**). The CSP tab (`/csp`) is the default landing route instead of `/budget`.

## 1. Categorization Taxonomy (Double-Classification System)

Every transaction has TWO distinct, parallel 2-tier categorizations:

1. **Standard Taxonomy:** `Category Group` -> `Category` (e.g., "Food & Drink" -> "Restaurants"). Stored in `transactions.category`. Used for granular tracking and the regular envelope/tracking budget.
2. **CSP Taxonomy:** `CSP Category Group` -> `CSP Category` (e.g., "Fixed Costs" -> "Housing"). Stored in `transactions.csp_category`. Based on Ramit Sethi's Conscious Spending Plan. Used for high-level, actionable insights on the CSP tab.

_Note: While category options should generally be fixed, if the LLM determines no existing category is adequate, it must be able to suggest a new one in either taxonomy._

## 2. LLM Requirements & Context Injection

- **Model**: Gemini 3.8 Flash (`gemini-3.8-flash`, set in `packages/loot-core/src/server/ai/index.ts` and `categorize.ts`).
- **Workflow:** `AICategorizeProvider` (mounted in `FinancesApp.tsx`) automatically pre-categorizes new uncategorized transactions (missing `category` **or** `csp_category`) in the background (up to 30 per batch, with leader/follower payee deduplication and a `localStorage` draft cache keyed by budget + transaction fingerprint). The Titlebar replaces the old separate `✨` button with one unified status pill (`Categorizing X / Y…` → `✨ N ready to review`) linking to the dedicated `/ai-categorize` triage review page (`AICategorizePage`, grouped into Needs Review vs. High Confidence with inline edits, rule toggles, sibling cascades, expandable Reasoning / Ask AI, a persisted **CSP-First** toggle that collapses the standard Category column into a subtle Payee caption, single-row confirm, and Confirm All via `commitAICategorizationBatch`). Single-transaction right-click still opens `AICategorizeReviewModal` (`useAICategorizeSession`).
- **One-off vs. Rule Creation:** The LLM can suggest a one-off categorization or propose a rule to handle similar transactions indefinitely. The UI must allow the user to override these suggestions.
- **Grounding**: Uses Google Search Grounding to identify obscure merchants.
- **Context Injection** (`packages/loot-core/src/server/ai/context.ts`):
  - The current Standard Taxonomy and CSP Taxonomy.
  - The last 5-10 categorized transactions for the _same payee_.
  - The last 5-10 categorized transactions for the _same account_ (e.g. Credit Card) to understand context-specific spending patterns.
  - The schema for Actual's internal Rule Engine (Conditions & Actions).
- **Settings** (Settings → AI): Gemini API key (stored in the budget file), Test Connection / Test Categorization, Custom AI Instructions appended to the system prompt, Background Categorization toggle (`aiBackgroundCategorize` synced pref, default on when a Gemini API key is set), and "Seed Default Categories" (`server/ai/seed.ts` — **destructive**: wipes CSP categories and clears every transaction's `csp_category` before re-seeding both taxonomies).

## 3. CSP Implementation (current state)

The CSP is implemented and is the primary planning view. Key facts an agent needs:

### Data model (loot-core)

- Tables: `csp_category_groups`, `csp_categories` (view `v_csp_categories`), `csp_targets`. Types in `packages/loot-core/src/types/models/csp-category{,-group}.ts`.
- `csp_categories.moving_average_months` — the **Amortize...** setting (UI name "Category Amortization"; the old "moving average"/"smoothing" names survive in the column and some code).
- `csp_targets` rows are `(category, month YYYYMM, amount)`. `csp/get-targets` returns, per category, the most recent target with `month <= requested month`, so **a planned amount carries forward** until changed. `csp/set-target` writes the month being edited. Targets are stored as absolute values (sign is never meaningful).
- Rules support `csp_category` and `csp_category_group` fields/actions. Payee "learning" (`transaction-rules.ts` `getProbableCategory`) learns `csp_category` alongside `category`, and bank sync (`accounts/sync.ts` reconcile/match) preserves `csp_category`.
- Synced prefs: `csp-account-types` (JSON map accountId → `savings` | `investments` | `assets` | `auto` | `debt`), `csp-user-birth-date`, `csp-spouse-name`, `csp-spouse-birth-date` (+ derived `*-birth-year`), `csp-monte-carlo-config`.

### CSP tab UI (desktop-client)

- Main page: `packages/desktop-client/src/components/csp/index.tsx` (`Csp`). It **reuses the budget table** (`AutoSizingBudgetTable`) by adapting CSP groups into `CategoryGroupEntity[]` (`useCspCategoryGroups`) and injecting them through `CategoriesOverrideContext`, and swaps the month cells via `CspComponentsContext` (`CspCategoryMonth`, `CspGroupMonth`, `CspHeaderMonth`, `CspBudgetSummary`). Changes to shared budget components (`components/budget/*`) can affect the CSP tab — check `useCategoriesOverride()` / `isCsp` branches.
- Each month shows **Planned** (editable target) and **Actual** columns, each with a % of income. Multiple months display side by side (global `maxMonths` pref).
- **Actual** = sum of `csp_category` amounts for the month, **on-budget accounts only** (`'account.offbudget': false`). For amortized categories it is replaced by the forward amortization value (see below).
- **Deviation styling** on Actual: ≥10% / ≥5% over or under Planned shows double/single arrows; for expenses over = red/orange, under = blue/light blue; for income the colors are inverted (over = green).
- **Plan Drift Calibration** on Planned: non-income, non-amortized, non-auto categories ≥10% over plan for 3+ consecutive months show a subtle warning dot that opens a calibration popover comparing Current Planned vs. 6-Month Average with a one-click update rounded up cleanly via `roundUpToCleanCspTarget` ($5 / $10 / $25 / $50 steps).
- **Net worth summary card** at the top of each month: Assets / Investments / Savings / Debt totals from `csp-account-types` (closed accounts excluded; `auto` counts as Assets); clicking a row opens a per-account popover. The current month also shows a compact **Guilt-Free left** pacing line, and any month with uncategorized on-budget transactions (`csp_category: null`) shows a clickable warning strip linking to filtered `/accounts`. Mobile equivalent: `CspBudgetSummaryModal` (scoped to the selected month).
- **Net Cash Flow footer row** (`CspFooterRow.tsx`): Planned = income target − all planned allocations; Actual = actual income − actual spending, with a click-to-open breakdown popover (actual income, available for guilt-free, guilt-free spent, net surplus/deficit).
- **Drill-down & Amortization Hover:** clicking an Actual cell always navigates to `/accounts` filtered by `csp_category` (or `csp_category_group` for group rows), on-budget only; amortized categories widen the date range to cover the amortization window and show a hover tooltip breaking down each active payment, coverage window, monthly share, and remaining months.
- **Category sidebar menu** on CSP adds **Amortize...** (`CspCategorySettingsModal`); amortized categories show a trending-up icon with "Amortized over N months". Monthly category **notes forward-propagate** to later months (shared with the budget view).
- Mobile: `components/mobile/csp/MobileCspPage.tsx` (mounts `CspAuditsContext` for amortized categories, scopes Net Worth to the viewed month, stacks `%` cleanly below amounts, shows a Guilt-Free left strip, and drills into filtered transactions on category tap).

### Name-based conventions (important gotchas)

CSP logic keys off **group/category names**, not flags:

- A group whose name contains `income` is the income group (sorted to the top; drives all % calculations).
- The group whose name contains `guilt-free`: its **first category is automatic** — its Planned value is `max(0, income targets − all other planned allocations)` and is read-only.
- Groups/categories whose names contain `N/A` or `Ignored` are hidden from the CSP table (used for transfers, card payments, etc.).
- Monte Carlo matches groups by `invest`, `fixed`, and `guilt`/`fun`.

Renaming these groups silently changes behavior.

### Forward coverage amortization

`calculateForwardAmortization` / `calculateForwardAmortizationDetails` (`csp/index.tsx`, tests in `csp/index.test.ts`): each month's total for an amortized category is spread evenly over the next N months starting in the month paid. If a payment lands in the **last** month of the previous coverage window (early renewal), it is shifted to start the following month so it does not double count. The audit query looks back `max(12, N) * 2` months (or to the budget start).

### Other CSP integrations

- **Net Worth report / custom reports / Sankey:** a "CSP Mode" toggle groups accounts by `csp-account-types` on Net Worth (`useCspNetWorthData`, `getCspNetWorthData` in `reports/util.ts`), supports CSP groupings in Custom Reports, and flows `Income → CSP Groups → CSP Categories` on Sankey (`Sankey.tsx`, `SankeyCard.tsx`, `sankey-spreadsheet.ts`).
- **Monte Carlo report** (`reports/reports/monte-carlo/csp/`): `CspSetupModal` imports CSP investment accounts as live pots and annual contributions from the Investments group (planned or trailing-12-month actual), derives living expenses from Fixed Costs + Guilt-Free, supports a retirement spending multiplier, calendar-year timelines with household age milestones (from the birthday prefs), and a retirement solver (`retirementSolver.ts`).
- **Demo Mode** (`server/budgetfiles/demo-mode.ts`, `DemoModeModal`): clones the open budget with synthetic balances and a limited history window for sharing.
- **Account types:** the bank-sync linking modal and account tables include a CSP account type dropdown that writes `csp-account-types`; the sidebar groups accounts by these types.

## 4. MCP Server (Read & Opt-In Write)

- **Package:** `packages/mcp` (`@actual-app/mcp`) wraps this fork's `@actual-app/api` (including CSP methods `getCspCategories`, `getCspCategoryGroups`, `getCspTargets`, `setCspTarget` in `packages/api/methods.ts`) with a serialized `BudgetEngine` (`budget-engine.ts`, pre/post-write sync for mutations), server-level instructions (`instructions.ts`), **16 read-only tools** (11 core tools in `tools.ts` + 5 analytics tools in `analytics-tools.ts`: `get_csp_trends`, `get_retirement_context`, `list_uncategorized_transactions`, `detect_recurring_charges`, `get_category_notes`), **7 opt-in write tools** (`write-tools.ts`: `update_transaction`, `bulk_categorize_transactions` with `dry_run`, `add_transaction`, `set_csp_target`, `set_category_note`, `create_rule`, `run_bank_sync`), **4 reusable MCP prompts** (`prompts.ts`), and **2 interactive MCP App UI resources** (`ui-apps.ts`: `ui://actual-budget/csp-month.html` and `ui://actual-budget/net-worth.html`, SEP-1865 `text/html;profile=mcp-app`).
- **Transports & Auth:**
  - **Local `stdio`:** `packages/mcp/dist/stdio.js` (`actual-mcp` binary; supports `--enable-write` / `ACTUAL_MCP_ENABLE_WRITE=true`).
  - **Remote Streamable HTTP + OAuth 2.1:** Mounted on `sync-server` (`packages/sync-server/src/app-mcp/app-mcp.ts`) at `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and `/mcp` (stateless JSON Streamable HTTP for Cloud Run compatibility; excluded from Workbox SPA fallback in `packages/desktop-client/vite.config.mts`). Supports OAuth 2.1 (DCR + CIMD + PKCE S256, persisted in `account.sqlite` `mcp_oauth_*` tables, authenticating against the Actual server password via `loginWithPassword`) with a per-connection **Read-only (`mcp:read`) vs. Read & Write (`mcp:read mcp:write`)** selector on the consent page (`consent-page.ts`), plus optional static Bearer token (`ACTUAL_MCP_TOKEN`, write controlled by `ACTUAL_MCP_ENABLE_WRITE`). Controlled by `ACTUAL_MCP_ENABLED` (default `true`).
  - **Settings Management:** Session-authenticated `GET /mcp/clients` & `DELETE /mcp/clients/:id` (`loot-core` handlers `mcp-clients-list` / `mcp-clients-revoke` in `server/auth/mcp-clients.ts`) power the **Connected MCP clients** list and per-client **Revoke** action in **Settings → General → MCP Server** (`McpSettings.tsx`).

## 5. LLM Instructions

- **Do not assume things:** If requirements are ambiguous, query the user.
- **No unsolicited code changes:** Unless explicitly requested, do not modify code. Propose plans and brainstorm first.
- **Document context:** Keep this file up to date when CSP behavior or other high-level architecture changes, so the user does not have to repeat context.
- **Manual testing:** for CSP work, test against the user's real budget via `yarn start:server-dev` (local sync server, port 3001) rather than the generic "View demo" budget, which has no CSP categories. Treat its data as private: never copy real amounts, account names, or payees into code, tests, docs, or commits.
