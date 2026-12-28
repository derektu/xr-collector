// Guards the developer, not the user: picking flows by feature leaves a flow out when the feature map and the
// recorded flows disagree, and loose feature docs rot into unverified prose.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURES_DIR, findFeature, readFeatures, readMarkdown, section } from '../../.claude/skills/verify/scripts/lib/features.mjs';
import { listFlows, selectFlows } from '../../.claude/skills/verify/scripts/lib/flows.mjs';

interface RecordedFlow { name: string; covers: string[]; desktop: boolean; visibleScenarios: string[] }
interface FeatureFile { file: string; subFeatures: string[]; listed: Record<string, string[]>; hasBacklog: boolean; backlog: string[] }

const EXPECTED_HEADINGS = ['Entry points', 'Sub-features', 'Gotchas', 'Regression flows', 'Backlog'];
const FORMAT_DOC = '.claude/skills/verify/features/README.md#功能檔格式與維運';
const EMPTY_SENTENCE: Record<string, string> = {
  Gotchas: '沒有。',
  'Regression flows': '沒有已收錄的流程。',
  Backlog: '沒有待補項目。',
};
const ID_LINE = /^- `([a-z0-9-]+)`：(.+)$/u;
const TEST_PATH = /(?:^|[\s(`"'（])(tests[\\/][^\s`)'"）]+)/gu;

const flows: RecordedFlow[] = await listFlows();
const features: FeatureFile[] = readFeatures();
const names = (selected: typeof flows) => selected.map((flow) => flow.name);

function stripCodeFences(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gmu, '');
}

function headingsOf(markdown: string): string[] {
  return [...stripCodeFences(markdown).matchAll(/^[ \t]*## (.+)$/gmu)].map((match) => match[1]!);
}

function nonEmptyLines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim().length > 0);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function findMentionedFlows(description: string, flowNames: readonly string[]): string[] {
  const found: string[] = [];
  for (const name of flowNames) {
    if (description.includes(`\`${name}\``)
      || (name.includes('-') && new RegExp(`(?<![a-z0-9-])${escapeRegExp(name)}(?![a-z0-9-])`, 'u').test(description))) {
      found.push(name);
    }
  }
  return found;
}

function validateFeatureMarkdown(file: string, markdown: string, recordedFlowNames: readonly string[]): string[] {
  const problems: string[] = [];
  const headings = headingsOf(markdown);
  if (JSON.stringify(headings) !== JSON.stringify(EXPECTED_HEADINGS)) {
    problems.push(`${file}: H2 sections must be exactly [${EXPECTED_HEADINGS.join(', ')}], got [${headings.join(', ')}]. See ${FORMAT_DOC}.`);
    return problems;
  }

  const testPaths = [...stripCodeFences(markdown).matchAll(TEST_PATH)].map((match) => match[1]!);
  if (testPaths.length > 0) {
    problems.push(`${file}: remove embedded unit test paths (${testPaths.join(', ')}); unit test coverage belongs in tests/. See ${FORMAT_DOC}.`);
  }

  const subFeatureIds: string[] = [];
  const seenIds = new Set<string>();

  for (const heading of EXPECTED_HEADINGS) {
    const lines = nonEmptyLines(section(markdown, heading));
    const emptySentence = EMPTY_SENTENCE[heading];
    if (lines.length === 0) {
      problems.push(`${file} (${heading}): section cannot be empty${emptySentence ? `; use "${emptySentence}" when empty` : ''}. See ${FORMAT_DOC}.`);
      continue;
    }
    if (emptySentence && lines.length === 1 && lines[0] === emptySentence) continue;

    for (const line of lines) {
      if (!line.startsWith('- ')) {
        problems.push(`${file} (${heading}): line "${line}" must start with "- "${emptySentence ? ` or be "${emptySentence}"` : ''}. See ${FORMAT_DOC}.`);
        continue;
      }
      if (heading === 'Sub-features') {
        const match = line.match(ID_LINE);
        if (!match || !match[2]!.trim()) {
          problems.push(`${file} (Sub-features): line "${line}" must match "- \`<id>\`：<description>". See ${FORMAT_DOC}.`);
          continue;
        }
        const id = match[1]!;
        if (seenIds.has(id)) problems.push(`${file} (Sub-features): duplicate sub-feature ID "${id}". See ${FORMAT_DOC}.`);
        seenIds.add(id);
        subFeatureIds.push(id);
      }
      if (heading === 'Backlog') {
        const match = line.match(ID_LINE);
        if (!match || !match[2]!.trim()) {
          problems.push(`${file} (Backlog): line "${line}" must match "- \`<id>\`：<description>". See ${FORMAT_DOC}.`);
          continue;
        }
        const [, id, description] = match;
        if (!seenIds.has(id!)) {
          problems.push(`${file} (Backlog): unknown sub-feature ID "${id!}"; define it in Sub-features first. See ${FORMAT_DOC}.`);
        }
        const mentioned = findMentionedFlows(description!, recordedFlowNames);
        if (mentioned.length > 0) {
          problems.push(`${file} (Backlog): description for "${id!}" names recorded flow (${mentioned.join(', ')}); describe the missing behavior instead. See ${FORMAT_DOC}.`);
        }
      }
    }
  }

  if (subFeatureIds.length === 0) {
    problems.push(`${file} (Sub-features): must define at least one sub-feature ID. See ${FORMAT_DOC}.`);
  }
  return problems;
}

describe('recorded flows', () => {
  it('runs every flow that is not Desktop in the Web set, and names flows strictly', () => {
    const desktopFlows = flows.filter((flow) => flow.desktop);
    expect(desktopFlows.length).toBeGreaterThan(0);
    expect(names(selectFlows(flows, { layer: 'web' }))).toEqual(names(flows.filter((flow) => !flow.desktop)));
    expect(names(selectFlows(flows, { layer: 'desktop' }))).toEqual(names(desktopFlows));
    expect(() => selectFlows(flows, { names: ['missing'], layer: 'web' })).toThrow(/Unknown flow missing/u);
  });

  it('runs with a window on screen only the Desktop flows that name scenarios needing it', () => {
    const visibleFlows = flows.filter((flow) => flow.visibleScenarios.length > 0);
    expect(visibleFlows.length).toBeGreaterThan(0);
    expect(names(selectFlows(flows, { visible: true }))).toEqual(names(visibleFlows));
    expect(() => selectFlows(flows, { layer: 'web', visible: true })).toThrow(/--visible runs Desktop flows/u);
    for (const flow of flows) expect(flow.visibleScenarios.length === 0 || flow.desktop, flow.name).toBe(true);
  });

  it('picks the flows covering a feature file, named with or without .md', () => {
    const subscriptions = findFeature(features, 'subscriptions.md');
    expect(names(selectFlows(flows, { feature: subscriptions }))).toEqual(Object.keys(subscriptions.listed).sort());
    expect(() => findFeature(features, 'missing')).toThrow(/Unknown feature missing; known: .*subscriptions/u);
  });
});

describe('feature map and recorded flows', () => {
  it('lets every flow cover only sub-features the feature map defines', () => {
    const known = features.flatMap((feature) => feature.subFeatures);
    for (const flow of flows) expect(flow.covers.filter((id: string) => !known.includes(id)), flow.name).toEqual([]);
  });

  it('lists in each feature file exactly the flows covering it, with only that file\'s sub-features each asserts', () => {
    for (const feature of features) {
      const expected = Object.fromEntries(flows
        .map((flow) => [flow.name, flow.covers.filter((id: string) => feature.subFeatures.includes(id)).sort()] as const)
        .filter(([, ids]) => ids.length > 0));
      expect(feature.listed, feature.file).toEqual(expected);
    }
  });

  it('lists every feature file once in the map\'s table with matching link targets and flows', () => {
    const readme: string = readMarkdown(path.join(FEATURES_DIR, 'README.md'));
    const parsed = readme.split('\n')
      .map((line) => line.match(/^\| [^|]+ \| \[([^\]]+\.md)\]\(([^)]+)\) \|[^|]+\| (.+) \|$/u))
      .filter((match): match is RegExpMatchArray => match !== null);
    for (const match of parsed) {
      expect(match[2], `${match[1]} link target in features/README.md must match file name`).toBe(match[1]);
    }
    const listedFiles = parsed.map((match) => match[1]!);
    expect(listedFiles.length, 'duplicate feature rows in features/README.md').toBe(new Set(listedFiles).size);
    const rows = Object.fromEntries(parsed.map((match) => [match[1]!, [...match[3]!.matchAll(/`([^`]+)`/gu)].map((code) => code[1]!).sort()]));
    expect(Object.keys(rows).sort()).toEqual(features.map((feature) => feature.file).sort());
    for (const feature of features) expect(rows[feature.file], feature.file).toEqual(Object.keys(feature.listed).sort());
  });

  it('keeps every feature file valid under the lean five-section structure', () => {
    const recordedFlowNames = names(flows);
    for (const feature of features) {
      const markdown: string = readMarkdown(path.join(FEATURES_DIR, feature.file));
      expect(validateFeatureMarkdown(feature.file, markdown, recordedFlowNames), feature.file).toEqual([]);
    }
  });

  it('allows matching sub-feature/flow IDs in Backlog while rejecting flow mentions, bad bullets, empty sections and test paths', () => {
    const recordedFlowNames = names(flows);
    const validWithSameNameId = [
      '# 範例',
      '',
      '一句描述。',
      '',
      '## Entry points',
      '',
      '- 設定頁。',
      '',
      '## Sub-features',
      '',
      '- `vault-actions`：操作列順序與桌面入口。',
      '',
      '## Gotchas',
      '',
      '- 一般英文單字 tray 與 my-tests/example 不會誤報。',
      '',
      '## Regression flows',
      '',
      '沒有已收錄的流程。',
      '',
      '## Backlog',
      '',
      '- `vault-actions`：鍵盤順序與窄視窗換行（不誤報開頭 ID，也不誤報一般詞 tray）。',
    ].join('\n');
    expect(validateFeatureMarkdown('sample.md', validWithSameNameId, recordedFlowNames)).toEqual([]);

    const broken = [
      '# 範例',
      '',
      '## Entry points',
      '',
      '* 錯誤星號清單',
      '',
      '## Sub-features',
      '',
      '- `vault-actions`：一。',
      '- `vault-actions`：重複 ID。',
      '',
      '## Gotchas',
      '',
      '- 見 tests\\domain\\foo.test.ts。',
      '',
      '## Regression flows',
      '',
      '沒有已收錄的流程。',
      '',
      '## Backlog',
      '',
      '- `vault-actions`：改看 `vault-actions` 流程與 `tray`。',
      '- `missing-id`：未定義 ID。',
      '  - `vault-actions`：縮排項目。',
    ].join('\n');
    const errors = validateFeatureMarkdown('broken.md', broken, recordedFlowNames);
    expect(errors.some((msg) => msg.includes('tests\\domain\\foo.test.ts'))).toBe(true);
    expect(errors.some((msg) => msg.includes('錯誤星號清單'))).toBe(true);
    expect(errors.some((msg) => msg.includes('duplicate sub-feature ID "vault-actions"'))).toBe(true);
    expect(errors.some((msg) => msg.includes('names recorded flow') && msg.includes('vault-actions') && msg.includes('tray'))).toBe(true);
    expect(errors.some((msg) => msg.includes('unknown sub-feature ID "missing-id"'))).toBe(true);
    expect(errors.some((msg) => msg.includes('縮排項目'))).toBe(true);
  });
});
