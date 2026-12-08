// The real GitHub port, over Octokit. Reads: REST, plus one GraphQL query per
// repo for the Ticket graph (labels, sub-issues, dependencies, linked PRs), with
// a REST conditional request in front so an unchanged repo costs one 304.
// Writes: REST, except "ready for review", which only GraphQL offers.
// The token is the user's `gh auth token`, held in memory by Octokit alone: it is
// never written, logged or put in an error (Octokit redacts it from errors).
import { Octokit } from '@octokit/core';
import type {
  Blocker,
  ChangeProbe,
  ChecksState,
  FailedJob,
  GitHub,
  Issue,
  IssueRef,
  MergeMethod,
  MergePolicy,
  PullRequestChecks,
  PullRequestRead,
  RequiredCheck,
  NewIssue,
  NewPullRequest,
  RepoInfo,
  RepoSnapshot,
} from './github.ts';
import { IssueNotFound, PullRequestHeadChanged } from './github.ts';

type RepoRef = Omit<IssueRef, 'number'>;

// ---- The change probe ------------------------------------------------------

// The repo's most recently updated issue or PR (the issues list includes PRs).
// Any edit to any issue or PR moves it to the top, so the answer's ETag changes;
// the query never varies, so an unchanged repo answers 304.
const PROBE_QUERY = { state: 'all', sort: 'updated', direction: 'desc', per_page: 1 } as const;

export function probeOutcome(previous: string | null, answer: { status: number; etag: string | undefined }): ChangeProbe {
  if (answer.status === 304) return { changed: false, etag: previous ?? '' };
  const etag = answer.etag ?? '';
  return { changed: previous === null || etag === '' || etag !== previous, etag };
}

// ---- The repo read (GraphQL) -----------------------------------------------

type GqlRepo = { name: string; owner: { login: string } };
type GqlRef = { number: number; repository: GqlRepo };
type PageInfo = { hasNextPage: boolean; endCursor: string | null };
// A nested connection; `pageInfo` says whether more pages follow.
type Connection<T> = { pageInfo?: PageInfo; nodes: T[] };
type GqlIssue = {
  id?: string;
  number: number;
  state: 'OPEN' | 'CLOSED';
  labels: Connection<{ name: string }>;
  parent: GqlRef | null;
  subIssues: Connection<GqlRef>;
  blockedBy: Connection<GqlRef>;
};
type GqlPullRequest = {
  id?: string;
  number: number;
  title: string;
  headRefName: string;
  headRepository?: GqlRepo | null;
  baseRefName: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  closingIssuesReferences: Connection<GqlRef>;
};
type GqlRepoPage = {
  issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlIssue[] };
  pullRequests?: { nodes: GqlPullRequest[] };
};

const REF = 'number repository { name owner { login } }';
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';

// The rest of one node's nested connection, page by page.
const NESTED_SELECTION = { labels: 'name', subIssues: REF, blockedBy: REF, closingIssuesReferences: REF } as const;
type NestedField = keyof typeof NESTED_SELECTION;
const moreOf = (field: NestedField, type: 'Issue' | 'PullRequest') => `
query More($id: ID!, $after: String) {
  node(id: $id) { ... on ${type} { conn: ${field}(first: 100, after: $after) { ${PAGE_INFO} nodes { ${NESTED_SELECTION[field]} } } } }
}`;

// Open issues (Tickets live on them) and the 100 most recently updated PRs of any
// state, newest first: a PR merged since the last read is among the newest.
const READ_REPO = `
query ReadRepo($owner: String!, $name: String!, $issuesAfter: String, $withPullRequests: Boolean!) {
  repository(owner: $owner, name: $name) {
    issues(first: 50, after: $issuesAfter, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        number
        state
        labels(first: 30) { ${PAGE_INFO} nodes { name } }
        parent { ${REF} }
        subIssues(first: 50) { ${PAGE_INFO} nodes { ${REF} } }
        blockedBy(first: 25) { ${PAGE_INFO} nodes { ${REF} } }
      }
    }
    pullRequests(first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) @include(if: $withPullRequests) {
      nodes {
        id
        number
        title
        headRefName
        headRepository { name owner { login } }
        baseRefName
        state
        closingIssuesReferences(first: 10) { ${PAGE_INFO} nodes { ${REF} } }
      }
    }
  }
}`;

const ref = (node: GqlRef): IssueRef => ({ owner: node.repository.owner.login, name: node.repository.name, number: node.number });

export function snapshotFromGraphQL(page: GqlRepoPage): RepoSnapshot {
  return {
    issues: page.issues.nodes.map((issue) => ({
      number: issue.number,
      state: issue.state === 'OPEN' ? 'open' : 'closed',
      labels: issue.labels.nodes.map((label) => label.name),
      parent: issue.parent && ref(issue.parent),
      subIssues: issue.subIssues.nodes.map(ref),
      blockedBy: issue.blockedBy.nodes.map(ref),
    })),
    pullRequests: (page.pullRequests?.nodes ?? []).map((pr) => ({
      number: pr.number,
      title: pr.title,
      head: pr.headRefName,
      headRepo: pr.headRepository ? { owner: pr.headRepository.owner.login, name: pr.headRepository.name } : null,
      base: pr.baseRefName,
      state: pr.state === 'MERGED' ? 'merged' : pr.state === 'OPEN' ? 'open' : 'closed',
      closingIssues: pr.closingIssuesReferences.nodes.map(ref),
    })),
  };
}

const PR_ROLLUP = `
query PullRequestRollup($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
  }
}`;

// ---- Blockers (GraphQL) ----------------------------------------------------

type GqlBlocker = GqlRef & {
  state: 'OPEN' | 'CLOSED';
  timelineItems: { nodes: { closer?: { __typename: string; merged?: boolean } | null }[] };
};

// Each blocker with who closed it last: a blocker is done only once a merged PR closed it.
const GET_BLOCKERS = `
query GetBlockers($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      blockedBy(first: 50, after: $after) {
        ${PAGE_INFO}
        nodes {
          ${REF}
          state
          timelineItems(itemTypes: [CLOSED_EVENT], last: 1) {
            nodes { ... on ClosedEvent { closer { __typename ... on PullRequest { merged } } } }
          }
        }
      }
    }
  }
}`;

export function blockersFromGraphQL(issue: { blockedBy: { nodes: GqlBlocker[] } }): Blocker[] {
  return issue.blockedBy.nodes.map((node) => {
    const closer = node.timelineItems.nodes.at(-1)?.closer;
    const merged = node.state === 'CLOSED' && closer?.__typename === 'PullRequest' && closer.merged === true;
    return { ...ref(node), merged };
  });
}

// ---- CI --------------------------------------------------------------------

export type CheckRun = {
  id: number;
  name: string;
  status: string; // queued | in_progress | completed | waiting | requested | pending
  conclusion: string | null;
  app: { slug: string; id?: number } | null;
  output: { title: string | null; summary: string | null };
};
// GitHub's combined status: `state` aggregates every status on the commit,
// whatever page of `statuses` came with it.
type CombinedStatus = { state: string; total_count: number };

const PASSED = new Set(['success', 'neutral', 'skipped']);

const failed = (run: CheckRun) => run.status === 'completed' && !PASSED.has(run.conclusion ?? '');

export function failedCheckRuns(runs: CheckRun[]): CheckRun[] {
  return runs.filter(failed);
}

// `none`: the commit has no checks or statuses at all (yet). `runs`: every page.
export function checksState(runs: CheckRun[], combined: CombinedStatus): ChecksState {
  const statuses = combined.total_count > 0;
  if (runs.some(failed) || (statuses && (combined.state === 'failure' || combined.state === 'error'))) return 'failure';
  if (runs.length === 0 && !statuses) return 'none';
  if (runs.some((run) => run.status !== 'completed') || (statuses && combined.state !== 'success')) return 'pending';
  return 'success';
}

// ---- Merge policy ------------------------------------------------------------
// Conservative by design: the Orchestrator merges only where it understands every
// rule on the base and none of them asks for a human.

type RepoMergeSettings = { allow_squash_merge?: boolean; allow_rebase_merge?: boolean; allow_merge_commit?: boolean };
type Flag = { enabled?: boolean };
// `unprotected`: GitHub answered "Branch not protected". `unreadable`: any other error.
type ProtectionRead = 'unprotected' | 'unreadable' | Record<string, unknown>;
type Rule = { type: string; parameters?: { allowed_merge_methods?: string[] } & Record<string, unknown> };
type RulesRead = 'unreadable' | Rule[];

// Classic protection settings that ask nothing of a human (a merge either meets them
// or GitHub refuses it). `required_pull_request_reviews` is absent on purpose: any
// review setting at all, whatever its count or flags, needs a human.
const CLASSIC_NO_HUMAN = new Set([
  'url', 'required_status_checks', 'enforce_admins', 'required_linear_history', 'allow_force_pushes',
  'allow_deletions', 'block_creations', 'required_conversation_resolution', 'required_signatures',
  'allow_fork_syncing', 'restrictions', 'lock_branch',
]);
// Ruleset rule types that ask nothing of a human. Any other type (pull_request,
// merge_queue, update, required_deployments, or one GitHub adds later) needs one.
const RULES_NO_HUMAN = new Set([
  'required_status_checks', 'non_fast_forward', 'deletion', 'creation', 'required_linear_history',
]);
const PREFERRED: MergeMethod[] = ['squash', 'rebase', 'merge'];

export function mergePolicy(repo: RepoMergeSettings, protection: ProtectionRead, rules: RulesRead): Omit<MergePolicy, 'requiredChecks'> {
  // Strict: the PR must be up to date with the base before merging.
  const strict = (typeof protection === 'object' && (protection.required_status_checks as { strict?: boolean } | undefined)?.strict === true)
    || (Array.isArray(rules) && rules.some((rule) => rule.type === 'required_status_checks' && rule.parameters?.strict_required_status_checks_policy === true));
  const allowed = new Set<MergeMethod>();
  if (repo.allow_squash_merge) allowed.add('squash');
  if (repo.allow_rebase_merge) allowed.add('rebase');
  if (repo.allow_merge_commit) allowed.add('merge');
  let requiresApproval = protection === 'unreadable' || rules === 'unreadable';

  if (typeof protection === 'object') {
    for (const key of Object.keys(protection)) if (!CLASSIC_NO_HUMAN.has(key)) requiresApproval = true;
    if ((protection.lock_branch as Flag | undefined)?.enabled) requiresApproval = true;
    // Signed commits required: GitHub's rebase merge doesn't sign, and a bypass-capable
    // token could put unsigned commits on the base. A human merges (no method is safe-picked).
    if ((protection.required_signatures as Flag | undefined)?.enabled) requiresApproval = true;
    // Resolving review conversations is a human's job.
    if ((protection.required_conversation_resolution as Flag | undefined)?.enabled) requiresApproval = true;
    if ((protection.required_linear_history as Flag | undefined)?.enabled) allowed.delete('merge');
  }
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!RULES_NO_HUMAN.has(rule.type)) requiresApproval = true;
      if (rule.type === 'required_linear_history') allowed.delete('merge');
      const methods = rule.parameters?.allowed_merge_methods;
      if (methods) for (const method of [...allowed]) if (!methods.includes(method)) allowed.delete(method);
    }
  }
  return { method: PREFERRED.find((m) => allowed.has(m)) ?? null, requiresApproval, strict };
}

// The status checks `base` requires, each with the app it must come from: classic
// protection's checks (`app_id`) and legacy contexts (any source), and every
// ruleset's required_status_checks rule (`integration_id`). Null or -1: any source.
export function requiredChecks(protection: ProtectionRead, rules: RulesRead): RequiredCheck[] {
  const found = new Map<string, RequiredCheck>();
  const add = (context: string, app: number | null | undefined) => {
    const appId = app === undefined || app === null || app === -1 ? null : app;
    found.set(`${context}\u0000${appId ?? ''}`, { context, appId });
  };
  if (typeof protection === 'object') {
    const required = protection.required_status_checks as
      | { contexts?: string[]; checks?: { context: string; app_id?: number | null }[] }
      | undefined;
    const checks = required?.checks ?? [];
    for (const check of checks) add(check.context, check.app_id);
    // `contexts` repeats `checks` by name only; a name only it lists takes any source.
    for (const context of required?.contexts ?? []) if (!checks.some((c) => c.context === context)) add(context, null);
  }
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (rule.type !== 'required_status_checks') continue;
      const required = (rule.parameters?.required_status_checks ?? []) as { context: string; integration_id?: number | null }[];
      for (const check of required) add(check.context, check.integration_id);
    }
  }
  return [...found.values()];
}

type CommitStatus = { context: string; state: string };
type CommitCi = { runs: CheckRun[]; statuses: CommitStatus[] };

// Every required check, looked up by check-run name or status context on the PR's
// commits (its head and its test merge commit: GitHub reports some CI on either).
// Each must have reported somewhere and be green everywhere it reported: a required
// check that never reported is pending, not green, whatever the token could bypass.
// A check pinned to an app counts only as a check run from that app; a commit
// status can't show its app, so it is no evidence for one (GitHub calls a result
// from an unexpected source missing).
export function requiredChecksState(required: RequiredCheck[], commits: CommitCi[]): ChecksState {
  if (required.length === 0) return 'none';
  const states = required.map(({ context, appId }): ChecksState => {
    const seen: ChecksState[] = commits.flatMap(({ runs, statuses }) => [
      ...runs.filter((run) => run.name === context && (appId === null || run.app?.id === appId))
        .map((run): ChecksState => (failed(run) ? 'failure' : run.status !== 'completed' ? 'pending' : 'success')),
      ...statuses.filter((status) => appId === null && status.context === context)
        .map((status): ChecksState => (status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure')),
    ]);
    if (seen.includes('failure')) return 'failure';
    return seen.length === 0 || seen.includes('pending') ? 'pending' : 'success';
  });
  if (states.includes('failure')) return 'failure';
  return states.includes('pending') ? 'pending' : 'success';
}

// The PR's CI: every part must be green. `rollup`: GraphQL statusCheckRollup.state.
export function combineChecks(parts: ChecksState[], rollup: string | null): ChecksState {
  const fromRollup: ChecksState = rollup === null
    ? 'none'
    : rollup === 'SUCCESS' ? 'success' : rollup === 'FAILURE' || rollup === 'ERROR' ? 'failure' : 'pending';
  const all = [...parts, fromRollup];
  if (all.includes('failure')) return 'failure';
  if (all.includes('pending')) return 'pending';
  return all.every((part) => part === 'none') ? 'none' : 'success';
}

const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[\d;]*m/g;

// The last `lines` lines of an Actions job log, without timestamps or colour codes.
export function logTail(log: string, lines = 60): string {
  const all = log.split(/\r?\n/).map((line) => line.replace(TIMESTAMP, '').replace(ANSI, ''));
  while (all.length > 0 && all.at(-1)!.trim() === '') all.pop();
  return all.slice(-lines).join('\n');
}

// ---- Finding a Plan issue by marker ----------------------------------------

type ListedIssue = { number: number; created_at: string; body?: string | null; pull_request?: unknown };

// The issues (not PRs) on one page of a newest-first list whose body holds `marker`,
// and whether the page reached issues created before `cutoff`, which can't hold it.
export function markerMatches(page: ListedIssue[], marker: string, cutoff: number): { matches: number[]; reachedCutoff: boolean } {
  const fresh = page.filter((item) => Date.parse(item.created_at) >= cutoff);
  return {
    matches: fresh.filter((item) => !item.pull_request && (item.body ?? '').includes(marker)).map((item) => item.number),
    reachedCutoff: fresh.length < page.length,
  };
}

// GitHub's clock and ours may disagree a little; scan this much further back.
const CLOCK_SKEW_MS = 10 * 60_000;
const PAGE = 100;

// ---- The client --------------------------------------------------------------

type Rest = Octokit['request'];

export class OctokitGitHub implements GitHub {
  private octokit: Octokit;

  // `fetch` is for tests only: real use goes over Node's own fetch.
  constructor(token: string, fetch?: typeof globalThis.fetch) {
    this.octokit = new Octokit({ auth: token, userAgent: 't3-orchestrator', ...(fetch ? { request: { fetch } } : {}) });
  }

  private get rest(): Rest {
    return this.octokit.request;
  }

  async getRepo(owner: string, name: string): Promise<RepoInfo> {
    const { data } = await this.rest('GET /repos/{owner}/{repo}', { owner, repo: name });
    return { defaultBranch: data.default_branch, cloneUrl: data.clone_url };
  }

  async getIssue(owner: string, name: string, number: number): Promise<Issue> {
    const { data } = await this.rest('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo: name, issue_number: number })
      .catch((error: unknown) => {
        const code = status(error);
        throw code === 404 || code === 410 ? new IssueNotFound(`no issue #${number} on ${owner}/${name}`, { cause: error }) : error;
      });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? '',
      state: data.state === 'closed' ? 'closed' : 'open',
      labels: data.labels.map((label) => (typeof label === 'string' ? label : label.name ?? '')).filter(Boolean),
    };
  }

  async createIssue({ owner, name }: RepoRef, issue: NewIssue): Promise<IssueRef> {
    for (const label of issue.labels ?? []) await this.ensureLabel(owner, name, label);
    const { data } = await this.rest('POST /repos/{owner}/{repo}/issues', {
      owner,
      repo: name,
      title: issue.title,
      body: issue.body,
      labels: issue.labels ?? [],
    });
    return { owner, name, number: data.number };
  }

  // `model:*` and `door:*` labels may not exist on the repo yet.
  private async ensureLabel(owner: string, name: string, label: string): Promise<void> {
    try {
      await this.rest('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo: name, name: label });
      return;
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
    try {
      await this.rest('POST /repos/{owner}/{repo}/labels', { owner, repo: name, name: label, color: label.startsWith('door:') ? 'fbca04' : '1d76db' });
    } catch (error) {
      if (status(error) !== 422) throw error; // created meanwhile
    }
  }

  // Every page, read fresh (no ETag, no cache): a retry after a lost response must
  // see the comment that request posted.
  async ensureIssueComment({ owner, name, number }: IssueRef, body: string): Promise<void> {
    for (let page = 1; ; page++) {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        owner,
        repo: name,
        issue_number: number,
        per_page: PAGE,
        page,
        headers: { 'cache-control': 'no-cache' },
      });
      if (data.some((comment) => comment.body === body)) return;
      if (data.length < PAGE) break;
    }
    await this.rest('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo: name, issue_number: number, body });
  }

  // Not the search API, which lags: the plain issues list, newest first, read until
  // it reaches issues created before the Plan.
  async findIssueByMarker({ owner, name }: RepoRef, marker: string, createdSince: string): Promise<IssueRef | null> {
    const cutoff = Date.parse(createdSince) - CLOCK_SKEW_MS;
    const matches: number[] = [];
    for (let page = 1; ; page++) {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/issues', {
        owner,
        repo: name,
        state: 'all',
        sort: 'created',
        direction: 'desc',
        per_page: PAGE,
        page,
      });
      const found = markerMatches(data as ListedIssue[], marker, cutoff);
      matches.push(...found.matches);
      if (found.reachedCutoff || data.length < PAGE) break;
    }
    return matches.length > 0 ? { owner, name, number: Math.min(...matches) } : null;
  }

  async addSubIssue(parent: IssueRef, child: IssueRef): Promise<void> {
    try {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', {
        owner: child.owner,
        repo: child.name,
        issue_number: child.number,
      });
      const current = data as { number: number; repository_url: string };
      if (current.number === parent.number && sameRepo(current.repository_url, parent)) return;
    } catch (error) {
      if (status(error) !== 404) throw error; // 404: no parent yet
    }
    const id = await this.issueId(child);
    await this.rest('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
      owner: parent.owner,
      repo: parent.name,
      issue_number: parent.number,
      sub_issue_id: id,
    });
  }

  async addBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void> {
    const { data } = await this.rest('GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by', {
      owner: blocked.owner,
      repo: blocked.name,
      issue_number: blocked.number,
      per_page: 100,
    });
    const existing = data as { number: number; repository_url: string }[];
    if (existing.some((issue) => issue.number === blocker.number && sameRepo(issue.repository_url, blocker))) return;
    const id = await this.issueId(blocker);
    await this.rest('POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by', {
      owner: blocked.owner,
      repo: blocked.name,
      issue_number: blocked.number,
      issue_id: id,
    });
  }

  // A retry may find the blocker already removed (404): nothing left to do.
  async removeBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void> {
    const id = await this.issueId(blocker);
    try {
      await this.rest('DELETE /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by/{issue_id}', {
        owner: blocked.owner,
        repo: blocked.name,
        issue_number: blocked.number,
        issue_id: id,
      });
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
  }

  async updateIssue({ owner, name, number }: IssueRef, change: { title?: string; body?: string }): Promise<void> {
    const fields: { title?: string; body?: string } = {};
    if (change.title !== undefined) fields.title = change.title;
    if (change.body !== undefined) fields.body = change.body;
    await this.rest('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo: name, issue_number: number, ...fields });
  }

  // A label the repo has never had is created first, as for a new issue.
  async addLabels({ owner, name, number }: IssueRef, labels: string[]): Promise<void> {
    for (const label of labels) await this.ensureLabel(owner, name, label);
    await this.rest('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { owner, repo: name, issue_number: number, labels });
  }

  // A retry may find the label already gone (404): nothing left to do.
  async removeLabel({ owner, name, number }: IssueRef, label: string): Promise<void> {
    try {
      await this.rest('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { owner, repo: name, issue_number: number, name: label });
    } catch (error) {
      if (status(error) !== 404) throw error;
    }
  }

  // Sub-issue and dependency writes take the issue's database id, not its number.
  private async issueId(issue: IssueRef): Promise<number> {
    const { data } = await this.rest('GET /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: issue.owner,
      repo: issue.name,
      issue_number: issue.number,
    });
    return Number(data.id);
  }

  // Every page: a blocker after the first 50 still blocks.
  async getBlockers(owner: string, name: string, number: number): Promise<Blocker[]> {
    const nodes: GqlBlocker[] = [];
    let after: string | null = null;
    do {
      const data: { repository: { issue: { blockedBy: Connection<GqlBlocker> } | null } } = await this.octokit.graphql(GET_BLOCKERS, {
        owner,
        name,
        number,
        after,
      });
      if (!data.repository.issue) throw new Error(`no issue #${number} on ${owner}/${name}`);
      const { blockedBy } = data.repository.issue;
      nodes.push(...blockedBy.nodes);
      after = blockedBy.pageInfo?.hasNextPage ? blockedBy.pageInfo.endCursor : null;
    } while (after);
    return blockersFromGraphQL({ blockedBy: { nodes } });
  }

  // Reads the rest of a nested connection into `conn`, until it ends.
  private async completeConnection<T>(id: string | undefined, type: 'Issue' | 'PullRequest', field: NestedField, conn: Connection<T>): Promise<void> {
    let info = conn.pageInfo;
    while (info?.hasNextPage) {
      if (!id) throw new Error(`can't read the rest of ${field}: no node id`);
      const data: { node: { conn: Connection<T> } } = await this.octokit.graphql(moreOf(field, type), { id, after: info.endCursor });
      conn.nodes.push(...data.node.conn.nodes);
      info = data.node.conn.pageInfo;
    }
  }

  async getPullRequestTitle(owner: string, name: string, number: number): Promise<string> {
    return (await this.pull(owner, name, number)).title;
  }

  async getPullRequestBody(owner: string, name: string, number: number): Promise<string> {
    return (await this.pull(owner, name, number)).body ?? '';
  }

  async reopenPullRequest(owner: string, name: string, number: number): Promise<void> {
    await this.rest('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo: name, pull_number: number, state: 'open' });
  }

  // GitHub refuses (422) to close a PR that has merged; the engine reads the PR again.
  async closePullRequest(owner: string, name: string, number: number): Promise<void> {
    await this.rest('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo: name, pull_number: number, state: 'closed' });
  }

  async closeIssue(owner: string, name: string, number: number): Promise<void> {
    await this.rest('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo: name, issue_number: number, state: 'closed' });
  }

  async createPullRequest(owner: string, name: string, pr: NewPullRequest): Promise<{ number: number }> {
    const { data } = await this.rest('POST /repos/{owner}/{repo}/pulls', { owner, repo: name, ...pr });
    return { number: data.number };
  }

  async updatePullRequest(owner: string, name: string, number: number, change: { body: string }): Promise<void> {
    await this.rest('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo: name, pull_number: number, body: change.body });
  }

  async commentOnPullRequest(owner: string, name: string, number: number, body: string): Promise<void> {
    await this.rest('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo: name, issue_number: number, body });
  }

  async markPullRequestReady(owner: string, name: string, number: number): Promise<void> {
    const pr = await this.pull(owner, name, number);
    if (!pr.draft) return;
    await this.octokit.graphql(
      'mutation Ready($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      { id: pr.node_id },
    );
  }

  async getChecks(owner: string, name: string, ref: string): Promise<ChecksState> {
    return this.orNoCi(owner, name, await this.commitChecks(owner, name, ref));
  }

  async getPullRequestChecks(owner: string, name: string, number: number, required: RequiredCheck[]): Promise<PullRequestChecks> {
    const pr = await this.pull(owner, name, number);
    const mergeCommit = pr.merge_commit_sha ?? null;
    const data = await this.octokit.graphql<{
      repository: { pullRequest: { commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] } } | null };
    }>(PR_ROLLUP, { owner, name, number });
    const rollup = data.repository.pullRequest?.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null;
    // GitHub may report CI on the PR's test merge commit rather than its head.
    const commits = [await this.commitCi(owner, name, pr.head.sha)];
    if (mergeCommit) commits.push(await this.commitCi(owner, name, mergeCommit));
    const parts = [...commits.map((c) => c.state), requiredChecksState(required, commits)];
    return { state: await this.orNoCi(owner, name, combineChecks(parts, rollup)), head: pr.head.sha, mergeCommit };
  }

  private async commitChecks(owner: string, name: string, ref: string): Promise<ChecksState> {
    return (await this.commitCi(owner, name, ref)).state;
  }

  // One commit's check runs and statuses (every page of each); `state` is `none`
  // when it has neither (yet).
  private async commitCi(owner: string, name: string, ref: string): Promise<CommitCi & { state: ChecksState }> {
    const [runs, statusPages] = await Promise.all([this.checkRuns(owner, name, ref), this.statusPages(owner, name, ref)]);
    return { runs, statuses: statusPages.statuses, state: checksState(runs, statusPages.combined) };
  }

  private async statusPages(owner: string, name: string, ref: string): Promise<{ combined: CombinedStatus; statuses: CommitStatus[] }> {
    const statuses: CommitStatus[] = [];
    let combined: CombinedStatus | undefined;
    for (let page = 1; ; page++) {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/commits/{ref}/status', { owner, repo: name, ref, per_page: PAGE, page });
      combined ??= { state: data.state, total_count: data.total_count };
      const listed = (data.statuses ?? []) as CommitStatus[];
      statuses.push(...listed);
      if (listed.length < PAGE || statuses.length >= data.total_count) return { combined, statuses };
    }
  }

  // Nothing reported yet: right after a push, a repo with Actions workflows hasn't
  // started them. Without any active workflow there is no CI at all.
  private async orNoCi(owner: string, name: string, state: ChecksState): Promise<ChecksState> {
    if (state !== 'none') return state;
    const { data } = await this.rest('GET /repos/{owner}/{repo}/actions/workflows', { owner, repo: name, per_page: 100 });
    return data.workflows.some((w) => w.state === 'active') ? 'pending' : 'none';
  }

  async getMergePolicy(owner: string, name: string, base: string): Promise<MergePolicy> {
    const { data: repo } = await this.rest('GET /repos/{owner}/{repo}', { owner, repo: name });
    const protection = await this.protection(owner, name, base);
    const rules = await this.branchRules(owner, name, base);
    // Unreadable protection or rules list no required checks: the policy then
    // requires a human anyway, so nothing merges on them.
    return { ...mergePolicy(repo, protection, rules), requiredChecks: requiredChecks(protection, rules) };
  }

  // Classic branch protection on `branch`: only GitHub's "Branch not protected" means none.
  private protection(owner: string, name: string, branch: string): Promise<ProtectionRead> {
    return this.rest('GET /repos/{owner}/{repo}/branches/{branch}/protection', { owner, repo: name, branch })
      .then((r) => r.data as ProtectionRead)
      .catch((error: unknown) => (status(error) === 404 && /branch not protected/i.test(String((error as Error).message)) ? 'unprotected' : 'unreadable'));
  }

  // Every active ruleset rule on `branch`, all pages; rulesets apply on top of classic protection.
  private async branchRules(owner: string, name: string, branch: string): Promise<RulesRead> {
    const rules: Rule[] = [];
    try {
      for (let page = 1; ; page++) {
        const { data } = await this.rest('GET /repos/{owner}/{repo}/rules/branches/{branch}', { owner, repo: name, branch, per_page: PAGE, page });
        rules.push(...(data as Rule[]));
        if (data.length < PAGE) return rules;
      }
    } catch {
      return 'unreadable';
    }
  }

  async getFailedJobs(owner: string, name: string, ref: string): Promise<FailedJob[]> {
    const failedRuns = failedCheckRuns(await this.checkRuns(owner, name, ref));
    const jobs: FailedJob[] = [];
    for (const run of failedRuns) {
      jobs.push({ name: run.name, logTail: await this.jobLogTail(owner, name, run) });
    }
    return jobs;
  }

  // An Actions job's check run shares the job's id; other apps' checks have no log,
  // so their summary stands in. Logs may have expired: then the tail is empty.
  private async jobLogTail(owner: string, name: string, run: CheckRun): Promise<string> {
    const fallback = [run.output.title, run.output.summary].filter(Boolean).join('\n');
    if (run.app?.slug !== 'github-actions') return fallback;
    try {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs', { owner, repo: name, job_id: run.id });
      return logTail(typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      return fallback;
    }
  }

  // Every page of the commit's check runs (latest run of each check).
  private async checkRuns(owner: string, name: string, ref: string): Promise<CheckRun[]> {
    const runs: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const { data } = await this.rest('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { owner, repo: name, ref, per_page: PAGE, page });
      runs.push(...(data.check_runs as CheckRun[]));
      if (data.check_runs.length < PAGE || runs.length >= data.total_count) return runs;
    }
  }

  async mergePullRequest(owner: string, name: string, number: number, method: MergeMethod, expectedHead: string): Promise<void> {
    // `sha`: GitHub checks it atomically with the merge, and refuses with a 409
    // when the PR's head is no longer that commit.
    try {
      await this.rest('PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge', {
        owner,
        repo: name,
        pull_number: number,
        merge_method: method,
        sha: expectedHead,
      });
    } catch (error) {
      if (status(error) === 409) throw new PullRequestHeadChanged(`PR #${number}'s head is no longer ${expectedHead}`);
      throw error;
    }
  }

  async detectChanges(owner: string, name: string, etag: string | null): Promise<ChangeProbe> {
    try {
      const response = await this.rest('GET /repos/{owner}/{repo}/issues', {
        owner,
        repo: name,
        ...PROBE_QUERY,
        headers: etag ? { 'if-none-match': etag } : {},
      });
      return probeOutcome(etag, { status: response.status, etag: response.headers.etag });
    } catch (error) {
      if (status(error) === 304) return probeOutcome(etag, { status: 304, etag: undefined });
      throw error;
    }
  }

  async readRepo(owner: string, name: string): Promise<RepoSnapshot> {
    const pages: GqlRepoPage[] = [];
    let issuesAfter: string | null = null;
    do {
      const data: { repository: GqlRepoPage | null } = await this.octokit.graphql(READ_REPO, {
        owner,
        name,
        issuesAfter,
        withPullRequests: pages.length === 0,
      });
      if (!data.repository) throw new Error(`no repo ${owner}/${name}`);
      pages.push(data.repository);
      issuesAfter = data.repository.issues.pageInfo.hasNextPage ? data.repository.issues.pageInfo.endCursor : null;
    } while (issuesAfter);
    for (const page of pages) {
      for (const issue of page.issues.nodes) {
        await this.completeConnection(issue.id, 'Issue', 'labels', issue.labels);
        await this.completeConnection(issue.id, 'Issue', 'subIssues', issue.subIssues);
        await this.completeConnection(issue.id, 'Issue', 'blockedBy', issue.blockedBy);
      }
      for (const pr of page.pullRequests?.nodes ?? []) {
        await this.completeConnection(pr.id, 'PullRequest', 'closingIssuesReferences', pr.closingIssuesReferences);
      }
    }
    const [first, ...rest] = pages.map(snapshotFromGraphQL);
    return { issues: [first!, ...rest].flatMap((s) => s.issues), pullRequests: first!.pullRequests };
  }

  async getPullRequest(owner: string, name: string, number: number): Promise<PullRequestRead> {
    const [pr, { data: repo }] = await Promise.all([
      this.pull(owner, name, number),
      this.rest('GET /repos/{owner}/{repo}', { owner, repo: name }),
    ]);
    // Whether the head contains the base's current tip; unknown if GitHub can't compare.
    const upToDate = await this.rest('GET /repos/{owner}/{repo}/compare/{basehead}', { owner, repo: name, basehead: `${pr.base.ref}...${pr.head.sha}`, per_page: 1 })
      .then((r) => r.data.behind_by === 0)
      .catch(() => null);
    return {
      defaultBranch: repo.default_branch,
      upToDate,
      state: pr.merged ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
      base: pr.base.ref,
      head: pr.head.sha,
      mergeCommit: pr.merge_commit_sha ?? null,
      mergeable: pr.mergeable ?? null,
    };
  }

  private async pull(owner: string, name: string, number: number) {
    return (await this.rest('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo: name, pull_number: number })).data;
  }
}

function status(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : undefined;
}

// `repository_url` is https://api.github.com/repos/{owner}/{name}; names match whatever their case.
function sameRepo(repositoryUrl: string, repo: RepoRef): boolean {
  return repositoryUrl.toLowerCase().endsWith(`/repos/${repo.owner}/${repo.name}`.toLowerCase());
}
