// Broken, the web API client crashes on non-JSON 502 error pages, sends Content-Type on bodyless requests
// that Fastify rejects, drops or mis-encodes query and path parameters, or unwraps API responses incorrectly.
import { describe, expect, it, vi } from 'vitest';
import { api } from '../../../../src/transport/web/api/api-client.js';
import { ApiError } from '../../../../src/transport/web/api/api-error.js';

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(responder: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    return responder(url, init);
  });
  vi.stubGlobal('fetch', fn);
  return { calls, fn };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('web API client error handling', () => {
  it.each([
    ['502 HTML gateway error', () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }), 'HTTP 502', 'unknown_error'],
    ['503 empty body', () => new Response('', { status: 503 }), 'HTTP 503', 'unknown_error'],
    ['500 malformed JSON', () => new Response('{not-json', { status: 500, headers: { 'content-type': 'application/json' } }), 'HTTP 500', 'unknown_error'],
    ['500 JSON null', () => jsonResponse(null, 500), 'HTTP 500', 'unknown_error'],
    ['500 JSON without error object', () => jsonResponse({ error: 'plain string' }, 500), 'HTTP 500', 'unknown_error'],
    ['404 structured JSON error', () => jsonResponse({ error: { message: '找不到這份文件。', code: 'not_found' } }, 404), '找不到這份文件。', 'not_found'],
    ['400 structured error without code', () => jsonResponse({ error: { message: '參數錯誤' } }, 400), '參數錯誤', 'unknown_error'],
    ['409 structured error without message', () => jsonResponse({ error: { code: 'vault_busy' } }, 409), 'HTTP 409', 'vault_busy'],
  ] as const)('maps %s to ApiError', async (_label, makeResponse, expectedMessage, expectedCode) => {
    stubFetch(() => makeResponse());
    let caught: unknown;
    try {
      await api.getSchedule();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).message).toBe(expectedMessage);
    expect((caught as ApiError).code).toBe(expectedCode);
  });
});

describe('web API client Content-Type and request body headers', () => {
  it.each([
    ['GET getSchedule', () => api.getSchedule(), { schedule: { enabled: true } }, 'GET', '/api/schedule'],
    ['POST checkAllSubscriptions', () => api.checkAllSubscriptions(), { submissions: [] }, 'POST', '/api/subscription-checks'],
    ['POST retryJob', () => api.retryJob('job-1'), { job: { id: 'job-1' }, deduplicated: false }, 'POST', '/api/jobs/job-1/retry'],
    ['POST dismissJob', () => api.dismissJob('job-1'), { job: { id: 'job-1' } }, 'POST', '/api/jobs/job-1/dismiss'],
    ['DELETE emptyTrash', () => api.emptyTrash(), { purged: 2 }, 'DELETE', '/api/trash'],
    ['POST rebuildSearch', () => api.rebuildSearch(), { status: { state: 'indexing' } }, 'POST', '/api/search/rebuild'],
    ['POST applySubscriptionSettings', () => api.applySubscriptionSettings('youtube', 'ch-1'), { updated: 1, paused: 0 }, 'POST', '/api/subscriptions/youtube/ch-1/apply-settings'],
    ['POST resetAgentKey', () => api.resetAgentKey(), { connection: { url: 'http://127.0.0.1:7222', token: 'k' }, agent: {} }, 'POST', '/api/device/agent/key/reset'],
    ['POST resetExtensionKey', () => api.resetExtensionKey(), { connection: {}, extension: { installed: true } }, 'POST', '/api/device/extension/key/reset'],
    ['POST cancelUpdate', () => api.cancelUpdate(), { update: { state: 'idle' } }, 'POST', '/api/device/updates/cancel'],
  ] as const)('omits Content-Type header and body on bodyless %s', async (_label, invoke, payload, method, expectedPath) => {
    const { calls } = stubFetch(() => jsonResponse(payload));
    await invoke();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(expectedPath);
    expect(calls[0]?.init?.method).toBe(method);
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(new Headers(calls[0]?.init?.headers).has('content-type')).toBe(false);
  });

  it('sends Content-Type: application/json and serialized JSON body when a request carries a body', async () => {
    const { calls } = stubFetch((url) => {
      if (url === '/api/schedule') return jsonResponse({ schedule: { enabled: false } });
      if (url === '/api/subscription-checks') return jsonResponse({ submissions: [] });
      return jsonResponse({ document: { id: 'doc:1' } });
    });

    await api.setAutoCollection(false);
    await api.checkSubscriptions([{ type: 'youtube', id: 'ch-1' }]);
    await api.updateDocument('doc:1', { title: '新標題', bodyMarkdown: '# 正文', revision: 'r1' });

    expect(calls).toHaveLength(3);
    for (const entry of calls) {
      expect(new Headers(entry.init?.headers).get('content-type')).toBe('application/json');
    }
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ enabled: false });
    expect(calls[1]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ subscriptions: [{ type: 'youtube', id: 'ch-1' }] });
    expect(calls[2]?.url).toBe('/api/documents/doc%3A1');
    expect(calls[2]?.init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ title: '新標題', bodyMarkdown: '# 正文', revision: 'r1' });
  });
});

describe('web API client query and path parameter serialization', () => {
  it('omits undefined and empty optional query parameters while preserving zero and encoding special characters', async () => {
    const { calls } = stubFetch(() => jsonResponse({ items: [], hasMore: false, nextCursor: null }));

    await api.listJobs();
    await api.listJobs({ state: 'active', limit: 25, cursor: 'cur/a+b=c' });
    await api.listJobs({ cursor: '' });
    await api.listDocuments({ offset: 0, limit: 50, sourceType: '', status: 'draft' });
    await api.searchDocuments({
      query: 'C++ & Rust',
      sourceType: 'youtube',
      publisherId: '',
      publishedFrom: '2026-01-01',
      publishedTo: '',
      offset: 10,
      limit: 20,
    });

    expect(calls.map((entry) => entry.url)).toEqual([
      '/api/jobs',
      '/api/jobs?state=active&limit=25&cursor=cur%2Fa%2Bb%3Dc',
      '/api/jobs',
      '/api/documents?status=draft&offset=0&limit=50',
      '/api/search?sourceType=youtube&q=C%2B%2B+%26+Rust&publishedFrom=2026-01-01&offset=10&limit=20',
    ]);
  });

  it('joins array query parameters for activity endpoints and enforces the expected view shape', async () => {
    const { calls } = stubFetch((url) => {
      if (url.includes('view=summary')) {
        return jsonResponse({ view: 'summary', items: [], hasMore: false, nextCursor: null });
      }
      if (url.startsWith('/api/activity/groups/')) {
        return jsonResponse({ groupId: 'grp/a:b', items: [], hasMore: false, nextCursor: null });
      }
      return jsonResponse({ view: 'raw', items: [], hasMore: false, nextCursor: null });
    });

    const rawPage = await api.activity({
      severity: ['error', 'warning'],
      eventType: ['job.failed', 'check.done'],
      subscriptionId: '',
      sourceType: 'rss',
      jobId: 'job:1',
      limit: 30,
    });
    const summaryPage = await api.activitySummary({
      severity: ['info'],
      since: '2026-01-01T00:00:00Z',
    });
    await api.activityGroup('grp/a:b', { severity: ['error', 'warning'], limit: 15 });

    expect(rawPage.view).toBe('raw');
    expect(summaryPage.view).toBe('summary');
    expect(calls.map((entry) => entry.url)).toEqual([
      '/api/activity?severity=error%2Cwarning&eventType=job.failed%2Ccheck.done&sourceType=rss&limit=30&jobId=job%3A1',
      '/api/activity?severity=info&since=2026-01-01T00%3A00%3A00Z&view=summary',
      '/api/activity/groups/grp%2Fa%3Ab?limit=15&severity=error%2Cwarning',
    ]);

    stubFetch(() => jsonResponse({ view: 'summary', items: [], hasMore: false, nextCursor: null }));
    await expect(api.activity({})).rejects.toThrow('summary');
  });

  it('URL-encodes path parameters (:id, :type, :groupId) across routes', async () => {
    const { calls } = stubFetch((url) => {
      if (url.startsWith('/api/documents/')) return jsonResponse({ document: { id: 'web:a/b?c=1' } });
      if (url.startsWith('/api/subscriptions/')) return jsonResponse({ documentsKept: 1, documentsDeleted: 0, documentsFailed: 0 });
      return jsonResponse({});
    });

    await api.readDocument('web:a/b?c=1');
    await api.subscriptionDetail('my/type', 'id:with spaces&chars');
    await api.removeSubscription('youtube', 'ch:1');
    await api.removeSubscription('youtube', 'ch:1', 'delete');

    expect(calls.map((entry) => entry.url)).toEqual([
      '/api/documents/web%3Aa%2Fb%3Fc%3D1',
      '/api/subscriptions/my%2Ftype/id%3Awith%20spaces%26chars',
      '/api/subscriptions/youtube/ch%3A1?documents=keep',
      '/api/subscriptions/youtube/ch%3A1?documents=delete',
    ]);
  });
});

describe('web API client response unwrapping, AbortSignal, and binary/action endpoints', () => {
  it('unwraps nested payload fields and forwards AbortSignal when provided', async () => {
    const controller = new AbortController();
    const { calls } = stubFetch((url) => {
      if (url === '/api/device/build-info') return jsonResponse({ buildInfo: { version: '0.1.0', kind: 'development' } });
      if (url === '/api/documents/web%3A1') return jsonResponse({ document: { id: 'web:1', title: '文件' } });
      if (url === '/api/trash') return jsonResponse({ purged: 4 });
      if (url === '/api/trash-retention') return jsonResponse({ retentionDays: 30 });
      if (url === '/api/search/status') return jsonResponse({ status: { state: 'ready' } });
      if (url === '/api/source-types') return jsonResponse({ sourceTypes: [{ id: 'youtube' }] });
      return jsonResponse({});
    });

    expect(await api.buildInfo(controller.signal)).toEqual({ version: '0.1.0', kind: 'development' });
    expect(await api.readDocument('web:1', controller.signal)).toEqual({ id: 'web:1', title: '文件' });
    expect(await api.emptyTrash()).toBe(4);
    expect(await api.trashRetention()).toBe(30);
    expect(await api.getSearchStatus()).toEqual({ state: 'ready' });
    expect(await api.sourceTypes()).toEqual([{ id: 'youtube' }]);

    expect(calls[0]?.init?.signal).toBe(controller.signal);
    expect(calls[1]?.init?.signal).toBe(controller.signal);
    expect(calls[2]?.init?.signal).toBeUndefined();
  });

  it('downloads the agent skill as a Blob and maps non-JSON errors to ApiError', async () => {
    const { calls } = stubFetch(() => new Response('# Skill markdown', {
      status: 200,
      headers: { 'content-type': 'text/markdown' },
    }));
    const blob = await api.downloadAgentSkill();
    expect(calls[0]?.url).toBe('/api/device/agent/skill');
    expect(await blob.text()).toBe('# Skill markdown');

    stubFetch(() => new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
    await expect(api.downloadAgentSkill()).rejects.toMatchObject({
      name: 'ApiError',
      message: 'HTTP 502',
      code: 'unknown_error',
    });
  });

  it('uploads files as application/octet-stream with encoded query parameters, forwards signal, and maps errors', async () => {
    const file = new File(['hello pdf'], '報告 2026 & draft.pdf', { type: 'application/pdf' });
    const controller = new AbortController();
    const { calls } = stubFetch(() => jsonResponse({
      outcome: 'created',
      document: { id: 'file:1' },
      indexed: true,
    }));

    const result = await api.uploadFile(file, 'draft', controller.signal);
    expect(result).toEqual({ outcome: 'created', document: { id: 'file:1' }, indexed: true });
    expect(calls[0]?.url).toBe('/api/files?fileName=%E5%A0%B1%E5%91%8A+2026+%26+draft.pdf&status=draft');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(new Headers(calls[0]?.init?.headers).get('content-type')).toBe('application/octet-stream');
    expect(calls[0]?.init?.body).toBe(file);
    expect(calls[0]?.init?.signal).toBe(controller.signal);

    stubFetch(() => jsonResponse({ error: { message: '檔案太大', code: 'file_too_large' } }, 413));
    await expect(api.uploadFile(file, 'published')).rejects.toMatchObject({
      name: 'ApiError',
      message: '檔案太大',
      code: 'file_too_large',
    });

    stubFetch(() => new Response('Bad Gateway', { status: 502 }));
    await expect(api.uploadFile(file, 'published')).rejects.toMatchObject({
      name: 'ApiError',
      message: 'HTTP 502',
      code: 'unknown_error',
    });
  });

  it('executes recognition actions with JSON body and surfaces ApiError on failure', async () => {
    const { calls } = stubFetch(() => jsonResponse({ job: { id: 'j-1' }, deduplicated: false }, 202));
    const response = await api.performAction({
      id: 'collect',
      label: '收集這支影片',
      primary: true,
      request: {
        method: 'POST',
        path: '/api/items',
        body: { url: 'https://www.youtube.com/watch?v=abc', status: 'draft' },
      },
    });
    expect(response).toEqual({ job: { id: 'j-1' }, deduplicated: false });
    expect(calls[0]?.url).toBe('/api/items');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(new Headers(calls[0]?.init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      url: 'https://www.youtube.com/watch?v=abc',
      status: 'draft',
    });

    stubFetch(() => new Response('Gateway Timeout', { status: 504 }));
    await expect(api.performAction({
      id: 'resume',
      label: '恢復訂閱',
      primary: true,
      request: { method: 'PATCH', path: '/api/subscriptions/youtube/ch-1', body: { enabled: true } },
    })).rejects.toMatchObject({
      name: 'ApiError',
      message: 'HTTP 504',
      code: 'unknown_error',
    });
  });
});
