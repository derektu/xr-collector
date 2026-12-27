import { stripComment, type Normalizer } from './search-normalization.js';

export type AliasDefinition =
  | { kind: 'group'; terms: string[] }
  | { kind: 'oneway'; from: string; to: string[] };

export interface AliasExpander {
  readonly protectedTerms: readonly string[];
  expandFragment(rawFragment: string, foldedFragment: string): string[];
}

interface CompiledRule {
  from: string;
  expandTo: string[];
  matchRaw: boolean;
}

const PURE_HAN = /^\p{Script=Han}+$/u;
const MAX_VARIANTS_PER_FRAGMENT = 16;

export function parseAliases(text: string): AliasDefinition[] {
  const definitions: AliasDefinition[] = [];
  const seenInputs = new Map<string, number>();

  const claimInput = (term: string, lineNo: number, rawLine: string) => {
    const previous = seenInputs.get(term);
    if (previous !== undefined) {
      throw new Error(`Aliases line ${lineNo} duplicates input term "${term}" (already defined on line ${previous}): ${rawLine}`);
    }
    seenInputs.set(term, lineNo);
  };

  for (const [index, rawLine] of text.split(/\r?\n/u).entries()) {
    const lineNo = index + 1;
    const line = stripComment(rawLine).trim();
    if (line === '') continue;

    if (line.includes('->')) {
      const parts = line.split('->').map((part) => part.trim());
      const left = parts[0];
      const right = parts[1];
      if (parts.length !== 2 || !left || !right || /\s/u.test(left)) {
        throw new Error(`Aliases line ${lineNo} one-way rule must be "term -> target ...": ${rawLine}`);
      }
      const normLeft = left.normalize('NFKC');
      if (!PURE_HAN.test(normLeft)) {
        throw new Error(`Aliases line ${lineNo} left term must be pure Han characters: "${left}"`);
      }
      const targets = right.split(/\s+/u).filter(Boolean).map((term) => term.normalize('NFKC'));
      if (targets.length === 0) throw new Error(`Aliases line ${lineNo} has no target terms: ${rawLine}`);
      for (const target of targets) {
        if (!PURE_HAN.test(target)) {
          throw new Error(`Aliases line ${lineNo} target term must be pure Han characters: "${target}"`);
        }
      }
      claimInput(normLeft, lineNo, rawLine);
      definitions.push({ kind: 'oneway', from: normLeft, to: targets });
    } else {
      const terms = line.split(/\s+/u).filter(Boolean).map((term) => term.normalize('NFKC'));
      if (terms.length < 2) {
        throw new Error(`Aliases line ${lineNo} bidirectional group requires at least two terms: ${rawLine}`);
      }
      for (const term of terms) {
        if (!PURE_HAN.test(term)) {
          throw new Error(`Aliases line ${lineNo} term must be pure Han characters: "${term}"`);
        }
      }
      for (const term of new Set(terms)) claimInput(term, lineNo, rawLine);
      definitions.push({ kind: 'group', terms });
    }
  }
  return definitions;
}

export function createAliasExpander(normalizer: Normalizer, definitions: readonly AliasDefinition[] = []): AliasExpander {
  const rules: CompiledRule[] = [];
  const protectedSet = new Set<string>();
  const groupInputs = new Set<string>();
  const onewayRawInputs = new Set<string>();
  const onewayFoldedInputs = new Set<string>();

  for (const definition of definitions) {
    if (definition.kind === 'group') {
      if (definition.terms.length < 2) {
        throw new Error('Alias bidirectional group requires at least two terms.');
      }
      for (const term of definition.terms) {
        validateHanTerm(term);
        protectedSet.add(term);
      }
      const foldedGroup = [...new Set(definition.terms.map((term) => normalizer.normalize(term)))];
      for (const folded of foldedGroup) {
        if (groupInputs.has(folded) || onewayFoldedInputs.has(folded)) {
          throw new Error(`Alias rule conflict: term "${folded}" appears in multiple rules.`);
        }
        groupInputs.add(folded);
      }
      if (foldedGroup.length < 2) continue;
      for (const term of foldedGroup) {
        rules.push({ from: term, expandTo: foldedGroup.filter((other) => other !== term), matchRaw: false });
      }
    } else {
      validateHanTerm(definition.from);
      if (definition.to.length === 0) throw new Error(`One-way alias rule has no target terms: "${definition.from}".`);
      protectedSet.add(definition.from);
      for (const target of definition.to) {
        validateHanTerm(target);
        protectedSet.add(target);
      }
      const rawFrom = normalizer.normalizeRaw(definition.from);
      const foldedFrom = normalizer.foldText(rawFrom);
      if (onewayRawInputs.has(rawFrom) || groupInputs.has(foldedFrom)) {
        throw new Error(`Alias rule conflict: input term "${definition.from}" appears in multiple rules.`);
      }
      onewayRawInputs.add(rawFrom);
      onewayFoldedInputs.add(foldedFrom);
      const targets = [...new Set(definition.to.map((target) => normalizer.normalize(target)).filter((target) => target !== foldedFrom))];
      if (targets.length === 0) continue;
      rules.push({ from: rawFrom, expandTo: targets, matchRaw: true });
    }
  }

  rules.sort((a, b) => [...b.from].length - [...a.from].length);

  return {
    protectedTerms: [...protectedSet],
    expandFragment(rawFragment, foldedFragment) {
      if (rules.length === 0) return [foldedFragment];
      const rawChars = [...rawFragment];
      const foldedChars = [...foldedFragment];
      const segments: Array<{ options: string[] }> = [];
      let cursor = 0;

      while (cursor < foldedChars.length) {
        let matched: { len: number; options: string[] } | null = null;
        for (const rule of rules) {
          const len = [...rule.from].length;
          if (cursor + len > foldedChars.length) continue;
          if (rule.matchRaw) {
            if (rawChars.slice(cursor, cursor + len).join('') === rule.from) {
              const base = foldedChars.slice(cursor, cursor + len).join('');
              matched = { len, options: [...new Set([base, ...rule.expandTo])] };
              break;
            }
          } else if (foldedChars.slice(cursor, cursor + len).join('') === rule.from) {
            matched = { len, options: [...new Set([rule.from, ...rule.expandTo])] };
            break;
          }
        }
        if (matched) {
          segments.push({ options: matched.options });
          cursor += matched.len;
        } else {
          const ch = foldedChars[cursor];
          if (ch !== undefined) {
            const prev = segments.at(-1);
            if (prev && prev.options.length === 1 && prev.options[0] !== undefined) prev.options[0] += ch;
            else segments.push({ options: [ch] });
          }
          cursor += 1;
        }
      }

      if (segments.every((segment) => segment.options.length === 1)) return [foldedFragment];

      let results: string[] = [''];
      for (const segment of segments) {
        const next: string[] = [];
        for (const prefix of results) {
          for (const option of segment.options) {
            next.push(prefix + option);
            if (next.length >= MAX_VARIANTS_PER_FRAGMENT) break;
          }
          if (next.length >= MAX_VARIANTS_PER_FRAGMENT) break;
        }
        results = next;
      }

      return [...new Set([foldedFragment, ...results])].slice(0, MAX_VARIANTS_PER_FRAGMENT);
    },
  };
}

function validateHanTerm(term: string): void {
  const normalized = term.normalize('NFKC');
  if (!PURE_HAN.test(normalized)) {
    throw new Error(`Alias rule accepts only pure Han terms: "${term}".`);
  }
}
