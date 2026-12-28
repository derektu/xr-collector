// Guards the developer and the user's data: CI could upload a Vault or a profile, ship other nightly targets
// than `package:*` delivers, run text a pull request sets, let a pull request behind main merge, or silently
// turn nightly property tests back into a fixed PR seed.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DEFAULT_WEB_FLOW_JOBS, NIGHTLY_VERIFY_ENV } from '../../scripts/ci/nightly-stages.mjs';

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { name?: string; 'runs-on'?: string; needs?: string | string[]; if?: string; outputs?: Record<string, string>; env?: Record<string, string>; steps?: Step[]; strategy?: { matrix?: { include?: Array<{ target?: string }> } } };

const root = path.resolve(import.meta.dirname, '../..');
const workflowDir = path.join(root, '.github/workflows');
const workflows = readdirSync(workflowDir).filter((name) => /\.ya?ml$/u.test(name)).map((name) => ({
  name,
  jobs: Object.entries((parse(readFileSync(path.join(workflowDir, name), 'utf8')) as { jobs: Record<string, Job> }).jobs),
}));
const steps = workflows.flatMap(({ name, jobs }) => jobs.flatMap(([job, { steps: list = [] }]) => list.map((step) => ({ at: `${name} ${job} ${step.name ?? step.uses ?? step.run}`, step }))));
const ci = parse(readFileSync(path.join(workflowDir, 'ci.yml'), 'utf8')) as { on: { pull_request: Record<string, unknown> }; env?: Record<string, string>; jobs: Record<string, Job> };
const nightly = parse(readFileSync(path.join(workflowDir, 'nightly.yml'), 'utf8')) as { on: { schedule?: unknown; workflow_dispatch?: unknown }; jobs: Record<string, Job> };
const scripts = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

describe('CI workflows', () => {
  it('uploads no Vault, profile or packaged App', () => {
    const uploads = steps.filter(({ step }) => step.uses?.startsWith('actions/upload-artifact@'));
    for (const { at, step } of uploads) expect(String(step.with?.path), at).not.toMatch(/vault|profile|release\//iu);
  });

  it('packages exactly the targets that package:* delivers', () => {
    const delivered = Object.entries(scripts)
      .filter(([name]) => /^package:/u.test(name))
      .map(([, command]) => /--target (\S+)/u.exec(command)?.[1])
      .sort();
    const packaged = workflows.flatMap(({ jobs }) => jobs)
      .filter(([, job]) => job.steps?.some((step) => step.run?.includes('${{ matrix.package_command }}')))
      .flatMap(([, job]) => job.strategy?.matrix?.include?.map((entry) => entry.target) ?? [])
      .sort();
    expect(packaged).toEqual(delivered);
  });

  it('passes pull request and dispatch text to run scripts only through the environment', () => {
    const untrusted = /\$\{\{[^}]*\b(github\.event\.|github\.head_ref|inputs\.)/u;
    for (const { at, step } of steps) if (step.run) expect(step.run, at).not.toMatch(untrusted);
  });

  it('reports Classify changes, the check main requires, on every pull request to main', () => {
    expect(ci.on.pull_request).toEqual({ branches: ['main'] });
    const required = Object.values(ci.jobs).find((job) => job.name === 'Classify changes');
    expect(required).toBeDefined();
    expect(required?.if).toBeUndefined();
    expect(required?.needs).toBeUndefined();
    expect(required?.outputs?.code).toBe('${{ steps.classify.outputs.code }}');
  });

  it('runs Verify (Linux) on ubuntu-latest unless the classification job reports Markdown only, also when that job fails, and always on dispatch', () => {
    const [classifier] = Object.entries(ci.jobs).find(([, job]) => job.steps?.some((step) => step.run?.includes('scripts/ci/code-change.mjs'))) ?? [];
    const verify = Object.values(ci.jobs).find((job) => job.name === 'Verify (Linux)');
    expect(classifier).toBeDefined();
    expect(verify?.['runs-on']).toBe('ubuntu-latest');
    expect([verify?.needs].flat()).toContain(classifier);
    expect(verify?.if).toContain('!cancelled()');
    expect(verify?.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(verify?.if).toContain(`needs.${classifier}.outputs.code != 'false'`);
  });

  it('keeps nightly manual-only via workflow_dispatch and runs Report on ubuntu-latest', () => {
    expect(nightly.on.schedule).toBeUndefined();
    expect(nightly.on.workflow_dispatch).toBeDefined();
    expect(nightly.jobs.report?.['runs-on']).toBe('ubuntu-latest');
  });

  it('runs nightly verify with random property-test exploration and an increased run count, while PR CI keeps the fixed seed', () => {
    const nightlyVerify = nightly.jobs.verify?.steps?.find((step) => step.run === 'npm run verify');
    expect(nightlyVerify?.env?.PBT_RANDOM).toBe(NIGHTLY_VERIFY_ENV.PBT_RANDOM);
    expect(nightlyVerify?.env?.PBT_RUNS).toBe(NIGHTLY_VERIFY_ENV.PBT_RUNS);
    const nightlyWeb = nightly.jobs.web?.steps?.find((step) => step.run?.includes('--web'));
    expect(nightlyWeb?.run).toContain(`--jobs ${DEFAULT_WEB_FLOW_JOBS}`);

    const prVerify = ci.jobs.verify?.steps?.find((step) => step.run === 'npm run verify');
    expect(prVerify).toBeDefined();
    expect(ci.env?.PBT_RANDOM).toBeUndefined();
    expect(ci.jobs.verify?.env?.PBT_RANDOM).toBeUndefined();
    expect(prVerify?.env?.PBT_RANDOM).toBeUndefined();
  });
});
