import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { styles } from '@actual-app/components/styles';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { spacing } from '@actual-app/components/tokens';
import { View } from '@actual-app/components/view';
import { sendCatch } from '@actual-app/core/platform/client/connection';
import type { McpClientConnection } from '@actual-app/core/server/auth/mcp-clients';
import { css } from '@emotion/css';

import { Link } from '#components/common/Link';
import { useServerURL } from '#components/ServerContext';

import { SettingsGroup } from './SettingsGroup';
import { SettingsRow } from './SettingsRow';

type CopyTarget = 'url' | 'antigravity' | 'claude-code';

function buildMcpUrl(serverURL: string): string {
  const trimmed = serverURL.replace(/\/+$/, '');
  if (trimmed) {
    return `${trimmed}/mcp`;
  }
  return `${window.location.origin}/mcp`;
}

function buildGeminiConnectorUrl(mcpUrl: string): string {
  const encodedUrl = encodeURIComponent(mcpUrl).replace(/^(https?)%3A/i, '$1:');
  return `https://gemini.google.com/customize/connectors?mcp_url=${encodedUrl}`;
}

function hasWriteScope(scope: string): boolean {
  return scope.split(/\s+/).includes('mcp:write');
}

export function McpSettings() {
  const { t } = useTranslation();
  const serverURL = useServerURL();
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);
  const [clients, setClients] = useState<McpClientConnection[] | null>(null);
  const [clientsFailed, setClientsFailed] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!serverURL) return;
    let active = true;
    void sendCatch('mcp-clients-list').then(result => {
      if (!active) return;
      if (result.error) {
        setClientsFailed(true);
      } else {
        setClientsFailed(false);
        setClients(result.data);
      }
    });
    return () => {
      active = false;
    };
  }, [serverURL]);

  if (!serverURL) {
    return null;
  }

  const mcpUrl = buildMcpUrl(serverURL);
  const geminiConnectorUrl = buildGeminiConnectorUrl(mcpUrl);
  const antigravityConfig = JSON.stringify(
    {
      mcpServers: {
        'NO Finances': {
          serverUrl: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const claudeCodeCommand = `claude mcp add --transport http no-finances ${mcpUrl}`;

  async function copyText(target: CopyTarget, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedTarget(target);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => setCopiedTarget(null), 2000);
    } catch {
      // Clipboard API may be unavailable in non-secure contexts
    }
  }

  async function handleRefreshClients() {
    setClientsFailed(false);
    const result = await sendCatch('mcp-clients-list');
    if (result.error) {
      setClientsFailed(true);
    } else {
      setClients(result.data);
    }
  }

  async function handleRevoke(id: string) {
    setRevokingId(id);
    const result = await sendCatch('mcp-clients-revoke', { id });
    setRevokingId(null);
    if (!result.error) {
      setClients(prev => (prev ? prev.filter(c => c.id !== id) : prev));
    }
  }

  const codeBoxStyle = {
    fontFamily: 'monospace',
    fontSize: 12,
    padding: '8px 10px',
    borderRadius: 6,
    border: `1px solid ${theme.tableBorder}`,
    backgroundColor: theme.tableBackground,
    color: theme.tableText,
    userSelect: 'text' as const,
    wordBreak: 'break-all' as const,
    whiteSpace: 'pre-wrap' as const,
    margin: 0,
  };

  return (
    <SettingsGroup
      title={t('MCP Server (Gemini, Claude & Antigravity)')}
      description={t(
        'Connect Gemini, Claude, or Antigravity to query your accounts, transactions, net worth, retirement context, and Conscious Spending Plan — with optional write access chosen per client during sign-in.',
      )}
    >
      <SettingsRow
        title={t('MCP Server URL')}
        description={t(
          'Uses OAuth 2.1 — sign in with your Actual server password and choose Read-only or Read & Write when prompted. Reconnect an existing client to change its access level.',
        )}
        control={
          <Button onPress={() => void copyText('url', mcpUrl)}>
            {copiedTarget === 'url' ? (
              <Trans>Copied!</Trans>
            ) : (
              <Trans>Copy URL</Trans>
            )}
          </Button>
        }
      >
        <Text style={codeBoxStyle}>{mcpUrl}</Text>
      </SettingsRow>

      <SettingsRow
        title={t('Connected MCP clients')}
        description={t(
          'Active OAuth connections to this server. Revoking a client immediately blocks its access token.',
        )}
        control={
          <Button onPress={() => void handleRefreshClients()}>
            <Trans>Refresh</Trans>
          </Button>
        }
      >
        {clientsFailed ? (
          <View style={{ gap: spacing.xs }}>
            <Text role="alert" style={{ color: theme.errorText }}>
              <Trans>
                Could not load connected MCP clients. Make sure your sync server
                is up to date.
              </Trans>
            </Text>
          </View>
        ) : (
          clients && (
            <View style={{ gap: spacing.xs }}>
              {clients.length === 0 && (
                <Text style={{ color: theme.pageTextLight }}>
                  <Trans>No MCP clients are currently connected.</Trans>
                </Text>
              )}
              {clients.map(client => {
                const canWrite = hasWriteScope(client.scope);
                const connectedDate = new Date(
                  client.createdAt,
                ).toLocaleDateString();
                return (
                  <View
                    key={client.id}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 10,
                      padding: '8px 10px',
                      borderRadius: 6,
                      border: `1px solid ${theme.tableBorder}`,
                      backgroundColor: theme.tableBackground,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <Text
                          style={{
                            fontWeight: 600,
                            overflowWrap: 'anywhere',
                            color: theme.tableText,
                          }}
                        >
                          {client.clientName}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '2px 7px',
                            borderRadius: 999,
                            backgroundColor: canWrite
                              ? theme.warningBackground
                              : theme.noticeBackgroundLight,
                            color: canWrite
                              ? theme.warningText
                              : theme.noticeTextLight,
                          }}
                        >
                          {canWrite ? (
                            <Trans>Read &amp; Write</Trans>
                          ) : (
                            <Trans>Read-only</Trans>
                          )}
                        </Text>
                      </View>
                      <Text
                        style={{
                          fontSize: 12,
                          color: theme.pageTextLight,
                        }}
                      >
                        <Trans>Connected {{ date: connectedDate }}</Trans>
                      </Text>
                    </View>
                    <Button
                      isDisabled={revokingId === client.id}
                      aria-label={t('Revoke {{name}}', {
                        name: client.clientName,
                      })}
                      onPress={() => void handleRevoke(client.id)}
                    >
                      {revokingId === client.id ? (
                        <Trans>Revoking…</Trans>
                      ) : (
                        <Trans>Revoke</Trans>
                      )}
                    </Button>
                  </View>
                );
              })}
            </View>
          )
        )}
      </SettingsRow>

      <SettingsRow
        title={t('Gemini (gemini.google.com)')}
        description={t(
          'Open Gemini with this MCP server pre-filled, click Connect, choose Read-only or Read & Write, and authorize with your Actual server password.',
        )}
        control={
          <Link
            variant="external"
            to={geminiConnectorUrl}
            style={{ color: theme.buttonPrimaryText }}
            className={css({
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              padding: '5px 10px',
              margin: 0,
              overflow: 'hidden',
              display: 'inline-flex',
              borderRadius: 4,
              backgroundColor: theme.buttonPrimaryBackground,
              border: `1px solid ${theme.buttonPrimaryBorder}`,
              textDecoration: 'none',
              transition: 'box-shadow .25s',
              WebkitAppRegion: 'no-drag',
              ...styles.smallText,
              '&:hover': {
                ...styles.shadow,
                backgroundColor: theme.buttonPrimaryBackgroundHover,
              },
            })}
          >
            <Trans>Connect in Gemini</Trans>
          </Link>
        }
      />

      <SettingsRow
        title={t('Claude (claude.ai, Desktop & Mobile)')}
        description={t(
          'Open Settings → Connectors → Add custom connector, paste the MCP Server URL above, click Connect, choose Read-only or Read & Write, and authorize with your Actual server password.',
        )}
      />

      <SettingsRow
        title={t('Antigravity')}
        description={t(
          'Add this entry to your Antigravity mcp_config.json, save, and complete the browser sign-in prompt.',
        )}
        control={
          <Button
            onPress={() => void copyText('antigravity', antigravityConfig)}
          >
            {copiedTarget === 'antigravity' ? (
              <Trans>Copied!</Trans>
            ) : (
              <Trans>Copy config</Trans>
            )}
          </Button>
        }
      >
        <View style={{ gap: spacing.xs }}>
          <pre style={codeBoxStyle}>{antigravityConfig}</pre>
        </View>
      </SettingsRow>

      <SettingsRow
        title={t('Claude Code (CLI)')}
        description={t(
          'Run this command in your terminal to add the remote MCP server via OAuth.',
        )}
        control={
          <Button
            onPress={() => void copyText('claude-code', claudeCodeCommand)}
          >
            {copiedTarget === 'claude-code' ? (
              <Trans>Copied!</Trans>
            ) : (
              <Trans>Copy command</Trans>
            )}
          </Button>
        }
      >
        <Text style={codeBoxStyle}>{claudeCodeCommand}</Text>
      </SettingsRow>
    </SettingsGroup>
  );
}
