import type { SourcePluginDeclaration, UrlCollectionDeclaration } from '../../../shared/sources/source-contract.js';

export const PAGE_KEY_PATTERN = /^[0-9a-f]{16}$/u;

export const webUrlCollection = {
  kinds: [{ id: 'page', label: '網頁', capability: 'single', itemNoun: '網頁' }],
  requiresLogin: false,
  jobKindNames: { item: 'page' },
  prompts: {
    anyInputHint: '請輸入網頁網址。',
    itemInputHint: '請輸入網頁網址。',
    subscriptionInputHint: '網頁只能單篇加入。',
    itemPlaceholder: '貼上網頁網址',
    subscriptionPlaceholder: '',
    itemCardText: '',
  },
  owns: (_input: string, url: URL | null) => url !== null && (url.protocol === 'http:' || url.protocol === 'https:'),
} satisfies UrlCollectionDeclaration;

export const webDeclaration = {
  id: 'web',
  label: '網頁',
  icon: 'web',
  item: {
    noun: '網頁',
    measureWord: '篇',
    keyPattern: PAGE_KEY_PATTERN,
    documentType: 'Article',
    openOriginalLabel: '開啟原始網頁',
  },
  failureLabels: {
    network_error: '網路錯誤', rate_limited: '網站限制連線', page_not_found: '找不到網頁', page_refused: '網站拒絕讀取（可能需要登入）',
    page_too_large: '網頁太大', not_web_page: '不是網頁', no_content: '找不到正文',
  },
  urlCollection: webUrlCollection,
} satisfies SourcePluginDeclaration;
