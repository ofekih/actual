import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { getAccountDb, getSession } from '#account-db';
import { FilesService } from '#app-sync/services/files-service';
import { assertUrlAllowed } from '#util/ssrf';
import { TOKEN_EXPIRATION_NEVER } from '#util/validate-user';

export type OAuthClientRecord = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
  clientSecretHash: string | null;
};

export type OAuthCodeRecord = {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string | null;
  userId: string;
  actualSessionToken: string;
  syncId: string | null;
  expiresAt: number;
};

export type OAuthTokenRecord = {
  id: string;
  clientId: string;
  clientName: string | null;
  scope: string;
  resource: string | null;
  userId: string;
  actualSessionToken: string;
  syncId: string | null;
  accessExpiresAt: number;
  refreshExpiresAt: number;
};

export type McpClientConnectionRecord = {
  id: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: number;
  refreshExpiresAt: number;
};

export type UserBudgetSummary = {
  syncId: string;
  name: string;
  encrypted: boolean;
};

const CODE_TTL_SECONDS = 5 * 60; // 5 minutes
const NONCE_TTL_SECONDS = 15 * 60; // 15 minutes
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
const REFRESH_GRACE_WINDOW_SECONDS = 60; // 60s idempotent window for parallel refresh calls
const MAX_CIMD_BYTES = 64 * 1024;

let tablesInitialized = false;

function ensureColumn(table: string, column: string, columnDef: string): void {
  const db = getAccountDb();
  const cols: Array<{ name: string }> = db.all(`PRAGMA table_info(${table})`);
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${columnDef};`);
  }
}

export function ensureMcpOAuthTables(): void {
  if (tablesInitialized) return;
  const db = getAccountDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id TEXT PRIMARY KEY NOT NULL,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
      client_secret_hash TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL,
      client_name TEXT,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT,
      user_id TEXT NOT NULL,
      actual_session_token TEXT NOT NULL,
      sync_id TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      access_token_hash TEXT PRIMARY KEY NOT NULL,
      refresh_token_hash TEXT UNIQUE NOT NULL,
      token_id TEXT,
      client_id TEXT NOT NULL,
      client_name TEXT,
      scope TEXT NOT NULL,
      resource TEXT,
      user_id TEXT NOT NULL,
      actual_session_token TEXT NOT NULL,
      sync_id TEXT,
      access_expires_at INTEGER NOT NULL,
      refresh_expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_refresh_grace (
      old_refresh_token_hash TEXT PRIMARY KEY NOT NULL,
      client_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      new_access_token TEXT NOT NULL,
      new_refresh_token TEXT NOT NULL,
      new_refresh_token_hash TEXT NOT NULL,
      expires_in INTEGER NOT NULL,
      scope TEXT NOT NULL,
      actual_session_token TEXT NOT NULL,
      grace_expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_nonces (
      nonce_hash TEXT PRIMARY KEY NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  // Idempotently upgrade existing Phase 1 SQLite databases on Cloud Run
  ensureColumn('mcp_oauth_codes', 'client_name', 'TEXT');
  ensureColumn('mcp_oauth_tokens', 'token_id', 'TEXT');
  ensureColumn('mcp_oauth_tokens', 'client_name', 'TEXT');
  tablesInitialized = true;
}

/** Reset table-init cache (used in tests when accountDb is swapped). */
export function resetMcpOAuthTableState(): void {
  tablesInitialized = false;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyPkceS256(
  codeVerifier: string,
  expectedChallenge: string,
): boolean {
  if (!codeVerifier || !expectedChallenge) return false;
  const computed = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return timingSafeStringEqual(computed, expectedChallenge);
}

export function isValidRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }

  if (parsed.hash) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  }
  return false;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function createConsentNonce(): string {
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const now = nowSeconds();
  db.mutate('DELETE FROM mcp_oauth_nonces WHERE expires_at <= ?', [now]);
  const nonce = randomBytes(24).toString('base64url');
  db.mutate(
    'INSERT INTO mcp_oauth_nonces (nonce_hash, expires_at) VALUES (?, ?)',
    [sha256Hex(nonce), now + NONCE_TTL_SECONDS],
  );
  return nonce;
}

export function consumeConsentNonce(nonce: string): boolean {
  if (!nonce) return false;
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const hash = sha256Hex(nonce);
  const row: { expires_at: number } | undefined = db.first(
    'SELECT expires_at FROM mcp_oauth_nonces WHERE nonce_hash = ?',
    [hash],
  );
  if (!row) return false;
  db.mutate('DELETE FROM mcp_oauth_nonces WHERE nonce_hash = ?', [hash]);
  return row.expires_at > nowSeconds();
}

export function registerDynamicClient(input: {
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod?: string;
}): {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
} {
  ensureMcpOAuthTables();
  const validUris = input.redirectUris.filter(
    uri => typeof uri === 'string' && isValidRedirectUri(uri),
  );
  if (
    validUris.length === 0 ||
    validUris.length !== input.redirectUris.length
  ) {
    throw new Error(
      'All redirect_uris must be valid https:// or http://localhost URLs without fragments.',
    );
  }

  const method = input.tokenEndpointAuthMethod ?? 'none';
  if (
    method !== 'none' &&
    method !== 'client_secret_post' &&
    method !== 'client_secret_basic'
  ) {
    throw new Error(`Unsupported token_endpoint_auth_method: ${method}`);
  }

  const clientId = `amcp_cid_${randomBytes(16).toString('base64url')}`;
  const clientName =
    (input.clientName ?? '').trim().slice(0, 120) || 'MCP Client';
  const clientSecret =
    method === 'none'
      ? undefined
      : `amcp_sec_${randomBytes(32).toString('base64url')}`;
  const clientSecretHash = clientSecret ? sha256Hex(clientSecret) : null;

  getAccountDb().mutate(
    `INSERT INTO mcp_oauth_clients
       (client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      clientId,
      clientName,
      JSON.stringify(validUris),
      method,
      clientSecretHash,
      nowSeconds(),
    ],
  );

  return {
    clientId,
    clientSecret,
    clientName,
    redirectUris: validUris,
    tokenEndpointAuthMethod: method,
  };
}

export function getRegisteredClient(
  clientId: string,
): OAuthClientRecord | null {
  ensureMcpOAuthTables();
  const row:
    | {
        client_id: string;
        client_name: string;
        redirect_uris: string;
        token_endpoint_auth_method: string;
        client_secret_hash: string | null;
      }
    | undefined = getAccountDb().first(
    `SELECT client_id, client_name, redirect_uris, token_endpoint_auth_method, client_secret_hash
     FROM mcp_oauth_clients WHERE client_id = ?`,
    [clientId],
  );
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    clientSecretHash: row.client_secret_hash,
  };
}

/**
 * Resolves an OAuth client from local dynamic registration storage, or via
 * Client ID Metadata Document (CIMD) when `client_id` is an `https://` URL.
 */
export async function resolveOAuthClient(
  clientId: string,
): Promise<OAuthClientRecord | null> {
  const stored = getRegisteredClient(clientId);
  if (stored) return stored;

  if (!clientId.startsWith('https://')) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.pathname || url.pathname === '/') {
    return null;
  }

  try {
    await assertUrlAllowed(clientId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const response = await fetch(clientId, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > MAX_CIMD_BYTES) return null;

    const doc = JSON.parse(text) as Record<string, unknown>;
    if (doc.client_id !== clientId) return null;
    if (!Array.isArray(doc.redirect_uris)) return null;
    const redirectUris = doc.redirect_uris.filter(
      (u): u is string => typeof u === 'string' && isValidRedirectUri(u),
    );
    if (redirectUris.length === 0) return null;

    const clientName =
      typeof doc.client_name === 'string' && doc.client_name.trim()
        ? doc.client_name.trim().slice(0, 120)
        : url.hostname;

    return {
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod:
        typeof doc.token_endpoint_auth_method === 'string'
          ? doc.token_endpoint_auth_method
          : 'none',
      clientSecretHash: null,
    };
  } catch {
    return null;
  }
}

export function issueAuthorizationCode(params: {
  clientId: string;
  clientName?: string | null;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string | null;
  userId: string;
  actualSessionToken: string;
  syncId: string | null;
}): string {
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const now = nowSeconds();
  db.mutate('DELETE FROM mcp_oauth_codes WHERE expires_at <= ?', [now]);

  const code = `amcp_code_${randomBytes(32).toString('base64url')}`;
  db.mutate(
    `INSERT INTO mcp_oauth_codes
       (code_hash, client_id, client_name, redirect_uri, code_challenge, scope, resource, user_id, actual_session_token, sync_id, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sha256Hex(code),
      params.clientId,
      params.clientName ?? null,
      params.redirectUri,
      params.codeChallenge,
      params.scope,
      params.resource,
      params.userId,
      params.actualSessionToken,
      params.syncId,
      now + CODE_TTL_SECONDS,
    ],
  );
  return code;
}

export function consumeAuthorizationCode(code: string): OAuthCodeRecord | null {
  if (!code) return null;
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const hash = sha256Hex(code);
  const row:
    | {
        client_id: string;
        client_name: string | null;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        resource: string | null;
        user_id: string;
        actual_session_token: string;
        sync_id: string | null;
        expires_at: number;
      }
    | undefined = db.first(
    'SELECT * FROM mcp_oauth_codes WHERE code_hash = ?',
    [hash],
  );
  if (!row) return null;

  // Single-use: delete immediately on lookup
  db.mutate('DELETE FROM mcp_oauth_codes WHERE code_hash = ?', [hash]);

  if (row.expires_at <= nowSeconds()) return null;

  return {
    clientId: row.client_id,
    clientName: row.client_name ?? null,
    redirectUri: row.redirect_uri,
    codeChallenge: row.code_challenge,
    scope: row.scope,
    resource: row.resource,
    userId: row.user_id,
    actualSessionToken: row.actual_session_token,
    syncId: row.sync_id,
    expiresAt: row.expires_at,
  };
}

export function issueTokenPair(params: {
  clientId: string;
  clientName?: string | null;
  scope: string;
  resource: string | null;
  userId: string;
  actualSessionToken: string;
  syncId: string | null;
  tokenId?: string | null;
}): {
  id: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
} {
  ensureMcpOAuthTables();
  const now = nowSeconds();
  const db = getAccountDb();
  db.mutate('DELETE FROM mcp_oauth_tokens WHERE refresh_expires_at <= ?', [
    now,
  ]);

  const tokenId =
    params.tokenId || `amcp_conn_${randomBytes(12).toString('base64url')}`;
  const accessToken = `amcp_at_${randomBytes(32).toString('base64url')}`;
  const refreshToken = `amcp_rt_${randomBytes(32).toString('base64url')}`;

  db.mutate(
    `INSERT INTO mcp_oauth_tokens
       (access_token_hash, refresh_token_hash, token_id, client_id, client_name, scope, resource, user_id, actual_session_token, sync_id, access_expires_at, refresh_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      sha256Hex(accessToken),
      sha256Hex(refreshToken),
      tokenId,
      params.clientId,
      params.clientName ?? null,
      params.scope,
      params.resource,
      params.userId,
      params.actualSessionToken,
      params.syncId,
      now + ACCESS_TOKEN_TTL_SECONDS,
      now + REFRESH_TOKEN_TTL_SECONDS,
      now,
    ],
  );

  return {
    id: tokenId,
    accessToken,
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    scope: params.scope,
  };
}

export function isActualSessionStillValid(actualSessionToken: string): boolean {
  const session = getSession(actualSessionToken);
  if (!session) return false;
  if (
    session.expires_at !== TOKEN_EXPIRATION_NEVER &&
    session.expires_at * 1000 <= Date.now()
  ) {
    return false;
  }
  return true;
}

export function validateAccessToken(
  accessToken: string,
): OAuthTokenRecord | null {
  if (!accessToken) return null;
  ensureMcpOAuthTables();
  const row:
    | {
        access_token_hash: string;
        token_id: string | null;
        client_id: string;
        client_name: string | null;
        scope: string;
        resource: string | null;
        user_id: string;
        actual_session_token: string;
        sync_id: string | null;
        access_expires_at: number;
        refresh_expires_at: number;
      }
    | undefined = getAccountDb().first(
    'SELECT * FROM mcp_oauth_tokens WHERE access_token_hash = ?',
    [sha256Hex(accessToken)],
  );
  if (!row) return null;
  if (row.access_expires_at <= nowSeconds()) return null;
  if (!isActualSessionStillValid(row.actual_session_token)) return null;

  return {
    id: row.token_id ?? row.access_token_hash.slice(0, 24),
    clientId: row.client_id,
    clientName: row.client_name ?? null,
    scope: row.scope,
    resource: row.resource,
    userId: row.user_id,
    actualSessionToken: row.actual_session_token,
    syncId: row.sync_id,
    accessExpiresAt: row.access_expires_at,
    refreshExpiresAt: row.refresh_expires_at,
  };
}

export function rotateRefreshToken(
  refreshToken: string,
  clientId: string,
): {
  id: string;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
} | null {
  if (!refreshToken) return null;
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const now = nowSeconds();
  const hash = sha256Hex(refreshToken);

  db.mutate('DELETE FROM mcp_oauth_refresh_grace WHERE grace_expires_at <= ?', [
    now,
  ]);

  const row:
    | {
        access_token_hash: string;
        token_id: string | null;
        client_id: string;
        client_name: string | null;
        scope: string;
        resource: string | null;
        user_id: string;
        actual_session_token: string;
        sync_id: string | null;
        refresh_expires_at: number;
      }
    | undefined = db.first(
    'SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ?',
    [hash],
  );

  if (!row) {
    // Allow concurrent/parallel MCP tool calls racing on token expiry to
    // idempotently receive the freshly rotated token pair within the grace window.
    const grace:
      | {
          client_id: string;
          token_id: string;
          new_access_token: string;
          new_refresh_token: string;
          new_refresh_token_hash: string;
          expires_in: number;
          scope: string;
          actual_session_token: string;
          grace_expires_at: number;
        }
      | undefined = db.first(
      'SELECT * FROM mcp_oauth_refresh_grace WHERE old_refresh_token_hash = ?',
      [hash],
    );

    if (
      !grace ||
      grace.client_id !== clientId ||
      grace.grace_expires_at <= now
    ) {
      return null;
    }

    const stillActive: { token_id: string | null } | undefined = db.first(
      'SELECT token_id FROM mcp_oauth_tokens WHERE refresh_token_hash = ?',
      [grace.new_refresh_token_hash],
    );
    if (
      !stillActive ||
      !isActualSessionStillValid(grace.actual_session_token)
    ) {
      db.mutate(
        'DELETE FROM mcp_oauth_refresh_grace WHERE old_refresh_token_hash = ?',
        [hash],
      );
      return null;
    }

    return {
      id: grace.token_id,
      accessToken: grace.new_access_token,
      refreshToken: grace.new_refresh_token,
      expiresIn: grace.expires_in,
      scope: grace.scope,
    };
  }

  if (row.client_id !== clientId) return null;
  if (row.refresh_expires_at <= now) {
    db.mutate('DELETE FROM mcp_oauth_tokens WHERE refresh_token_hash = ?', [
      hash,
    ]);
    return null;
  }
  if (!isActualSessionStillValid(row.actual_session_token)) {
    db.mutate('DELETE FROM mcp_oauth_tokens WHERE refresh_token_hash = ?', [
      hash,
    ]);
    return null;
  }

  db.mutate('DELETE FROM mcp_oauth_tokens WHERE refresh_token_hash = ?', [
    hash,
  ]);
  // Rotating again immediately invalidates any grandparent grace entry.
  db.mutate(
    'DELETE FROM mcp_oauth_refresh_grace WHERE new_refresh_token_hash = ?',
    [hash],
  );

  const next = issueTokenPair({
    clientId: row.client_id,
    clientName: row.client_name,
    scope: row.scope,
    resource: row.resource,
    userId: row.user_id,
    actualSessionToken: row.actual_session_token,
    syncId: row.sync_id,
    tokenId: row.token_id,
  });

  db.mutate(
    `INSERT OR REPLACE INTO mcp_oauth_refresh_grace
       (old_refresh_token_hash, client_id, token_id, new_access_token, new_refresh_token, new_refresh_token_hash, expires_in, scope, actual_session_token, grace_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      hash,
      row.client_id,
      next.id,
      next.accessToken,
      next.refreshToken,
      sha256Hex(next.refreshToken),
      next.expiresIn,
      next.scope,
      row.actual_session_token,
      now + REFRESH_GRACE_WINDOW_SECONDS,
    ],
  );

  return next;
}

export function revokeToken(token: string): void {
  if (!token) return;
  ensureMcpOAuthTables();
  const hash = sha256Hex(token);
  const db = getAccountDb();
  db.mutate(
    'DELETE FROM mcp_oauth_tokens WHERE access_token_hash = ? OR refresh_token_hash = ?',
    [hash, hash],
  );
  db.mutate(
    'DELETE FROM mcp_oauth_refresh_grace WHERE old_refresh_token_hash = ? OR new_refresh_token_hash = ?',
    [hash, hash],
  );
}

function formatFallbackClientName(clientId: string): string {
  if (clientId.startsWith('https://')) {
    try {
      return new URL(clientId).hostname;
    } catch {
      return clientId;
    }
  }
  return clientId;
}

export function listUserMcpConnections(
  userId: string,
): McpClientConnectionRecord[] {
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const now = nowSeconds();
  db.mutate('DELETE FROM mcp_oauth_tokens WHERE refresh_expires_at <= ?', [
    now,
  ]);

  const rows: Array<{
    access_token_hash: string;
    token_id: string | null;
    client_id: string;
    token_client_name: string | null;
    registered_client_name: string | null;
    scope: string;
    actual_session_token: string;
    created_at: number;
    refresh_expires_at: number;
  }> = db.all(
    `SELECT
       t.access_token_hash,
       t.token_id,
       t.client_id,
       t.client_name AS token_client_name,
       c.client_name AS registered_client_name,
       t.scope,
       t.actual_session_token,
       t.created_at,
       t.refresh_expires_at
     FROM mcp_oauth_tokens t
     LEFT JOIN mcp_oauth_clients c ON c.client_id = t.client_id
     WHERE t.user_id = ?
     ORDER BY t.created_at DESC`,
    [userId],
  );

  return rows
    .filter(row => isActualSessionStillValid(row.actual_session_token))
    .map(row => ({
      id: row.token_id ?? row.access_token_hash.slice(0, 24),
      clientId: row.client_id,
      clientName:
        row.token_client_name ||
        row.registered_client_name ||
        formatFallbackClientName(row.client_id),
      scope: row.scope,
      createdAt: row.created_at * 1000,
      refreshExpiresAt: row.refresh_expires_at * 1000,
    }));
}

export function revokeUserMcpConnection(
  userId: string,
  connectionId: string,
): boolean {
  if (!connectionId) return false;
  ensureMcpOAuthTables();
  const db = getAccountDb();
  const result = db.mutate(
    `DELETE FROM mcp_oauth_tokens
     WHERE user_id = ? AND (token_id = ? OR substr(access_token_hash, 1, 24) = ?)`,
    [userId, connectionId, connectionId],
  );
  db.mutate('DELETE FROM mcp_oauth_refresh_grace WHERE token_id = ?', [
    connectionId,
  ]);
  return Boolean(result?.changes && result.changes > 0);
}

export function listUserBudgets(userId: string): UserBudgetSummary[] {
  const filesService = new FilesService(getAccountDb());
  const files = filesService.find({ userId });
  return files
    .filter(f => typeof f.groupId === 'string' && f.groupId.length > 0)
    .map(f => ({
      syncId: f.groupId as string,
      name: f.name ?? (f.groupId as string),
      encrypted: Boolean(f.encryptKeyId),
    }));
}

/**
 * Resolves the primary owner/admin user and ensures a valid internal session
 * token exists when authenticating with a static `ACTUAL_MCP_TOKEN`.
 */
export function resolveStaticTokenSession(): {
  userId: string;
  actualSessionToken: string;
} | null {
  const db = getAccountDb();
  const owner: { id: string } | undefined = db.first(
    'SELECT id FROM users WHERE enabled = 1 ORDER BY owner DESC, id ASC LIMIT 1',
  );
  if (!owner?.id) return null;

  const existing: { token: string; expires_at: number } | undefined = db.first(
    `SELECT token, expires_at FROM sessions
     WHERE user_id = ? AND auth_method = 'mcp-static'
     ORDER BY expires_at DESC LIMIT 1`,
    [owner.id],
  );
  if (
    existing &&
    (existing.expires_at === TOKEN_EXPIRATION_NEVER ||
      existing.expires_at * 1000 > Date.now() + 60_000)
  ) {
    return { userId: owner.id, actualSessionToken: existing.token };
  }

  const token = `amcp_sess_${randomBytes(24).toString('base64url')}`;
  db.mutate(
    'INSERT INTO sessions (token, expires_at, user_id, auth_method) VALUES (?, ?, ?, ?)',
    [token, TOKEN_EXPIRATION_NEVER, owner.id, 'mcp-static'],
  );
  return { userId: owner.id, actualSessionToken: token };
}
