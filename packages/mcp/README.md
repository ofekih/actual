# @actual-app/mcp

Model Context Protocol (MCP) server for Actual Budget (NO Finances fork), with first-class support for the **Conscious Spending Plan (CSP)** taxonomy, forward amortization, CSP net worth buckets, and standard Actual Budget data.

Currently **read-only** (`readOnlyHint: true` on all tools).

## Ways to Connect

### 1. Remote Streamable HTTP (Recommended — Claude.ai, Claude Desktop, Claude Mobile, Claude Code & Antigravity)

Your deployed `@actual-app/sync-server` (e.g. Google Cloud Run) automatically exposes the remote MCP endpoint at:

```text
https://<your-actual-server-url>/mcp
```

It supports **OAuth 2.1** (PKCE S256, RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, Dynamic Client Registration, and Client ID Metadata Documents) as well as optional static Bearer token authentication.

#### Claude.ai / Claude Desktop / Claude Mobile (Custom Connector)

1. Open **Settings → Connectors** (or **Customize → Connectors**) in Claude.
2. Click **Add custom connector**.
3. Enter your MCP URL: `https://<your-actual-server-url>/mcp`.
4. Click **Connect** — a browser window opens your Actual server's consent screen.
5. Enter your Actual Budget server password and click **Authorize**.

#### Antigravity (IDE / CLI / Cloud)

Add the remote MCP server to your `mcp_config.json`:

```json
{
  "mcpServers": {
    "actual-budget": {
      "serverUrl": "https://<your-actual-server-url>/mcp"
    }
  }
}
```

Save and sign in when prompted (or pass a static `Authorization: Bearer <ACTUAL_MCP_TOKEN>` header if you set `ACTUAL_MCP_TOKEN` on the server).

#### Claude Code

```bash
claude mcp add --transport http actual-budget https://<your-actual-server-url>/mcp
```

### 2. Local `stdio` Process

Run locally against your sync server from the repo root:

```bash
yarn build:api && yarn build:mcp
```

Configure in Claude Desktop / Claude Code / local Antigravity:

```json
{
  "mcpServers": {
    "actual-budget": {
      "command": "node",
      "args": ["/path/to/actual/packages/mcp/dist/stdio.js"],
      "env": {
        "ACTUAL_SERVER_URL": "https://<your-actual-server-url>",
        "ACTUAL_PASSWORD": "<your-server-password>",
        "ACTUAL_SYNC_ID": "<your-budget-sync-id>"
      }
    }
  }
}
```

## Optional Server Environment Variables

No extra environment variables are required for OAuth 2.1 on Cloud Run — it authenticates against your existing Actual server password and auto-detects your budget.

| Variable                      | Default       | Description                                                                                               |
| ----------------------------- | ------------- | --------------------------------------------------------------------------------------------------------- |
| `ACTUAL_MCP_ENABLED`          | `true`        | Set to `false` to disable `/mcp` and `/.well-known/*`.                                                    |
| `ACTUAL_MCP_TOKEN`            | `""`          | Optional static Bearer token (alternative to OAuth). Also supports `ACTUAL_MCP_TOKEN_FILE`.               |
| `ACTUAL_MCP_SYNC_ID`          | auto-detected | Default budget Sync ID if you have multiple budgets.                                                      |
| `ACTUAL_MCP_PUBLIC_URL`       | auto-detected | Override public origin used in OAuth metadata (e.g. `https://budget.example.com`).                        |
| `ACTUAL_ENCRYPTION_PASSWORD`  | `""`          | Required only if your budget uses end-to-end encryption. Also supports `ACTUAL_ENCRYPTION_PASSWORD_FILE`. |
| `ACTUAL_MCP_SYNC_TTL_SECONDS` | `30`          | Seconds before pulling incremental updates from `sync-server`.                                            |

## Available Tools (Read-Only)

- `get_budget_info` — active/available budgets, month range, currency/format preferences, last sync time.
- `list_accounts` — open/closed accounts, balances, on/off-budget status, and CSP account type.
- `search_transactions` — search across payee, imported payee, notes, date range, amount range, inflows/refunds vs. outflows, account, standard category, and `csp_category`.
- `get_spending_summary` — aggregate spending over any date range grouped by CSP category/group, standard category/group, payee, account, or month.
- `get_csp_month` — full Conscious Spending Plan view (planned vs. actual with forward amortization, auto Guilt-Free remainder, % of income, Net Cash Flow, and CSP Net Worth).
- `get_net_worth` — current snapshot or monthly series grouped by CSP account types.
- `list_categories` — standard and CSP category taxonomies (including amortization periods and carry-forward targets).
- `get_budget_month` — standard Actual envelope/tracking budget numbers for a month.
- `list_schedules` — recurring/scheduled transactions.
- `list_rules` — transaction rules with resolved payee/category/CSP category names.
- `run_aql_query` — read-only ActualQL SELECT escape hatch.
