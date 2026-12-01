import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button, ButtonWithLoading } from '@actual-app/components/button';
import { baseInputStyle, Input } from '@actual-app/components/input';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';
import { send } from '@actual-app/core/platform/client/connection';
import { css } from '@emotion/css';

import { Checkbox } from '#components/forms';
import { useSyncedPref } from '#hooks/useSyncedPref';

import { Setting } from './UI';

export function AISettings() {
  const { t } = useTranslation();
  const [apiKey, setApiKey] = useSyncedPref('geminiApiKey');
  const [draftApiKey, setDraftApiKey] = useState<string | null>(null);
  const [customInstructions, setCustomInstructions] = useSyncedPref(
    'geminiCustomInstructions',
  );
  const [aiBackgroundCategorize, setAiBackgroundCategorize] = useSyncedPref(
    'aiBackgroundCategorize',
  );
  const [isTesting, setIsTesting] = useState(false);
  const [isCategorizing, setIsCategorizing] = useState(false);
  const [isSeeding, setIsSeeding] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const isBackgroundEnabled = aiBackgroundCategorize !== 'false';

  const displayedApiKey = draftApiKey ?? apiKey ?? '';
  const trimmedDraftApiKey = displayedApiKey.trim();
  const hasUnsavedApiKey =
    draftApiKey !== null && trimmedDraftApiKey !== (apiKey || '').trim();

  const onSaveApiKey = () => {
    if (!hasUnsavedApiKey) {
      return;
    }
    setApiKey(trimmedDraftApiKey);
    setDraftApiKey(null);
  };

  const onTestConnection = async () => {
    setIsTesting(true);
    try {
      setTestResult(null);
      const response = await send('ai-test-connection');
      if (response.success) {
        setTestResult(
          'Connection Successful! Gemini says: ' + response.message,
        );
      } else {
        setTestResult('Connection Failed: ' + response.message);
      }
    } catch (e) {
      setTestResult(
        'Error: ' +
          (e instanceof Error
            ? e.message
            : typeof e === 'object' && e !== null
              ? JSON.stringify(e, null, 2)
              : String(e)),
      );
    } finally {
      setIsTesting(false);
    }
  };

  const onTestCategorize = async () => {
    setIsCategorizing(true);
    try {
      setTestResult(null);
      const result = await send('ai-test-categorize-random');
      setTestResult(
        `Transaction: ${result.transactionInfo}\n\n` +
          `Categorization Result:\n` +
          `- Standard Category ID: ${result.standard_category_id || 'None'}\n` +
          `- CSP Category ID: ${result.csp_category_id || 'None'}\n` +
          `- Suggested Standard Category: ${result.suggested_new_standard_category || 'None'} (Group ID: ${result.suggested_standard_category_group_id || 'None'})\n` +
          `- Suggested CSP Category: ${result.suggested_new_csp_category || 'None'} (Group ID: ${result.suggested_csp_category_group_id || 'None'})\n` +
          `- Confidence: ${result.confidence}\n` +
          `- Reasoning: ${result.reasoning}`,
      );
    } catch (e) {
      setTestResult(
        'Error: ' +
          (e instanceof Error
            ? e.message
            : typeof e === 'object' && e !== null
              ? JSON.stringify(e, null, 2)
              : String(e)),
      );
    } finally {
      setIsCategorizing(false);
    }
  };

  const onSeedCategories = async () => {
    setIsSeeding(true);
    try {
      setTestResult(null);
      await send('ai-seed-categories');
      setTestResult(
        'Successfully seeded default Standard and CSP categories! (Note: existing categories were cleared)',
      );
    } catch (e) {
      setTestResult(
        'Error: ' +
          (e instanceof Error
            ? e.message
            : typeof e === 'object' && e !== null
              ? JSON.stringify(e, null, 2)
              : String(e)),
      );
    } finally {
      setIsSeeding(false);
    }
  };

  return (
    <View style={{ gap: 20 }}>
      <Setting
        primaryAction={
          <View style={{ flexDirection: 'column', gap: 10 }}>
            <View
              style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}
            >
              <Input
                type="password"
                name="gemini-api-key"
                autoComplete="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={displayedApiKey}
                placeholder={t('Enter Gemini API Key')}
                onChange={e => setDraftApiKey(e.currentTarget.value)}
                onEnter={onSaveApiKey}
                onEscape={() => setDraftApiKey(null)}
                style={{ width: 300 }}
              />
              <Button
                variant={hasUnsavedApiKey ? 'primary' : 'normal'}
                isDisabled={!hasUnsavedApiKey}
                onPress={onSaveApiKey}
              >
                <Trans>Save</Trans>
              </Button>
              <ButtonWithLoading
                onPress={onTestConnection}
                isLoading={isTesting}
                isDisabled={hasUnsavedApiKey}
              >
                <Trans>Test Connection</Trans>
              </ButtonWithLoading>
            </View>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <ButtonWithLoading
                onPress={onTestCategorize}
                isLoading={isCategorizing}
              >
                <Trans>Test Categorization</Trans>
              </ButtonWithLoading>
              <ButtonWithLoading
                onPress={onSeedCategories}
                isLoading={isSeeding}
              >
                <Trans>Seed Default Categories</Trans>
              </ButtonWithLoading>
            </View>
            {testResult && (
              <View
                style={{
                  marginTop: 10,
                  padding: 10,
                  backgroundColor: theme.background,
                  borderRadius: 4,
                }}
              >
                <Text style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>
                  {testResult}
                </Text>
              </View>
            )}
          </View>
        }
      >
        <Text>
          <Trans>
            <strong>AI Auto-Categorization</strong> requires a Gemini API Key
            from Google Cloud. This key is stored securely in your local budget
            file.
          </Trans>
        </Text>
      </Setting>

      <Setting
        primaryAction={
          <textarea
            value={customInstructions || ''}
            placeholder={t(
              'Enter custom instructions (e.g. "Ignore transfers between Checking and Savings")',
            )}
            onChange={e => setCustomInstructions(e.currentTarget.value)}
            className={css([
              baseInputStyle,
              {
                width: '100%',
                maxWidth: 500,
                height: 80,
                fontFamily: 'inherit',
                fontSize: 13,
                resize: 'vertical',
                '&:focus': {
                  border: '1px solid ' + theme.formInputBorderSelected,
                  boxShadow: '0 1px 1px ' + theme.formInputShadowSelected,
                },
              },
            ])}
          />
        }
      >
        <Text>
          <Trans>
            <strong>Custom AI Instructions</strong> allow you to guide how
            Gemini categorizes your transactions. These instructions are
            appended to the system prompt.
          </Trans>
        </Text>
      </Setting>
      <Setting
        primaryAction={
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Checkbox
              id="ai-background-categorize"
              checked={isBackgroundEnabled}
              onChange={e =>
                setAiBackgroundCategorize(e.target.checked ? 'true' : 'false')
              }
            />
            <label
              htmlFor="ai-background-categorize"
              style={{ userSelect: 'none', cursor: 'pointer' }}
            >
              <Trans>Auto-categorize new transactions in the background</Trans>
            </label>
          </View>
        }
      >
        <Text>
          <Trans>
            <strong>Background Categorization</strong> quietly prepares AI
            category drafts (up to 30 at a time) when new uncategorized
            transactions arrive, so the review page opens instantly. Nothing is
            saved until you confirm.
          </Trans>
        </Text>
      </Setting>
    </View>
  );
}
