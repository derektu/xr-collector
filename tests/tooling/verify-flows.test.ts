// Guards the developer, not the user: picking flows by feature or running Web and Desktop splits leaves a flow
// out when the feature map and the recorded flows disagree.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FEATURES_DIR, readFeatures, readMarkdown } from '../../.claude/skills/verify/scripts/lib/features.mjs';
import { listFlows, selectFlows } from '../../.claude/skills/verify/scripts/lib/flows.mjs';

interface RecordedFlow { name: string; covers: string[]; desktop: boolean; visibleScenarios: string[] }
interface FeatureFile { file: string; subFeatures: string[]; listed: Record<string, string[]> }

const flows: RecordedFlow[] = await listFlows();
const features: FeatureFile[] = readFeatures();
const names = (selected: readonly RecordedFlow[]) => selected.map((flow) => flow.name);

describe('recorded flows', () => {
  it('partitions every recorded flow between Web and Desktop without overlap, and rejects unknown names', () => {
    const webNames = names(selectFlows(flows, { layer: 'web' }));
    const desktopNames = names(selectFlows(flows, { layer: 'desktop' }));
    expect(desktopNames.length).toBeGreaterThan(0);
    expect(webNames.filter((name) => desktopNames.includes(name))).toEqual([]);
    expect([...webNames, ...desktopNames].sort()).toEqual(names(flows).sort());
    expect(() => selectFlows(flows, { names: ['missing'], layer: 'web' })).toThrow(/Unknown flow missing/u);
  });
});

describe('feature map and recorded flows', () => {
  it('lets every flow cover only sub-features the feature map defines', () => {
    const known = features.flatMap((feature) => feature.subFeatures);
    for (const flow of flows) expect(flow.covers.filter((id) => !known.includes(id)), flow.name).toEqual([]);
  });

  it('lists in each feature file exactly the flows covering it, with only that file\'s sub-features each asserts', () => {
    for (const feature of features) {
      const expected = Object.fromEntries(flows
        .map((flow) => [flow.name, flow.covers.filter((id) => feature.subFeatures.includes(id)).sort()] as const)
        .filter(([, ids]) => ids.length > 0));
      expect(feature.listed, feature.file).toEqual(expected);
    }
  });

  it('lists every feature file once in the map\'s table with matching link targets', () => {
    const readme: string = readMarkdown(path.join(FEATURES_DIR, 'README.md'));
    const parsed = readme.split('\n')
      .map((line) => line.match(/^\| [^|]+ \| \[([^\]]+\.md)\]\(([^)]+)\) \|[^|]+\|$/u))
      .filter((match): match is RegExpMatchArray => match !== null);
    for (const match of parsed) {
      expect(match[2], `${match[1]} link target in features/README.md must match file name`).toBe(match[1]);
    }
    const listedFiles = parsed.map((match) => match[1]!);
    expect(listedFiles.length, 'duplicate feature rows in features/README.md').toBe(new Set(listedFiles).size);
    expect(listedFiles.sort()).toEqual(features.map((feature) => feature.file).sort());
  });
});
