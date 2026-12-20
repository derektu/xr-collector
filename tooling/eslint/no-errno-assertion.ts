import type { Rule } from 'eslint';
import { isAstLike } from './ast-utils.js';

function containsErrnoTypeReference(node: unknown): boolean {
  if (!isAstLike(node)) return false;
  if (node.type === 'TSUnionType' || node.type === 'TSIntersectionType') {
    return 'types' in node && Array.isArray(node.types) && node.types.some(containsErrnoTypeReference);
  }
  if (node.type === 'TSTypeReference') {
    if ('typeName' in node && isAstLike(node.typeName)) {
      const typeName = node.typeName;
      if (typeName.type === 'Identifier' && 'name' in typeName && typeName.name === 'ErrnoException') return true;
      if (
        typeName.type === 'TSQualifiedName'
        && 'right' in typeName
        && isAstLike(typeName.right)
        && typeName.right.type === 'Identifier'
        && 'name' in typeName.right
        && typeName.right.name === 'ErrnoException'
      ) {
        return true;
      }
    }
    const typeArgs = 'typeArguments' in node ? node.typeArguments : 'typeParameters' in node ? node.typeParameters : null;
    if (isAstLike(typeArgs) && 'params' in typeArgs && Array.isArray(typeArgs.params)) {
      return typeArgs.params.some(containsErrnoTypeReference);
    }
  }
  return false;
}

export const noErrnoAssertion: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow casting unknown errors to NodeJS.ErrnoException' },
    messages: {
      errnoAssertion:
        'Do not cast errors to `NodeJS.ErrnoException`. Use `errorCode(error)` from `src/shared/lib/errors.ts`, which safely reads string codes without throwing on non-objects. See docs/code-guidelines.md, section 型別.',
    },
    schema: [],
  },
  create(context) {
    const check = (node: Rule.Node): void => {
      if ('typeAnnotation' in node && containsErrnoTypeReference(node.typeAnnotation)) {
        context.report({ node, messageId: 'errnoAssertion' });
      }
    };
    return {
      TSAsExpression: check,
      TSTypeAssertion: check,
    };
  },
};
