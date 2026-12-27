import { createHash } from 'node:crypto';
import { Locale } from 'opencc-js';

export type CharVariantPair = readonly [from: string, to: string];

export interface MappedText {
  text: string;
  originalRange(start: number, end: number): { start: number; end: number };
}

export interface Normalizer {
  readonly id: string;
  normalizeRaw(original: string): string;
  normalize(original: string): string;
  normalizeWithMap(original: string): MappedText;
  foldText(rawNormalized: string): string;
}

interface Unit {
  text: string;
  from: number;
  to: number;
}

const OPENCC_VERSION = '1.4.2';
const SINGLE_HAN = /^\p{Script=Han}$/u;
const graphemes = new Intl.Segmenter('und', { granularity: 'grapheme' });

export function stripComment(line: string): string {
  return line.replace(/(?:^|\s)#.*$/u, '');
}

export function parseCharVariants(text: string): CharVariantPair[] {
  const pairs: CharVariantPair[] = [];
  const seenFrom = new Map<string, number>();

  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const lineNo = index + 1;
    const line = stripComment(rawLine).trim();
    if (line === '') continue;
    const parts = line.split(/\s+/u);
    const from = parts[0];
    const to = parts[1];
    if (parts.length !== 2 || from === undefined || to === undefined) {
      throw new Error(`Char variants line ${lineNo} must be two single Han characters: ${rawLine}`);
    }
    const normFrom = from.normalize('NFKC');
    const normTo = to.normalize('NFKC');
    if (!SINGLE_HAN.test(normFrom) || !SINGLE_HAN.test(normTo)) {
      throw new Error(`Char variants line ${lineNo} must contain two single Han characters: ${rawLine}`);
    }
    if (normFrom === normTo) {
      throw new Error(`Char variants line ${lineNo} maps a character to itself: ${rawLine}`);
    }
    const previousLine = seenFrom.get(normFrom);
    if (previousLine !== undefined) {
      throw new Error(`Char variants line ${lineNo} duplicates "${from}" (already defined on line ${previousLine}): ${rawLine}`);
    }
    seenFrom.set(normFrom, lineNo);
    pairs.push([normFrom, normTo]);
  }
  return pairs;
}

export function createNormalizer(charVariants: readonly CharVariantPair[] = []): Normalizer {
  const map = buildCharMap(charVariants);
  const serialized = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([from, to]) => `${from}>${to}`)
    .join('\n');
  const tableHash = createHash('sha256').update(serialized).digest('hex').slice(0, 16);
  const id = `nfkc,lower,charfold,space/opencc-js@${OPENCC_VERSION}/${tableHash}`;

  const foldText = (text: string): string => {
    let out = '';
    for (const ch of text) out += map.get(ch) ?? ch;
    return out;
  };

  const normalizeRaw = (original: string): string =>
    original
      .normalize('NFKC')
      .replace(/[A-Z]/gu, (letter) => letter.toLowerCase())
      .replace(/\p{White_Space}+/gu, ' ')
      .replace(/^ | $/gu, '');

  const normalizeText = (original: string): string =>
    foldText(
      original
        .normalize('NFKC')
        .replace(/[A-Z]/gu, (letter) => letter.toLowerCase()),
    )
      .replace(/\p{White_Space}+/gu, ' ')
      .replace(/^ | $/gu, '');

  const normalizeWithMapText = (original: string): MappedText => {
    const units: Unit[] = [];
    for (const { segment, index } of graphemes.segment(original)) {
      const unified = segment.normalize('NFKC').replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
      for (const ch of unified) {
        units.push({ text: map.get(ch) ?? ch, from: index, to: index + segment.length });
      }
    }
    const collapsed = collapseWhitespace(units);

    const starts: number[] = [];
    let length = 0;
    for (const unit of collapsed) {
      starts.push(length);
      length += unit.text.length;
    }
    return {
      text: collapsed.map((unit) => unit.text).join(''),
      originalRange(start, end) {
        const firstIndex = Math.max(0, lastAtOrBefore(starts, start));
        const lastIndex = Math.max(firstIndex, lastAtOrBefore(starts, end - 1));
        return span(collapsed.slice(firstIndex, lastIndex + 1));
      },
    };
  };

  return { id, normalizeRaw, normalize: normalizeText, normalizeWithMap: normalizeWithMapText, foldText };
}

export const defaultNormalizer = createNormalizer();

function dictStringAt(chain: unknown, groupIndex: number, dictIndex: number): string | null {
  if (!Array.isArray(chain)) return null;
  const group: unknown = chain[groupIndex];
  if (!Array.isArray(group)) return null;
  const dict: unknown = group[dictIndex];
  return typeof dict === 'string' ? dict : null;
}

function buildCharMap(extraVariants: readonly CharVariantPair[]): Map<string, string> {
  const base = new Map<string, string>();

  // External: opencc-js@1.4.2 exposes its embedded dictionaries under Locale.configs.<name>.{normalizationChain,conversionChain}.
  const t2sConfig = Locale.configs.t2s;
  if (!t2sConfig) throw new Error('opencc-js has no t2s configuration.');
  const t2sNorm = dictStringAt('normalizationChain' in t2sConfig ? t2sConfig.normalizationChain : undefined, 0, 0);
  if (!t2sNorm) throw new Error('opencc-js has no t2s normalization table.');
  for (const pair of t2sNorm.split('|')) {
    if (!pair) continue;
    const [from, to] = pair.split(' ');
    if (from && to && [...from].length === 1 && [...to].length === 1 && from !== to) base.set(from, to);
  }

  const tsChars = dictStringAt(t2sConfig.conversionChain, 0, 1);
  if (!tsChars) throw new Error('opencc-js has no t2s character table.');
  for (const pair of tsChars.split('|')) {
    if (!pair) continue;
    const [from, to] = pair.split(' ');
    if (from && to && [...from].length === 1 && [...to].length === 1 && from !== to) base.set(from, to);
  }

  const t2twConfig = Locale.configs.t2tw;
  const twVariants = t2twConfig ? dictStringAt(t2twConfig.conversionChain, 0, 1) : null;
  if (!twVariants) throw new Error('opencc-js has no t2tw variant table.');
  for (const pair of twVariants.split('|')) {
    if (!pair) continue;
    const [left, right] = pair.split(' ');
    if (!left || !right || [...left].length !== 1 || [...right].length !== 1) continue;
    const leftTarget = resolveFixed(base, left);
    const rightTarget = resolveFixed(base, right);
    if (leftTarget !== rightTarget) {
      const leftMapped = base.has(left);
      const rightMapped = base.has(right);
      const canonical = leftMapped && !rightMapped ? leftTarget : !leftMapped && rightMapped ? rightTarget : leftTarget;
      if (leftTarget !== canonical) base.set(leftTarget, canonical);
      if (rightTarget !== canonical) base.set(rightTarget, canonical);
    }
  }

  const raw = new Map(base);
  const assignedBaseKeys = new Map<string, string>();
  for (const [rawFrom, rawTo] of extraVariants) {
    const from = rawFrom.normalize('NFKC');
    const to = rawTo.normalize('NFKC');
    if (!SINGLE_HAN.test(from) || !SINGLE_HAN.test(to)) {
      throw new Error(`Char variant pair must contain two single Han characters: "${rawFrom}" -> "${rawTo}".`);
    }
    if (from === to) {
      throw new Error(`Char variant pair maps a character to itself: "${rawFrom}".`);
    }
    const baseFromKey = resolveFixed(base, from);
    const baseToKey = resolveFixed(base, to);
    const existingTarget = assignedBaseKeys.get(baseFromKey);
    if (existingTarget !== undefined && existingTarget !== baseToKey) {
      throw new Error(`Char variant pair conflict: "${rawFrom}" folds to a key already mapped to a different target.`);
    }
    assignedBaseKeys.set(baseFromKey, baseToKey);
    const fromTarget = resolveFixed(raw, from);
    const toTarget = resolveFixed(raw, to);
    if (fromTarget !== toTarget) raw.set(fromTarget, toTarget);
  }

  const closed = new Map<string, string>();
  for (const key of raw.keys()) {
    const target = resolveFixed(raw, key);
    if (target !== key) closed.set(key, target);
  }
  return closed;
}

function resolveFixed(map: Map<string, string>, start: string): string {
  let current = start;
  const seen = new Set<string>([current]);
  for (;;) {
    const next = map.get(current);
    if (next === undefined || next === current || seen.has(next)) break;
    seen.add(next);
    current = next;
  }
  return current;
}

function collapseWhitespace(units: Unit[]): Unit[] {
  const output: Unit[] = [];
  let run: Unit[] = [];
  for (const unit of units) {
    if (/^\p{White_Space}$/u.test(unit.text)) {
      run.push(unit);
      continue;
    }
    if (run.length > 0 && output.length > 0) {
      const { start, end } = span(run);
      output.push({ text: ' ', from: start, to: end });
    }
    run = [];
    output.push(unit);
  }
  return output;
}

function span(units: Unit[]): { start: number; end: number } {
  return {
    start: units.reduce((least, unit) => Math.min(least, unit.from), Infinity),
    end: units.reduce((most, unit) => Math.max(most, unit.to), -Infinity),
  };
}

function lastAtOrBefore(sorted: number[], target: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const value = sorted[middle];
    if (value !== undefined && value <= target) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}
