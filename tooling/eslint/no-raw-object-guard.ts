import type { Rule } from 'eslint';
import { isAstLike } from './ast-utils.js';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);

function isTypeofExpression(node: unknown): boolean {
  return isAstLike(node) && node.type === 'UnaryExpression' && 'operator' in node && node.operator === 'typeof';
}

function isObjectLiteral(node: unknown): boolean {
  return isAstLike(node) && node.type === 'Literal' && 'value' in node && node.value === 'object';
}

export const noRawObjectGuard: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow hand-written `typeof x === "object"` checks outside approved low-level helpers' },
    messages: {
      rawObjectGuard:
        'Use `isRecord(value)` from `src/shared/lib/records.ts` instead of hand-writing `typeof x === "object"` (which easily misses `null` or `Array` checks). See docs/code-guidelines.md, section 型別.',
    },
    schema: [],
  },
  create(context) {
    return {
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return;
        const matched =
          (isTypeofExpression(node.left) && isObjectLiteral(node.right))
          || (isObjectLiteral(node.left) && isTypeofExpression(node.right));
        if (matched) context.report({ node, messageId: 'rawObjectGuard' });
      },
    };
  },
};
