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

const parser = unified().use(remarkParse).use(remarkGfm);
const normalizer = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);

export function keepUneditedBlocks(original: string, submitted: string): string {
  const before = blocksOf(original);
  const after = blocksOf(submitted);
  const matches = matchedBlocks(before, after);
  const leading = before.length > 0 ? original.slice(0, before[0]!.start) : '\n';
  const trailing = before.length > 0 ? original.slice(before.at(-1)!.end) : '\n';
  let text = '';
  for (const [index, block] of after.entries()) {
    const kept = matches.get(index);
    if (index > 0) {
      text += kept !== undefined && kept > 0 && matches.get(index - 1) === kept - 1
        ? original.slice(before[kept - 1]!.end, before[kept]!.start)
        : submitted.slice(after[index - 1]!.end, block.start);
    }
    text += kept === undefined ? block.source : before[kept]!.source;
  }
  return `${leading}${text}${trailing}`;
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

function matchedBlocks(before: Block[], after: Block[]): Map<number, number> {
  const matches = new Map<number, number>();
  let head = 0;
  while (head < before.length && head < after.length && before[head]!.key === after[head]!.key) {
    matches.set(head, head);
    head += 1;
  }
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head
    && before[before.length - 1 - tail]!.key === after[after.length - 1 - tail]!.key) {
    matches.set(after.length - 1 - tail, before.length - 1 - tail);
    tail += 1;
  }
  const rows = before.length - head - tail;
  const columns = after.length - head - tail;
  const width = columns + 1;
  const lengths = new Int32Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      lengths[row * width + column] = before[head + row]!.key === after[head + column]!.key
        ? lengths[(row + 1) * width + column + 1]! + 1
        : Math.max(lengths[(row + 1) * width + column]!, lengths[row * width + column + 1]!);
    }
  }
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[head + row]!.key === after[head + column]!.key) {
      matches.set(head + column, head + row);
      row += 1;
      column += 1;
    } else if (lengths[(row + 1) * width + column]! >= lengths[row * width + column + 1]!) {
      row += 1;
    } else {
      column += 1;
    }
  }
  return matches;
}
