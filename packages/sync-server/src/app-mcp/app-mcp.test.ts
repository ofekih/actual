import { createHash, randomBytes, randomUUID } from 'node:crypto';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getAccountDb } from '#account-db';
import {
  bootstrapPassword,
  changePassword,
  loginWithPassword,
} from '#accounts/password';

import { handlers as mcpHandlers, wellKnownHandlers } from './app-mcp';
import { ensureMcpOAuthTables } from './oauth-store';

function createPkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function extractNonce(html: string): string {
  const match = /name="nonce"\s+value="([^"]+)"/.exec(html);
  if (!match?.[1]) {
    throw new Error('Could not find nonce in consent page HTML');
  }
  return match[1];
}

describe('MCP OAuth 2.1 and discovery endpoints', () => {
  const db = getAccountDb();
  const app = express();
  app.use(express.json());
  app.use('/.well-known', wellKnownHandlers);
  app.use('/mcp', mcpHandlers);

  const testPassword = 'test-actual-password-123';
  let fileId: string;
  let groupId: string;

  beforeEach(async () => {
    ensureMcpOAuthTables();
    await bootstrapPassword(testPassword);

    fileId = randomUUID();
    groupId = randomUUID();
    db.mutate(
      'INSERT INTO files (id, group_id, name, deleted) VALUES (?, ?, ?, 0)',
      [fileId, groupId, 'My Test Budget'],
    );
  });

  afterEach(() => {
    db.mutate('DELETE FROM mcp_oauth_tokens');
    db.mutate('DELETE FROM mcp_oauth_codes');
    db.mutate('DELETE FROM mcp_oauth_clients');
    db.mutate('DELETE FROM mcp_oauth_nonces');
    db.mutate('DELETE FROM files WHERE id = ?', [fileId]);
    db.mutate(
      "DELETE FROM sessions WHERE auth_method IN ('password', 'mcp-static')",
    );
  });

  it('serves RFC 9728 and RFC 8414 discovery metadata', async () => {
    const prm = await request(app)
      .get('/.well-known/oauth-protected-resource/mcp')
      .set('Host', 'budget.example.com')
      .set('X-Forwarded-Proto', 'https');
    expect(prm.status).toBe(200);
    expect(prm.body).toEqual({
      resource: 'https://budget.example.com/mcp',
      resource_name: 'NO Finances',
      authorization_servers: ['https://budget.example.com'],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:read', 'mcp:write'],
    });

    const asm = await request(app)
      .get('/.well-known/oauth-authorization-server')
      .set('Host', 'budget.example.com')
      .set('X-Forwarded-Proto', 'https');
    expect(asm.status).toBe(200);
    expect(asm.body).toMatchObject({
      issuer: 'https://budget.example.com',
      authorization_endpoint: 'https://budget.example.com/mcp/oauth/authorize',
      token_endpoint: 'https://budget.example.com/mcp/oauth/token',
      registration_endpoint: 'https://budget.example.com/mcp/oauth/register',
      revocation_endpoint: 'https://budget.example.com/mcp/oauth/revoke',
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:read', 'mcp:write'],
      client_id_metadata_document_supported: true,
    });
    expect(asm.body.logo_uri).toMatch(/^https:\/\//);

    const iconRes = await request(app).get('/mcp/icon.svg');
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers['content-type']).toContain('image/svg+xml');
    expect(iconRes.headers['cross-origin-resource-policy']).toBe(
      'cross-origin',
    );
    expect(iconRes.headers['access-control-allow-origin']).toBe('*');
    const svgText = Buffer.isBuffer(iconRes.body)
      ? iconRes.body.toString('utf-8')
      : String(iconRes.text ?? '');
    expect(svgText).toContain('<svg');
    expect(svgText).toContain('<polygon');

    const pngRes = await request(app).get('/mcp/icon.png');
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers['content-type']).toContain('image/png');
    expect(pngRes.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(pngRes.headers['access-control-allow-origin']).toBe('*');
    expect(Buffer.isBuffer(pngRes.body)).toBe(true);
    expect(pngRes.body.subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );

    for (const cardPath of [
      '/.well-known/mcp/server-card.json',
      '/mcp/server-card',
    ]) {
      const cardRes = await request(app)
        .get(cardPath)
        .set('Host', 'budget.example.com')
        .set('X-Forwarded-Proto', 'https');
      expect(cardRes.status).toBe(200);
      expect(cardRes.body).toMatchObject({
        title: 'NO Finances',
        websiteUrl: 'https://budget.example.com',
        remotes: [
          {
            type: 'streamable-http',
            url: 'https://budget.example.com/mcp',
          },
        ],
      });
      const icons = cardRes.body.icons as Array<{
        src: string;
        mimeType: string;
        theme?: string;
      }>;
      expect(icons.every(i => i.src.startsWith('https://'))).toBe(true);
      expect(icons.some(i => i.theme === 'light')).toBe(true);
      expect(icons.some(i => i.theme === 'dark')).toBe(true);
    }
  });

  it('returns 401 with WWW-Authenticate resource_metadata when unauthenticated', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Host', 'budget.example.com')
      .set('X-Forwarded-Proto', 'https')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain(
      'resource_metadata="https://budget.example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('completes full DCR + PKCE OAuth 2.1 authorization, token exchange, refresh rotation, and revocation', async () => {
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';

    // 1. Dynamic Client Registration
    const reg = await request(app)
      .post('/mcp/oauth/register')
      .send({
        client_name: 'Claude',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;
    expect(clientId).toMatch(/^amcp_cid_/);

    // Reject insecure non-localhost HTTP redirect_uri
    const badReg = await request(app)
      .post('/mcp/oauth/register')
      .send({
        client_name: 'Bad',
        redirect_uris: ['http://evil.example.com/cb'],
      });
    expect(badReg.status).toBe(400);

    // 2. GET /mcp/oauth/authorize renders consent page with read/write options
    const { verifier, challenge } = createPkcePair();
    const state = 'xyz-state-123';
    const authPage = await request(app).get('/mcp/oauth/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: 'mcp:read',
    });
    expect(authPage.status).toBe(200);
    expect(authPage.text).toContain('Authorize Claude');
    expect(authPage.text).toContain('name="access_level"');
    expect(authPage.text).not.toContain('My Test Budget'); // never leak budget names pre-auth
    const nonce = extractNonce(authPage.text);

    // 3. Wrong password returns 401 and renders fresh nonce
    const wrongPw = await request(app)
      .post('/mcp/oauth/authorize')
      .type('form')
      .send({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        state,
        scope: 'mcp:read',
        resource: '',
        nonce,
        decision: 'approve',
        access_level: 'read',
        password: 'wrong-password',
      });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.text).toContain('Incorrect password');
    const retryNonce = extractNonce(wrongPw.text);

    // 4. Correct password redirects with single-use authorization code
    const approved = await request(app)
      .post('/mcp/oauth/authorize')
      .type('form')
      .send({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        state,
        scope: 'mcp:read',
        resource: '',
        nonce: retryNonce,
        decision: 'approve',
        access_level: 'read',
        password: testPassword,
      });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.location);
    expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
    expect(location.searchParams.get('state')).toBe(state);
    const code = location.searchParams.get('code');
    expect(code).toMatch(/^amcp_code_/);

    // 5. Wrong PKCE verifier is rejected (and consumes single-use code)
    const badPkce = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: 'wrong-verifier',
      });
    expect(badPkce.status).toBe(400);
    expect(badPkce.body.error).toBe('invalid_grant');

    // Issue a fresh code for valid exchange
    const authPage2 = await request(app).get('/mcp/oauth/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    });
    const approved2 = await request(app)
      .post('/mcp/oauth/authorize')
      .type('form')
      .send({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        state,
        scope: 'mcp:read',
        resource: '',
        nonce: extractNonce(authPage2.text),
        decision: 'approve',
        access_level: 'read',
        password: testPassword,
      });
    const code2 = new URL(approved2.headers.location).searchParams.get('code');

    // 6. Exchange valid code + PKCE verifier for access + refresh tokens
    const tokenRes = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code: code2,
        code_verifier: verifier,
      });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.token_type).toBe('Bearer');
    expect(tokenRes.body.scope).toBe('mcp:read');
    expect(tokenRes.body.access_token).toMatch(/^amcp_at_/);
    expect(tokenRes.body.refresh_token).toMatch(/^amcp_rt_/);

    // 7. Authenticated MCP initialize + tools/list exposes 16 read-only tools
    const mcpInit = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'claude-test', version: '1.0.0' },
        },
      });
    expect(mcpInit.status).toBe(200);
    expect(mcpInit.body.result.serverInfo.name).toBe('NO Finances');
    expect(mcpInit.body.result.serverInfo.title).toBe('NO Finances');
    expect(mcpInit.body.result.serverInfo.icons[0]).toMatchObject({
      mimeType: 'image/png',
      sizes: ['128x128'],
    });
    expect(mcpInit.body.result.serverInfo.icons[0].src).toMatch(
      /\/mcp\/icon\.png$/,
    );

    const readToolsList = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(readToolsList.status).toBe(200);
    expect(readToolsList.body.result.tools).toHaveLength(22);

    // 8. Refresh token rotates token pair, tolerates concurrent reuse in grace window,
    //    and invalidates grandparent refresh token once rotated again
    const refreshed = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: tokenRes.body.refresh_token,
      });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(tokenRes.body.access_token);

    // Parallel call racing with the same refresh token gets the freshly rotated pair idempotently
    const concurrentRetry = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: tokenRes.body.refresh_token,
      });
    expect(concurrentRetry.status).toBe(200);
    expect(concurrentRetry.body.access_token).toBe(refreshed.body.access_token);
    expect(concurrentRetry.body.refresh_token).toBe(
      refreshed.body.refresh_token,
    );

    // Rotating a second time invalidates the grandparent refresh token immediately
    const refreshedAgain = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshed.body.refresh_token,
      });
    expect(refreshedAgain.status).toBe(200);
    expect(refreshedAgain.body.access_token).not.toBe(
      refreshed.body.access_token,
    );

    const reuseGrandparentRefresh = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: tokenRes.body.refresh_token,
      });
    expect(reuseGrandparentRefresh.status).toBe(400);

    // 9. Changing the Actual password automatically invalidates active MCP tokens
    await changePassword('new-password-456', testPassword);
    const afterPwChange = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${refreshedAgain.body.access_token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'claude-test', version: '1.0.0' },
        },
      });
    expect(afterPwChange.status).toBe(401);
  });

  it('grants mcp:write when access_level=write and supports listing & revoking clients via /mcp/clients', async () => {
    const redirectUri = 'http://127.0.0.1:4321/callback';
    const reg = await request(app)
      .post('/mcp/oauth/register')
      .send({
        client_name: 'Google Antigravity',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
      });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;

    const { verifier, challenge } = createPkcePair();
    const authPage = await request(app).get('/mcp/oauth/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'write-state',
    });
    const approved = await request(app)
      .post('/mcp/oauth/authorize')
      .type('form')
      .send({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        state: 'write-state',
        scope: 'mcp:read',
        resource: '',
        nonce: extractNonce(authPage.text),
        decision: 'approve',
        access_level: 'write',
        password: testPassword,
      });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.location).searchParams.get('code');

    const tokenRes = await request(app)
      .post('/mcp/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.body.scope).toBe('mcp:read mcp:write');

    // Write-scoped token exposes all 50 tools
    const toolsRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    expect(toolsRes.status).toBe(200);
    expect(toolsRes.body.result.tools).toHaveLength(50);

    // Session-authenticated GET /mcp/clients lists the connected client
    const login = await loginWithPassword(testPassword);
    const sessionToken =
      login && !('error' in login) ? (login.token as string) : '';
    expect(sessionToken).toBeTruthy();

    const listRes = await request(app)
      .get('/mcp/clients')
      .set('X-ACTUAL-TOKEN', sessionToken);
    expect(listRes.status).toBe(200);
    expect(listRes.body.status).toBe('ok');
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0]).toMatchObject({
      clientId,
      clientName: 'Google Antigravity',
      scope: 'mcp:read mcp:write',
    });
    const connectionId = listRes.body.data[0].id as string;

    // DELETE /mcp/clients/:id revokes that client immediately
    const delRes = await request(app)
      .delete(`/mcp/clients/${encodeURIComponent(connectionId)}`)
      .set('X-ACTUAL-TOKEN', sessionToken);
    expect(delRes.status).toBe(200);

    const listAfter = await request(app)
      .get('/mcp/clients')
      .set('X-ACTUAL-TOKEN', sessionToken);
    expect(listAfter.body.data).toHaveLength(0);

    // Access token is now rejected with 401
    const afterRevoke = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${tokenRes.body.access_token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(afterRevoke.status).toBe(401);
  });
});
