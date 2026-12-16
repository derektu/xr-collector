import path from 'node:path';
import { SourceRegistry } from '../../shared/sources/source-registry.js';
import { PacingGate, pacingOptionsFromEnv, pacingStateFile } from '../../domain/pacing/index.js';
import type { SourceDefinition, SourceEntry, SourcePlugin, SourcePluginDeclaration } from '../../shared/sources/source-contract.js';
import { SOURCE_DECLARATIONS } from './declarations.js';
import { subscriptionFileExchange } from '../../domain/subscriptions/index.js';
import {
  createFilePlugin, createNotePlugin, createRssPlugin, createWebPlugin, createYouTubePlugin,
  fileDefinition, noteDefinition, rssDefinition, webDefinition, youtubeDefinition,
} from '../../domain/sources/server-entries.js';
import type { LogWriter } from '../../shared/log/log-types.js';
import type { WorkerSpawner } from '../../shared/lib/worker-process-types.js';

const SERVER_ENTRIES: Readonly<Record<string, SourceEntry>> = {
  youtube: { definition: youtubeDefinition, create: createYouTubePlugin },
  note: { definition: noteDefinition, create: createNotePlugin },
  file: { definition: fileDefinition, create: createFilePlugin },
  web: { definition: webDefinition, create: createWebPlugin },
  rss: { definition: rssDefinition as SourceDefinition, create: createRssPlugin },
};

/**
 * The server entries of `declarations`, in their order. Throws when a declared type has no entry, an
 * entry's definition names another type, or an entry has no declared type.
 */
export function serverSources(
  declarations: readonly SourcePluginDeclaration[],
  entries: Readonly<Record<string, SourceEntry>>,
): SourceEntry[] {
  const sources = declarations.map(({ id }) => {
    const entry = entries[id];
    if (!entry) throw new Error(`Source type ${id} is declared but has no server entry`);
    if (entry.definition.id !== id) throw new Error(`The server entry of source type ${id} defines ${entry.definition.id}`);
    return entry;
  });
  const undeclared = Object.keys(entries).filter((id) => !declarations.some((declaration) => declaration.id === id));
  if (undeclared.length > 0) throw new Error(`Source types ${undeclared.join(', ')} have server entries but no declaration`);
  return sources;
}

/** The source types this product offers, in the order of `SOURCE_DECLARATIONS`. */
export const SOURCES: readonly SourceEntry[] = serverSources(SOURCE_DECLARATIONS, SERVER_ENTRIES);

export const SOURCE_DEFINITIONS: readonly SourceDefinition[] = SOURCES.map((entry) => entry.definition);

export const SCHEDULE_FILE = 'settings/youtube-schedule.json';
const SCHEDULE_DESCRIPTION = 'YouTube channel schedule';

/** The registry of `definitions` with the product's schedule file and subscription files. */
export function sourceRegistry(definitions: readonly SourceDefinition[] = SOURCE_DEFINITIONS): SourceRegistry {
  return new SourceRegistry(definitions, { file: SCHEDULE_FILE, description: SCHEDULE_DESCRIPTION }, subscriptionFileExchange);
}

/**
 * Locates an external program a plugin runs, by its file name without extension and the
 * environment variable that may name its path instead.
 */
export type ProgramLocator = (name: string, environmentName: string) => string;

export interface SourcePluginsOptions {
  /** Device profile folder; each pacing group keeps its cooldown state here. */
  profilePath: string;
  env: NodeJS.ProcessEnv;
  program: ProgramLocator;
  log: LogWriter;
  /** Custom child-process launcher for isolated worker tasks (e.g. Electron utilityProcess). */
  spawnWorker?: WorkerSpawner;
}

/** The registry of the assembled plugins, the plugins, and one request channel per pacing group they declare. */
export interface AssembledSources {
  registry: SourceRegistry;
  plugins: SourcePlugin[];
  pacing: PacingGate[];
}

/** Builds the product's plugins with the request channels they share, and the registry of those plugins. */
export async function createSourcePlugins(options: SourcePluginsOptions): Promise<AssembledSources> {
  const gates = new Map<string, PacingGate>();
  for (const pacing of sourceRegistry().pacingGroups) {
    gates.set(pacing.group, await PacingGate.open(pacing, {
      log: options.log,
      statePath: path.join(options.profilePath, pacingStateFile(pacing.group)),
      ...pacingOptionsFromEnv(pacing, options.env),
    }));
  }
  const runtime = {
    profilePath: options.profilePath,
    env: options.env,
    program: options.program,
    ...(options.spawnWorker ? { spawnWorker: options.spawnWorker } : {}),
    gate(group: string): PacingGate {
      const gate = gates.get(group);
      if (!gate) throw new Error(`No source declares the pacing group ${group}`);
      return gate;
    },
  };
  const plugins = SOURCES.map((entry) => entry.create(runtime));
  return { registry: sourceRegistry(plugins), plugins, pacing: [...gates.values()] };
}
