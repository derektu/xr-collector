import type { ExtensionConnection } from '../../shared/api/device-types.js';
import { checkConnection, parseConnection, type CheckResult } from './connection.js';

type FormView = { state: 'unset' | 'invalid' | 'settings'; problem?: string };
type View =
  | { state: 'checking' }
  | FormView
  | { state: 'not_running' | 'connected' };

const STORAGE_KEY = 'connection';
const root = document.getElementById('popup')!;
document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'duskblue' : 'silverblue';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
  ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const { dataset, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children);
  return node;
}

function header(badge?: { text: string; ready: boolean }): HTMLElement {
  return element('div', { className: 'popup-head' }, element('span', { className: 'brand-mark' }, 'XR'), 'XR Collector',
    ...badge ? [element('span', { className: badge.ready ? 'popup-state ready' : 'popup-state' }, badge.text)] : []);
}

function button(action: string, text: string, onclick: () => void, primary = false): HTMLButtonElement {
  return element('button', { type: 'button', className: primary ? 'button primary' : 'button', onclick, dataset: { action } }, text);
}

function actions(...buttons: HTMLButtonElement[]): HTMLElement { return element('div', { className: 'popup-actions' }, ...buttons); }

function settingsButton(): HTMLButtonElement { return button('settings', '連線設定', () => show({ state: 'settings' })); }

function pasteForm(view: FormView): HTMLElement[] {
  const input = element('textarea', { id: 'connection', placeholder: '在 XR Collector 設定頁按「複製連線資料」', spellcheck: false });
  const connect = button('connect', '連線', () => void submit(view.state, input.value), true);
  const label = view.state === 'invalid'
    ? element('p', {}, '請貼上新的連線資料。')
    : element('label', { htmlFor: 'connection', className: 'popup-label' }, '貼上連線資料');
  if (view.state === 'invalid') input.setAttribute('aria-label', '貼上連線資料');
  return [label, input, ...view.problem ? [element('p', { className: 'popup-problem', role: 'alert' }, view.problem)] : [],
    actions(connect, ...view.state === 'settings' ? [button('cancel', '取消', () => void start())] : [])];
}

function render(view: View): HTMLElement[] {
  switch (view.state) {
    case 'checking': return [header()];
    case 'unset': case 'settings': return [header(), ...pasteForm(view)];
    case 'invalid': return [header({ text: '連線資料已失效', ready: false }), ...pasteForm(view)];
    case 'not_running': return [header({ text: '未連線', ready: false }), element('p', {}, '找不到 XR Collector，請先開啟 App。'),
      actions(button('retry', '重試', () => void start(), true), settingsButton())];
    case 'connected': return [header({ text: '已連線', ready: true }), actions(settingsButton())];
  }
}

function show(view: View): void {
  root.dataset.state = view.state;
  root.replaceChildren(...render(view));
  root.querySelector<HTMLElement>('textarea')?.focus();
}

async function saved(): Promise<ExtensionConnection | null> {
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  return typeof stored === 'string' ? parseConnection(stored) : null;
}

function viewOf(result: CheckResult): View { return { state: result }; }

async function start(): Promise<void> {
  show({ state: 'checking' });
  const connection = await saved();
  show(connection ? viewOf(await checkConnection(connection)) : { state: 'unset' });
}

async function submit(state: FormView['state'], text: string): Promise<void> {
  const connection = parseConnection(text.trim());
  if (!connection) { show({ state, problem: '這不是 Extension 的連線資料。' }); return; }
  show({ state: 'checking' });
  await chrome.storage.local.set({ [STORAGE_KEY]: JSON.stringify(connection) });
  show(viewOf(await checkConnection(connection)));
}

void start();
