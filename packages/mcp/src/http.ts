import type { IncomingMessage, ServerResponse } from 'node:http';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import type { BudgetRunner } from './budget-engine';
import { createActualMcpServer } from './tools';
import type { McpServerContext } from './tools';

export type McpHttpRequest = IncomingMessage & {
  body?: unknown;
};

/**
 * Handles a single stateless Streamable HTTP MCP request (`POST /mcp`).
 * Uses `sessionIdGenerator: undefined` + `enableJsonResponse: true` so it works
 * cleanly across Cloud Run scale-to-zero / multiple instances and never stalls
 * clients waiting on open SSE streams.
 */
export async function handleMcpHttpRequest(
  req: McpHttpRequest,
  res: ServerResponse,
  runner: BudgetRunner,
  context: McpServerContext,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();

  if (method === 'GET') {
    res.writeHead(405, {
      Allow: 'POST, DELETE, OPTIONS',
      'Content-Type': 'application/json',
    });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message:
            'Method not allowed. This stateless MCP endpoint accepts JSON-RPC over POST.',
        },
        id: null,
      }),
    );
    return;
  }

  if (method === 'DELETE') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (method !== 'POST') {
    res.writeHead(405, {
      Allow: 'POST, DELETE, OPTIONS',
      'Content-Type': 'application/json',
    });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: `Unsupported HTTP method: ${method}` },
        id: null,
      }),
    );
    return;
  }

  const server = createActualMcpServer(runner, context);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message },
          id: null,
        }),
      );
    }
  }
}
