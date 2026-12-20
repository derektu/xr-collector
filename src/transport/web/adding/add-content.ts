import { applySettingsPatch, settingsErrors } from '../../../shared/sources/collection-settings.js';
import type { DocumentStatus } from '../../../shared/documents/document-types.js';
import type { RecognitionAction, SourceSettingField, SubscriptionUrlRecognition, UrlRecognition } from '../../../shared/sources/source-info-types.js';
import type { SourceDeclarations } from '../../../shared/sources/source-registry.js';
import type { SubscriptionSettings } from '../../../shared/subscriptions/subscription-types.js';
import type { SettingsDraft } from '../sources/settings-form.js';

export interface ChosenSettings {
  recognition: SubscriptionUrlRecognition;
  settings: SettingsDraft;
}

export type StatusChoice = 'subscribe' | 'collect';

const lastStatus: Record<StatusChoice, DocumentStatus> = { subscribe: 'published', collect: 'published' };

export function lastDocumentStatus(choice: StatusChoice): DocumentStatus {
  return lastStatus[choice];
}

export function rememberDocumentStatus(choice: StatusChoice, status: DocumentStatus): void {
  lastStatus[choice] = status;
}

export function subscriptionSettingsFor(chosen: ChosenSettings | null, found: SubscriptionUrlRecognition): SettingsDraft {
  if (chosen?.recognition === found) return chosen.settings;
  if (found.subscription) return found.settings;
  return { ...found.settings, documentStatus: lastStatus.subscribe };
}

export function settingsFor(chosen: ChosenSettings | null, found: UrlRecognition): SettingsDraft | null {
  if (found.status !== 'ready' || found.capability !== 'subscription') return null;
  return subscriptionSettingsFor(chosen, found);
}

export function parseSubscriptionSettings(
  declarations: SourceDeclarations,
  found: SubscriptionUrlRecognition,
  draft: SettingsDraft,
): SubscriptionSettings | null {
  const declaration = declarations.subscription(found.sourceType);
  if (!declaration) return null;
  return applySettingsPatch(found.settings, declaration.parseSettingsPatch(draft, { allowEmpty: true }));
}

export function subscribeWaitsForSettings(action: Pick<RecognitionAction, 'id'> | null, fields: readonly SourceSettingField[], settings: SettingsDraft | null): boolean {
  return action?.id === 'subscribe' && settings !== null && settingsErrors(fields, settings).length > 0;
}
