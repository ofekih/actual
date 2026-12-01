import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { MCP_SERVER_ICON_PNG_DATA_URI } from './icon';

export const CSP_MONTH_UI_URI = 'ui://actual-budget/csp-month.html';
export const NET_WORTH_UI_URI = 'ui://actual-budget/net-worth.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const SHARED_BRIDGE_SCRIPT = `
function initMcpAppBridge(onData) {
  let reqId = 1;
  function post(msg) {
    window.parent.postMessage(msg, '*');
  }
  function notifySize() {
    const height = Math.max(180, Math.ceil(document.documentElement.scrollHeight));
    post({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height }
    });
  }
  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }
  function extractPayload(params) {
    if (!params) return null;
    if (params.structuredContent && typeof params.structuredContent === 'object') {
      return params.structuredContent;
    }
    if (Array.isArray(params.content)) {
      for (const item of params.content) {
        if (item && item.type === 'text' && typeof item.text === 'string') {
          try { return JSON.parse(item.text); } catch {}
        }
      }
    }
    return null;
  }
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
    if (data.id === 1 && data.result) {
      if (data.result.hostContext && data.result.hostContext.theme) {
        applyTheme(data.result.hostContext.theme);
      }
      post({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
      return;
    }
    if (data.method === 'ui/notifications/host-context-changed' && data.params && data.params.theme) {
      applyTheme(data.params.theme);
    }
    if (data.method === 'ui/notifications/tool-result') {
      const payload = extractPayload(data.params);
      if (payload) {
        onData(payload);
        requestAnimationFrame(notifySize);
      }
    }
  });
  post({
    jsonrpc: '2.0',
    id: reqId++,
    method: 'ui/initialize',
    params: {
      appInfo: { name: 'NO Finances', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26'
    }
  });
  new ResizeObserver(notifySize).observe(document.body);
}
function fmtMoney(n) {
  const num = Number(n || 0);
  const sign = num < 0 ? '-' : '';
  return sign + '$' + Math.abs(num).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
`;

const SHARED_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f6f8fb;
  --border: #e2e8f0;
  --text: #0f172a;
  --muted: #64748b;
  --accent: #6c47ff;
  --good: #16a34a;
  --warn: #d97706;
  --bad: #dc2626;
  --bar-bg: #e2e8f0;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #11161f;
    --surface: #18202c;
    --border: #2a3444;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --accent: #8b6dff;
    --good: #4ade80;
    --warn: #fbbf24;
    --bad: #f87171;
    --bar-bg: #273244;
  }
}
:root[data-theme="dark"] {
  --bg: #11161f;
  --surface: #18202c;
  --border: #2a3444;
  --text: #f1f5f9;
  --muted: #94a3b8;
  --accent: #8b6dff;
  --good: #4ade80;
  --warn: #fbbf24;
  --bad: #f87171;
  --bar-bg: #273244;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 16px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
}
.header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 14px; gap: 12px; }
.title { font-size: 16px; font-weight: 700; margin: 0; }
.sub { color: var(--muted); font-size: 12px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px; margin-bottom: 16px; }
.kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
.kpi-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 4px; }
.kpi-val { font-size: 17px; font-weight: 700; font-variant-numeric: tabular-nums; }
.kpi-sub { font-size: 11px; color: var(--muted); margin-top: 2px; font-variant-numeric: tabular-nums; }
.good { color: var(--good); }
.warn { color: var(--warn); }
.bad { color: var(--bad); }
.group { border: 1px solid var(--border); border-radius: 10px; margin-bottom: 10px; overflow: hidden; }
.group-head { display: flex; justify-content: space-between; align-items: center; padding: 9px 12px; background: var(--surface); font-weight: 600; }
.rows { padding: 6px 12px 10px; }
.row { display: grid; grid-template-columns: 1fr auto; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--border); }
.row:last-child { border-bottom: none; }
.row-name { font-weight: 500; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.badge { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: var(--bar-bg); color: var(--muted); font-weight: 600; }
.nums { text-align: right; font-variant-numeric: tabular-nums; }
.bar { height: 5px; background: var(--bar-bg); border-radius: 999px; overflow: hidden; margin-top: 4px; }
.bar-fill { height: 100%; border-radius: 999px; background: var(--accent); }
.bar-fill.over { background: var(--bad); }
.bar-fill.good { background: var(--good); }
.empty { color: var(--muted); padding: 24px 0; text-align: center; }
.brand-head { display: flex; align-items: center; gap: 8px; }
.brand-icon { width: 24px; height: 24px; border-radius: 6px; flex-shrink: 0; }
`;

const BRAND_ICON_IMG =
  '<img class="brand-icon" src="' +
  MCP_SERVER_ICON_PNG_DATA_URI +
  '" alt="NO Finances" />';

export const CSP_MONTH_APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Conscious Spending Plan</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <div id="root"><div class="empty">Loading Conscious Spending Plan…</div></div>
  <script>
    ${SHARED_BRIDGE_SCRIPT}
    function render(data) {
      const root = document.getElementById('root');
      const inc = data.income || { planned: 0, actual: 0 };
      const cf = data.netCashFlow || { actualNet: 0, plannedNet: 0, availableForGuiltFree: 0, guiltFreeSpent: 0 };
      const nw = data.netWorth || { totalNetWorth: 0 };
      const groups = Array.isArray(data.groups) ? data.groups : [];
      const netClass = cf.actualNet >= 0 ? 'good' : 'bad';

      const groupsHtml = groups.map(g => {
        const catsHtml = (g.categories || []).map(c => {
          const pct = c.planned > 0 ? Math.min(100, Math.round((c.actual / c.planned) * 100)) : (c.actual > 0 ? 100 : 0);
          const isOver = !g.isIncome && c.planned > 0 && c.actual > c.planned * 1.05;
          const fillClass = g.isIncome ? 'good' : (isOver ? 'over' : '');
          const badges = [
            c.amortizedOverMonths ? '<span class="badge">Amortized ' + c.amortizedOverMonths + 'm</span>' : '',
            c.isAutomaticGuiltFree ? '<span class="badge">Auto</span>' : ''
          ].join('');
          const pctLabel = c.actualPctOfIncome != null ? ' · ' + c.actualPctOfIncome + '% inc' : '';
          return '<div class="row">' +
            '<div><div class="row-name">' + esc(c.name) + badges + '</div>' +
            '<div class="bar"><div class="bar-fill ' + fillClass + '" style="width:' + pct + '%"></div></div></div>' +
            '<div class="nums"><div><strong>' + fmtMoney(c.actual) + '</strong> / ' + fmtMoney(c.planned) + '</div>' +
            '<div class="sub">' + (c.amortizedOverMonths ? 'Raw: ' + fmtMoney(c.rawMonthActual) : 'Var: ' + fmtMoney(c.variance)) + pctLabel + '</div></div>' +
            '</div>';
        }).join('');
        const gPct = g.actualPctOfIncome != null ? ' (' + g.actualPctOfIncome + '%)' : '';
        return '<div class="group">' +
          '<div class="group-head"><span>' + esc(g.name) + '</span>' +
          '<span class="nums">' + fmtMoney(g.actual) + ' / ' + fmtMoney(g.planned) + gPct + '</span></div>' +
          '<div class="rows">' + catsHtml + '</div></div>';
      }).join('');

      root.innerHTML =
        '<div class="header"><div class="brand-head">${BRAND_ICON_IMG}<h1 class="title">Conscious Spending Plan — ' + esc(data.month || '') + '</h1></div>' +
        '<span class="sub">Net Worth: ' + fmtMoney(nw.totalNetWorth) + '</span></div>' +
        '<div class="kpis">' +
          '<div class="kpi"><div class="kpi-label">Actual Income</div><div class="kpi-val">' + fmtMoney(inc.actual) + '</div><div class="kpi-sub">Planned: ' + fmtMoney(inc.planned) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Net Cash Flow</div><div class="kpi-val ' + netClass + '">' + fmtMoney(cf.actualNet) + '</div><div class="kpi-sub">Planned: ' + fmtMoney(cf.plannedNet) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Guilt-Free Spent</div><div class="kpi-val">' + fmtMoney(cf.guiltFreeSpent) + '</div><div class="kpi-sub">Avail: ' + fmtMoney(cf.availableForGuiltFree) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Total Net Worth</div><div class="kpi-val">' + fmtMoney(nw.totalNetWorth) + '</div><div class="kpi-sub">Inv: ' + fmtMoney(nw.investments) + '</div></div>' +
        '</div>' + groupsHtml;
    }
    initMcpAppBridge(render);
  </script>
</body>
</html>`;

export const NET_WORTH_APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CSP Net Worth</title>
  <style>
    ${SHARED_STYLES}
    .chart { width: 100%; height: 180px; margin-bottom: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px; }
    .chart svg { width: 100%; height: 100%; overflow: visible; }
  </style>
</head>
<body>
  <div id="root"><div class="empty">Loading Net Worth…</div></div>
  <script>
    ${SHARED_BRIDGE_SCRIPT}
    function renderSeriesChart(months) {
      if (!Array.isArray(months) || months.length < 2) return '';
      const vals = months.map(m => Number(m.totalNetWorth || 0));
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      const span = max - min || 1;
      const w = 520, h = 130, pad = 12;
      const pts = vals.map((v, i) => {
        const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
        const y = h - pad - ((v - min) / span) * (h - pad * 2);
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      const first = months[0], last = months[months.length - 1];
      return '<div class="chart"><svg viewBox="0 0 ' + w + ' ' + (h + 18) + '" preserveAspectRatio="none">' +
        '<polyline fill="none" stroke="var(--accent)" stroke-width="2.5" points="' + pts + '" />' +
        '<text x="' + pad + '" y="' + (h + 14) + '" fill="var(--muted)" font-size="11">' + esc(first.month) + ' (' + fmtMoney(first.totalNetWorth) + ')</text>' +
        '<text x="' + (w - pad) + '" y="' + (h + 14) + '" text-anchor="end" fill="var(--muted)" font-size="11">' + esc(last.month) + ' (' + fmtMoney(last.totalNetWorth) + ')</text>' +
      '</svg></div>';
    }
    function render(data) {
      const root = document.getElementById('root');
      const isSeries = Array.isArray(data.months) && data.months.length > 0;
      const snap = isSeries ? data.months[data.months.length - 1] : data;
      const subtitle = isSeries
        ? esc(data.start_month + ' → ' + data.end_month)
        : 'As of ' + esc(data.as_of || '');
      const buckets = snap.accountsByBucket;
      let bucketsHtml = '';
      if (buckets) {
        const sections = [
          ['Investments', buckets.investments],
          ['Savings', buckets.savings],
          ['Assets', buckets.assets],
          ['Debt', buckets.debt],
          ['Unclassified', buckets.unclassified]
        ];
        bucketsHtml = sections
          .filter(([, list]) => Array.isArray(list) && list.length > 0)
          .map(([label, list]) => {
            const total = list.reduce((s, a) => s + Number(a.balance || 0), 0);
            const rows = list.map(a =>
              '<div class="row"><div class="row-name">' + esc(a.name) + '</div><div class="nums">' + fmtMoney(a.balance) + '</div></div>'
            ).join('');
            return '<div class="group"><div class="group-head"><span>' + label + '</span><span class="nums">' + fmtMoney(total) + '</span></div><div class="rows">' + rows + '</div></div>';
          }).join('');
      }
      root.innerHTML =
        '<div class="header"><div class="brand-head">${BRAND_ICON_IMG}<h1 class="title">CSP Net Worth</h1></div><span class="sub">' + subtitle + '</span></div>' +
        '<div class="kpis">' +
          '<div class="kpi"><div class="kpi-label">Total Net Worth</div><div class="kpi-val ' + (snap.totalNetWorth >= 0 ? 'good' : 'bad') + '">' + fmtMoney(snap.totalNetWorth) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Investments</div><div class="kpi-val">' + fmtMoney(snap.investments) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Savings</div><div class="kpi-val">' + fmtMoney(snap.savings) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Assets</div><div class="kpi-val">' + fmtMoney(snap.assets) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Debt</div><div class="kpi-val bad">' + fmtMoney(snap.debt) + '</div></div>' +
        '</div>' +
        (isSeries ? renderSeriesChart(data.months) : '') +
        bucketsHtml;
    }
    initMcpAppBridge(render);
  </script>
</body>
</html>`;

export function registerMcpUiResources(server: McpServer): void {
  server.registerResource(
    'csp-month-dashboard',
    CSP_MONTH_UI_URI,
    {
      title: 'Conscious Spending Plan Month View',
      description:
        'Interactive monthly Conscious Spending Plan summary card rendered inline by MCP Apps-compatible hosts.',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: CSP_MONTH_UI_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: CSP_MONTH_APP_HTML,
        },
      ],
    }),
  );

  server.registerResource(
    'net-worth-dashboard',
    NET_WORTH_UI_URI,
    {
      title: 'CSP Net Worth View',
      description:
        'Interactive CSP Net Worth summary and trend chart rendered inline by MCP Apps-compatible hosts.',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: NET_WORTH_UI_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: NET_WORTH_APP_HTML,
        },
      ],
    }),
  );
}
