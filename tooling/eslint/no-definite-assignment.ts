import type { Rule } from 'eslint';

function hasDefiniteFlag(node: object): boolean {
  return 'definite' in node && node.definite === true;
}

export const noDefiniteAssignment: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow definite assignment assertions (`let x!: T` and class fields `x!: T`)' },
    messages: {
      definiteAssignment:
        'Do not use definite assignment assertions (`let x!: T` or class fields `x!: T`). Initialize the value at declaration or in the constructor, reorder assembly into a linear one-way dependency chain, or declare an explicit nullable type `T | null`. See docs/code-guidelines.md, section 模組與依賴.',
    },
    schema: [],
  },
  create(context) {
    return {
      VariableDeclarator(node) {
        if (hasDefiniteFlag(node)) context.report({ node, messageId: 'definiteAssignment' });
      },
      PropertyDefinition(node) {
        if (hasDefiniteFlag(node)) context.report({ node, messageId: 'definiteAssignment' });
      },
    };
  },
};
