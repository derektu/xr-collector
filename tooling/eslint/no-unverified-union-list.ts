import type { Rule } from 'eslint';
import ts from 'typescript';

interface TypeServices {
  checker: ts.TypeChecker;
  getTsNode(node: unknown): ts.Node | undefined;
}

const VALIDATOR_LIST_ARG_INDEX: Readonly<Record<string, number>> = {
  isOneOf: 1,
  oneOf: 1,
  sqlOneOf: 2,
};

function getTypeServices(sourceCode: Rule.RuleContext['sourceCode']): TypeServices | null {
  const services: unknown = sourceCode.parserServices;
  if (typeof services !== 'object' || services === null) return null;
  if (!('program' in services) || !('esTreeNodeToTSNodeMap' in services)) return null;
  const program: unknown = services.program;
  const nodeMap: unknown = services.esTreeNodeToTSNodeMap;
  if (typeof program !== 'object' || program === null || !('getTypeChecker' in program) || typeof program.getTypeChecker !== 'function') {
    return null;
  }
  if (typeof nodeMap !== 'object' || nodeMap === null || !('get' in nodeMap) || typeof nodeMap.get !== 'function') {
    return null;
  }
  const checker = (program as ts.Program).getTypeChecker();
  const map = nodeMap as WeakMap<object, ts.Node>;
  return {
    checker,
    getTsNode: (node) => (typeof node === 'object' && node !== null ? map.get(node) : undefined),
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

function unwrapTypeNode(typeNode: ts.TypeNode): ts.TypeNode {
  let current = typeNode;
  while (ts.isParenthesizedTypeNode(current)) current = current.type;
  return current;
}

function declaredArrayElementType(typeNode: ts.TypeNode, checker: ts.TypeChecker): ts.Type | null {
  const unwrapped = unwrapTypeNode(typeNode);
  if (ts.isTypeOperatorNode(unwrapped) && unwrapped.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isArrayTypeNode(unwrapped.type)) {
    return checker.getTypeFromTypeNode(unwrapped.type.elementType);
  }
  if (ts.isArrayTypeNode(unwrapped)) {
    return checker.getTypeFromTypeNode(unwrapped.elementType);
  }
  if (
    ts.isTypeReferenceNode(unwrapped)
    && ts.isIdentifier(unwrapped.typeName)
    && (unwrapped.typeName.text === 'ReadonlyArray' || unwrapped.typeName.text === 'Array')
    && unwrapped.typeArguments?.length === 1
  ) {
    const [arg] = unwrapped.typeArguments;
    return arg ? checker.getTypeFromTypeNode(arg) : null;
  }
  return null;
}

function isConstAssertion(expression: ts.AsExpression): boolean {
  return ts.isTypeReferenceNode(expression.type)
    && ts.isIdentifier(expression.type.typeName)
    && expression.type.typeName.text === 'const';
}

function unwrapArrayInitializer(expression: ts.Expression): {
  array: ts.ArrayLiteralExpression;
  satisfiesType: ts.TypeNode | null;
} | null {
  let current = expression;
  let satisfiesType: ts.TypeNode | null = null;
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression;
      continue;
    }
    if (ts.isSatisfiesExpression(current)) {
      satisfiesType ??= current.type;
      current = current.expression;
      continue;
    }
    if (ts.isAsExpression(current) && isConstAssertion(current)) {
      current = current.expression;
      continue;
    }
    break;
  }
  return ts.isArrayLiteralExpression(current) ? { array: current, satisfiesType } : null;
}

function stringLiteralElements(array: ts.ArrayLiteralExpression): Set<string> | null {
  if (array.elements.length === 0) return null;
  const values = new Set<string>();
  for (const element of array.elements) {
    if (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) {
      values.add(element.text);
    } else {
      return null;
    }
  }
  return values;
}

interface UnionListInspection {
  unionMembers: Set<string>;
  literalValues: Set<string>;
  viaSatisfiesOnly: boolean;
}

function inspectUnionListDeclaration(
  decl: ts.VariableDeclaration,
  checker: ts.TypeChecker,
): UnionListInspection | null {
  if (!decl.initializer) return null;
  const unwrapped = unwrapArrayInitializer(decl.initializer);
  if (!unwrapped) return null;
  const literalValues = stringLiteralElements(unwrapped.array);
  if (!literalValues) return null;
  const targetTypeNode = decl.type ?? unwrapped.satisfiesType;
  if (!targetTypeNode) return null;
  const elementType = declaredArrayElementType(targetTypeNode, checker);
  if (!elementType) return null;
  const unionMembers = stringLiteralUnionMembers(elementType);
  if (!unionMembers) return null;
  return { unionMembers, literalValues, viaSatisfiesOnly: decl.type === undefined };
}

export const noUnverifiedUnionList: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow hand-written `readonly Union[] = [...]` arrays for closed string unions that silently drift when union members are added',
    },
    messages: {
      unverifiedUnionList:
        'A hand-written `readonly Union[]` array literal does not fail to compile when a new union member is added. Derive the union from `as const` (`export const LIST = [...] as const; export type T = (typeof LIST)[number]`), derive the array from an exhaustive `{ readonly [K in T]: K }` table via `Object.values(...)`, or use `as const satisfies readonly T[]` strictly for an intentional proper subset. See docs/code-guidelines.md, section 型別.',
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
        if (!tsNode || !ts.isVariableDeclaration(tsNode)) return;
        const info = inspectUnionListDeclaration(tsNode, checker);
        if (info && info.literalValues.size === info.unionMembers.size) {
          context.report({ node, messageId: 'unverifiedUnionList' });
        }
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier') return;
        const listIndex = VALIDATOR_LIST_ARG_INDEX[node.callee.name];
        if (listIndex === undefined) return;
        const listArg = node.arguments[listIndex];
        if (!listArg) return;
        const tsArg = getTsNode(listArg);
        if (!tsArg || !ts.isIdentifier(tsArg)) return;
        let symbol = checker.getSymbolAtLocation(tsArg);
        if (!symbol) return;
        if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        const decl = symbol.valueDeclaration;
        if (!decl || !ts.isVariableDeclaration(decl)) return;
        const info = inspectUnionListDeclaration(decl, checker);
        if (!info || info.viaSatisfiesOnly) return;
        const reportedAtDeclaration = info.literalValues.size === info.unionMembers.size
          && decl.getSourceFile() === tsArg.getSourceFile();
        if (!reportedAtDeclaration) {
          context.report({ node: listArg, messageId: 'unverifiedUnionList' });
        }
      },
    };
  },
};
