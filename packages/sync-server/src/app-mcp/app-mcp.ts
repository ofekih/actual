import os from 'node:os';
import path from 'node:path';

import {
  BudgetEngine,
  buildServerIcons,
  handleMcpHttpRequest,
  MCP_SERVER_ICON_PNG_BUFFER,
  MCP_SERVER_ICON_SVG,
  MCP_SERVER_VERSION,
} from '@actual-app/mcp';
import type { BudgetAuthConfig } from '@actual-app/mcp';
import express from 'express';
import type { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';

import { getSession } from '#account-db';
import { loginWithPassword } from '#accounts/password';
import { config } from '#load-config';
import { validateSessionMiddleware } from '#util/middlewares';

import { renderConsentPage } from './consent-page';
import {
  consumeAuthorizationCode,
  consumeConsentNonce,
  createConsentNonce,
  issueAuthorizationCode,
  issueTokenPair,
  listUserBudgets,
  listUserMcpConnections,
  registerDynamicClient,
  resolveOAuthClient,
  resolveStaticTokenSession,
  revokeToken,
  revokeUserMcpConnection,
  rotateRefreshToken,
  sha256Hex,
  timingSafeStringEqual,
  validateAccessToken,
  verifyPkceS256,
} from './oauth-store';

const DEFAULT_SCOPE = 'mcp:read';
const WRITE_SCOPE = 'mcp:write';
const SUPPORTED_SCOPES = [DEFAULT_SCOPE, WRITE_SCOPE];

const budgetEngine = new BudgetEngine(
  config.get('mcp.dataDir') || path.join(os.tmpdir(), 'actual-mcp-cache'),
);

function getPublicBaseUrl(req: Request): string {
  const configured = config.get('mcp.publicUrl');
  if (configured) {
    return configured.replace(/\/+$/, '');
  }

  const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
  const host =
    forwardedHost || req.get('host') || `localhost:${config.get('port')}`;
  const isLocalHost =
    host.startsWith('localhost') ||
    host.startsWith('127.0.0.1') ||
    host.startsWith('[::1]');
  const proto = forwardedProto || (isLocalHost ? req.protocol : 'https');

  return `${proto}://${host}`;
}

function getInternalLoopbackUrl(): string {
  const portVal = config.get('port');
  const port = typeof portVal === 'string' ? parseInt(portVal, 10) : portVal;
  const hasHttps = Boolean(config.get('https.key') && config.get('https.cert'));
  return `${hasHttps ? 'https' : 'http'}://127.0.0.1:${port}`;
}

function sendUnauthorized(
  req: Request,
  res: Response,
  description?: string,
): void {
  const baseUrl = getPublicBaseUrl(req);
  const metadataUrl = `${baseUrl}/.well-known/oauth-protected-resource/mcp`;
  const parts = [
    `Bearer realm="actual-mcp"`,
    `resource_metadata="${metadataUrl}"`,
    `scope="${DEFAULT_SCOPE}"`,
  ];
  if (description) {
    parts.push(`error="invalid_token"`, `error_description="${description}"`);
  }
  res.setHeader('WWW-Authenticate', parts.join(', '));
  res.status(401).json({
    error: 'unauthorized',
    error_description: description ?? 'Authentication required',
  });
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.get('authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}

function extractClientSecretFromBasic(req: Request): {
  clientId?: string;
  clientSecret?: string;
} {
  const authHeader = req.get('authorization');
  if (!authHeader || !authHeader.toLowerCase().startsWith('basic ')) {
    return {};
  }
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString(
      'utf-8',
    );
    const sep = decoded.indexOf(':');
    if (sep === -1) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    return {};
  }
}

function appendQueryParams(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function scopeIncludesWrite(scope: string): boolean {
  return scope.split(/\s+/).includes(WRITE_SCOPE);
}

// ---------------------------------------------------------------------------
// 1. /.well-known OAuth discovery metadata (RFC 9728 + RFC 8414)
// ---------------------------------------------------------------------------
const wellKnownApp = express();

function sendProtectedResourceMetadata(req: Request, res: Response): void {
  const baseUrl = getPublicBaseUrl(req);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({
    resource: `${baseUrl}/mcp`,
    resource_name: 'NO Finances',
    authorization_servers: [baseUrl],
    bearer_methods_supported: ['header'],
    scopes_supported: SUPPORTED_SCOPES,
  });
}

wellKnownApp.get('/oauth-protected-resource', sendProtectedResourceMetadata);
wellKnownApp.get(
  '/oauth-protected-resource/mcp',
  sendProtectedResourceMetadata,
);

wellKnownApp.get('/oauth-authorization-server', (req, res) => {
  const baseUrl = getPublicBaseUrl(req);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.status(200).json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/mcp/oauth/authorize`,
    token_endpoint: `${baseUrl}/mcp/oauth/token`,
    registration_endpoint: `${baseUrl}/mcp/oauth/register`,
    revocation_endpoint: `${baseUrl}/mcp/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: [
      'none',
      'client_secret_post',
      'client_secret_basic',
    ],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: SUPPORTED_SCOPES,
    client_id_metadata_document_supported: true,
    logo_uri:
      'https://lh3.googleusercontent.com/d/1qGrEKy5pxC6YuZoZ1-oEf2Moii77OA-P=s128',
  });
});

function sendServerCard(req: Request, res: Response): void {
  const baseUrl = getPublicBaseUrl(req);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.status(200).json({
    $schema:
      'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'io.github.ofekih/no-finances',
    title: 'NO Finances',
    description:
      'Personal finance, Conscious Spending Plan (CSP), net worth, and retirement tools for NO Finances.',
    version: MCP_SERVER_VERSION,
    websiteUrl: baseUrl,
    icons: buildServerIcons(baseUrl),
    remotes: [
      {
        type: 'streamable-http',
        url: `${baseUrl}/mcp`,
      },
    ],
  });
}

wellKnownApp.get('/mcp/server-card.json', sendServerCard);

// ---------------------------------------------------------------------------
// 2. /mcp OAuth 2.1 endpoints + Streamable HTTP MCP transport
// ---------------------------------------------------------------------------
const mcpApp = express();

mcpApp.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-ACTUAL-TOKEN',
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'WWW-Authenticate, Mcp-Session-Id',
  );
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

const oauthAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

function getQueryString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

function getBodyRecord(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function getBodyString(body: Record<string, unknown>, key: string): string {
  const val = body[key];
  return typeof val === 'string' ? val : '';
}

// RFC 7591 Dynamic Client Registration
mcpApp.post(
  '/oauth/register',
  registerLimiter,
  express.json({ limit: '64kb' }),
  (req, res) => {
    setNoStoreHeaders(res);
    const body = getBodyRecord(req.body);
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'redirect_uris must be a non-empty array of URLs.',
      });
      return;
    }

    try {
      const client = registerDynamicClient({
        clientName:
          typeof body.client_name === 'string' ? body.client_name : undefined,
        redirectUris: redirectUris.map(String),
        tokenEndpointAuthMethod:
          typeof body.token_endpoint_auth_method === 'string'
            ? body.token_endpoint_auth_method
            : 'none',
      });

      res.status(201).json({
        client_id: client.clientId,
        ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      });
    } catch (err) {
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: err instanceof Error ? err.message : String(err),
      });
    }
  },
);

// Public PNG & SVG icons for MCP clients (serverInfo.icons) and OAuth consent favicon
mcpApp.get('/icon.png', (_req, res) => {
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.status(200).send(MCP_SERVER_ICON_PNG_BUFFER);
});

mcpApp.get('/icon.svg', (_req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.status(200).send(MCP_SERVER_ICON_SVG);
});

// SEP-1649 / ext-server-card discovery endpoint
mcpApp.get('/server-card', sendServerCard);

function setConsentCsp(res: Response): void {
  setNoStoreHeaders(res);
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  );
  res.setHeader('X-Frame-Options', 'DENY');
}

// OAuth 2.1 Authorization Endpoint (GET renders login/consent page)
mcpApp.get('/oauth/authorize', async (req, res) => {
  setConsentCsp(res);
  const clientId = getQueryString(req.query.client_id);
  const redirectUri = getQueryString(req.query.redirect_uri);
  const responseType = getQueryString(req.query.response_type);
  const codeChallenge = getQueryString(req.query.code_challenge);
  const codeChallengeMethod = getQueryString(req.query.code_challenge_method);
  const state = getQueryString(req.query.state);
  const scope = getQueryString(req.query.scope) || DEFAULT_SCOPE;
  const resource = getQueryString(req.query.resource);

  if (!clientId || !redirectUri) {
    res.status(400).send('Missing required client_id or redirect_uri.');
    return;
  }

  const client = await resolveOAuthClient(clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    res.status(400).send('Invalid client_id or unregistered redirect_uri.');
    return;
  }

  if (responseType !== 'code') {
    res.redirect(
      appendQueryParams(redirectUri, {
        error: 'unsupported_response_type',
        error_description: 'Only response_type=code is supported.',
        state,
      }),
    );
    return;
  }

  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    res.redirect(
      appendQueryParams(redirectUri, {
        error: 'invalid_request',
        error_description: 'PKCE with code_challenge_method=S256 is required.',
        state,
      }),
    );
    return;
  }

  const nonce = createConsentNonce();
  const redirectHost = new URL(redirectUri).host;
  res
    .status(200)
    .type('html')
    .send(
      renderConsentPage({
        clientName: client.clientName,
        redirectHost,
        clientId,
        redirectUri,
        codeChallenge,
        state,
        scope,
        resource,
        nonce,
        defaultAccessLevel: scopeIncludesWrite(scope) ? 'write' : 'read',
      }),
    );
});

// OAuth 2.1 Authorization Endpoint (POST verifies password & issues auth code)
mcpApp.post(
  '/oauth/authorize',
  oauthAuthLimiter,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    setConsentCsp(res);
    const body = getBodyRecord(req.body);
    const clientId = getBodyString(body, 'client_id');
    const redirectUri = getBodyString(body, 'redirect_uri');
    const codeChallenge = getBodyString(body, 'code_challenge');
    const state = getBodyString(body, 'state');
    const scope = getBodyString(body, 'scope') || DEFAULT_SCOPE;
    const resource = getBodyString(body, 'resource');
    const nonce = getBodyString(body, 'nonce');
    const decision = getBodyString(body, 'decision');
    const password = getBodyString(body, 'password');
    const accessLevel: 'read' | 'write' =
      getBodyString(body, 'access_level') === 'write' ? 'write' : 'read';

    const client = await resolveOAuthClient(clientId);
    if (!client || !client.redirectUris.includes(redirectUri)) {
      res.status(400).send('Invalid client_id or redirect_uri.');
      return;
    }

    if (!consumeConsentNonce(nonce)) {
      const nextNonce = createConsentNonce();
      res
        .status(400)
        .type('html')
        .send(
          renderConsentPage({
            clientName: client.clientName,
            redirectHost: new URL(redirectUri).host,
            clientId,
            redirectUri,
            codeChallenge,
            state,
            scope,
            resource,
            nonce: nextNonce,
            defaultAccessLevel: accessLevel,
            errorMessage: 'Session expired. Please try authorizing again.',
          }),
        );
      return;
    }

    if (decision === 'deny') {
      res.redirect(
        appendQueryParams(redirectUri, {
          error: 'access_denied',
          error_description: 'The user denied the authorization request.',
          state,
        }),
      );
      return;
    }

    const loginResult = await loginWithPassword(password);
    if (!loginResult || 'error' in loginResult || !loginResult.token) {
      const nextNonce = createConsentNonce();
      res
        .status(401)
        .type('html')
        .send(
          renderConsentPage({
            clientName: client.clientName,
            redirectHost: new URL(redirectUri).host,
            clientId,
            redirectUri,
            codeChallenge,
            state,
            scope,
            resource,
            nonce: nextNonce,
            defaultAccessLevel: accessLevel,
            errorMessage: 'Incorrect password. Please try again.',
          }),
        );
      return;
    }

    const session = getSession(loginResult.token);
    if (!session?.user_id) {
      res.status(500).send('Unable to resolve user session.');
      return;
    }

    const configuredSyncId = config.get('mcp.syncId') || null;
    const userBudgets = listUserBudgets(session.user_id);
    const defaultSyncId = configuredSyncId ?? userBudgets[0]?.syncId ?? null;
    const grantedScope =
      accessLevel === 'write'
        ? `${DEFAULT_SCOPE} ${WRITE_SCOPE}`
        : DEFAULT_SCOPE;

    const code = issueAuthorizationCode({
      clientId,
      clientName: client.clientName,
      redirectUri,
      codeChallenge,
      scope: grantedScope,
      resource: resource || null,
      userId: session.user_id,
      actualSessionToken: loginResult.token,
      syncId: defaultSyncId,
    });

    res.redirect(
      appendQueryParams(redirectUri, {
        code,
        state,
      }),
    );
  },
);

// OAuth 2.1 Token Endpoint (authorization_code & refresh_token)
mcpApp.post(
  '/oauth/token',
  express.urlencoded({ extended: false }),
  express.json({ limit: '64kb' }),
  async (req, res) => {
    setNoStoreHeaders(res);
    const body = getBodyRecord(req.body);
    const basic = extractClientSecretFromBasic(req);
    const grantType = getBodyString(body, 'grant_type');
    const clientId = getBodyString(body, 'client_id') || (basic.clientId ?? '');
    const clientSecret =
      getBodyString(body, 'client_secret') || basic.clientSecret;

    if (!clientId) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'client_id is required.',
      });
      return;
    }

    const client = await resolveOAuthClient(clientId);
    if (!client) {
      res.status(401).json({
        error: 'invalid_client',
        error_description: 'Unknown client_id.',
      });
      return;
    }

    if (client.clientSecretHash) {
      if (
        !clientSecret ||
        !timingSafeStringEqual(sha256Hex(clientSecret), client.clientSecretHash)
      ) {
        res.status(401).json({
          error: 'invalid_client',
          error_description: 'Invalid client_secret.',
        });
        return;
      }
    }

    if (grantType === 'authorization_code') {
      const code = getBodyString(body, 'code');
      const redirectUri = getBodyString(body, 'redirect_uri');
      const codeVerifier = getBodyString(body, 'code_verifier');

      const record = consumeAuthorizationCode(code);
      if (
        !record ||
        record.clientId !== clientId ||
        record.redirectUri !== redirectUri
      ) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Invalid or expired authorization code.',
        });
        return;
      }

      if (!verifyPkceS256(codeVerifier, record.codeChallenge)) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'PKCE code_verifier verification failed.',
        });
        return;
      }

      const issued = issueTokenPair({
        clientId: record.clientId,
        clientName: record.clientName ?? client.clientName,
        scope: record.scope,
        resource: record.resource,
        userId: record.userId,
        actualSessionToken: record.actualSessionToken,
        syncId: record.syncId,
      });

      res.status(200).json({
        access_token: issued.accessToken,
        token_type: 'Bearer',
        expires_in: issued.expiresIn,
        refresh_token: issued.refreshToken,
        scope: issued.scope,
      });
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = getBodyString(body, 'refresh_token');
      const rotated = rotateRefreshToken(refreshToken, clientId);
      if (!rotated) {
        res.status(400).json({
          error: 'invalid_grant',
          error_description: 'Invalid or expired refresh_token.',
        });
        return;
      }

      res.status(200).json({
        access_token: rotated.accessToken,
        token_type: 'Bearer',
        expires_in: rotated.expiresIn,
        refresh_token: rotated.refreshToken,
        scope: rotated.scope,
      });
      return;
    }

    res.status(400).json({
      error: 'unsupported_grant_type',
      error_description:
        'Only authorization_code and refresh_token grants are supported.',
    });
  },
);

// RFC 7009 Token Revocation Endpoint
mcpApp.post(
  '/oauth/revoke',
  express.urlencoded({ extended: false }),
  express.json({ limit: '64kb' }),
  (req, res) => {
    setNoStoreHeaders(res);
    const body = getBodyRecord(req.body);
    const token = getBodyString(body, 'token');
    if (token) {
      revokeToken(token);
    }
    res.status(200).json({ ok: true });
  },
);

// Session-authenticated Connected MCP Clients management (for Settings UI)
mcpApp.get('/clients', validateSessionMiddleware, (req, res) => {
  setNoStoreHeaders(res);
  const userId =
    typeof res.locals?.user_id === 'string' ? res.locals.user_id : null;
  if (!userId) {
    res.status(401).json({ status: 'error', reason: 'unauthorized' });
    return;
  }
  const clients = listUserMcpConnections(userId);
  res.status(200).json({ status: 'ok', data: clients });
});

mcpApp.delete('/clients/:id', validateSessionMiddleware, (req, res) => {
  setNoStoreHeaders(res);
  const userId =
    typeof res.locals?.user_id === 'string' ? res.locals.user_id : null;
  if (!userId) {
    res.status(401).json({ status: 'error', reason: 'unauthorized' });
    return;
  }
  const id = typeof req.params.id === 'string' ? req.params.id : '';
  const revoked = revokeUserMcpConnection(userId, id);
  if (!revoked) {
    res.status(404).json({ status: 'error', reason: 'not-found' });
    return;
  }
  res.status(200).json({ status: 'ok', data: { revoked: true } });
});

// Streamable HTTP MCP Endpoint (POST/GET/DELETE /mcp)
mcpApp.all('/', async (req, res) => {
  const bearer = extractBearerToken(req);
  if (!bearer) {
    sendUnauthorized(req, res);
    return;
  }

  let userId: string | null = null;
  let actualSessionToken: string | null = null;
  let tokenSyncId: string | null = null;
  let enableWrite = false;

  const configuredStaticToken = config.get('mcp.token');
  if (
    configuredStaticToken &&
    timingSafeStringEqual(bearer, configuredStaticToken)
  ) {
    const resolved = resolveStaticTokenSession();
    if (!resolved) {
      res.status(503).json({
        error: 'server_not_initialized',
        error_description:
          'Actual server has no users configured yet. Log in via the web app first.',
      });
      return;
    }
    userId = resolved.userId;
    actualSessionToken = resolved.actualSessionToken;
    enableWrite = Boolean(config.get('mcp.enableWrite'));
  } else {
    const oauthToken = validateAccessToken(bearer);
    if (!oauthToken) {
      sendUnauthorized(req, res, 'The access token is invalid or expired.');
      return;
    }
    userId = oauthToken.userId;
    actualSessionToken = oauthToken.actualSessionToken;
    tokenSyncId = oauthToken.syncId;
    enableWrite = scopeIncludesWrite(oauthToken.scope);
  }

  const availableBudgets = listUserBudgets(userId);
  const configuredSyncId = config.get('mcp.syncId') || null;
  const syncId =
    configuredSyncId ?? tokenSyncId ?? availableBudgets[0]?.syncId ?? null;

  if (!syncId) {
    res.status(404).json({
      error: 'no_budget_found',
      error_description:
        'No active budget file found on this server. Open or upload a budget in Actual first.',
    });
    return;
  }

  const syncTtlSeconds = Number(config.get('mcp.syncTtlSeconds') ?? 30);
  const defaultAuth: BudgetAuthConfig = {
    serverURL: getInternalLoopbackUrl(),
    sessionToken: actualSessionToken,
    syncId,
    encryptionPassword: config.get('mcp.encryptionPassword') || undefined,
    dataDir:
      config.get('mcp.dataDir') || path.join(os.tmpdir(), 'actual-mcp-cache'),
    syncTtlMs: Number.isFinite(syncTtlSeconds) ? syncTtlSeconds * 1000 : 30_000,
  };

  await handleMcpHttpRequest(req, res, budgetEngine, {
    defaultAuth,
    availableBudgets,
    enableWrite,
    publicBaseUrl: getPublicBaseUrl(req),
  });
});

export {
  mcpApp as handlers,
  wellKnownApp as wellKnownHandlers,
  budgetEngine as mcpBudgetEngine,
};
