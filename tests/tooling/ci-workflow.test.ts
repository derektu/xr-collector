// Guards the developer and the user's data: CI workflows could upload a Vault, profile, or packaged
// App, run untrusted pull request or dispatch text, or let a code change skip Verify (Linux).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown> };
type Job = { name?: string; needs?: string | string[]; if?: string; outputs?: Record<string, string>; steps?: Step[] };

const root = path.resolve(import.meta.dirname, '../..');
const workflowDir = path.join(root, '.github/workflows');
const workflows = readdirSync(workflowDir).filter((name) => /\.ya?ml$/u.test(name)).map((name) => ({
  name,
  jobs: Object.entries((parse(readFileSync(path.join(workflowDir, name), 'utf8')) as { jobs: Record<string, Job> }).jobs),
}));
const steps = workflows.flatMap(({ name, jobs }) => jobs.flatMap(([job, { steps: list = [] }]) => list.map((step) => ({ at: `${name} ${job} ${step.name ?? step.uses ?? step.run}`, step }))));
const ci = parse(readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8')) as { on: { pull_request: Record<string, unknown> }; jobs: Record<string, Job> };

describe('CI workflows', () => {
  it('uploads no Vault, profile or packaged App', () => {
    const uploads = steps.filter(({ step }) => step.uses?.startsWith('actions/upload-artifact@'));
    for (const { at, step } of uploads) expect(String(step.with?.path), at).not.toMatch(/vault|profile|release\//iu);
  });

  it('passes pull request and dispatch text to run scripts only through the environment', () => {
    const untrusted = /\$\{\{[^}]*\b(github\.event\.|github\.head_ref|inputs\.)/u;
    for (const { at, step } of steps) if (step.run) expect(step.run, at).not.toMatch(untrusted);
  });

  it('reports Classify changes without path filters and runs Verify (Linux) unless Markdown-only', () => {
    expect(ci.on.pull_request).toEqual({ branches: ['main', 'feature/**'] });
    const [classifierId, classifier] = Object.entries(ci.jobs).find(([, job]) => job.name === 'Classify changes') ?? [];
    expect(classifierId).toBeDefined();
    expect(classifier?.if).toBeUndefined();
    expect(classifier?.needs).toBeUndefined();
    expect(classifier?.outputs?.code).toBe('${{ steps.classify.outputs.code }}');

    const verify = Object.values(ci.jobs).find((job) => job.name === 'Verify (Linux)');
    expect([verify?.needs].flat()).toContain(classifierId);
    expect(verify?.if).toContain('!cancelled()');
    expect(verify?.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(verify?.if).toContain(`needs.${classifierId}.outputs.code != 'false'`);
    expect(verify?.steps?.some((step) => step.run === 'npm run verify')).toBe(true);
  });
});
