import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

import { Button } from '@actual-app/components/button';
import { AnimatedLoading } from '@actual-app/components/icons/AnimatedLoading';
import { SvgExpandArrow } from '@actual-app/components/icons/v0';
import { SvgCheck } from '@actual-app/components/icons/v2';
import { Input } from '@actual-app/components/input';
import { styles } from '@actual-app/components/styles';
import { Text } from '@actual-app/components/text';
import { theme } from '@actual-app/components/theme';
import { Tooltip } from '@actual-app/components/tooltip';
import { View } from '@actual-app/components/view';
import * as monthUtils from '@actual-app/core/shared/months';
import type {
  AccountEntity,
  CategoryEntity,
  CategoryGroupEntity,
  CSPCategoryEntity,
} from '@actual-app/core/types/models';
import { css, keyframes } from '@emotion/css';

import { CategoryAutocomplete } from '#components/autocomplete/CategoryAutocomplete';
import { CspCategoryAutocomplete } from '#components/autocomplete/CspCategoryAutocomplete';
import { FinancialText } from '#components/FinancialText';
import { Checkbox } from '#components/forms';
import type { CspCategoryGroupWithCategories } from '#hooks/useCspCategories';
import { useFormat } from '#hooks/useFormat';
import { SheetNameProvider } from '#hooks/useSheetName';

import {
  NEW_CSP_CATEGORY_PLACEHOLDER,
  NEW_STANDARD_CATEGORY_PLACEHOLDER,
} from './aiCategorizeUtils';
import type { ReviewRowDraft, RowUserOverride } from './aiCategorizeUtils';

const shimmer = keyframes`
  0% {
    background-position: -200% 0;
  }
  100% {
    background-position: 200% 0;
  }
`;

const skeletonClass = css`
  background: linear-gradient(
    90deg,
    ${theme.tableBorder} 25%,
    ${theme.tableBackground} 37%,
    ${theme.tableBorder} 63%
  );
  background-size: 200% 100%;
  animation: ${shimmer} 1.4s ease infinite;
  border-radius: 4px;
`;

const rowClass = css`
  transition: background-color 0.12s ease;
  &:hover {
    background-color: ${theme.tableRowBackgroundHover};
  }
`;

export const COLUMN_WIDTHS = {
  checkbox: 36,
  date: 92,
  amount: 108,
  category: 190,
  cspCategory: 190,
  rule: 106,
  status: 90,
  actions: 66,
} as const;

type AICategorizeRowProps = {
  row: ReviewRowDraft;
  isExpanded: boolean;
  isBusy: boolean;
  hasRuleConflict: boolean;
  siblingCount: number;
  cspFirst?: boolean;
  categoryGroups: CategoryGroupEntity[];
  cspCategoryGroups: CspCategoryGroupWithCategories[];
  accounts: AccountEntity[];
  onToggleExpand: (txId: string) => void;
  onUpdateOverride: (txId: string, patch: Partial<RowUserOverride>) => void;
  onCategorySelected: (
    txId: string,
    kind: 'standard' | 'csp',
    categoryId: string | null,
  ) => void;
  onConfirmRow: (row: ReviewRowDraft) => void;
  onOpenRuleEditor: (row: ReviewRowDraft) => void;
  onRefine: (txId: string, message: string) => Promise<void>;
  onRetry: (txId: string) => Promise<void>;
};

function withSuggestedStandardGroup(
  groups: CategoryGroupEntity[],
  row: ReviewRowDraft,
): CategoryGroupEntity[] {
  const name = row.prediction?.suggested_new_standard_category;
  const groupId = row.prediction?.suggested_standard_category_group_id;
  if (!name || !groupId) {
    return groups;
  }
  return groups.map(group => {
    if (group.id !== groupId) return group;
    const cats = group.categories ?? [];
    if (cats.some(c => c.id === NEW_STANDARD_CATEGORY_PLACEHOLDER)) {
      return group;
    }
    return {
      ...group,
      categories: [
        ...cats,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        {
          id: NEW_STANDARD_CATEGORY_PLACEHOLDER,
          name: `✨ ${name} (New)`,
          group: group.id,
        } as unknown as CategoryEntity,
      ],
    };
  });
}

function withSuggestedCspGroup(
  groups: CspCategoryGroupWithCategories[],
  row: ReviewRowDraft,
): CspCategoryGroupWithCategories[] {
  const name = row.prediction?.suggested_new_csp_category;
  const groupId = row.prediction?.suggested_csp_category_group_id;
  if (!name || !groupId) {
    return groups;
  }
  return groups.map(group => {
    if (group.id !== groupId) return group;
    const cats = group.categories ?? [];
    if (cats.some(c => c.id === NEW_CSP_CATEGORY_PLACEHOLDER)) {
      return group;
    }
    return {
      ...group,
      categories: [
        ...cats,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
        {
          id: NEW_CSP_CATEGORY_PLACEHOLDER,
          name: `✨ ${name} (New)`,
          group: group.id,
        } as unknown as CSPCategoryEntity,
      ],
    };
  });
}

export function AICategorizeRow({
  row,
  isExpanded,
  isBusy,
  hasRuleConflict,
  siblingCount,
  cspFirst = false,
  categoryGroups,
  cspCategoryGroups,
  accounts,
  onToggleExpand,
  onUpdateOverride,
  onCategorySelected,
  onConfirmRow,
  onOpenRuleEditor,
  onRefine,
  onRetry,
}: AICategorizeRowProps) {
  const { t } = useTranslation();
  const format = useFormat();
  const [followUpText, setFollowUpText] = useState('');

  const { tx, status, prediction } = row;
  const isLoading = status === 'fetching' || status === 'queued';
  const isError = status === 'error';

  const rowStandardGroups = withSuggestedStandardGroup(categoryGroups, row);
  const rowCspGroups = withSuggestedCspGroup(cspCategoryGroups, row);
  const selectedStandardName = row.selectedStandardId
    ? (rowStandardGroups
        .flatMap(g => g.categories ?? [])
        .find(c => c.id === row.selectedStandardId)?.name ?? null)
    : null;

  const isExistingStandard =
    tx.category != null &&
    row.selectedStandardId === tx.category &&
    !row.edited;
  const isExistingCsp =
    tx.csp_category != null &&
    row.selectedCspId === tx.csp_category &&
    !row.edited;

  const isNewStandard =
    row.selectedStandardId === NEW_STANDARD_CATEGORY_PLACEHOLDER;
  const isNewCsp = row.selectedCspId === NEW_CSP_CATEGORY_PLACEHOLDER;

  const ruleLabel = !row.createRule
    ? t('+ Rule')
    : row.conditionPayee && row.conditionAccount
      ? t('Payee + Acct')
      : row.conditionAccount
        ? t('Account')
        : t('Payee');

  const payeeDisplay = tx['payee.name'] || t('Unknown');
  const accountDisplay =
    tx['account.name'] || accounts.find(a => a.id === tx.account)?.name || '—';

  const rowBackground = isError ? theme.errorBackground : theme.tableBackground;

  const handleRefineSubmit = async () => {
    const trimmed = followUpText.trim();
    if (!trimmed || isLoading) return;
    setFollowUpText('');
    await onRefine(tx.id, trimmed);
  };

  return (
    <View
      style={{
        flexShrink: 0,
        borderBottom: `1px solid ${theme.tableBorder}`,
        backgroundColor: rowBackground,
      }}
    >
      {/* Main Compact Row */}
      <View
        className={rowClass}
        onClick={() => onToggleExpand(tx.id)}
        style={{
          flexShrink: 0,
          flexDirection: 'row',
          alignItems: 'center',
          padding: '8px 12px',
          gap: 10,
          cursor: 'pointer',
          minHeight: 46,
        }}
      >
        {/* Checkbox */}
        <View
          style={{
            width: COLUMN_WIDTHS.checkbox,
            flexShrink: 0,
            alignItems: 'center',
          }}
          onClick={e => e.stopPropagation()}
        >
          <Checkbox
            checked={row.checked}
            disabled={isLoading || isError || isBusy}
            aria-label={t('Select {{payee}}', { payee: payeeDisplay })}
            onChange={e =>
              onUpdateOverride(tx.id, { checked: e.target.checked })
            }
          />
        </View>

        {/* Date */}
        <View style={{ width: COLUMN_WIDTHS.date, flexShrink: 0 }}>
          <Text
            style={{
              fontSize: 12,
              color: theme.pageTextLight,
              ...styles.tnum,
            }}
          >
            {tx.date}
          </Text>
        </View>

        {/* Payee + Account + Notes */}
        <View style={{ flex: 1, minWidth: 160, overflow: 'hidden' }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              minWidth: 0,
            }}
          >
            <Tooltip content={payeeDisplay}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: 500,
                  color: theme.pageText,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {payeeDisplay}
              </Text>
            </Tooltip>
            {siblingCount > 1 && (
              <Tooltip
                content={t('{{count}} transactions with this payee', {
                  count: siblingCount,
                })}
              >
                <Text
                  style={{
                    fontSize: 11,
                    padding: '1px 5px',
                    borderRadius: 4,
                    backgroundColor: theme.pillBackground,
                    color: theme.pillText,
                    flexShrink: 0,
                    ...styles.tnum,
                  }}
                >
                  ×{siblingCount}
                </Text>
              </Tooltip>
            )}
          </View>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              minWidth: 0,
            }}
          >
            <Text
              style={{
                fontSize: 12,
                color: theme.pageTextLight,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {accountDisplay}
            </Text>
            {cspFirst && selectedStandardName ? (
              <Text
                style={{
                  fontSize: 12,
                  color: theme.pageTextSubdued,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  flexShrink: 1,
                }}
              >
                · {selectedStandardName}
              </Text>
            ) : null}
            {tx.notes ? (
              <Tooltip content={tx.notes}>
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.pageTextSubdued,
                    fontStyle: 'italic',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    flexShrink: 1,
                  }}
                >
                  · {tx.notes}
                </Text>
              </Tooltip>
            ) : null}
          </View>
        </View>

        {/* Amount */}
        <View
          style={{
            width: COLUMN_WIDTHS.amount,
            flexShrink: 0,
            alignItems: 'flex-end',
          }}
        >
          <FinancialText
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: tx.amount > 0 ? theme.pageTextPositive : theme.pageText,
            }}
          >
            {format(tx.amount, 'financial')}
          </FinancialText>
        </View>

        {/* Standard Category */}
        {!cspFirst && (
          <View
            style={{ width: COLUMN_WIDTHS.category, flexShrink: 0 }}
            onClick={e => e.stopPropagation()}
          >
            {isLoading ? (
              <View className={skeletonClass} style={{ height: 28 }} />
            ) : (
              <View style={{ gap: 2 }}>
                <SheetNameProvider
                  name={monthUtils.sheetForMonth(
                    monthUtils.monthFromDate(tx.date),
                  )}
                >
                  <CategoryAutocomplete
                    categoryGroups={rowStandardGroups}
                    value={row.selectedStandardId}
                    onSelect={id => onCategorySelected(tx.id, 'standard', id)}
                    showSplitOption={false}
                    updateOnValueChange
                    inputProps={{
                      placeholder: t('Select category…'),
                      style: {
                        fontSize: 12,
                        ...(isNewStandard
                          ? {
                              borderColor: theme.pillBorderSelected,
                              backgroundColor: theme.pillBackgroundSelected,
                            }
                          : isExistingStandard
                            ? {
                                borderStyle: 'dashed',
                                color: theme.pageTextLight,
                              }
                            : {}),
                      },
                    }}
                  />
                </SheetNameProvider>
                {isExistingStandard && (
                  <Text style={{ fontSize: 10, color: theme.pageTextSubdued }}>
                    <Trans>Already set</Trans>
                  </Text>
                )}
              </View>
            )}
          </View>
        )}

        {/* CSP Category */}
        <View
          style={{ width: COLUMN_WIDTHS.cspCategory, flexShrink: 0 }}
          onClick={e => e.stopPropagation()}
        >
          {isLoading ? (
            <View className={skeletonClass} style={{ height: 28 }} />
          ) : (
            <View style={{ gap: 2 }}>
              <CspCategoryAutocomplete
                categoryGroups={rowCspGroups}
                value={row.selectedCspId}
                onSelect={id => onCategorySelected(tx.id, 'csp', id)}
                updateOnValueChange
                inputProps={{
                  placeholder: t('Select CSP category…'),
                  style: {
                    fontSize: 12,
                    ...(isNewCsp
                      ? {
                          borderColor: theme.pillBorderSelected,
                          backgroundColor: theme.pillBackgroundSelected,
                        }
                      : isExistingCsp
                        ? {
                            borderStyle: 'dashed',
                            color: theme.pageTextLight,
                          }
                        : {}),
                  },
                }}
              />
              {isExistingCsp && (
                <Text style={{ fontSize: 10, color: theme.pageTextSubdued }}>
                  <Trans>Already set</Trans>
                </Text>
              )}
            </View>
          )}
        </View>

        {/* Rule Toggle Pill */}
        <View
          style={{ width: COLUMN_WIDTHS.rule, flexShrink: 0 }}
          onClick={e => e.stopPropagation()}
        >
          {isLoading ? (
            <View className={skeletonClass} style={{ height: 24, width: 72 }} />
          ) : (
            <Tooltip
              content={
                hasRuleConflict
                  ? t(
                      'Conflicting rule: another selected row sets a different category for the same rule condition',
                    )
                  : row.createRule
                    ? t('Rule enabled — click to toggle off, or expand to edit')
                    : t('Click to auto-create a rule for future transactions')
              }
            >
              <Button
                variant="bare"
                isDisabled={isError || isBusy}
                onPress={() =>
                  onUpdateOverride(tx.id, { createRule: !row.createRule })
                }
                style={{
                  fontSize: 12,
                  padding: '3px 7px',
                  borderRadius: 4,
                  whiteSpace: 'nowrap',
                  border: hasRuleConflict
                    ? `1px solid ${theme.errorBorder}`
                    : row.createRule
                      ? `1px solid ${theme.pillBorderSelected}`
                      : `1px dashed ${theme.pillBorderDark}`,
                  backgroundColor: hasRuleConflict
                    ? theme.errorBackground
                    : row.createRule
                      ? theme.pillBackgroundSelected
                      : 'transparent',
                  color: hasRuleConflict
                    ? theme.errorText
                    : row.createRule
                      ? theme.pillTextSelected
                      : theme.pageTextLight,
                }}
              >
                {row.createRule ? `⚡ ${ruleLabel}` : ruleLabel}
              </Button>
            </Tooltip>
          )}
        </View>

        {/* Status / Confidence Badge */}
        <View style={{ width: COLUMN_WIDTHS.status, flexShrink: 0 }}>
          {isLoading ? (
            <View className={skeletonClass} style={{ height: 20, width: 64 }} />
          ) : isError ? (
            <Tooltip content={row.error || t('Categorization failed')}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '2px 6px',
                  borderRadius: 4,
                  alignSelf: 'flex-start',
                  backgroundColor: theme.errorBackground,
                  color: theme.errorText,
                }}
              >
                <Trans>Error</Trans>
              </Text>
            </Tooltip>
          ) : row.edited ? (
            <Text
              style={{
                fontSize: 11,
                fontWeight: 600,
                padding: '2px 6px',
                borderRadius: 4,
                alignSelf: 'flex-start',
                backgroundColor: theme.pillBackgroundSelected,
                color: theme.pageTextLink,
              }}
            >
              <Trans>Edited</Trans>
            </Text>
          ) : (
            <Tooltip content={prediction?.reasoning || ''}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '2px 6px',
                  borderRadius: 4,
                  alignSelf: 'flex-start',
                  backgroundColor:
                    prediction?.confidence === 'certain'
                      ? theme.noticeBackgroundLight
                      : prediction?.confidence === 'confident'
                        ? theme.warningBackground
                        : theme.errorBackground,
                  color:
                    prediction?.confidence === 'certain'
                      ? theme.noticeText
                      : prediction?.confidence === 'confident'
                        ? theme.warningText
                        : theme.errorText,
                }}
              >
                {prediction?.confidence === 'certain' ? (
                  <Trans>Certain</Trans>
                ) : prediction?.confidence === 'confident' ? (
                  <Trans>Review</Trans>
                ) : (
                  <Trans>Unsure</Trans>
                )}
              </Text>
            </Tooltip>
          )}
        </View>

        {/* Per-row Confirm + Expand Chevron */}
        <View
          style={{
            width: COLUMN_WIDTHS.actions,
            flexShrink: 0,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 4,
          }}
          onClick={e => e.stopPropagation()}
        >
          {status === 'ready' && (
            <Tooltip content={t('Confirm and save this transaction now')}>
              <Button
                variant="normal"
                isDisabled={
                  isBusy ||
                  (row.selectedStandardId == null && row.selectedCspId == null)
                }
                aria-label={t('Confirm {{payee}}', { payee: payeeDisplay })}
                onPress={() => onConfirmRow(row)}
                style={{ padding: '4px 7px', minHeight: 26 }}
              >
                <SvgCheck style={{ width: 12, height: 12 }} />
              </Button>
            </Tooltip>
          )}
          <Button
            variant="bare"
            aria-label={
              isExpanded ? t('Collapse row details') : t('Expand row details')
            }
            onPress={() => onToggleExpand(tx.id)}
            style={{ padding: 5 }}
          >
            <SvgExpandArrow
              style={{
                width: 9,
                height: 9,
                color: theme.pageTextLight,
                transform: isExpanded ? 'rotate(0deg)' : 'rotate(-90deg)',
                transition: 'transform 0.15s ease',
              }}
            />
          </Button>
        </View>
      </View>

      {/* Expandable Detail Drawer: Bank Text, Reasoning, Ask AI, Rule Details */}
      {isExpanded && (
        <View
          style={{
            flexShrink: 0,
            backgroundColor: theme.tableRowHeaderBackground,
            borderTop: `1px solid ${theme.tableBorder}`,
            padding: '12px 16px 14px 48px',
            flexDirection: 'row',
            flexWrap: 'wrap',
            gap: 16,
          }}
        >
          {/* Left column: Metadata + Reasoning + Ask AI */}
          <View style={{ flex: 3, minWidth: 300, gap: 10 }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16 }}>
              {tx.imported_payee ? (
                <Text style={{ fontSize: 12, color: theme.pageTextLight }}>
                  <span style={{ fontWeight: 600, color: theme.pageText }}>
                    <Trans>Bank description:</Trans>
                  </span>{' '}
                  {tx.imported_payee}
                </Text>
              ) : null}
              {tx.notes ? (
                <Text style={{ fontSize: 12, color: theme.pageTextLight }}>
                  <span style={{ fontWeight: 600, color: theme.pageText }}>
                    <Trans>Notes:</Trans>
                  </span>{' '}
                  {tx.notes}
                </Text>
              ) : null}
            </View>

            {isError ? (
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 12px',
                  borderRadius: 4,
                  backgroundColor: theme.errorBackground,
                  border: `1px solid ${theme.errorBorder}`,
                }}
              >
                <Text style={{ fontSize: 12, color: theme.errorText, flex: 1 }}>
                  {row.error}
                </Text>
                <Button
                  variant="normal"
                  onPress={() => void onRetry(tx.id)}
                  style={{ fontSize: 12 }}
                >
                  <Trans>Retry</Trans>
                </Button>
              </View>
            ) : isLoading ? (
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  padding: '8px 12px',
                  borderRadius: 4,
                  backgroundColor: theme.tableBackground,
                  border: `1px solid ${theme.tableBorder}`,
                }}
              >
                <AnimatedLoading
                  style={{ width: 14, height: 14 }}
                  color={theme.pageTextLight}
                />
                <Text style={{ fontSize: 12, color: theme.pageTextLight }}>
                  <Trans>Waiting for AI suggestion…</Trans>
                </Text>
              </View>
            ) : (
              <View
                style={{
                  padding: '8px 12px',
                  borderRadius: 4,
                  backgroundColor: theme.tableBackground,
                  border: `1px solid ${theme.tableBorder}`,
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.pageText,
                    lineHeight: 1.5,
                  }}
                >
                  <span style={{ fontWeight: 600, color: theme.pageTextLight }}>
                    <Trans>AI Reasoning:</Trans>
                  </span>{' '}
                  {prediction?.reasoning}
                </Text>
              </View>
            )}

            {/* Inline Ask AI Refinement */}
            <View
              style={{
                flexDirection: 'row',
                gap: 8,
                alignItems: 'center',
              }}
            >
              <Input
                value={followUpText}
                placeholder={t(
                  'Ask AI to adjust… (e.g. "This was household supplies, not shopping")',
                )}
                onChange={e => setFollowUpText(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    void handleRefineSubmit();
                  }
                }}
                disabled={isLoading || isBusy}
                style={{ flex: 1, fontSize: 12 }}
              />
              <Button
                variant="primary"
                isDisabled={!followUpText.trim() || isLoading || isBusy}
                onPress={() => void handleRefineSubmit()}
                style={{ fontSize: 12 }}
              >
                <Trans>Ask AI</Trans>
              </Button>
            </View>
          </View>

          {/* Right column: Rule Conditions + Actions */}
          <View
            style={{
              flex: 2,
              minWidth: 260,
              padding: 12,
              borderRadius: 4,
              backgroundColor: theme.tableBackground,
              border: `1px solid ${theme.tableBorder}`,
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <View style={{ gap: 8 }}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <View
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
                >
                  <Checkbox
                    id={`rule-enable-${tx.id}`}
                    checked={row.createRule}
                    disabled={isLoading || isError}
                    onChange={e =>
                      onUpdateOverride(tx.id, { createRule: e.target.checked })
                    }
                  />
                  <label
                    htmlFor={`rule-enable-${tx.id}`}
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <Trans>Create / merge automatic rule</Trans>
                  </label>
                </View>
                <Button
                  variant="bare"
                  isDisabled={isLoading || isError}
                  onPress={() => onOpenRuleEditor(row)}
                  style={{ fontSize: 12, color: theme.pageTextLink }}
                >
                  <Trans>Edit Rule…</Trans>
                </Button>
              </View>

              <View
                style={{
                  paddingLeft: 22,
                  gap: 6,
                  opacity: row.createRule ? 1 : 0.5,
                  pointerEvents: row.createRule ? 'auto' : 'none',
                }}
              >
                {tx.payee ? (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <Checkbox
                      id={`rule-payee-${tx.id}`}
                      checked={row.conditionPayee}
                      onChange={e =>
                        onUpdateOverride(tx.id, {
                          conditionPayee: e.target.checked,
                        })
                      }
                    />
                    <label
                      htmlFor={`rule-payee-${tx.id}`}
                      style={{
                        fontSize: 12,
                        cursor: 'pointer',
                        userSelect: 'none',
                      }}
                    >
                      <Trans>
                        Payee is &quot;{{ payee: payeeDisplay }}&quot;
                      </Trans>
                    </label>
                  </View>
                ) : null}

                <View
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
                >
                  <Checkbox
                    id={`rule-account-${tx.id}`}
                    checked={row.conditionAccount}
                    onChange={e =>
                      onUpdateOverride(tx.id, {
                        conditionAccount: e.target.checked,
                      })
                    }
                  />
                  <label
                    htmlFor={`rule-account-${tx.id}`}
                    style={{
                      fontSize: 12,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <Trans>
                      Account is &quot;{{ account: accountDisplay }}&quot;
                    </Trans>
                  </label>
                </View>

                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingTop: 6,
                    borderTop: `1px solid ${theme.tableBorder}`,
                  }}
                >
                  <Checkbox
                    id={`rule-existing-${tx.id}`}
                    checked={row.applyToExisting}
                    onChange={e =>
                      onUpdateOverride(tx.id, {
                        applyToExisting: e.target.checked,
                      })
                    }
                  />
                  <label
                    htmlFor={`rule-existing-${tx.id}`}
                    style={{
                      fontSize: 12,
                      color: theme.pageTextLight,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <Trans>Also apply to other matching uncategorized</Trans>
                  </label>
                </View>
              </View>
            </View>

            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'flex-end',
                gap: 8,
                paddingTop: 8,
                borderTop: `1px solid ${theme.tableBorder}`,
              }}
            >
              <Button
                variant="normal"
                isDisabled={isLoading || isBusy}
                onPress={() => {
                  onUpdateOverride(tx.id, { checked: false });
                  onToggleExpand(tx.id);
                }}
                style={{ fontSize: 12 }}
              >
                <Trans>Skip for now</Trans>
              </Button>
              <Button
                variant="primary"
                isDisabled={
                  status !== 'ready' ||
                  isBusy ||
                  (row.selectedStandardId == null && row.selectedCspId == null)
                }
                onPress={() => onConfirmRow(row)}
                style={{ fontSize: 12 }}
              >
                <Trans>Confirm this row</Trans>
              </Button>
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
