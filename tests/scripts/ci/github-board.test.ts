// Guards the developer, not the user: broken, automated CI issues fail to land on the project board,
// miss items beyond the first page, regress an existing Done/In Progress status back to Todo, or skip
// read-back verification after writing.
import { describe, expect, it } from 'vitest';
import { ensureIssueOnBoard, graphql, requireEnv } from '../../../scripts/ci/github-board.mjs';

type BoardNode = {
  id: string;
  project: { id: string; title: string };
  status: { name: string } | null;
};

type FakeBoardOptions = {
  pages?: BoardNode[][];
  readBackNodes?: BoardNode[];
  addItemResponse?: Partial<BoardNode> & { id: string };
  nodeLookupResponse?: Partial<BoardNode> & { id: string };
  hasTodoOption?: boolean;
  projectMissing?: boolean;
};

function createFakeBoardGraphql(initialNodes: BoardNode[], options: FakeBoardOptions = {}) {
  const calls: Array<{ kind: string; variables: Record<string, string | number | undefined> }> = [];
  let nodes: BoardNode[] = initialNodes.map((node) => ({
    ...node,
    project: { ...node.project },
    status: node.status ? { ...node.status } : null,
  }));
  let hasMutated = false;

  const runGraphql = (query: string, variables: Record<string, string | number | undefined>): unknown => {
    if (query.includes('projectV2(number:')) {
      calls.push({ kind: 'project', variables });
      if (options.projectMissing) return { user: { projectV2: null } };
      return {
        user: {
          projectV2: {
            id: 'PVT_3',
            title: 'XR Collector',
            status: {
              id: 'FIELD_STATUS',
              options: options.hasTodoOption === false
                ? [{ id: 'OPT_PROG', name: 'In Progress' }]
                : [{ id: 'OPT_TODO', name: 'Todo' }, { id: 'OPT_PROG', name: 'In Progress' }],
            },
          },
        },
      };
    }

    if (query.includes('projectItems(first: 20')) {
      calls.push({ kind: 'read_issue', variables });
      if (!hasMutated && options.pages) {
        const pageIndex = variables.cursor ? Number(String(variables.cursor).replace('cursor-', '')) : 0;
        const pageNodes = options.pages[pageIndex] ?? [];
        const hasNextPage = pageIndex + 1 < options.pages.length;
        return {
          repository: {
            issue: {
              id: `ISSUE_${String(variables.number)}`,
              projectItems: {
                nodes: pageNodes,
                pageInfo: { hasNextPage, endCursor: hasNextPage ? `cursor-${pageIndex + 1}` : null },
              },
            },
          },
        };
      }
      const activeNodes = hasMutated && options.readBackNodes ? options.readBackNodes : nodes;
      return {
        repository: {
          issue: {
            id: `ISSUE_${String(variables.number)}`,
            projectItems: {
              nodes: activeNodes,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }

    if (query.includes('addProjectV2ItemById')) {
      calls.push({ kind: 'add_item', variables });
      hasMutated = true;
      const responseItem = options.addItemResponse ?? {
        id: 'ITEM_NEW',
        project: { id: 'PVT_3', title: 'XR Collector' },
        status: null,
      };
      if ('status' in responseItem && 'project' in responseItem && responseItem.project) {
        nodes = [...nodes, { id: responseItem.id, project: responseItem.project, status: responseItem.status ?? null }];
      }
      return { addProjectV2ItemById: { item: responseItem } };
    }

    if (query.includes('... on ProjectV2Item')) {
      calls.push({ kind: 'read_node', variables });
      return { node: options.nodeLookupResponse ?? null };
    }

    if (query.includes('updateProjectV2ItemFieldValue')) {
      calls.push({ kind: 'set_status', variables });
      hasMutated = true;
      nodes = nodes.map((node) => (node.id === variables.item ? { ...node, status: { name: 'Todo' } } : node));
      return { updateProjectV2ItemFieldValue: { projectV2Item: { id: String(variables.item) } } };
    }

    throw new Error(`Unexpected GraphQL query: ${query}`);
  };

  return { runGraphql, calls };
}

describe('requireEnv', () => {
  it('returns the value when present and throws when missing or empty', () => {
    expect(requireEnv('TOKEN', { TOKEN: 'abc' })).toBe('abc');
    expect(() => requireEnv('TOKEN', {})).toThrow('TOKEN is not set');
    expect(() => requireEnv('TOKEN', { TOKEN: '' })).toThrow('TOKEN is not set');
  });
});

describe('graphql', () => {
  it('encodes string variables with -f, numeric variables with -F, skips undefined, and surfaces GraphQL errors', () => {
    const received: Array<{ args: string[]; token: string | undefined }> = [];
    const ok = graphql(
      'query { viewer { login } }',
      { owner: 'derektu', project: 3, cursor: undefined },
      'tok',
      (args: string[], token?: string) => {
        received.push({ args, token });
        return JSON.stringify({ data: { viewer: { login: 'derektu' } } });
      },
    );
    expect(ok).toEqual({ viewer: { login: 'derektu' } });
    expect(received).toEqual([{
      args: ['api', 'graphql', '-f', 'query=query { viewer { login } }', '-f', 'owner=derektu', '-F', 'project=3'],
      token: 'tok',
    }]);

    expect(() => graphql('query { viewer { login } }', {}, 'tok', () => JSON.stringify({
      errors: [{ message: 'Resource not accessible' }],
    }))).toThrow('GitHub GraphQL error: Resource not accessible');
  });
});

describe('ensureIssueOnBoard', () => {
  const baseOptions = {
    token: 'project-token',
    owner: 'derektu',
    projectNumber: 3,
    repository: 'derektu/xr-collector',
  };

  it('adds an unlinked issue to the board, sets Status to Todo, and verifies by reading back', () => {
    const fake = createFakeBoardGraphql([]);
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'Todo', action: 'added' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'add_item', 'set_status', 'read_issue']);
  });

  it('sets Status to Todo without re-adding when the issue is already on the board with empty Status', () => {
    const fake = createFakeBoardGraphql([
      { id: 'ITEM_EXISTING', project: { id: 'PVT_3', title: 'XR Collector' }, status: null },
    ]);
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'Todo', action: 'status_set' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'set_status', 'read_issue']);
    expect(fake.calls[2]?.variables).toMatchObject({ item: 'ITEM_EXISTING', option: 'OPT_TODO' });
  });

  it('preserves a non-empty Status such as In Progress or Done without issuing any write mutation', () => {
    for (const status of ['In Progress', 'Done']) {
      const fake = createFakeBoardGraphql([
        { id: 'ITEM_EXISTING', project: { id: 'PVT_3', title: 'XR Collector' }, status: { name: status } },
      ]);
      const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

      expect(result).toEqual({ projectTitle: 'XR Collector', status, action: 'preserved' });
      expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue']);
    }
  });

  it('preserves an existing Done status returned by addProjectV2ItemById without calling updateProjectV2ItemFieldValue', () => {
    const fake = createFakeBoardGraphql([], {
      addItemResponse: {
        id: 'ITEM_EXISTING_DONE',
        project: { id: 'PVT_3', title: 'XR Collector' },
        status: { name: 'Done' },
      },
    });
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'Done', action: 'preserved' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'add_item']);
    expect(fake.calls.some((call) => call.kind === 'set_status')).toBe(false);
  });

  it('queries the added item node when addProjectV2ItemById omits status and preserves non-empty status', () => {
    const fake = createFakeBoardGraphql([], {
      addItemResponse: { id: 'ITEM_OPAQUE' },
      nodeLookupResponse: {
        id: 'ITEM_OPAQUE',
        project: { id: 'PVT_3', title: 'XR Collector' },
        status: { name: 'In Progress' },
      },
    });
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'In Progress', action: 'preserved' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'add_item', 'read_node']);
  });

  it('matches only the target board id when the issue is also linked to another board', () => {
    const fake = createFakeBoardGraphql([
      { id: 'ITEM_OTHER', project: { id: 'PVT_OTHER', title: 'Other Project' }, status: { name: 'Done' } },
    ]);
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'Todo', action: 'added' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'add_item', 'set_status', 'read_issue']);
  });

  it('paginates through projectItems pages to find the target board item and preserves its status', () => {
    const fake = createFakeBoardGraphql([], {
      pages: [
        [{ id: 'ITEM_OTHER', project: { id: 'PVT_OTHER', title: 'Other Project' }, status: { name: 'Todo' } }],
        [{ id: 'ITEM_PAGE2', project: { id: 'PVT_3', title: 'XR Collector' }, status: { name: 'In Progress' } }],
      ],
    });
    const result = ensureIssueOnBoard(480, { ...baseOptions, runGraphql: fake.runGraphql });

    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'In Progress', action: 'preserved' });
    expect(fake.calls.map((call) => call.kind)).toEqual(['project', 'read_issue', 'read_issue']);
    expect(fake.calls[2]?.variables).toMatchObject({ cursor: 'cursor-1' });
  });

  it('throws when the read-back verification fails on status or project title mismatch', () => {
    const emptyStatus = createFakeBoardGraphql([], {
      readBackNodes: [{ id: 'ITEM_NEW', project: { id: 'PVT_3', title: 'XR Collector' }, status: null }],
    });
    expect(() => ensureIssueOnBoard(480, { ...baseOptions, runGraphql: emptyStatus.runGraphql })).toThrow(
      'the board "XR Collector" shows Status nothing after the update',
    );

    const wrongTitle = createFakeBoardGraphql([], {
      readBackNodes: [{ id: 'ITEM_NEW', project: { id: 'PVT_3', title: 'Wrong Board' }, status: { name: 'Todo' } }],
    });
    expect(() => ensureIssueOnBoard(480, { ...baseOptions, runGraphql: wrongTitle.runGraphql })).toThrow(
      'the board "Wrong Board" shows Status Todo after the update',
    );
  });

  it('throws clear errors when the project or its Todo option cannot be found', () => {
    const missingProject = createFakeBoardGraphql([], { projectMissing: true });
    expect(() => ensureIssueOnBoard(480, { ...baseOptions, runGraphql: missingProject.runGraphql })).toThrow(
      'project 3 of derektu not found',
    );

    const missingTodo = createFakeBoardGraphql([], { hasTodoOption: false });
    expect(() => ensureIssueOnBoard(480, { ...baseOptions, runGraphql: missingTodo.runGraphql })).toThrow(
      'the board has no Status field with a Todo option',
    );
  });

  it('requires PROJECT_TOKEN by default and allows gh default auth only when allowDefaultAuth is enabled', () => {
    const env = {
      PROJECT_OWNER: 'derektu',
      PROJECT_NUMBER: '3',
      GITHUB_REPOSITORY: 'derektu/xr-collector',
    };
    const fakeDefault = createFakeBoardGraphql([]);
    expect(() => ensureIssueOnBoard(480, { env, runGraphql: fakeDefault.runGraphql })).toThrow('PROJECT_TOKEN is not set');

    const receivedTokens: Array<string | undefined> = [];
    const fakeAllowed = createFakeBoardGraphql([]);
    const result = ensureIssueOnBoard(480, {
      env,
      allowDefaultAuth: true,
      runGraphql: (query, variables, token) => {
        receivedTokens.push(token);
        return fakeAllowed.runGraphql(query, variables);
      },
    });
    expect(result).toEqual({ projectTitle: 'XR Collector', status: 'Todo', action: 'added' });
    expect(receivedTokens.every((token) => token === undefined)).toBe(true);

    const explicitTokens: Array<string | undefined> = [];
    const fakeWithToken = createFakeBoardGraphql([]);
    ensureIssueOnBoard(480, {
      env: { ...env, PROJECT_TOKEN: 'explicit-tok' },
      allowDefaultAuth: true,
      runGraphql: (query, variables, token) => {
        explicitTokens.push(token);
        return fakeWithToken.runGraphql(query, variables);
      },
    });
    expect(explicitTokens.every((token) => token === 'explicit-tok')).toBe(true);
  });
});
