import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 10 * 1024 * 1024;
const MAX_BOARD_PAGES = 50;

/**
 * Reads a required environment variable and throws if it is missing or empty.
 * @param {string} name
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function requireEnv(name, env = process.env) {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Runs the GitHub CLI and returns its standard output.
 * @param {string[]} args
 * @param {string} [token]
 * @returns {string}
 */
export function gh(args, token = process.env.GH_TOKEN) {
  const childEnv = token ? { ...process.env, GH_TOKEN: token } : process.env;
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      env: childEnv,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : '';
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`gh ${args.slice(0, 2).join(' ')}: ${stderr || message}`);
  }
}

/**
 * Runs one GitHub GraphQL request through `gh api graphql`.
 * @param {string} query
 * @param {Record<string, string | number | undefined>} variables
 * @param {string} [token]
 * @param {(args: string[], token?: string) => string} [runGh]
 * @returns {Record<string, unknown>}
 */
export function graphql(query, variables, token, runGh = gh) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [name, value] of Object.entries(variables)) {
    if (value === undefined) continue;
    args.push(typeof value === 'number' ? '-F' : '-f', `${name}=${value}`);
  }
  const response = JSON.parse(runGh(args, token));
  if (Array.isArray(response.errors) && response.errors.length > 0) {
    const messages = response.errors.map((entry) => entry?.message ?? String(entry)).join('; ');
    throw new Error(`GitHub GraphQL error: ${messages}`);
  }
  return response.data;
}

// External: GitHub's `user(login).projectV2` resolves a user-owned Project v2 so reading and writing
// only need the `project` token scope, whereas `gh project` also resolves the owner as an organization and requires `read:org`.
const PROJECT_QUERY = `query($owner: String!, $project: Int!) {
  user(login: $owner) {
    projectV2(number: $project) {
      id
      title
      status: field(name: "Status") {
        ... on ProjectV2SingleSelectField {
          id
          options { id name }
        }
      }
    }
  }
}`;

const ISSUE_ITEMS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      id
      projectItems(first: 20, after: $cursor) {
        nodes {
          id
          project { id title }
          status: fieldValueByName(name: "Status") {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

const ADD_ITEM_MUTATION = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
    item {
      id
      project { id title }
      status: fieldValueByName(name: "Status") {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
    }
  }
}`;

const PROJECT_ITEM_NODE_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on ProjectV2Item {
      id
      project { id title }
      status: fieldValueByName(name: "Status") {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
    }
  }
}`;

const UPDATE_STATUS_MUTATION = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: {
    projectId: $project,
    itemId: $item,
    fieldId: $field,
    value: { singleSelectOptionId: $option }
  }) {
    projectV2Item { id }
  }
}`;

function readAllIssueProjectItems(runGraphql, { owner, repo, number, token }) {
  const nodes = [];
  let issueId = null;
  let cursor;

  for (let page = 0; page < MAX_BOARD_PAGES; page += 1) {
    const variables = cursor === undefined
      ? { owner, repo, number }
      : { owner, repo, number, cursor };
    const data = runGraphql(ISSUE_ITEMS_QUERY, variables, token);
    const issue = data?.repository?.issue;
    if (!issue) throw new Error(`issue #${number} in ${owner}/${repo} not found`);
    issueId = issue.id;
    const connection = issue.projectItems;
    if (Array.isArray(connection?.nodes)) nodes.push(...connection.nodes);
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage) return { issueId, nodes };
    if (!pageInfo.endCursor) {
      throw new Error(`issue #${number} projectItems pagination returned hasNextPage without endCursor`);
    }
    cursor = pageInfo.endCursor;
  }

  throw new Error(`issue #${number} exceeded ${MAX_BOARD_PAGES} projectItems pages`);
}

function readItemStatusStrict(item, runGraphql, token) {
  if (item && Object.hasOwn(item, 'status')) {
    return item.status?.name ?? null;
  }
  const nodeData = runGraphql(PROJECT_ITEM_NODE_QUERY, { id: item.id }, token);
  const resolved = nodeData?.node;
  if (!resolved || !Object.hasOwn(resolved, 'status')) {
    throw new Error(`unable to read Status for project item ${item.id}`);
  }
  return resolved.status?.name ?? null;
}

/**
 * Ensures an issue is on the configured GitHub Project v2 board with Status `Todo` unless it already
 * has a non-empty Status on that board, then reads back to verify any write.
 * @param {number} number
 * @param {{
 *   token?: string,
 *   allowDefaultAuth?: boolean,
 *   owner?: string,
 *   projectNumber?: number,
 *   repository?: string,
 *   env?: Record<string, string | undefined>,
 *   runGraphql?: (query: string, variables: Record<string, string | number | undefined>, token?: string) => unknown,
 * }} [options]
 * @returns {{ projectTitle: string, status: string, action: 'preserved' | 'added' | 'status_set' }}
 */
export function ensureIssueOnBoard(number, options = {}) {
  const env = options.env ?? process.env;
  const token = options.token !== undefined
    ? options.token
    : (options.allowDefaultAuth ? (env.PROJECT_TOKEN || undefined) : requireEnv('PROJECT_TOKEN', env));
  const owner = options.owner ?? requireEnv('PROJECT_OWNER', env);
  const projectNumber = options.projectNumber ?? Number(requireEnv('PROJECT_NUMBER', env));
  if (!Number.isInteger(projectNumber) || projectNumber <= 0) {
    throw new Error(`PROJECT_NUMBER must be a positive integer, got: ${String(projectNumber)}`);
  }
  const repository = options.repository ?? requireEnv('GITHUB_REPOSITORY', env);
  const [repoOwner, repoName] = repository.split('/');
  if (!repoOwner || !repoName) {
    throw new Error(`GITHUB_REPOSITORY must be in owner/repo format, got: ${repository}`);
  }
  const runGraphql = options.runGraphql ?? graphql;

  const projectData = runGraphql(PROJECT_QUERY, { owner, project: projectNumber }, token);
  const board = projectData?.user?.projectV2;
  if (!board) throw new Error(`project ${projectNumber} of ${owner} not found`);
  const todo = board.status?.options?.find((option) => option.name === 'Todo');
  if (!board.status?.id || !todo) {
    throw new Error('the board has no Status field with a Todo option');
  }

  const initial = readAllIssueProjectItems(runGraphql, { owner: repoOwner, repo: repoName, number, token });
  const existing = initial.nodes.find((node) => node.project?.id === board.id);
  const existingStatus = existing?.status?.name ?? null;
  if (existing && existingStatus) {
    return { projectTitle: board.title, status: existingStatus, action: 'preserved' };
  }

  let action = 'status_set';
  let itemId = existing?.id;
  if (!itemId) {
    const added = runGraphql(ADD_ITEM_MUTATION, { project: board.id, content: initial.issueId }, token);
    const addedItem = added?.addProjectV2ItemById?.item;
    if (!addedItem?.id) throw new Error(`failed to add issue #${number} to project ${board.title}`);
    const addedStatus = readItemStatusStrict(addedItem, runGraphql, token);
    if (addedStatus) {
      return { projectTitle: board.title, status: addedStatus, action: 'preserved' };
    }
    itemId = addedItem.id;
    action = 'added';
  }

  runGraphql(
    UPDATE_STATUS_MUTATION,
    { project: board.id, item: itemId, field: board.status.id, option: todo.id },
    token,
  );

  const verified = readAllIssueProjectItems(runGraphql, { owner: repoOwner, repo: repoName, number, token });
  const verifiedNode = verified.nodes.find((node) => node.project?.id === board.id);
  const shownTitle = verifiedNode?.project?.title ?? null;
  const shownStatus = verifiedNode?.status?.name ?? null;
  if (!verifiedNode || verifiedNode.project?.id !== board.id || shownTitle !== board.title || shownStatus !== 'Todo') {
    throw new Error(
      `the board "${shownTitle ?? 'unknown'}" shows Status ${shownStatus ?? 'nothing'} after the update`,
    );
  }
  return { projectTitle: board.title, status: shownStatus, action };
}
