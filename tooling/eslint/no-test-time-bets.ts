import type { Rule } from 'eslint';
import type { BinaryExpression, CallExpression, MemberExpression, Node } from 'estree';

type WithParent<T extends Node = Node> = T & { parent?: WithParent };

const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global', 'self']);
const TICK_GLOBALS = new Set(['setImmediate', 'queueMicrotask']);
const PROCESS_MODULES = new Set(['process', 'node:process']);
const SPAWN_COMMANDS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);

const STRING_TIMER_PATTERNS = [
  /\bsetTimeout\b/u,
  /\bsetInterval\b/u,
  /\bStart-Sleep\b/iu,
  /\btimers\/promises\b/u,
  /\bsleep\s+(?:\d|\$|\{|['"])/u,
  /\bsleep\s*\(\s*(?:\d|[A-Za-z_$])/u,
];

const MESSAGES = {
  stringTimer:
    'Do not hide timers or sleeps inside test strings or child-process commands. For an idle child process that the test ends itself, use `IDLE_CHILD_SOURCE` / `spawnIdleChild` (tests/support/idle-process.ts) or `IDLE_PROCESS_SOURCE` / `startIdle` (.claude/skills/verify/tests/support.ts); otherwise coordinate through stdin, events or a state check. See docs/code-guidelines.md, section 時間與非同步.',
  testTick:
    'Do not wait for a single tick (`setImmediate`, `process.nextTick`, `queueMicrotask`) in tests. Await the promise, event or state through `eventually` (tests/support/wait.ts); for pure in-memory promise continuations, use `flushMicrotasks` (tests/support/wait.ts). See docs/code-guidelines.md, section 時間與非同步.',
  elapsedTime:
    'Do not assert elapsed wall-clock time (`Date.now()` or `performance.now()` differences). Inject `Timers` or a deadline/clock and assert the requested delay or state transition instead. See docs/code-guidelines.md, section 時間與非同步.',
} as const;

function propertyName(node: MemberExpression): string | null {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') return node.property.value;
  return null;
}

function isToFakeOption(node: WithParent): boolean {
  const array = node.parent;
  if (!array || array.type !== 'ArrayExpression') return false;
  const prop = array.parent;
  if (!prop || prop.type !== 'Property') return false;
  const keyName = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : null;
  if (keyName !== 'toFake') return false;
  const obj = prop.parent;
  const call = obj?.type === 'ObjectExpression' ? obj.parent : undefined;
  if (!call || call.type !== 'CallExpression') return false;
  return call.callee.type === 'MemberExpression' && propertyName(call.callee) === 'useFakeTimers';
}

function isSpawnSleepCommand(node: WithParent): boolean {
  const call = node.parent;
  if (!call || call.type !== 'CallExpression' || call.arguments[0] !== node) return false;
  const callee = call.callee;
  const name = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' ? propertyName(callee) : null;
  return name !== null && SPAWN_COMMANDS.has(name);
}

function hasStringTimer(text: string): boolean {
  return STRING_TIMER_PATTERNS.some((pattern) => pattern.test(text));
}

export const noStringTimers: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow timers and sleeps inside string or template literals in tests' },
    messages: { stringTimer: MESSAGES.stringTimer },
    schema: [],
  },
  create(context) {
    return {
      Literal(node) {
        if (typeof node.value !== 'string') return;
        const withParent = node as WithParent;
        if (withParent.parent?.type === 'ImportDeclaration') return;
        if (isToFakeOption(withParent)) return;
        if (hasStringTimer(node.value) || (/^sleep(?:\.exe)?$/iu.test(node.value.trim()) && isSpawnSleepCommand(withParent))) {
          context.report({ node, messageId: 'stringTimer' });
        }
      },
      TemplateLiteral(node) {
        const text = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join('${}');
        if (hasStringTimer(text)) context.report({ node, messageId: 'stringTimer' });
      },
    };
  },
};

export const noTestTicks: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow setImmediate, process.nextTick and queueMicrotask in tests outside the named helper' },
    messages: { testTick: MESSAGES.testTick },
    schema: [],
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      ImportDeclaration(node) {
        if (typeof node.source.value !== 'string' || !PROCESS_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : String(specifier.imported.value);
          if (imported === 'nextTick') context.report({ node: specifier, messageId: 'testTick' });
        }
      },
      MemberExpression(node) {
        const name = propertyName(node);
        if (name === 'nextTick' && (
          (node.object.type === 'Identifier' && node.object.name === 'process')
          || (node.object.type === 'MemberExpression' && propertyName(node.object) === 'process')
        )) {
          context.report({ node, messageId: 'testTick' });
        } else if (name !== null && TICK_GLOBALS.has(name) && node.object.type === 'Identifier' && GLOBAL_OBJECTS.has(node.object.name)) {
          context.report({ node, messageId: 'testTick' });
        }
      },
      'Program:exit'(program) {
        const globalScope = sourceCode.getScope(program);
        const implicitGlobals = [...TICK_GLOBALS].flatMap((name) => {
          const variable = globalScope.set.get(name);
          return variable && variable.defs.length === 0 ? variable.references : [];
        });
        const unresolved = globalScope.through.filter((reference) => TICK_GLOBALS.has(reference.identifier.name));
        for (const reference of [...implicitGlobals, ...unresolved]) {
          const inTypeQuery = (reference.identifier as { parent?: { type: string } }).parent?.type === 'TSTypeQuery';
          if (!inTypeQuery) context.report({ node: reference.identifier, messageId: 'testTick' });
        }
      },
    };
  },
};

function isNowCall(node: Node): boolean {
  if (node.type !== 'CallExpression' || node.arguments.length !== 0) return false;
  if (node.callee.type !== 'MemberExpression' || propertyName(node.callee) !== 'now') return false;
  const target = node.callee.object;
  if (target.type === 'Identifier') return target.name === 'Date' || target.name === 'performance';
  if (target.type === 'MemberExpression') {
    const name = propertyName(target);
    return name === 'Date' || name === 'performance';
  }
  return false;
}

function insideExpect(node: WithParent): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'CallExpression' && current.callee.type === 'Identifier' && current.callee.name === 'expect') {
      return true;
    }
  }
  return false;
}

function isElapsedDifference(node: BinaryExpression, nowVars: Set<string>): boolean {
  if (node.operator !== '-') return false;
  const leftNow = isNowCall(node.left) || (node.left.type === 'Identifier' && nowVars.has(node.left.name));
  const rightNow = isNowCall(node.right) || (node.right.type === 'Identifier' && nowVars.has(node.right.name));
  if (leftNow && rightNow) return true;
  if (isNowCall(node.left) && node.right.type !== 'Literal') return true;
  return false;
}

export const noElapsedTimeAssertions: Rule.RuleModule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow asserting elapsed time with Date.now() or performance.now() differences' },
    messages: { elapsedTime: MESSAGES.elapsedTime },
    schema: [],
  },
  create(context) {
    const nowVars = new Set<string>();
    const elapsedVars = new Set<string>();
    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || !node.init) return;
        if (isNowCall(node.init)) nowVars.add(node.id.name);
        else if (node.init.type === 'BinaryExpression' && isElapsedDifference(node.init, nowVars)) elapsedVars.add(node.id.name);
      },
      BinaryExpression(node) {
        if (isElapsedDifference(node, nowVars) && insideExpect(node as WithParent)) {
          context.report({ node, messageId: 'elapsedTime' });
        }
      },
      CallExpression(node: CallExpression) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'expect') return;
        const first = node.arguments[0];
        if (first?.type === 'Identifier' && elapsedVars.has(first.name)) {
          context.report({ node: first, messageId: 'elapsedTime' });
        }
      },
    };
  },
};
