// The feature map under ../../features/: each feature file's sub-feature IDs and the flows its
// Regression flows section names with the sub-features each asserts. `flows run --feature` selects
// flows by these IDs; the consistency tests compare them with the flows' covers.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FEATURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'features');

function section(markdown, title) {
  const start = markdown.indexOf(`\n## ${title}\n`);
  if (start < 0) return '';
  const rest = markdown.slice(start + title.length + 5);
  const end = rest.indexOf('\n## ');
  return end < 0 ? rest : rest.slice(0, end);
}

const ticked = (text) => [...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1]);

const items = (text) => text.split('\n').filter((line) => line.startsWith('- '));

function parseFeature(file, markdown) {
  const subFeatures = items(section(markdown, 'Sub-features')).filter((line) => line.startsWith('- `')).map((line) => ticked(line)[0]);
  const listed = Object.fromEntries(items(section(markdown, 'Regression flows')).filter((line) => line.startsWith('- `'))
    .map((line) => { const [flow, ...ids] = ticked(line); return [flow, ids.sort()]; }));
  return { file, name: path.basename(file, '.md'), subFeatures, listed };
}

/** Every feature file of the map, by file name. */
export function readFeatures(dir = FEATURES_DIR) {
  return readdirSync(dir).filter((file) => file.endsWith('.md') && file !== 'README.md').sort()
    .map((file) => parseFeature(file, readMarkdown(path.join(dir, file))));
}

/** A Markdown file of the skill with LF line endings, as a Windows checkout with core.autocrlf may hold it in CRLF. */
export function readMarkdown(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/gu, '\n');
}

/** The feature named `name` (with or without .md); an unknown name lists the known ones. */
export function findFeature(features, name) {
  const wanted = path.basename(name, '.md');
  const feature = features.find((candidate) => candidate.name === wanted);
  if (!feature) throw new Error(`Unknown feature ${name}; known: ${features.map((candidate) => candidate.name).join(', ')}`);
  return feature;
}
