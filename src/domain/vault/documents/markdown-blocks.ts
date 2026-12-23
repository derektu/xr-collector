import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';

interface Block {
  start: number;
  end: number;
  source: string;
  key: string;
}

const MAX_LCS_CELLS = 4_000_000;

const parser = unified().use(remarkParse).use(remarkGfm);
const normalizer = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

export function keepUneditedBlocks(original: string, submitted: string): string {
  const before = blocksOf(original);
  const after = blocksOf(submitted);
  const matches = matchedBlocks(before, after);
  if (matches === null) return submitted;

  const firstBefore = before[0];
  const lastBefore = before.at(-1);
  const leading = firstBefore ? original.slice(0, firstBefore.start) : '\n';
  const trailing = lastBefore ? original.slice(lastBefore.end) : '\n';

  const kept = new Map(matches);
  const initial = assemble(original, submitted, before, after, kept, leading, trailing);
  if (matchesStructure(initial, after)) return initial;

  repairAdjacentSeams(original, submitted, before, after, kept);
  const repaired = assemble(original, submitted, before, after, kept, leading, trailing);
  if (matchesStructure(repaired, after)) return repaired;

  const firstAfter = after[0];
  const lastAfter = after.at(-1);
  const submittedLeading = firstAfter ? submitted.slice(0, firstAfter.start) : '';
  const submittedTrailing = lastAfter ? submitted.slice(lastAfter.end) : '';
  const edgeRepaired = assemble(original, submitted, before, after, kept, submittedLeading, submittedTrailing);
  return matchesStructure(edgeRepaired, after) ? edgeRepaired : submitted;
}

function assemble(
  original: string,
  submitted: string,
  before: readonly Block[],
  after: readonly Block[],
  kept: ReadonlyMap<number, number>,
  leading: string,
  trailing: string,
): string {
  let text = '';
  let previous: Block | null = null;
  for (const [index, block] of after.entries()) {
    if (previous) text += separatorBetween(original, submitted, before, kept, index, previous, block);
    text += blockSource(before, kept, index, block);
    previous = block;
  }
  return `${leading}${text}${trailing}`;
}

function separatorBetween(
  original: string,
  submitted: string,
  before: readonly Block[],
  kept: ReadonlyMap<number, number>,
  index: number,
  previousAfter: Block,
  currentAfter: Block,
): string {
  const currentKept = kept.get(index);
  const previousKept = kept.get(index - 1);
  if (currentKept !== undefined && previousKept === currentKept - 1) {
    const previousBefore = before[previousKept];
    const currentBefore = before[currentKept];
    if (previousBefore && currentBefore) return original.slice(previousBefore.end, currentBefore.start);
  }
  return submitted.slice(previousAfter.end, currentAfter.start);
}

function blockSource(
  before: readonly Block[],
  kept: ReadonlyMap<number, number>,
  index: number,
  fallback: Block,
): string {
  const beforeIndex = kept.get(index);
  const keptBlock = beforeIndex === undefined ? undefined : before[beforeIndex];
  return keptBlock ? keptBlock.source : fallback.source;
}

function repairAdjacentSeams(
  original: string,
  submitted: string,
  before: readonly Block[],
  after: readonly Block[],
  kept: Map<number, number>,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (let index = 1; index < after.length; index += 1) {
      if (!kept.has(index - 1) && !kept.has(index)) continue;
      if (seamHolds(original, submitted, before, after, kept, index)) continue;

      const rightKept = kept.get(index);
      if (rightKept !== undefined) {
        kept.delete(index);
        if (seamHolds(original, submitted, before, after, kept, index)) {
          changed = true;
          continue;
        }
        kept.set(index, rightKept);
      }

      const leftKept = kept.get(index - 1);
      if (leftKept !== undefined) {
        kept.delete(index - 1);
        if (seamHolds(original, submitted, before, after, kept, index)) {
          changed = true;
          continue;
        }
      }

      const beforeSize = kept.size;
      kept.delete(index - 1);
      kept.delete(index);
      if (kept.size !== beforeSize) changed = true;
    }
  }
}

function seamHolds(
  original: string,
  submitted: string,
  before: readonly Block[],
  after: readonly Block[],
  kept: ReadonlyMap<number, number>,
  index: number,
): boolean {
  const leftBlock = after[index - 1];
  const rightBlock = after[index];
  if (!leftBlock || !rightBlock) return false;
  const left = blockSource(before, kept, index - 1, leftBlock);
  const right = blockSource(before, kept, index, rightBlock);
  const separator = separatorBetween(original, submitted, before, kept, index, leftBlock, rightBlock);
  const parsed = blocksOf(`${left}${separator}${right}`);
  return parsed.length === 2 && parsed[0]?.key === leftBlock.key && parsed[1]?.key === rightBlock.key;
}

function matchesStructure(candidate: string, expected: readonly Block[]): boolean {
  const parsed = blocksOf(candidate);
  if (parsed.length !== expected.length) return false;
  return parsed.every((block, index) => block.key === expected[index]?.key);
}

function blocksOf(markdown: string): Block[] {
  return parser.parse(markdown).children.flatMap((node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [];
    const source = markdown.slice(start, end);
    return [{ start, end, source, key: String(normalizer.processSync(source)).trim() }];
  });
}

function matchedBlocks(before: readonly Block[], after: readonly Block[]): Map<number, number> | null {
  const matches = new Map<number, number>();
  let head = 0;
  while (head < before.length && head < after.length && before[head]?.key === after[head]?.key) {
    matches.set(head, head);
    head += 1;
  }
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head
    && before[before.length - 1 - tail]?.key === after[after.length - 1 - tail]?.key) {
    matches.set(after.length - 1 - tail, before.length - 1 - tail);
    tail += 1;
  }
  const rows = before.length - head - tail;
  const columns = after.length - head - tail;
  const width = columns + 1;
  if ((rows + 1) * width > MAX_LCS_CELLS) return null;

  const lengths = new Int32Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row -= 1) {
    const beforeKey = before[head + row]?.key;
    for (let column = columns - 1; column >= 0; column -= 1) {
      const diagonal = lengths[(row + 1) * width + column + 1] ?? 0;
      const down = lengths[(row + 1) * width + column] ?? 0;
      const right = lengths[row * width + column + 1] ?? 0;
      lengths[row * width + column] = beforeKey === after[head + column]?.key
        ? diagonal + 1
        : Math.max(down, right);
    }
  }
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[head + row]?.key === after[head + column]?.key) {
      matches.set(head + column, head + row);
      row += 1;
      column += 1;
    } else if ((lengths[(row + 1) * width + column] ?? 0) >= (lengths[row * width + column + 1] ?? 0)) {
      row += 1;
    } else {
      column += 1;
    }
  }
  return matches;
}
