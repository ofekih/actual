import * as asyncStorage from '#platform/server/asyncStorage';
import { fetch } from '#platform/server/fetch';
import { getServer } from '#server/server-config';

export type McpClientConnection = {
  id: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: number;
  refreshExpiresAt: number;
};

async function request<T>(method: string, path = ''): Promise<T> {
  const server = getServer();
  const token = await asyncStorage.getItem('user-token');
  if (!server || !token) {
    throw new Error('Not connected to a sync server');
  }
  const response = await fetch(
    server.BASE_SERVER.replace(/\/$/, '') + '/mcp/clients' + path,
    {
      method,
      headers: { 'X-ACTUAL-TOKEN': token, 'Content-Type': 'application/json' },
    },
  );
  if (!response.ok) {
    throw new Error('MCP client request failed');
  }
  return (await response.json()).data;
}

export function listMcpClients(): Promise<McpClientConnection[]> {
  return request('GET');
}

export function revokeMcpClient({ id }: { id: string }): Promise<void> {
  return request('DELETE', '/' + encodeURIComponent(id));
}
