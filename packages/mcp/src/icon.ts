/**
 * Custom SVG icon for the NO Finances (Actual Budget) MCP server:
 * interlocking rings (two partners) topped with a golden Star of David
 * on a deep twilight indigo-violet rounded square.
 */
export const MCP_SERVER_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="NO Finances">
  <defs>
    <linearGradient id="nf-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#5d42cc"/>
      <stop offset="100%" stop-color="#271c5c"/>
    </linearGradient>
    <linearGradient id="nf-ring" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#7ee8c4"/>
      <stop offset="100%" stop-color="#3ab58d"/>
    </linearGradient>
  </defs>
  <rect width="128" height="128" rx="28" fill="url(#nf-bg)"/>
  <rect x="1.5" y="1.5" width="125" height="125" rx="26.5" fill="none" stroke="#ffffff" stroke-opacity="0.16" stroke-width="1.5"/>
  <g fill="none" stroke="#f7d774" stroke-width="3.6" stroke-linejoin="round" stroke-linecap="round">
    <polygon points="64,16 75.7,36.25 52.3,36.25"/>
    <polygon points="64,43 75.7,22.75 52.3,22.75"/>
  </g>
  <circle cx="50" cy="78" r="23" fill="none" stroke="#ffffff" stroke-width="9.5"/>
  <circle cx="78" cy="78" r="23" fill="none" stroke="url(#nf-ring)" stroke-width="9.5"/>
  <path d="M64 60 A23 23 0 0 1 73 73" fill="none" stroke="#ffffff" stroke-width="9.5" stroke-linecap="round"/>
</svg>`;

export const MCP_SERVER_ICON_DATA_URI = `data:image/svg+xml;base64,${Buffer.from(
  MCP_SERVER_ICON_SVG,
  'utf-8',
).toString('base64')}`;

export type McpServerIcon = {
  src: string;
  mimeType: string;
  sizes: string[];
};

export function buildServerIcons(publicBaseUrl?: string): McpServerIcon[] {
  const icons: McpServerIcon[] = [];
  if (publicBaseUrl) {
    const cleanBase = publicBaseUrl.replace(/\/+$/, '');
    icons.push({
      src: `${cleanBase}/mcp/icon.svg`,
      mimeType: 'image/svg+xml',
      sizes: ['any'],
    });
  }
  icons.push({
    src: MCP_SERVER_ICON_DATA_URI,
    mimeType: 'image/svg+xml',
    sizes: ['any'],
  });
  return icons;
}
