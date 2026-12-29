import type { Rule } from 'eslint';
import ts from 'typescript';

interface TypeServices {
  checker: ts.TypeChecker;
  getTsNode(node: unknown): ts.Node | undefined;
}

function getTypeServices(sourceCode: Rule.RuleContext['sourceCode']): TypeServices | null {
  const services: unknown = sourceCode.parserServices;
  if (typeof services !== 'object' || services === null || !('program' in services) || !('esTreeNodeToTSNodeMap' in services)) return null;
  const program = services.program as ts.Program | null | undefined;
  const nodeMap = services.esTreeNodeToTSNodeMap as WeakMap<object, ts.Node> | null | undefined;
  if (!program || typeof program.getTypeChecker !== 'function' || !nodeMap || typeof nodeMap.get !== 'function') return null;
  return {
    checker: program.getTypeChecker(),
    getTsNode: (node) => (typeof node === 'object' && node !== null ? nodeMap.get(node) : undefined),
  };
}

function stringLiteralUnionMembers(type: ts.Type): Set<string> | null {
  if (!type.isUnion() || type.types.length < 2) return null;
  const members = new Set<string>();
  for (const part of type.types) {
    if (!part.isStringLiteral()) return null;
    members.add(part.value);
  }
  return members;
}

function isConstAssertion(expression: ts.AsExpression): boolean {
  return ts.isTypeReferenceNode(expression.type)
    && ts.isIdentifier(expression.type.typeName)
    && expression.type.typeName.text === 'const';
}

function unwrapArrayInitializer(expression: ts.Expression): { array: ts.ArrayLiteralExpression; satisfiesType: ts.TypeNode | null } | null {
  let current = expression;
  let satisfiesType: ts.TypeNode | null = null;
  while (true) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isSatisfiesExpression(current)) {
      satisfiesType ??= current.type;
      current = current.expression;
    } else if (ts.isAsExpression(current) && isConstAssertion(current)) current = current.expression;
    else break;
  }
  return ts.isArrayLiteralExpression(current) ? { array: current, satisfiesType } : null;
}

function stringLiteralElements(array: ts.ArrayLiteralExpression): Set<string> | null {
  if (array.elements.length === 0) return null;
  const values = new Set<string>();
  for (const element of array.elements) {
    if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) values.add(element.text);
    else return null;
  }
  return values;
}

export const noUnverifiedUnionList: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow hand-written `readonly Union[] = [...]` arrays for closed string unions that silently drift when union members are added' },
    messages: {
      unverifiedUnionList:
        'A hand-written `readonly Union[]` array literal does not fail to compile when a new union member is added. Derive the union from `as const` (`export const LIST = [...] as const; export type T = (typeof LIST)[number]`), derive the array from an exhaustive `{ readonly [K in T]: K }` table via `Object.values(...)`, or keep only an intentional proper subset. See docs/code-guidelines.md, section 型別.',
    },
    schema: [],
  },
  create(context) {
    const services = getTypeServices(context.sourceCode);
    if (!services) return {};
    const { checker, getTsNode } = services;
    return {
      VariableDeclarator(node) {
        const tsNode = getTsNode(node);
        if (!tsNode || !ts.isVariableDeclaration(tsNode) || !tsNode.initializer) return;
        const unwrapped = unwrapArrayInitializer(tsNode.initializer);
        if (!unwrapped) return;
        const literalValues = stringLiteralElements(unwrapped.array);
        const targetTypeNode = tsNode.type ?? unwrapped.satisfiesType;
        if (!literalValues || !targetTypeNode) return;
        const declaredType = checker.getTypeFromTypeNode(targetTypeNode);
        if (!checker.isArrayType(declaredType)) return;
        const elementType = checker.getIndexTypeOfType(declaredType, ts.IndexKind.Number);
        const unionMembers = elementType ? stringLiteralUnionMembers(elementType) : null;
        if (unionMembers && literalValues.size === unionMembers.size) {
          context.report({ node, messageId: 'unverifiedUnionList' });
        }
      },
    };
  },
};
