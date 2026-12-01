import os from 'node:os';
import path from 'node:path';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { BudgetEngine } from './budget-engine';
import type { BudgetAuthConfig } from './budget-engine';
import { createActualMcpServer } from './tools';

// Never let `@actual-app/api` or `loot-core` write diagnostic logs to stdout,
// because stdio MCP uses stdout strictly for JSON-RPC framing.
const originalConsoleLog = console.log.bind(console);
console.log = (...args: unknown[]) => {
  console.error(...args);
};

function parseArgs(argv: string[]): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        parsed[key] = next;
        i++;
      } else {
        parsed[key] = 'true';
      }
    }
  }
  return parsed;
}

function resolveStdioConfig(argv: string[]): {
  auth: BudgetAuthConfig;
  enableWrite: boolean;
} {
  const args = parseArgs(argv);

  const serverURL = args['server-url'] ?? process.env.ACTUAL_SERVER_URL;
  const syncId =
    args['sync-id'] ??
    process.env.ACTUAL_MCP_SYNC_ID ??
    process.env.ACTUAL_SYNC_ID;
  const password = args.password ?? process.env.ACTUAL_PASSWORD;
  const sessionToken =
    args['session-token'] ?? process.env.ACTUAL_SESSION_TOKEN;
  const encryptionPassword =
    args['encryption-password'] ?? process.env.ACTUAL_ENCRYPTION_PASSWORD;
  const dataDir =
    args['data-dir'] ??
    process.env.ACTUAL_MCP_DATA_DIR ??
    path.join(os.homedir(), '.actual-mcp', 'data');
  const syncTtlSec = Number(
    args['sync-ttl'] ?? process.env.ACTUAL_MCP_SYNC_TTL_SECONDS ?? '30',
  );
  const enableWriteRaw =
    args['enable-write'] ?? process.env.ACTUAL_MCP_ENABLE_WRITE ?? 'false';
  const enableWrite =
    enableWriteRaw === 'true' ||
    enableWriteRaw === '1' ||
    enableWriteRaw === 'yes';

  if (!serverURL) {
    throw new Error(
      'ACTUAL_SERVER_URL (or --server-url) is required to start actual-mcp.',
    );
  }
  if (!syncId) {
    throw new Error(
      'ACTUAL_SYNC_ID / ACTUAL_MCP_SYNC_ID (or --sync-id) is required to start actual-mcp.',
    );
  }
  if (!password && !sessionToken) {
    throw new Error(
      'ACTUAL_PASSWORD or ACTUAL_SESSION_TOKEN is required to start actual-mcp.',
    );
  }

  return {
    auth: {
      serverURL,
      syncId,
      password,
      sessionToken,
      encryptionPassword,
      dataDir,
      syncTtlMs: Number.isFinite(syncTtlSec) ? syncTtlSec * 1000 : 30_000,
    },
    enableWrite,
  };
}

async function main() {
  const { auth, enableWrite } = resolveStdioConfig(process.argv.slice(2));
  const engine = new BudgetEngine(auth.dataDir);
  const server = createActualMcpServer(engine, {
    defaultAuth: auth,
    enableWrite,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await engine.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  // Keep reference to satisfy lint / debugging
  void originalConsoleLog;
}

main().catch(err => {
  console.error('Failed to start actual-mcp:', err);
  process.exit(1);
});
