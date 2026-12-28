// Broken, a retired word or channel-specific API name comes back in the UI, a server message or the Agent Skill.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filesUnder } from '../support/source-files.js';

const RETIRED_WORDS = ['來源', '追蹤中', '自動收集', '背景收集中', '訂閱時間', '活動'];
const YOUTUBE_PLUGIN = 'src/domain/sources/youtube/';
const RETIRED_API_NAMES: Array<[string, RegExp]> = [
  ['type-prefixed route', /\/api\/(?:youtube|\$\{[^}]*\})\//u],
  ['source list route', /\/api\/sources\b/u],
  ['channel route', /\/api\/[\w-]*\/?channel/u],
  ['channels route segment', /\/channels?\b/u],
  ['channel-runs route', /channel-runs/u],
  ['channel-previews route', /channel-previews/u],
  ['channelId field', /\bchannelIds?\b/iu],
  ['channel error code', /\b(?:channel_not_found|channel_paused|invalid_channel)\b/u],
  ['preview channel field', /preview\.channel\b/u],
  ['channel API client call', /\bapi\.\w*Channels?\w*\(/u],
];
const WIRE_KEY_ROOTS = ['src/transport/server/', 'src/transport/web/', 'src/domain/sources/'];
const WIRE_KEY = /\bchannel(?:s|Id)?\s*:/u;

const srcFiles = filesUnder('src').filter((file) => /\.(?:ts|tsx|cts|html)$/u.test(file));
const skillFiles = filesUnder('skills').filter((file) => file.endsWith('.md'));

describe('terminology', () => {
  it('keeps retired words out of the UI, server messages and the Agent Skill', () => {
    const files = [...srcFiles, 'skills/xr-collector-agent/SKILL.md'];
    const found = files.flatMap((file) => readFileSync(file, 'utf8').split('\n').flatMap((line, index) =>
      RETIRED_WORDS.filter((word) => line.includes(word)).map((word) => `${file}:${index + 1} ${word}`)));
    expect(found).toEqual([]);
  });

  it('keeps retired type-specific routes and channel* API names out of code outside the YouTube plugin and the Skill', () => {
    const files = [...srcFiles.filter((file) => !file.endsWith('.html')), ...skillFiles]
      .filter((file) => !file.startsWith(YOUTUBE_PLUGIN));
    expect(files).toEqual(expect.arrayContaining(['src/transport/server/app.ts', 'src/transport/web/api/api-client.ts', 'skills/xr-collector-agent/SKILL.md']));

    const found = files.flatMap((file) => readFileSync(file, 'utf8').split('\n').flatMap((line, index) =>
      RETIRED_API_NAMES.filter(([, pattern]) => pattern.test(line)).map(([name]) => `${file}:${index + 1} ${name}: ${line.trim()}`)));
    expect(found).toEqual([]);

    const wireKeys = files
      .filter((file) => WIRE_KEY_ROOTS.some((root) => file.startsWith(root)))
      .flatMap((file) => readFileSync(file, 'utf8').split('\n').flatMap((line, index) =>
        WIRE_KEY.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []));
    expect(wireKeys).toEqual([]);
  });
});
