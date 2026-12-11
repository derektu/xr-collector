declare namespace chrome.storage.local {
  function get(key: string): Promise<Record<string, unknown>>;
  function set(items: Record<string, unknown>): Promise<void>;
}
