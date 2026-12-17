import type { Rule } from 'eslint';

interface AstLike {
  type: string;
}

function isAstLike(value: unknown): value is AstLike {
  return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}

function isConstAssertion(node: AstLike): boolean {
  if (
    (node.type !== 'TSAsExpression' && node.type !== 'TSTypeAssertion')
    || !('typeAnnotation' in node)
    || !isAstLike(node.typeAnnotation)
  ) {
    return false;
  }
  const annotation = node.typeAnnotation;
  if (annotation.type !== 'TSTypeReference' || !('typeName' in annotation) || !isAstLike(annotation.typeName)) return false;
  const typeName = annotation.typeName;
  return typeName.type === 'Identifier' && 'name' in typeName && typeName.name === 'const';
}

function isTypeAssertion(node: AstLike): boolean {
  return (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion') && !isConstAssertion(node);
}

export const noDoubleAssertion: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow chained type assertions such as `x as unknown as T`' },
    messages: {
      doubleAssertion:
        'Do not chain type assertions (such as `x as unknown as T`). Narrow unknown or external data with a type guard or parser function, or adjust the types so they are directly compatible. See docs/code-guidelines.md, section 型別.',
    },
    schema: [],
  },
  create(context) {
    const check = (node: Rule.Node): void => {
      if (!isTypeAssertion(node)) return;
      const inner = 'expression' in node && isAstLike(node.expression) ? node.expression : null;
      if (inner && isTypeAssertion(inner)) context.report({ node, messageId: 'doubleAssertion' });
    };
    return {
      TSAsExpression: check,
      TSTypeAssertion: check,
    };
  },
};
