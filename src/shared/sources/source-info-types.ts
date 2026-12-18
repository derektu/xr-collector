import type { DocumentSourceType } from '../documents/document-types.js';
import type { SubscriptionSettings } from '../subscriptions/subscription-types.js';

export type SourceCapability = 'single' | 'subscription';

export interface SourceKindInfo {
  id: string;
  label: string;
  capability: SourceCapability;
  itemNoun: string;
}

export interface ChoiceSettingField {
  input: 'choice';
  key: string;
  label: string;
  options: Array<{ value: string | number; label: string }>;
  default: string | number;
}

export interface NumberSettingField {
  input: 'number';
  key: string;
  label: string;
  min: number;
  max: number;
  unit: string;
  default: number;
}

export type SourceSettingField = ChoiceSettingField | NumberSettingField;

export interface SourceTypeInfo {
  id: DocumentSourceType;
  label: string;
  icon: string;
  kinds: SourceKindInfo[];
  requiresLogin: boolean;
  settings: SourceSettingField[];
}

/** What the person means to do with an address: collect it once, or subscribe to it. */
export type RecognitionIntent = 'collect' | 'subscribe';

export interface RecognitionAction {
  id: 'collect' | 'subscribe' | 'resume';
  label: string;
  primary: boolean;
  request: { method: 'POST' | 'PATCH'; path: string; body: Record<string, unknown> };
}

export interface RecognitionTarget {
  id: string;
  title: string | null;
  url: string;
}

export interface RecognitionAlternative {
  intent: RecognitionIntent;
  sourceType: DocumentSourceType;
  kind: string;
  kindLabel: string;
}

export interface RecognitionLogin {
  sourceType: DocumentSourceType;
  label: string;
  message: string;
}

export interface RecognizedSubscription {
  id: string;
  enabled: boolean;
  settings: SubscriptionSettings;
}

interface UrlRecognitionBase {
  url: string;
}

export interface SingleUrlRecognition extends UrlRecognitionBase {
  status: 'ready';
  capability: 'single';
  sourceType: DocumentSourceType;
  kind: string;
  kindLabel: string;
  target: RecognitionTarget;
  actions: RecognitionAction[];
  /** The kind that handles the same address with the other intent, when the address offers one; a page that announces a feed offers its site's subscription. */
  alternative: RecognitionAlternative | null;
}

export interface SubscriptionUrlRecognition extends UrlRecognitionBase {
  status: 'ready';
  capability: 'subscription';
  sourceType: DocumentSourceType;
  kind: string;
  kindLabel: string;
  target: RecognitionTarget;
  subscription: RecognizedSubscription | null;
  settings: SubscriptionSettings;
  autoCollection: boolean;
  actions: RecognitionAction[];
}

export interface LoginRequiredUrlRecognition extends UrlRecognitionBase {
  status: 'login_required';
  sourceType: DocumentSourceType;
  login: RecognitionLogin;
}

export interface UnsupportedUrlRecognition extends UrlRecognitionBase {
  status: 'unsupported';
  sourceType: DocumentSourceType | null;
  message: string;
}

export interface UnavailableUrlRecognition extends UrlRecognitionBase {
  status: 'unavailable';
  sourceType: DocumentSourceType;
  kind: string;
  kindLabel: string;
  message: string;
}

/** What recognizing an address produced; `url` is the address the actions use, or the input as given when nothing recognized it. */
export type UrlRecognition =
  | SingleUrlRecognition
  | SubscriptionUrlRecognition
  | LoginRequiredUrlRecognition
  | UnsupportedUrlRecognition
  | UnavailableUrlRecognition;
