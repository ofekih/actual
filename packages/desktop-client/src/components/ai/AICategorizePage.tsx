import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { AnimatedLoading } from '@actual-app/components/icons/AnimatedLoading';
import { SvgExpandArrow } from '@actual-app/components/icons/v0';
import { SvgArrowLeft } from '@actual-app/components/icons/v1';
import { Input } from '@actual-app/components/input';
import { ModeButton } from '@actual-app/components/mode-button';
import { styles } from '@actual-app/components/styles';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { View } from '@actual-app/components/view';

import { Link } from '#components/common/Link';
import { Checkbox } from '#components/forms';
import { Page } from '#components/Page';
import { useAccounts } from '#hooks/useAccounts';
import { useCategories } from '#hooks/useCategories';
import { useCspCategories } from '#hooks/useCspCategories';
import { useNavigate } from '#hooks/useNavigate';
import { pushModal } from '#modals/modalsSlice';
import { useDispatch } from '#redux';

import { useAICategorize } from './AICategorizeContext';
import { AICategorizeRow, COLUMN_WIDTHS } from './AICategorizeRow';
import {
  BACKGROUND_BATCH_CAP,
  buildRuleFromDraft,
  countUniquePlannedNewCategories,
  countUniquePlannedRules,
  findRuleConflicts,
  getErrorMessage,
  partitionReviewRows,
} from './aiCategorizeUtils';
import type { ReviewRowDraft } from './aiCategorizeUtils';
import { commitAICategorizationBatch } from './commitAICategorization';
import type { BatchCommitProgress } from './commitAICategorization';

const CSP_FIRST_STORAGE_KEY = 'actual:ai-categorize-csp-first';

type SiblingCascadePrompt = {
  payeeName: string;
  standardId: string | null;
  cspId: string | null;
  siblingIds: string[];
};

export function AICategorizePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const dispatch = useDispatch();

  const {
    hasApiKey,
    isBackgroundEnabled,
    isInitialLoading,
    isRunning,
    rows,
    totalCount,
    readyCount,
    needsReviewCount,
    queuedCount,
    batchTargetCount,
    setRowOverride,
    setRowsOverride,
    categorizeNextBatch,
    rerunAll,
    retryTransaction,
    refineTransaction,
    stop,
    evictTransactions,
    refreshUncategorized,
  } = useAICategorize();

  const { data: { grouped: categoryGroups } = { grouped: [] } } =
    useCategories();
  const { data: { grouped: cspCategoryGroups } = { grouped: [] } } =
    useCspCategories();
  const { data: accounts = [] } = useAccounts();

  const [search, setSearch] = useState('');
  const [cspFirst, setCspFirst] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(CSP_FIRST_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const toggleCspFirst = () => {
    setCspFirst(prev => {
      const next = !prev;
      try {
        window.localStorage.setItem(CSP_FIRST_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  };
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [certainCollapsed, setCertainCollapsed] = useState(false);
  const [cascadePrompt, setCascadePrompt] =
    useState<SiblingCascadePrompt | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState<BatchCommitProgress | null>(
    null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastCommitSummary, setLastCommitSummary] = useState<{
    txCount: number;
    ruleCount: number;
  } | null>(null);

  // Count how many uncategorized rows share each payee (for ×N badge + sibling cascade)
  const payeeCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.tx.payee) {
      payeeCounts.set(row.tx.payee, (payeeCounts.get(row.tx.payee) ?? 0) + 1);
    }
  }

  // Only render rows that are ready, errored, or currently fetching (queued rows past cap stay behind banner)
  const activeRows = rows.filter(
    r => r.status !== 'queued' || isRunning || !hasApiKey,
  );

  const normalizedSearch = search.trim().toLowerCase();
  const visibleRows = normalizedSearch
    ? activeRows.filter(row => {
        const haystack = [
          row.tx['payee.name'] ?? '',
          row.tx['account.name'] ?? '',
          row.tx.notes ?? '',
          row.tx.imported_payee ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedSearch);
      })
    : activeRows;

  const { needsReview, highConfidence, pending } =
    partitionReviewRows(visibleRows);

  const readyRows = rows.filter(r => r.status === 'ready');
  const checkedRows = readyRows.filter(r => r.checked);
  const allReadyChecked =
    readyRows.length > 0 && checkedRows.length === readyRows.length;

  const checkedCertainRows = highConfidence.filter(
    r => r.status === 'ready' && r.checked,
  );
  const plannedRulesCount = countUniquePlannedRules(checkedRows);
  const plannedNewCatsCount = countUniquePlannedNewCategories(checkedRows);
  const ruleConflicts = findRuleConflicts(checkedRows);
  const conflictingRowIds = new Set(ruleConflicts.flatMap(c => c.rowIds));

  const handleToggleExpand = (txId: string) => {
    setExpandedId(prev => (prev === txId ? null : txId));
  };

  const handleCategorySelected = (
    txId: string,
    kind: 'standard' | 'csp',
    categoryId: string | null,
  ) => {
    const targetRow = rows.find(r => r.tx.id === txId);
    if (!targetRow) return;

    const nextStandardId =
      kind === 'standard' ? categoryId : targetRow.selectedStandardId;
    const nextCspId = kind === 'csp' ? categoryId : targetRow.selectedCspId;

    setRowOverride(txId, {
      ...(kind === 'standard'
        ? { selectedStandardId: categoryId }
        : { selectedCspId: categoryId }),
      edited: true,
      checked: true,
    });

    if (targetRow.tx.payee) {
      const siblings = rows.filter(
        r =>
          r.tx.id !== txId &&
          r.tx.payee === targetRow.tx.payee &&
          r.status === 'ready',
      );
      if (siblings.length > 0) {
        setCascadePrompt({
          payeeName: targetRow.tx['payee.name'] || targetRow.tx.payee,
          standardId: nextStandardId,
          cspId: nextCspId,
          siblingIds: siblings.map(s => s.tx.id),
        });
      }
    }
  };

  const handleApplyCascade = () => {
    if (!cascadePrompt) return;
    setRowsOverride(cascadePrompt.siblingIds, {
      selectedStandardId: cascadePrompt.standardId,
      selectedCspId: cascadePrompt.cspId,
      edited: true,
      checked: true,
    });
    setCascadePrompt(null);
  };

  const handleToggleAll = (checked: boolean) => {
    setRowsOverride(
      readyRows.map(r => r.tx.id),
      { checked },
    );
  };

  const handleOpenRuleEditor = (row: ReviewRowDraft) => {
    const rule = buildRuleFromDraft(
      row,
      row.selectedStandardId,
      row.selectedCspId,
    );
    dispatch(
      pushModal({
        modal: {
          name: 'edit-rule',
          options: { rule },
        },
      }),
    );
  };

  const handleCommitRows = async (targetRows: ReviewRowDraft[]) => {
    if (targetRows.length === 0 || isSaving) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveProgress({
      current: 0,
      total: targetRows.length,
      phase: 'transactions',
    });

    try {
      const result = await commitAICategorizationBatch(
        targetRows,
        setSaveProgress,
      );
      evictTransactions(result.updatedTransactionIds);
      setExpandedId(null);
      setCascadePrompt(null);
      setLastCommitSummary({
        txCount: result.updatedTransactionIds.length,
        ruleCount: result.rulesAppliedCount,
      });
      await refreshUncategorized();
    } catch (err) {
      setSaveError(getErrorMessage(err));
    } finally {
      setIsSaving(false);
      setSaveProgress(null);
    }
  };

  const progressTotal = Math.max(
    batchTargetCount,
    Math.min(totalCount, BACKGROUND_BATCH_CAP),
  );
  const progressPct =
    progressTotal > 0
      ? Math.min(100, Math.round((readyCount / progressTotal) * 100))
      : 0;

  return (
    <Page
      header={
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
            marginLeft: 20,
            marginRight: 20,
            marginBottom: 10,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Button
              variant="normal"
              onPress={() => void navigate('/csp')}
              style={{ gap: 6, fontSize: 12 }}
            >
              <SvgArrowLeft style={{ width: 10, height: 10 }} />
              <Trans>CSP</Trans>
            </Button>
            <Text style={{ fontSize: 22, fontWeight: 600 }}>
              <Trans>AI Categorization Review</Trans>
            </Text>
            {isRunning ? (
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  padding: '3px 8px',
                  borderRadius: 4,
                  backgroundColor: theme.warningBackground,
                }}
              >
                <AnimatedLoading
                  style={{ width: 12, height: 12 }}
                  color={theme.warningText}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color: theme.warningText,
                    ...styles.tnum,
                  }}
                >
                  <Trans
                    values={{
                      ready: readyCount,
                      total: progressTotal,
                    }}
                  >
                    Categorizing {{ ready: readyCount }} /{' '}
                    {{ total: progressTotal }}…
                  </Trans>
                </Text>
              </View>
            ) : totalCount > 0 ? (
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  padding: '3px 8px',
                  borderRadius: 4,
                  backgroundColor:
                    needsReviewCount > 0
                      ? theme.warningBackground
                      : theme.noticeBackgroundLight,
                  color:
                    needsReviewCount > 0 ? theme.warningText : theme.noticeText,
                  ...styles.tnum,
                }}
              >
                {needsReviewCount > 0 ? (
                  <Trans
                    values={{
                      total: totalCount,
                      review: needsReviewCount,
                    }}
                  >
                    {{ total: totalCount }} pending ·{' '}
                    {{ review: needsReviewCount }} need review
                  </Trans>
                ) : (
                  <Trans count={totalCount}>
                    {{ count: totalCount }} ready to confirm
                  </Trans>
                )}
              </Text>
            ) : null}
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ModeButton selected={cspFirst} onSelect={toggleCspFirst}>
              <Trans>CSP-First</Trans>
            </ModeButton>
            {totalCount > 0 && (
              <Input
                value={search}
                placeholder={t('Filter payee, account, notes…')}
                onChange={e => setSearch(e.target.value)}
                style={{ width: 220, fontSize: 12 }}
              />
            )}
            {isRunning && (
              <Button variant="normal" onPress={stop} style={{ fontSize: 12 }}>
                <Trans>Stop</Trans>
              </Button>
            )}
            {hasApiKey && totalCount > 0 && !isRunning && (
              <Button
                variant="normal"
                onPress={rerunAll}
                style={{ fontSize: 12 }}
              >
                <Trans>Re-run AI</Trans>
              </Button>
            )}
            <Link
              variant="button"
              buttonVariant="normal"
              to="/categories/uncategorized"
              style={{ fontSize: 12 }}
            >
              <Trans>Raw Register</Trans>
            </Link>
          </View>
        </View>
      }
    >
      <View
        style={{
          flex: 1,
          minHeight: 0,
          position: 'relative',
          backgroundColor: theme.tableBackground,
          border: `1px solid ${theme.tableBorder}`,
          borderRadius: 6,
          overflow: 'hidden',
          marginBottom: 16,
        }}
      >
        {/* Slim Progress Bar while streaming */}
        {isRunning && (
          <View
            style={{
              flexShrink: 0,
              height: 3,
              backgroundColor: theme.tableBorder,
              width: '100%',
            }}
          >
            <View
              style={{
                height: '100%',
                width: `${progressPct}%`,
                backgroundColor: theme.buttonPrimaryBackground,
                transition: 'width 0.25s ease',
              }}
            />
          </View>
        )}

        {/* Save error banner */}
        {saveError && (
          <View
            style={{
              flexShrink: 0,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 14px',
              backgroundColor: theme.errorBackground,
              borderBottom: `1px solid ${theme.errorBorder}`,
            }}
          >
            <Text style={{ fontSize: 12, color: theme.errorText }}>
              {saveError}
            </Text>
            <Button
              variant="bare"
              onPress={() => setSaveError(null)}
              style={{ fontSize: 12, color: theme.errorText }}
            >
              <Trans>Dismiss</Trans>
            </Button>
          </View>
        )}

        {/* Batch cap banner (>30 uncategorized) */}
        {hasApiKey && queuedCount > 0 && !isRunning && readyCount > 0 && (
          <View
            style={{
              flexShrink: 0,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              padding: '8px 14px',
              backgroundColor: theme.warningBackground,
              borderBottom: `1px solid ${theme.tableBorder}`,
            }}
          >
            <Text style={{ fontSize: 12, color: theme.warningTextDark }}>
              <Trans
                values={{
                  cap: BACKGROUND_BATCH_CAP,
                  queued: queuedCount,
                }}
              >
                Pre-categorized the most recent {{ cap: BACKGROUND_BATCH_CAP }}{' '}
                transactions. {{ queued: queuedCount }} older transactions are
                still queued.
              </Trans>
            </Text>
            <Button
              variant="primary"
              onPress={() => categorizeNextBatch(BACKGROUND_BATCH_CAP)}
              style={{ fontSize: 12 }}
            >
              <Trans
                values={{
                  count: Math.min(queuedCount, BACKGROUND_BATCH_CAP),
                }}
              >
                Categorize next{' '}
                {{ count: Math.min(queuedCount, BACKGROUND_BATCH_CAP) }}
              </Trans>
            </Button>
          </View>
        )}

        {/* Sibling cascade banner */}
        {cascadePrompt && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              padding: '8px 14px',
              backgroundColor: theme.pillBackgroundSelected,
              borderBottom: `1px solid ${theme.tableBorder}`,
            }}
          >
            <Text style={{ fontSize: 12, color: theme.pillTextSelected }}>
              <Trans
                count={cascadePrompt.siblingIds.length}
                values={{
                  payee: cascadePrompt.payeeName,
                  count: cascadePrompt.siblingIds.length,
                }}
              >
                Apply these categories to{' '}
                {{ count: cascadePrompt.siblingIds.length }} other &quot;
                {{ payee: cascadePrompt.payeeName }}&quot; transaction(s) in
                this table?
              </Trans>
            </Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Button
                variant="primary"
                onPress={handleApplyCascade}
                style={{ fontSize: 12 }}
              >
                <Trans>Apply to matching</Trans>
              </Button>
              <Button
                variant="bare"
                onPress={() => setCascadePrompt(null)}
                style={{ fontSize: 12 }}
              >
                <Trans>Dismiss</Trans>
              </Button>
            </View>
          </View>
        )}

        {/* Rule conflict banner */}
        {ruleConflicts.length > 0 && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '8px 14px',
              backgroundColor: theme.errorBackground,
              borderBottom: `1px solid ${theme.errorBorder}`,
            }}
          >
            <Text style={{ fontSize: 12, color: theme.errorText }}>
              <Trans
                values={{
                  labels: ruleConflicts.map(c => c.label).join(', '),
                }}
              >
                Conflicting rules selected for{' '}
                {{ labels: ruleConflicts.map(c => c.label).join(', ') }}: two
                rows enable a rule with different categories. Disable one rule
                pill or align their categories before confirming.
              </Trans>
            </Text>
          </View>
        )}

        {/* Main Content States */}
        {isInitialLoading ? (
          <View
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              padding: 40,
            }}
          >
            <AnimatedLoading
              style={{ width: 24, height: 24 }}
              color={theme.pageTextLight}
            />
            <Text style={{ fontSize: 13, color: theme.pageTextLight }}>
              <Trans>Loading uncategorized transactions…</Trans>
            </Text>
          </View>
        ) : !hasApiKey ? (
          <View
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              padding: 40,
            }}
          >
            <Text style={{ fontSize: 16, fontWeight: 600 }}>
              <Trans>Gemini API key not configured</Trans>
            </Text>
            <Text
              style={{
                fontSize: 13,
                color: theme.pageTextLight,
                textAlign: 'center',
                maxWidth: 420,
              }}
            >
              <Trans>
                Add your Gemini API key in Settings → AI to enable automatic
                background categorization and batch review.
              </Trans>
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
              <Link variant="button" buttonVariant="primary" to="/settings">
                <Trans>Open Settings</Trans>
              </Link>
              <Link
                variant="button"
                buttonVariant="normal"
                to="/categories/uncategorized"
              >
                <Trans>View Raw Register</Trans>
              </Link>
            </View>
          </View>
        ) : totalCount === 0 ? (
          <View
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              padding: 40,
            }}
          >
            <Text style={{ fontSize: 34 }}>🎉</Text>
            <Text style={{ fontSize: 17, fontWeight: 600 }}>
              <Trans>You&apos;re all caught up!</Trans>
            </Text>
            <Text
              style={{
                fontSize: 13,
                color: theme.pageTextLight,
                textAlign: 'center',
                maxWidth: 420,
              }}
            >
              {lastCommitSummary ? (
                <Trans
                  values={{
                    txCount: lastCommitSummary.txCount,
                    ruleCount: lastCommitSummary.ruleCount,
                  }}
                >
                  Confirmed {{ txCount: lastCommitSummary.txCount }}{' '}
                  transaction(s) and applied{' '}
                  {{ ruleCount: lastCommitSummary.ruleCount }} rule(s). Your
                  budget and CSP are up to date.
                </Trans>
              ) : (
                <Trans>
                  Every transaction has both a Standard and CSP category. New
                  transactions will be pre-categorized automatically in the
                  background.
                </Trans>
              )}
            </Text>
            <Button
              variant="primary"
              onPress={() => void navigate('/csp')}
              style={{ marginTop: 6 }}
            >
              <Trans>Back to CSP</Trans>
            </Button>
          </View>
        ) : !isBackgroundEnabled && readyCount === 0 && !isRunning ? (
          <View
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              padding: 40,
            }}
          >
            <Text style={{ fontSize: 16, fontWeight: 600 }}>
              <Trans count={totalCount}>
                {{ count: totalCount }} uncategorized transactions waiting
              </Trans>
            </Text>
            <Text
              style={{
                fontSize: 13,
                color: theme.pageTextLight,
                textAlign: 'center',
                maxWidth: 440,
              }}
            >
              <Trans>
                Background categorization is turned off in Settings → AI. Run a
                batch now to generate suggestions for review.
              </Trans>
            </Text>
            <Button
              variant="primary"
              onPress={() => categorizeNextBatch(BACKGROUND_BATCH_CAP)}
            >
              <Trans
                values={{ count: Math.min(totalCount, BACKGROUND_BATCH_CAP) }}
              >
                ✨ Categorize{' '}
                {{ count: Math.min(totalCount, BACKGROUND_BATCH_CAP) }} Now
              </Trans>
            </Button>
          </View>
        ) : (
          <>
            {/* Table Column Header */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                padding: '8px 12px',
                gap: 10,
                backgroundColor: theme.tableHeaderBackground,
                borderBottom: `1px solid ${theme.tableBorder}`,
                flexShrink: 0,
              }}
            >
              <View
                style={{
                  width: COLUMN_WIDTHS.checkbox,
                  flexShrink: 0,
                  alignItems: 'center',
                }}
              >
                <Checkbox
                  checked={allReadyChecked}
                  disabled={readyRows.length === 0 || isSaving}
                  aria-label={t('Select all ready transactions')}
                  onChange={e => handleToggleAll(e.target.checked)}
                />
              </View>
              <Text
                style={{
                  width: COLUMN_WIDTHS.date,
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Date</Trans>
              </Text>
              <Text
                style={{
                  flex: 1,
                  minWidth: 160,
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Payee / Account</Trans>
              </Text>
              <Text
                style={{
                  width: COLUMN_WIDTHS.amount,
                  flexShrink: 0,
                  textAlign: 'right',
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Amount</Trans>
              </Text>
              {!cspFirst && (
                <Text
                  style={{
                    width: COLUMN_WIDTHS.category,
                    flexShrink: 0,
                    fontSize: 12,
                    fontWeight: 600,
                    color: theme.tableHeaderText,
                  }}
                >
                  <Trans>Category</Trans>
                </Text>
              )}
              <Text
                style={{
                  width: COLUMN_WIDTHS.cspCategory,
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>CSP Category</Trans>
              </Text>
              <Text
                style={{
                  width: COLUMN_WIDTHS.rule,
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Rule</Trans>
              </Text>
              <Text
                style={{
                  width: COLUMN_WIDTHS.status,
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Status</Trans>
              </Text>
              <Text
                style={{
                  width: COLUMN_WIDTHS.actions,
                  flexShrink: 0,
                  textAlign: 'right',
                  fontSize: 12,
                  fontWeight: 600,
                  color: theme.tableHeaderText,
                }}
              >
                <Trans>Action</Trans>
              </Text>
            </View>

            {/* Scrollable Triage Table Body */}
            <View style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
              {visibleRows.length === 0 ? (
                <View style={{ padding: 36, alignItems: 'center' }}>
                  <Text style={{ fontSize: 13, color: theme.pageTextLight }}>
                    <Trans>No transactions match your filter.</Trans>
                  </Text>
                </View>
              ) : (
                <>
                  {/* Group 1: Needs Review */}
                  {needsReview.length > 0 && (
                    <View style={{ flexShrink: 0 }}>
                      <View
                        style={{
                          flexShrink: 0,
                          padding: '6px 14px',
                          backgroundColor: theme.tableRowHeaderBackground,
                          borderBottom: `1px solid ${theme.tableBorder}`,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            color: theme.tableRowHeaderText,
                            ...styles.tnum,
                          }}
                        >
                          <Trans count={needsReview.length}>
                            Needs Review ({{ count: needsReview.length }})
                          </Trans>
                        </Text>
                        <Text
                          style={{ fontSize: 12, color: theme.pageTextLight }}
                        >
                          <Trans>
                            Uncertain merchants, errors, or suggested new
                            categories
                          </Trans>
                        </Text>
                      </View>
                      {needsReview.map(row => (
                        <AICategorizeRow
                          key={row.tx.id}
                          row={row}
                          isExpanded={expandedId === row.tx.id}
                          isBusy={isSaving}
                          hasRuleConflict={conflictingRowIds.has(row.tx.id)}
                          siblingCount={
                            row.tx.payee
                              ? (payeeCounts.get(row.tx.payee) ?? 1)
                              : 1
                          }
                          cspFirst={cspFirst}
                          categoryGroups={categoryGroups}
                          cspCategoryGroups={cspCategoryGroups}
                          accounts={accounts}
                          onToggleExpand={handleToggleExpand}
                          onUpdateOverride={setRowOverride}
                          onCategorySelected={handleCategorySelected}
                          onConfirmRow={r => void handleCommitRows([r])}
                          onOpenRuleEditor={handleOpenRuleEditor}
                          onRefine={refineTransaction}
                          onRetry={retryTransaction}
                        />
                      ))}
                    </View>
                  )}

                  {/* Group 2: High Confidence */}
                  {highConfidence.length > 0 && (
                    <View style={{ flexShrink: 0 }}>
                      <View
                        onClick={() => setCertainCollapsed(prev => !prev)}
                        style={{
                          flexShrink: 0,
                          padding: '6px 14px',
                          backgroundColor: theme.tableRowHeaderBackground,
                          borderBottom: `1px solid ${theme.tableBorder}`,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          cursor: 'pointer',
                          userSelect: 'none',
                        }}
                      >
                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 8,
                          }}
                        >
                          <SvgExpandArrow
                            style={{
                              width: 9,
                              height: 9,
                              color: theme.pageTextLight,
                              transform: certainCollapsed
                                ? 'rotate(-90deg)'
                                : 'rotate(0deg)',
                              transition: 'transform 0.15s ease',
                            }}
                          />
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: 600,
                              color: theme.tableRowHeaderText,
                              ...styles.tnum,
                            }}
                          >
                            <Trans count={highConfidence.length}>
                              High Confidence (
                              {{ count: highConfidence.length }})
                            </Trans>
                          </Text>
                          <Text
                            style={{ fontSize: 12, color: theme.pageTextLight }}
                          >
                            <Trans>Matched strong history and patterns</Trans>
                          </Text>
                        </View>
                        <Text
                          style={{ fontSize: 12, color: theme.pageTextLight }}
                        >
                          {certainCollapsed ? (
                            <Trans>Expand</Trans>
                          ) : (
                            <Trans>Collapse</Trans>
                          )}
                        </Text>
                      </View>
                      {!certainCollapsed &&
                        highConfidence.map(row => (
                          <AICategorizeRow
                            key={row.tx.id}
                            row={row}
                            isExpanded={expandedId === row.tx.id}
                            isBusy={isSaving}
                            hasRuleConflict={conflictingRowIds.has(row.tx.id)}
                            siblingCount={
                              row.tx.payee
                                ? (payeeCounts.get(row.tx.payee) ?? 1)
                                : 1
                            }
                            cspFirst={cspFirst}
                            categoryGroups={categoryGroups}
                            cspCategoryGroups={cspCategoryGroups}
                            accounts={accounts}
                            onToggleExpand={handleToggleExpand}
                            onUpdateOverride={setRowOverride}
                            onCategorySelected={handleCategorySelected}
                            onConfirmRow={r => void handleCommitRows([r])}
                            onOpenRuleEditor={handleOpenRuleEditor}
                            onRefine={refineTransaction}
                            onRetry={retryTransaction}
                          />
                        ))}
                    </View>
                  )}

                  {/* Group 3: Analyzing / Streaming */}
                  {pending.length > 0 && (
                    <View style={{ flexShrink: 0 }}>
                      <View
                        style={{
                          flexShrink: 0,
                          padding: '6px 14px',
                          backgroundColor: theme.tableRowHeaderBackground,
                          borderBottom: `1px solid ${theme.tableBorder}`,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <AnimatedLoading
                          style={{ width: 12, height: 12 }}
                          color={theme.pageTextLight}
                        />
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            color: theme.pageTextLight,
                            ...styles.tnum,
                          }}
                        >
                          <Trans count={pending.length}>
                            Analyzing ({{ count: pending.length }})…
                          </Trans>
                        </Text>
                      </View>
                      {pending.map(row => (
                        <AICategorizeRow
                          key={row.tx.id}
                          row={row}
                          isExpanded={expandedId === row.tx.id}
                          isBusy={isSaving}
                          hasRuleConflict={false}
                          siblingCount={
                            row.tx.payee
                              ? (payeeCounts.get(row.tx.payee) ?? 1)
                              : 1
                          }
                          cspFirst={cspFirst}
                          categoryGroups={categoryGroups}
                          cspCategoryGroups={cspCategoryGroups}
                          accounts={accounts}
                          onToggleExpand={handleToggleExpand}
                          onUpdateOverride={setRowOverride}
                          onCategorySelected={handleCategorySelected}
                          onConfirmRow={r => void handleCommitRows([r])}
                          onOpenRuleEditor={handleOpenRuleEditor}
                          onRefine={refineTransaction}
                          onRetry={retryTransaction}
                        />
                      ))}
                    </View>
                  )}
                </>
              )}
            </View>

            {/* Sticky Bottom Confirm Bar */}
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
                padding: '10px 14px',
                backgroundColor: theme.tableHeaderBackground,
                borderTop: `1px solid ${theme.tableBorder}`,
                flexShrink: 0,
              }}
            >
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.pageText,
                    fontWeight: 500,
                    ...styles.tnum,
                  }}
                >
                  <Trans
                    values={{
                      selected: checkedRows.length,
                      ready: readyRows.length,
                    }}
                  >
                    {{ selected: checkedRows.length }} of{' '}
                    {{ ready: readyRows.length }} selected
                  </Trans>
                </Text>
                {plannedRulesCount > 0 && (
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.pageTextLight,
                      ...styles.tnum,
                    }}
                  >
                    <Trans count={plannedRulesCount}>
                      ⚡ {{ count: plannedRulesCount }} rule(s)
                    </Trans>
                  </Text>
                )}
                {plannedNewCatsCount > 0 && (
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.pageTextLink,
                      ...styles.tnum,
                    }}
                  >
                    <Trans count={plannedNewCatsCount}>
                      ✨ {{ count: plannedNewCatsCount }} new category(ies)
                    </Trans>
                  </Text>
                )}
              </View>

              <View
                style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
              >
                {needsReview.length > 0 &&
                  checkedCertainRows.length > 0 &&
                  checkedRows.length > checkedCertainRows.length && (
                    <Button
                      variant="normal"
                      isDisabled={isSaving}
                      onPress={() => void handleCommitRows(checkedCertainRows)}
                      style={{ fontSize: 13, ...styles.tnum }}
                    >
                      <Trans count={checkedCertainRows.length}>
                        Confirm Certain Only (
                        {{ count: checkedCertainRows.length }})
                      </Trans>
                    </Button>
                  )}

                <Button
                  variant="primary"
                  isDisabled={checkedRows.length === 0 || isSaving}
                  onPress={() => void handleCommitRows(checkedRows)}
                  style={{ fontSize: 13, ...styles.tnum }}
                >
                  {checkedRows.length === readyRows.length &&
                  readyRows.length > 0 ? (
                    <Trans count={checkedRows.length}>
                      Confirm All ({{ count: checkedRows.length }})
                    </Trans>
                  ) : (
                    <Trans count={checkedRows.length}>
                      Confirm Selected ({{ count: checkedRows.length }})
                    </Trans>
                  )}
                </Button>
              </View>
            </View>
          </>
        )}

        {/* Batch Saving Progress Overlay */}
        {isSaving && (
          <View
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: theme.modalBackground,
              opacity: 0.96,
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 100,
              gap: 12,
              padding: 24,
            }}
          >
            <AnimatedLoading
              style={{ width: 28, height: 28 }}
              color={theme.pageText}
            />
            <Text style={{ fontSize: 15, fontWeight: 600 }}>
              {saveProgress?.phase === 'categories' ? (
                <Trans>Creating new categories…</Trans>
              ) : saveProgress?.phase === 'rules' ? (
                <Trans>Applying categorization rules…</Trans>
              ) : (
                <Trans>Saving categorized transactions…</Trans>
              )}
            </Text>
            {saveProgress && saveProgress.total > 0 && (
              <View style={{ width: 280, alignItems: 'center', gap: 6 }}>
                <View
                  style={{
                    width: '100%',
                    height: 6,
                    backgroundColor: theme.tableBorder,
                    borderRadius: 3,
                    overflow: 'hidden',
                  }}
                >
                  <View
                    style={{
                      width: `${Math.round((saveProgress.current / saveProgress.total) * 100)}%`,
                      height: '100%',
                      backgroundColor: theme.buttonPrimaryBackground,
                      transition: 'width 0.1s ease',
                    }}
                  />
                </View>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.pageTextLight,
                    ...styles.tnum,
                  }}
                >
                  <Trans
                    values={{
                      current: saveProgress.current,
                      total: saveProgress.total,
                    }}
                  >
                    {{ current: saveProgress.current }} of{' '}
                    {{ total: saveProgress.total }}
                  </Trans>
                </Text>
              </View>
            )}
          </View>
        )}
      </View>
    </Page>
  );
}
