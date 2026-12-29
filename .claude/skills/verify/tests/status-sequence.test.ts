// Guards the developer, not the user: a wrong judgment here passes or fails a recorded subscription flow for
// the wrong reason.
import { describe, expect, it } from 'vitest';
import { distinct, jobSectionChecks, subscriptionSequenceChecks } from '../flows/lib/status-sequence.mjs';

type Check = { id: string; ok: boolean };
const failed = (checks: Check[]) => checks.filter((check) => !check.ok).map((check) => check.id);

describe('subscription status sequence', () => {
  it.each([
    ['full sequence', ['queued', 'checking', 'downloading 0/5', 'downloading 1/5', 'downloading 4/5', 'scheduled'], []],
    ['skipping queued and checking', ['downloading 0/5', 'downloading 3/5', 'scheduled'], []],
    ['requeue after start', ['queued', 'downloading 1/5', 'queued', 'downloading 2/5', 'scheduled'], ['A.status.no-requeue', 'A.status.forward']],
    ['unknown phase', ['queued', 'retrying', 'downloading 2/5', 'scheduled'], ['A.status.known']],
    ['progress regression', ['downloading 3/5', 'downloading 2/5', 'scheduled'], ['A.status.progress']],
    ['wrong total', ['downloading 1/4', 'scheduled'], ['A.status.progress']],
    ['downloading 5/5', ['downloading 5/5', 'scheduled'], ['A.status.progress']],
    ['downloading undefined/5', ['downloading undefined/5', 'scheduled'], ['A.status.progress']],
    ['downloading empty numerator', ['downloading /5', 'scheduled'], ['A.status.progress']],
    ['no downloading seen', ['checking', 'scheduled'], ['A.status.downloading-seen']],
    ['final phase not scheduled', ['downloading 1/5', 'downloading 4/5'], ['A.status.final']],
    ['empty sequence', [], ['A.status.downloading-seen', 'A.status.final']],
  ])('%s', (_label, values, expected) => {
    expect(failed(subscriptionSequenceChecks('A', values, { total: 5 }) as Check[])).toEqual(expected);
  });

  it('collapses samples into distinct consecutive values', () => {
    expect(distinct([{ value: 'a' }, { value: 'a' }, { value: 'b' }, { value: 'a' }])).toEqual(['a', 'b', 'a']);
  });
});

describe('job sections', () => {
  it.each([
    ['queued to running', ['queued', 'running'], []],
    ['running back to queued', ['queued', 'running', 'queued', 'running'], ['A.jobs.no-requeue']],
    ['never seen', [], ['A.jobs.no-requeue']],
  ])('%s', (_label, sections, expected) => {
    expect(failed(jobSectionChecks('A', sections) as Check[])).toEqual(expected);
  });
});
