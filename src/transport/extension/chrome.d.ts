declare namespace chrome.storage.local {
  function get(key: string): Promise<Record<string, unknown>>;
  function set(items: Record<string, unknown>): Promise<void>;
}

declare namespace chrome.tabs {
  interface Tab {
    id?: number;
    url?: string;
    title?: string;
  }
  function query(queryInfo: { active?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
  function create(createProperties: { url: string }): Promise<Tab>;
}

declare namespace chrome {
  const scripting: import('./scripting.js').Scripting;
}
