// Broken, concurrent subscriptions render wrong status sequences or Jobs page sections, failed
// single-item jobs cannot be retried or dismissed from the Jobs page, or the Activity summary
// fails to collapse routine checks into expandable groups and switch to raw events.
import path from 'node:path';
import { channel, idle, subscribe } from '../scripts/lib/index.mjs';
import { editJson, writeText } from './lib/files.mjs';
import { distinct, jobSectionChecks, subscriptionSequenceChecks, subscriptionStatuses } from './lib/status-sequence.mjs';
import { watch, watched } from './lib/watch.mjs';

export const name = 'jobs-and-activity';
export const title = '多頻道併發工作頁、失敗單篇重試／移除與記錄摘要展開';
export const covers = [
  'sub-status',
  'jobs-sections',
  'jobs-empty',
  'jobs-badge',
  'jobs-retry',
  'jobs-dismiss',
  'activity-summary',
  'activity-detail',
  'activity-raw',
];

const jobSections = () => Object.fromEntries([...document.querySelectorAll('section[data-testid^="jobs-"] li[data-testid^="job-"]')]
  .map((row) => [row.dataset.testid.slice('job-'.length), JSON.stringify({
    section: row.closest('section').dataset.testid.slice('jobs-'.length),
    title: (row.querySelector('.job-name')?.textContent ?? '').trim(),
  })]));

const badgeText = (page) => page.evaluate(() => document.querySelector('[data-testid="jobs-badge"]')?.textContent?.trim() ?? '');

export async function run({ instance, page, openPage, record, waitFor }) {
  const by = (id) => page.getByTestId(id);
  await instance.updateCatalog((catalog) => {
    catalog.youtube.holdCaptures = true;
    catalog.youtube.channels.push(channel('E', 1, '工作失敗驗證'));
  });
  const catalog = await instance.catalog();
  const [a, b, d, e] = ['verify-a', 'verify-b', 'verify-d', 'verify-e']
    .map((handle) => catalog.youtube.channels.find((source) => source.handle === handle));
  const rowOf = (source) => `source-row-${source.id}`;
  const statusOf = async (source) => (await watched(page, 'status'))[rowOf(source)]?.at(-1)?.value ?? null;
  const apiStatus = async (source) => (await instance.api('/api/subscriptions')).subscriptions.find((entry) => entry.id === source.id)?.checkStatus ?? null;
  const docs = async () => (await instance.api('/api/documents?limit=100')).documents;
  let jobsPage;

  const subscribeThroughDialog = async (source) => {
    await waitFor(async () => (await by('notice').count()) === 0, 'no toast over the page', { timeout: 15_000 });
    await by('add-subscription').click();
    await by('add-item-youtube-channel').click();
    await by('add-dialog').waitFor();
    await by('add-url').fill(`https://www.youtube.com/@${source.handle}`);
    const confirm = by('add-confirm');
    await waitFor(async () => await confirm.getAttribute('data-action') === 'subscribe' && await confirm.isEnabled(), 'subscribe enabled', { timeout: 15_000 });
    await confirm.click();
    await by('add-dialog').waitFor({ state: 'detached', timeout: 10_000 });
  };

  const addUrl = async (url) => {
    await page.goto(`${instance.url}/documents`);
    await by('add-document').click();
    await by('add-item-url').click();
    await by('add-url').fill(url);
    await waitFor(async () => await by('add-confirm').isEnabled(), 'recognition ready');
    await by('add-confirm').click();
    await by('add-dialog').waitFor({ state: 'detached' });
    await idle(instance);
  };

  await by('nav-sources').click();
  await by('page-sources').waitFor();
  await watch(page, 'status', subscriptionStatuses);
  await subscribe(instance, `https://www.youtube.com/@${a.handle}`);
  await by(rowOf(a)).waitFor({ timeout: 15_000 });

  await record.scenario('SUBAB-2', 'A 下載中時經畫面訂閱頻道 B，工作頁呈現正確分區', async ({ expect, shot }) => {
    const held = async (source) => Object.keys(await instance.held()).some((key) => source.videos.some((video) => key === `capture:${video.id}`));
    await waitFor(async () => (await apiStatus(a))?.state === 'downloading' && await held(a), 'A downloading with a capture held', { timeout: 60_000 });
    const downloading = await statusOf(a);
    await subscribeThroughDialog(b);
    await by(rowOf(b)).waitFor({ timeout: 15_000 });
    await shot('b-subscribed');

    jobsPage = await openPage('/jobs');
    await jobsPage.getByTestId('page-jobs').waitFor();
    await watch(jobsPage, 'jobs', jobSections);
    const now = async () => Object.values(await watched(jobsPage, 'jobs')).map((samples) => JSON.parse(samples.at(-1).value));
    const rows = await waitFor(async () => {
      const current = await now();
      const find = (source) => current.find((row) => row.title === source.title);
      return find(a) && find(b) ? { a: find(a), b: find(b), all: current } : null;
    }, 'A and B on the Jobs page', { timeout: 30_000 });
    expect(rows.a.section === 'running', `A 下載中（${downloading}）時在工作頁的進行中`, { id: 'jobs.a.running', expected: 'running', actual: rows.a.section });
    expect(['running', 'queued'].includes(rows.b.section), 'B 在進行中或排隊中', { id: 'jobs.b.section', expected: 'running 或 queued', actual: rows.b.section });
    const failed = await jobsPage.getByTestId('jobs-failed').count();
    expect(failed === 0, '工作頁沒有失敗區', { id: 'jobs.failed.none', expected: 0, actual: failed });
    await shot('jobs', jobsPage);
  });

  await record.scenario('SUBAB-3', '兩頻道完成後狀態序列、文件數、工作頁與徽章皆正確收尾', async ({ expect, shot, note }) => {
    await instance.updateCatalog((current) => { current.youtube.holdCaptures = false; });
    await waitFor(async () => (await apiStatus(a))?.state === 'scheduled' && (await apiStatus(b))?.state === 'scheduled', 'A and B scheduled', { timeout: 120_000 });
    await waitFor(async () => [await statusOf(a), await statusOf(b)].every((value) => value === 'scheduled'),
      'rows show the completed checks', { timeout: 30_000 }).catch(() => undefined);
    const statuses = await watched(page, 'status');
    for (const [source, label] of [[a, 'A'], [b, 'B']]) {
      const sequence = distinct(statuses[rowOf(source)] ?? []);
      note(`${label}.sequence`, sequence);
      for (const check of subscriptionSequenceChecks(label, sequence, { total: source.videos.length })) expect(check.ok, check.text, check);
    }
    for (const [source, label] of [[a, 'A'], [b, 'B']]) {
      const count = (await by(rowOf(source)).locator('[role="cell"].numeric').innerText()).trim();
      expect(count === String(source.videos.length), `${label} 的列顯示 ${source.videos.length} 份文件`, { id: `${label}.row.documents`, expected: String(source.videos.length), actual: count });
    }
    await shot('done');

    await jobsPage.getByTestId('jobs-empty').waitFor({ timeout: 30_000 });
    const empty = await jobsPage.getByTestId('jobs-empty').count();
    expect(empty === 1, '工作頁顯示沒有進行中的工作', { id: 'jobs.empty', expected: 1, actual: empty });
    const jobs = await watched(jobsPage, 'jobs');
    const sections = Object.fromEntries(Object.entries(jobs).map(([jobId, samples]) => {
      const rows = samples.map((sample) => JSON.parse(sample.value));
      return [jobId, { title: rows[0].title, sections: distinct(rows.map((row) => ({ value: row.section }))) }];
    }));
    note('jobSections', sections);
    for (const [source, label] of [[a, 'A'], [b, 'B']]) {
      const job = Object.values(sections).filter((entry) => entry.title === source.title).flatMap((entry) => entry.sections);
      for (const check of jobSectionChecks(label, job)) expect(check.ok, check.text, check);
    }
    await shot('jobs-empty', jobsPage);
    await jobsPage.close();

    await waitFor(async () => (await badgeText(page)) === '', 'the main window badge counts no jobs', { timeout: 15_000 }).catch(() => undefined);
    const badge = await badgeText(page);
    expect(badge === '', '工作全部結束後側欄沒有工作徽章', { id: 'jobs.badge.none', expected: '', actual: badge });
  });

  await record.scenario('CONTENT-2', '失敗單篇在工作頁重試收回文件，另一筆失敗單篇可移除', async ({ expect, shot }) => {
    await instance.updateCatalog((current) => { current.youtube.failVideo = d.videos[2].id; });
    await addUrl(`https://www.youtube.com/watch?v=${d.videos[2].id}`);
    await page.goto(`${instance.url}/jobs`);
    await by('jobs-failed').waitFor();
    const badgeCount = await by('jobs-badge').count();
    expect(badgeCount === 0, '只有失敗時不顯示工作徽章', { id: 'jobs.failed-no-badge', expected: 0, actual: badgeCount });
    await shot('failed');

    await instance.updateCatalog((current) => { current.youtube.failVideo = null; });
    await by('jobs-failed').getByTestId('job-retry').first().click();
    await idle(instance);
    const recovered = (await docs()).some((doc) => doc.id === `youtube:${d.videos[2].id}`);
    expect(recovered, '重試後收回文件', { id: 'jobs.retry.recovered', expected: true, actual: recovered });

    await instance.updateCatalog((current) => { current.youtube.failVideo = e.videos[0].id; });
    await addUrl(`https://www.youtube.com/watch?v=${e.videos[0].id}`);
    await page.goto(`${instance.url}/jobs`);
    await by('jobs-failed').waitFor();
    const failed = (await instance.api('/api/jobs/overview')).overview.failed.find((entry) => entry.url?.includes(e.videos[0].id));
    expect(Boolean(failed), 'API 列出新的失敗單篇', { id: 'jobs.failed.listed', expected: true, actual: Boolean(failed) });
    await by(`job-${failed.jobId}`).getByTestId('job-dismiss').click();
    const listed = async () => (await instance.api('/api/jobs/overview')).overview.failed.some((entry) => entry.jobId === failed.jobId);
    await waitFor(async () => !(await listed()), 'dismiss persisted').catch(() => undefined);
    await by(`job-${failed.jobId}`).waitFor({ state: 'detached', timeout: 15_000 }).catch(() => undefined);
    const dismissed = { api: await listed(), row: await by(`job-${failed.jobId}`).count() };
    expect(!dismissed.api && dismissed.row === 0, '移除後 API 與工作頁都不再有這個失敗列',
      { id: 'jobs.dismiss', expected: { api: false, row: 0 }, actual: dismissed });
    await instance.updateCatalog((current) => { current.youtube.failVideo = null; });
  });

  await record.scenario('ACTIVITY-SMOKE', '記錄頁摘要折疊定時檢查成組、展開群組細節並可切到完整事件', async ({ expect, shot }) => {
    const subscriptionsFile = path.join(instance.runDir, 'vault', 'settings', 'youtube-channels.json');
    const channelJobs = async () => (await instance.api('/api/jobs?state=all&limit=100')).jobs
      .filter((job) => job.kind === 'youtube.channel' && job.source.id === a.id);
    const scheduledCheck = async () => {
      const before = new Set((await channelJobs()).map((job) => job.id));
      await editJson(subscriptionsFile, (file) => {
        file.channels.find((candidate) => candidate.id === a.id).nextCheckAt = new Date().toISOString();
      });
      await writeText(path.join(instance.runDir, 'schedule-trigger'), `${Date.now()}-${Math.random()}\n`);
      return waitFor(async () => {
        const job = (await channelJobs()).find((candidate) => !before.has(candidate.id) && candidate.scope?.trigger === 'scheduled');
        return job && (job.state === 'completed' || job.state === 'failed') ? job : null;
      }, 'scheduled check settled', { timeout: 30_000 });
    };

    for (let index = 0; index < 2; index += 1) await scheduledCheck();

    await by('nav-activity').click();
    await by('activity-summary').waitFor();
    const emptyGroupRow = page.locator('[data-testid="summary-check"][data-result="empty"][data-count="2"]').first();
    await emptyGroupRow.waitFor({ timeout: 15_000 });
    const groupId = await emptyGroupRow.getAttribute('data-group');
    expect(Boolean(groupId), '記錄頁摘要將兩次無新內容的定時檢查折疊成群組', { id: 'activity.summary-group', expected: true, actual: Boolean(groupId) });
    await shot('activity-summary');

    await emptyGroupRow.getByRole('button').click();
    await by('activity-group-context').waitFor();
    await waitFor(async () => await by('activity-group-check').count() === 2, 'group checks rendered').catch(() => undefined);
    const members = await by('activity-group-check').count();
    const contextGroup = await by('activity-group-context').getAttribute('data-group');
    expect(contextGroup === groupId && members === 2, '展開群組細節顯示這組的兩次檢查',
      { id: 'activity.group-detail', expected: { group: groupId, members: 2 }, actual: { group: contextGroup, members } });
    await shot('activity-group');

    await page.getByRole('button', { name: '返回' }).click();
    await by('activity-summary').waitFor();
    await by('activity-raw').click();
    await waitFor(async () => await by('log-row').count() > 0, 'raw events loaded').catch(() => undefined);
    const rawCount = await by('log-row').count();
    expect(rawCount > 0, '可切換到完整事件檢視紀錄', { id: 'activity.raw', expected: '> 0', actual: rawCount });
    await shot('activity-raw');
  });
}
