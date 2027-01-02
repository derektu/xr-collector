import type { ExtensionConnection } from '../../shared/api/device-types.js';
import {
  checkConnection,
  isSupportedPageUrl,
  openDocument,
  parseConnection,
  submitPage,
  submitPost,
  type ApiCallResult,
  type PageDocumentStatus,
  type PageSubmissionResponse,
} from './connection.js';
import type { Scripting } from './scripting.js';
import { postsInTab, readPostInTab, type PostSummary } from './social/index.js';

interface ActivePage {
  tabId: number;
  url: string;
  title: string;
  post: PostSummary | null;
}

type SavedSummary = Pick<Extract<PageSubmissionResponse, { outcome: 'created' }>['document'], 'id' | 'title' | 'sourceUrl' | 'status' | 'contentExtent'>;

interface PopupTab {
  id?: number;
  url?: string;
  title?: string;
}

export interface PopupChrome {
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  tabs: {
    query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<PopupTab[]>;
    create(createProperties: { url: string }): Promise<PopupTab>;
  };
  scripting: Scripting;
}

export interface PopupOptions {
  root: HTMLElement;
  chrome?: PopupChrome;
  send?: typeof fetch;
  matchMedia?: (query: string) => { matches: boolean };
}

type BadgeTone = 'ready' | 'info' | 'error';
type FormView = { state: 'unset' | 'invalid' | 'settings'; problem?: string; draft?: string };
type SavedIndexState = { indexed: true } | { indexed: false; indexMessage: string };
type View =
  | { state: 'checking' }
  | FormView
  | { state: 'storage_error'; message: string }
  | { state: 'not_running' }
  | { state: 'vault_unavailable'; message: string }
  | { state: 'unsupported' | 'no_post'; connection: ExtensionConnection }
  | { state: 'ready'; connection: ExtensionConnection; page: ActivePage; status: PageDocumentStatus }
  | { state: 'submitting'; connection: ExtensionConnection; page: ActivePage; status: PageDocumentStatus }
  | ({ state: 'saved'; connection: ExtensionConnection; page: ActivePage; document: SavedSummary; opening?: boolean; openError?: string } & SavedIndexState)
  | { state: 'existing'; connection: ExtensionConnection; page: ActivePage; document: SavedSummary; opening?: boolean; openError?: string }
  | { state: 'queued'; connection: ExtensionConnection; page: ActivePage; jobId: string }
  | { state: 'failed'; connection: ExtensionConnection; page: ActivePage; status: PageDocumentStatus; message: string; reloadOnRetry?: true };

type Submission = ApiCallResult<PageSubmissionResponse> | 'moved' | 'unreadable';

const STORAGE_KEY = 'connection';
const STATUS_STORAGE_KEY = 'documentStatus';

function samePageUrl(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    left.hash = '';
    right.hash = '';
    return left.href === right.href;
  } catch {
    return a === b;
  }
}

export function mountPopup(options: PopupOptions): Promise<void> {
  const { root } = options;
  const doc = root.ownerDocument;
  const chromeApi = options.chrome ?? chrome;
  const send = options.send ?? fetch;
  const queryMedia = options.matchMedia ?? ((query: string) => globalThis.matchMedia(query));
  doc.documentElement.dataset.theme = queryMedia('(prefers-color-scheme: dark)').matches ? 'duskblue' : 'silverblue';

  function element<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string>; attrs?: Record<string, string> } = {},
    ...children: (Node | string)[]
  ): HTMLElementTagNameMap[K] {
    const { dataset, attrs, ...rest } = props;
    const node = Object.assign(doc.createElement(tag), rest);
    if (dataset) Object.assign(node.dataset, dataset);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  }

  function header(badge?: { text: string; tone: BadgeTone }): HTMLElement {
    const badgeClass = badge?.tone === 'ready' ? 'popup-state ready' : badge?.tone === 'info' ? 'popup-state info' : 'popup-state';
    return element('div', { className: 'popup-head' }, element('span', { className: 'brand-mark' }, 'XR'), 'XR Collector',
      ...badge ? [element('span', { className: badgeClass }, badge.text)] : []);
  }

  function button(
    action: string,
    text: string,
    onclick: () => void,
    options: { primary?: boolean; spacer?: boolean; disabled?: boolean } = {},
  ): HTMLButtonElement {
    const classes = ['button'];
    if (options.primary) classes.push('primary');
    if (options.spacer) classes.push('spacer');
    return element('button', {
      type: 'button',
      className: classes.join(' '),
      disabled: Boolean(options.disabled),
      onclick,
      dataset: { action },
    }, text);
  }

  function actions(...buttons: HTMLButtonElement[]): HTMLElement {
    return element('div', { className: 'popup-actions' }, ...buttons);
  }

  function settingsButton(disabled = false): HTMLButtonElement {
    return button('settings', '連線設定', () => show({ state: 'settings' }), { spacer: true, disabled });
  }

  function pageCard(title: string, url: string, draft = false): HTMLElement {
    const titleChildren: (Node | string)[] = draft ? [element('span', { className: 'draft-chip' }, '草稿'), title] : [title];
    return element('div', { className: 'popup-page' },
      element('div', { className: 'popup-page-title' }, ...titleChildren),
      element('div', { className: 'popup-page-url' }, url),
    );
  }

  function postCard({ author, opening, imageCount }: PostSummary, draft = false): HTMLElement {
    return element('div', { className: 'popup-page' },
      element('div', { className: 'popup-page-title' }, ...draft ? [element('span', { className: 'draft-chip' }, '草稿')] : [], author),
      ...opening ? [element('p', { className: 'popup-post-text' }, opening)] : [],
      ...imageCount ? [element('div', { className: 'popup-page-url' }, `${imageCount} 張圖片`)] : [],
    );
  }

  function targetCard({ title, url, post }: ActivePage): HTMLElement {
    return post ? postCard(post) : pageCard(title, url);
  }

  function documentCard(page: ActivePage, saved: SavedSummary): HTMLElement[] {
    const draft = saved.status === 'draft';
    return [
      page.post ? postCard(page.post, draft) : pageCard(saved.title, saved.sourceUrl || page.url, draft),
      ...saved.contentExtent === 'partial' ? [element('p', {}, '內文不完整。')] : [],
    ];
  }

  function statusOption(current: PageDocumentStatus, disabled: boolean, onSelect: (status: PageDocumentStatus) => void): HTMLElement {
    const choices: Array<{ value: PageDocumentStatus; label: string }> = [
      { value: 'published', label: '正式' },
      { value: 'draft', label: '草稿' },
    ];
    return element('div', { className: 'popup-option' },
      element('span', {}, '存成'),
      element('div', { className: 'segmented', attrs: { role: 'radiogroup', 'aria-label': '存成' } },
        ...choices.map(({ value, label }) => element('button', {
          type: 'button',
          className: current === value ? 'active' : '',
          disabled,
          dataset: { status: value },
          attrs: { role: 'radio', 'aria-checked': String(current === value) },
          onclick: () => { if (!disabled && current !== value) onSelect(value); },
        }, label)),
      ),
    );
  }

  function pasteForm(view: FormView): HTMLElement[] {
    const input = element('textarea', {
      id: 'connection',
      placeholder: '在 XR Collector 設定頁按「複製連線資料」',
      spellcheck: false,
      ...(view.draft !== undefined ? { value: view.draft } : {}),
    });
    const connect = button('connect', '連線', () => void submitConnection(view.state, input.value), { primary: true });
    const label = view.state === 'invalid'
      ? element('p', {}, '請貼上新的連線資料。')
      : element('label', { htmlFor: 'connection', className: 'popup-label' }, '貼上連線資料');
    if (view.state === 'invalid') input.setAttribute('aria-label', '貼上連線資料');
    return [
      label,
      input,
      ...view.problem ? [element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.problem)] : [],
      actions(connect, ...view.state === 'settings' ? [button('cancel', '取消', () => void start())] : []),
    ];
  }

  function render(view: View): HTMLElement[] {
    switch (view.state) {
      case 'checking':
        return [header()];
      case 'unset':
      case 'settings':
        return [header(), ...pasteForm(view)];
      case 'invalid':
        return [header({ text: '連線資料已失效', tone: 'error' }), ...pasteForm(view)];
      case 'storage_error':
        return [
          header({ text: '讀取失敗', tone: 'error' }),
          element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.message),
          actions(button('retry', '重試', () => void start(), { primary: true }), settingsButton()),
        ];
      case 'not_running':
        return [
          header({ text: '未連線', tone: 'error' }),
          element('p', {}, '找不到 XR Collector，請先開啟 App。'),
          actions(button('retry', '重試', () => void start(), { primary: true }), settingsButton()),
        ];
      case 'vault_unavailable':
        return [
          header({ text: '知識庫無法使用', tone: 'error' }),
          element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.message),
          actions(button('retry', '重試', () => void start(), { primary: true }), settingsButton()),
        ];
      case 'unsupported':
        return [
          header({ text: '已連線', tone: 'ready' }),
          element('p', {}, '無法加入這個頁面。'),
          actions(settingsButton()),
        ];
      case 'no_post':
        return [
          header({ text: '已連線', tone: 'ready' }),
          element('p', {}, '這一頁找不到貼文。'),
          actions(settingsButton()),
        ];
      case 'ready':
        return [
          header({ text: '已連線', tone: 'ready' }),
          targetCard(view.page),
          statusOption(view.status, false, (next) => { void selectStatus(view, next); }),
          actions(button('add', '加到 XR Collector', () => void submitCurrent(view.connection, view.page, view.status), { primary: true }), settingsButton()),
        ];
      case 'submitting':
        return [
          header({ text: '加入中', tone: 'info' }),
          targetCard(view.page),
          statusOption(view.status, true, () => undefined),
          actions(button('add', '加入中…', () => undefined, { primary: true, disabled: true }), settingsButton(true)),
        ];
      case 'saved':
        return [
          header({ text: '已保存', tone: 'ready' }),
          ...documentCard(view.page, view.document),
          ...!view.indexed ? [element('p', {}, view.indexMessage)] : [],
          ...view.openError ? [element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.openError)] : [],
          actions(
            button('open', '在 App 開啟', () => void openInApp(view), { primary: true, disabled: Boolean(view.opening) }),
            settingsButton(Boolean(view.opening)),
          ),
        ];
      case 'existing':
        return [
          header({ text: '已存在', tone: 'info' }),
          ...documentCard(view.page, view.document),
          ...view.openError ? [element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.openError)] : [],
          actions(
            button('open', '在 App 開啟', () => void openInApp(view), { primary: true, disabled: Boolean(view.opening) }),
            settingsButton(Boolean(view.opening)),
          ),
        ];
      case 'queued':
        return [
          header({ text: '已送出', tone: 'info' }),
          targetCard(view.page),
          actions(settingsButton()),
        ];
      case 'failed':
        return [
          header({ text: '加入失敗', tone: 'error' }),
          targetCard(view.page),
          element('p', { className: 'popup-problem', attrs: { role: 'alert' } }, view.message),
          actions(
            button('retry-add', '重試', () => void (view.reloadOnRetry ? start() : submitCurrent(view.connection, view.page, view.status))),
            settingsButton(),
          ),
        ];
    }
  }

  function show(view: View): void {
    root.dataset.state = view.state;
    delete root.dataset.documentId;
    delete root.dataset.documentStatus;
    delete root.dataset.jobId;
    if (view.state === 'saved' || view.state === 'existing') {
      root.dataset.documentId = view.document.id;
      root.dataset.documentStatus = view.document.status;
    } else if (view.state === 'queued') {
      root.dataset.jobId = view.jobId;
    }
    root.replaceChildren(...render(view));
    root.querySelector<HTMLElement>('textarea')?.focus();
  }

  async function savedConnection(): Promise<ExtensionConnection | null> {
    const stored = (await chromeApi.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
    return typeof stored === 'string' ? parseConnection(stored) : null;
  }

  async function savedStatus(): Promise<PageDocumentStatus> {
    try {
      const stored = (await chromeApi.storage.local.get(STATUS_STORAGE_KEY))[STATUS_STORAGE_KEY];
      return stored === 'draft' ? 'draft' : 'published';
    } catch {
      return 'published';
    }
  }

  async function selectStatus(view: Extract<View, { state: 'ready' }>, next: PageDocumentStatus): Promise<void> {
    show({ ...view, status: next });
    try {
      await chromeApi.storage.local.set({ [STATUS_STORAGE_KEY]: next });
    } catch {}
  }

  async function inspectActiveTab(): Promise<ActivePage | 'no_post' | null> {
    let tab: PopupTab | undefined;
    try {
      [tab] = await chromeApi.tabs.query({ active: true, currentWindow: true });
    } catch {
      return null;
    }
    if (!tab || typeof tab.id !== 'number' || !isSupportedPageUrl(tab.url)) return null;
    try {
      const results = await chromeApi.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const type = (document.contentType || '').toLowerCase();
          const isPdf = type === 'application/pdf' || Boolean(document.querySelector('embed[type="application/pdf"]'));
          return {
            supported: !isPdf && (type === '' || type === 'text/html' || type === 'application/xhtml+xml'),
            title: document.title || '',
            url: location.href,
          };
        },
      });
      const info = results[0]?.result;
      if (!info?.supported || !isSupportedPageUrl(info.url)) return null;
      const fallbackTitle = samePageUrl(info.url, tab.url) ? tab.title?.trim() : undefined;
      const page = { tabId: tab.id, url: info.url, title: info.title.trim() || fallbackTitle || info.url };
      const found = await postsInTab(chromeApi.scripting, page);
      if (!found) return { ...page, post: null };
      const post = found.posts.find(({ id }) => id === found.openedId);
      return post ? { ...page, post } : 'no_post';
    } catch {
      return null;
    }
  }

  async function readTabHtml(tabId: number): Promise<{ html: string; title: string; url: string } | null> {
    try {
      const results = await chromeApi.scripting.executeScript({
        target: { tabId },
        func: () => ({ html: document.documentElement.outerHTML, title: document.title || '', url: location.href }),
      });
      const result = results[0]?.result;
      if (!result || typeof result.html !== 'string' || typeof result.url !== 'string') return null;
      return result;
    } catch {
      return null;
    }
  }

  async function resolveReadyView(connection: ExtensionConnection): Promise<View> {
    const checked = await checkConnection(connection, send);
    if (checked.state !== 'connected') return checked;
    const [page, status] = await Promise.all([inspectActiveTab(), savedStatus()]);
    if (!page) return { state: 'unsupported', connection };
    if (page === 'no_post') return { state: 'no_post', connection };
    return { state: 'ready', connection, page, status };
  }

  async function start(): Promise<void> {
    show({ state: 'checking' });
    let connection: ExtensionConnection | null;
    try {
      connection = await savedConnection();
    } catch {
      show({ state: 'storage_error', message: '無法讀取連線設定。' });
      return;
    }
    show(connection ? await resolveReadyView(connection) : { state: 'unset' });
  }

  async function submitConnection(state: FormView['state'], text: string): Promise<void> {
    const connection = parseConnection(text.trim());
    if (!connection) {
      show({ state, problem: '這不是 Extension 的連線資料。' });
      return;
    }
    show({ state: 'checking' });
    try {
      await chromeApi.storage.local.set({ [STORAGE_KEY]: JSON.stringify(connection) });
    } catch {
      show({ state, problem: '無法儲存連線資料。', draft: text });
      return;
    }
    show(await resolveReadyView(connection));
  }

  async function submitCurrent(connection: ExtensionConnection, page: ActivePage, status: PageDocumentStatus): Promise<void> {
    show({ state: 'submitting', connection, page, status });
    const result = await (page.post ? sendPost(connection, page.tabId, page.post.id, status) : sendPage(connection, page, status));
    if (result === 'moved' || result === 'unreadable') {
      const message = result === 'moved' ? '這個分頁已切換到其他頁面。' : '無法讀取這個頁面的內容。';
      show({ state: 'failed', connection, page, status, message, reloadOnRetry: true });
      return;
    }
    switch (result.kind) {
      case 'invalid':
        show({ state: 'invalid' });
        return;
      case 'not_running':
        show({ state: 'not_running' });
        return;
      case 'vault_unavailable':
        show({ state: 'vault_unavailable', message: result.message });
        return;
      case 'failed':
        show({ state: 'failed', connection, page, status, message: result.message });
        return;
      case 'ok':
        if (result.data.outcome === 'queued') {
          show({ state: 'queued', connection, page, jobId: result.data.job.id });
          return;
        }
        if (result.data.outcome === 'existing') {
          show({ state: 'existing', connection, page, document: result.data.document });
          return;
        }
        show({
          state: 'saved',
          connection,
          page,
          document: result.data.document,
          ...(result.data.indexed
            ? { indexed: true }
            : { indexed: false, indexMessage: result.data.indexMessage }),
        });
    }
  }

  async function sendPage(connection: ExtensionConnection, page: ActivePage, status: PageDocumentStatus): Promise<Submission> {
    const content = await readTabHtml(page.tabId);
    if (!content) return 'unreadable';
    if (!samePageUrl(content.url, page.url)) return 'moved';
    return submitPage(connection, { url: page.url, html: content.html, title: content.title.trim() || page.title, status }, send);
  }

  async function sendPost(connection: ExtensionConnection, tabId: number, postId: string, status: PageDocumentStatus): Promise<Submission> {
    const reading = await readPostInTab(chromeApi.scripting, tabId, postId);
    return reading.outcome === 'read' ? submitPost(connection, { ...reading.post, status }, send) : reading.outcome;
  }

  async function openInApp(view: Extract<View, { state: 'saved' | 'existing' }>): Promise<void> {
    const clean = { ...view };
    delete clean.openError;
    show({ ...clean, opening: true });
    const result = await openDocument(view.connection, view.document.id, send);
    switch (result.kind) {
      case 'invalid':
        show({ state: 'invalid' });
        return;
      case 'not_running':
        show({ state: 'not_running' });
        return;
      case 'vault_unavailable':
        show({ state: 'vault_unavailable', message: result.message });
        return;
      case 'failed':
        show({ ...clean, opening: false, openError: result.message });
        return;
      case 'ok':
        if (result.data.mode === 'url') {
          try {
            await chromeApi.tabs.create({ url: result.data.url });
          } catch {
            show({ ...clean, opening: false, openError: '無法開啟分頁。' });
            return;
          }
        }
        show({ ...clean, opening: false });
    }
  }

  return start();
}

if ('document' in globalThis) {
  const popupRoot = document.getElementById('popup');
  if (popupRoot) void mountPopup({ root: popupRoot });
}
