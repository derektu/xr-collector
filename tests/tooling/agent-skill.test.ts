// An Agent following the Skill calls routes that do not exist, or never learns about a route the server has.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_ROUTES } from '../../src/shared/api/api-routes.js';

const skillPath = path.resolve('skills/xr-collector-agent/SKILL.md');

const UI_ONLY: readonly string[] = [
  'POST /api/device/log',
];

function contractRoutes(skill: string): string[] {
  const table = skill.slice(skill.indexOf('## HTTP 契約'));
  const routes: string[] = [];
  for (const row of table.split('\n').filter((line) => line.startsWith('| `'))) {
    const firstCell = row.split('|')[1] ?? '';
    let methods: string[] = [];
    for (const [, segment] of firstCell.matchAll(/`([^`]+)`/gu)) {
      const match = /^(GET|POST|PUT|PATCH|DELETE)(?: (\/api\/\S+))?$/u.exec(segment!);
      if (!match) continue;
      methods.push(match[1]!);
      if (match[2]) {
        for (const method of methods) routes.push(`${method} ${match[2]}`);
        methods = [];
      }
    }
  }
  return routes;
}

describe('Agent Skill', () => {
  it('lists every route declared in API_ROUTES, apart from the UI-only ones, and no other', async () => {
    const declared = Object.values(API_ROUTES).map((route) => `${route.method} ${route.path}`);
    const listed = contractRoutes(await readFile(skillPath, 'utf8'));

    expect(declared.filter((route) => !listed.includes(route) && !UI_ONLY.includes(route)), 'declared in API_ROUTES but not in the Skill').toEqual([]);
    expect(listed.filter((route) => !declared.includes(route)), 'in the Skill but not in API_ROUTES').toEqual([]);
    expect(UI_ONLY.filter((route) => !declared.includes(route) || listed.includes(route)), 'UI-only entries that are stale').toEqual([]);
  });
});
