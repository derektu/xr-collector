import type { SubscriptionDeclaration } from './source-contract.js';
import { intervalLabel } from '../subscriptions/check-interval.js';
import { CollectorError } from '../lib/collector-error.js';
import { findUnknownKey, isRecord } from '../lib/records.js';
import type { ChoiceSettingField, SourceSettingField } from './source-info-types.js';
import type { SubscriptionSettings } from '../subscriptions/subscription-types.js';
import type { DocumentStatus } from '../documents/document-types.js';
import { DOCUMENT_STATUSES, DOCUMENT_STATUS_LABELS, parseDocumentStatus } from '../documents/document-status.js';

export const INTERVAL_OPTIONS = [15, 30, 60, 180, 360, 720, 1440] as const;
export const BACKFILL_DAYS = { min: 1, max: 60 } as const;
export const BACKFILL_MAX_ITEMS = { min: 1, max: 100 } as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export type RangeSettings = {
  intervalMinutes: number;
  backfillDays: number;
  backfillMaxItems: number;
};

const CREATABLE_DOCUMENT_STATUS: Readonly<Record<DocumentStatus, boolean>> = {
  published: true,
  draft: true,
};

export const DOCUMENT_STATUS_OPTIONS: ReadonlyArray<{ value: DocumentStatus; label: string }> = DOCUMENT_STATUSES
  .filter((status) => CREATABLE_DOCUMENT_STATUS[status])
  .map((value) => ({ value, label: DOCUMENT_STATUS_LABELS[value] }));

export const DOCUMENT_STATUS_FIELD: ChoiceSettingField = {
  input: 'choice', key: 'documentStatus', label: '預設狀態', default: 'published', options: [...DOCUMENT_STATUS_OPTIONS],
};

/** Null when `value` is valid for `field`; otherwise the reason, in words that name the allowed values. */
export function settingFieldError(field: SourceSettingField, value: unknown): string | null {
  if (field.input === 'number') {
    return typeof value === 'number' && Number.isInteger(value) && value >= field.min && value <= field.max
      ? null : `${field.label}必須是 ${field.min}–${field.max} 的整數。`;
  }
  return field.options.some((option) => option.value === value) ? null : choiceMessage(field);
}

function choiceMessage(field: ChoiceSettingField): string {
  return `${field.label}必須是 ${field.options.map((option) => option.value).join('、')} 之一。`;
}

function requestedDocumentStatus(value: unknown): DocumentStatus {
  const status = parseDocumentStatus(value);
  if (!status) throw new CollectorError('invalid_request', choiceMessage(DOCUMENT_STATUS_FIELD));
  return status;
}

export function settingsErrors(fields: readonly SourceSettingField[], settings: Readonly<Record<string, unknown>>): Array<{ key: string; message: string }> {
  return fields.flatMap((field) => {
    const message = settingFieldError(field, settings[field.key]);
    return message ? [{ key: field.key, message }] : [];
  });
}

export function isValidSettings(fields: readonly SourceSettingField[], value: unknown): boolean {
  return isRecord(value) && settingsErrors(fields, value).length === 0;
}

export function parseSettingsPatch(
  fields: readonly SourceSettingField[], value: unknown, options: { allowEmpty?: boolean } = {},
): Partial<SubscriptionSettings> {
  if (!isRecord(value)) throw new CollectorError('invalid_request', '收集設定必須是 JSON 物件。');
  const unknown = findUnknownKey(value, (key) => fields.some((field) => field.key === key));
  if (unknown !== null) throw new CollectorError('invalid_request', `不支援的設定欄位：${unknown || '""'}`);
  if (Object.keys(value).length === 0 && !options.allowEmpty) throw new CollectorError('invalid_request', '請提供至少一個要修改的設定。');
  for (const field of fields) {
    const message = field.key in value ? settingFieldError(field, value[field.key]) : null;
    if (message) throw new CollectorError('invalid_request', message);
  }
  return value as Partial<SubscriptionSettings>;
}

/** Merges a validated settings patch onto a complete subscription settings object. */
export function applySettingsPatch(base: SubscriptionSettings, patch: Partial<SubscriptionSettings>): SubscriptionSettings {
  const merged: SubscriptionSettings = {
    ...base,
    intervalMinutes: patch.intervalMinutes ?? base.intervalMinutes,
    documentStatus: patch.documentStatus ?? base.documentStatus,
  };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'intervalMinutes' || key === 'documentStatus' || value === undefined) continue;
    merged[key] = value;
  }
  return merged;
}

export function rangeSettings(defaults: RangeSettings, item: { noun: string; measureWord: string }):
  Pick<SubscriptionDeclaration<RangeSettings>, 'fields' | 'defaults' | 'isValidSettings' | 'parseSettingsPatch' | 'describeSettings' | 'checkRange' | 'sentence'> {
  const fields: SourceSettingField[] = [
    {
      input: 'choice', key: 'intervalMinutes', label: '檢查頻率', default: defaults.intervalMinutes,
      options: INTERVAL_OPTIONS.map((value) => ({ value, label: intervalLabel(value) })),
    },
    { input: 'number', key: 'backfillDays', label: '時間範圍', ...BACKFILL_DAYS, unit: '天', default: defaults.backfillDays },
    {
      input: 'number', key: 'backfillMaxItems', label: '數量上限', ...BACKFILL_MAX_ITEMS,
      unit: `${item.measureWord}${item.noun}`, default: defaults.backfillMaxItems,
    },
  ];
  return {
    fields,
    defaults,
    isValidSettings: (value) => isValidSettings(fields, value),
    parseSettingsPatch: (value, options) => parseSettingsPatch(fields, value, options),
    describeSettings: (settings) => `最近 ${settings.backfillDays} 天內最新的 ${settings.backfillMaxItems} ${item.measureWord}${item.noun}`,
    checkRange: (settings, now) => ({ since: new Date(now.getTime() - settings.backfillDays * DAY_MS), maxItems: settings.backfillMaxItems }),
    sentence: ['收集最近', { field: 'backfillDays' }, '內最新的', { field: 'backfillMaxItems' }],
  };
}

type CommonSettingsParts = 'fields' | 'defaults' | 'isValidSettings' | 'parseSettingsPatch';

/** A subscription block whose settings gained the ones every subscribing type has. */
export type WithCommonSubscription<T extends SubscriptionDeclaration> = Omit<T, CommonSettingsParts>
  & Pick<SubscriptionDeclaration<SubscriptionSettings>, CommonSettingsParts>;

/**
 * `own` with the settings every subscribing source type has besides its own: the field list, defaults,
 * validation and patch reading gain `documentStatus`, `published` for a new subscription.
 */
export function withCommonSettings<T extends SubscriptionDeclaration>(own: T): WithCommonSubscription<T> {
  return {
    ...own,
    fields: [...own.fields, DOCUMENT_STATUS_FIELD],
    defaults: { ...own.defaults, documentStatus: 'published' },
    isValidSettings(value) {
      if (!isRecord(value)) return false;
      const { documentStatus, ...rest } = value;
      return parseDocumentStatus(documentStatus) !== null && own.isValidSettings(rest);
    },
    parseSettingsPatch(value, options = {}) {
      if (!isRecord(value) || !('documentStatus' in value)) return own.parseSettingsPatch(value, options);
      const { documentStatus, ...rest } = value;
      return { ...own.parseSettingsPatch(rest, { allowEmpty: true }), documentStatus: requestedDocumentStatus(documentStatus) };
    },
  };
}
