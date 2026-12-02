import { MCP_SERVER_ICON_SVG } from '@actual-app/mcp';

export type ConsentPageParams = {
  clientName: string;
  redirectHost: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope: string;
  resource: string;
  nonce: string;
  defaultAccessLevel?: 'read' | 'write';
  errorMessage?: string;
};

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderConsentPage(params: ConsentPageParams): string {
  const clientName = escapeHtml(params.clientName);
  const redirectHost = escapeHtml(params.redirectHost);
  const defaultLevel = params.defaultAccessLevel === 'write' ? 'write' : 'read';
  const errorBlock = params.errorMessage
    ? `<div class="error" role="alert">${escapeHtml(params.errorMessage)}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/png" sizes="128x128" href="/mcp/icon.png" />
  <link rel="icon" type="image/svg+xml" href="/mcp/icon.svg" />
  <title>Authorize MCP Client — NO Finances</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --border: #d9dee7;
      --text: #18202c;
      --muted: #5a6577;
      --accent: #6c47ff;
      --accent-hover: #5835e6;
      --danger-bg: #fdecec;
      --danger-text: #a32020;
      --badge-bg: #eef2ff;
      --badge-text: #3730a3;
      --opt-active-bg: #f5f3ff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f131a;
        --card: #171d27;
        --border: #2a3342;
        --text: #eef2f7;
        --muted: #98a4b7;
        --accent: #8b6dff;
        --accent-hover: #7958fa;
        --danger-bg: #3b181b;
        --danger-text: #fca5a5;
        --badge-bg: #242142;
        --badge-text: #c7d2fe;
        --opt-active-bg: #1f1b38;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 460px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.08);
    }
    .brand-row {
      display: flex;
      align-items: center;
      gap: 12px;
      margin-bottom: 14px;
    }
    .brand-logo {
      width: 44px;
      height: 44px;
      flex-shrink: 0;
    }
    .brand-logo svg {
      width: 44px;
      height: 44px;
      display: block;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--badge-bg);
      color: var(--badge-text);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      line-height: 1.3;
    }
    p {
      margin: 0 0 16px;
      font-size: 14px;
      line-height: 1.5;
      color: var(--muted);
    }
    fieldset {
      border: none;
      padding: 0;
      margin: 0 0 18px;
    }
    legend {
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 8px;
      color: var(--text);
    }
    .access-option {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 10px;
      cursor: pointer;
      font-weight: 400;
    }
    .access-option:has(input:checked) {
      border-color: var(--accent);
      background: var(--opt-active-bg);
    }
    .access-option input[type="radio"] {
      margin-top: 3px;
      accent-color: var(--accent);
      flex-shrink: 0;
    }
    .opt-title {
      display: block;
      font-size: 14px;
      font-weight: 600;
      color: var(--text);
      margin-bottom: 3px;
    }
    .opt-desc {
      display: block;
      font-size: 12px;
      line-height: 1.45;
      color: var(--muted);
    }
    .error {
      background: var(--danger-bg);
      color: var(--danger-text);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    label.field-label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      font-size: 15px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text);
      margin-bottom: 18px;
    }
    input[type="password"]:focus {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    .actions {
      display: flex;
      gap: 10px;
    }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid var(--border);
    }
    .btn-primary {
      background: var(--accent);
      color: #ffffff;
      border-color: var(--accent);
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      background: transparent;
      color: var(--text);
    }
    .meta {
      margin-top: 14px;
      font-size: 12px;
      color: var(--muted);
      text-align: center;
      word-break: break-word;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand-row">
      <div class="brand-logo">${MCP_SERVER_ICON_SVG}</div>
      <span class="badge">NO Finances · MCP OAuth 2.1</span>
    </div>
    <h1>Authorize ${clientName}</h1>
    <p>
      <strong>${clientName}</strong> is requesting access to
      <strong>NO Finances</strong> (Nicole &amp; Ofek Gila&apos;s personal
      finance server). Choose the permission level to grant:
    </p>

    ${errorBlock}

    <form method="POST" action="/mcp/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
      <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(params.scope)}" />
      <input type="hidden" name="resource" value="${escapeHtml(params.resource)}" />
      <input type="hidden" name="nonce" value="${escapeHtml(params.nonce)}" />

      <fieldset>
        <legend>Access level</legend>
        <label class="access-option">
          <input
            type="radio"
            name="access_level"
            value="read"
            ${defaultLevel === 'read' ? 'checked' : ''}
          />
          <span>
            <span class="opt-title">Read-only (recommended)</span>
            <span class="opt-desc">
              Query accounts, transactions, payees, tags, CSP budgets &amp;
              trends, net worth, retirement context, recurring charges, rules,
              and schedules. Cannot modify any data.
            </span>
          </span>
        </label>
        <label class="access-option">
          <input
            type="radio"
            name="access_level"
            value="write"
            ${defaultLevel === 'write' ? 'checked' : ''}
          />
          <span>
            <span class="opt-title">Read &amp; Write</span>
            <span class="opt-desc">
              Everything in Read-only, plus manage accounts (create, rename,
              close, delete), edit/merge/delete transactions, manage payees,
              standard &amp; CSP categories, budgets, targets, notes, rules,
              schedules, tags, and trigger bank sync. You can revoke access
              anytime in Settings.
            </span>
          </span>
        </label>
      </fieldset>

      <label class="field-label" for="password">Actual Budget Server Password</label>
      <input
        id="password"
        name="password"
        type="password"
        autocomplete="current-password"
        autofocus
        required
      />

      <div class="actions">
        <button class="btn-secondary" type="submit" name="decision" value="deny" formnovalidate>
          Deny
        </button>
        <button class="btn-primary" type="submit" name="decision" value="approve">
          Authorize
        </button>
      </div>
    </form>

    <div class="meta">Redirecting back to: ${redirectHost}</div>
  </main>
</body>
</html>`;
}
