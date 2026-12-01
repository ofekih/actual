import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { spacing } from '@actual-app/components/tokens';
import { View } from '@actual-app/components/view';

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

export function McpSettings() {
  const { t } = useTranslation();
  const serverURL = useServerURL();
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  if (!serverURL) {
    return null;
  }

  const mcpUrl = buildMcpUrl(serverURL);
  const antigravityConfig = JSON.stringify(
    {
      mcpServers: {
        'actual-budget': {
          serverUrl: mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const claudeCodeCommand = `claude mcp add --transport http actual-budget ${mcpUrl}`;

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
      title={t('MCP Server (Claude & Antigravity)')}
      description={t(
        'Connect Claude or Antigravity to query your accounts, transactions, net worth, and Conscious Spending Plan (read-only).',
      )}
    >
      <SettingsRow
        title={t('MCP Server URL')}
        description={t(
          'Uses OAuth 2.1 — sign in with your Actual server password when prompted. Changing your server password revokes active MCP tokens.',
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
        title={t('Claude (claude.ai, Desktop & Mobile)')}
        description={t(
          'Open Settings → Connectors → Add custom connector, paste the MCP Server URL above, click Connect, and authorize with your Actual server password.',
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
