// The GitHub port. The Orchestrator, never an Agent, talks to GitHub.
// Pushing goes over git to `cloneUrl`; everything else goes through this port.
// It writes labels only when publishing a Plan (`model:*`, `door:*`): never status labels.

export type RepoInfo = { defaultBranch: string; cloneUrl: string };
export type Issue = { number: number; title: string; body: string; state: 'open' | 'closed'; labels: string[] };
// An issue on GitHub, by repository plus number: Target Repos share issue numbers,
// and native dependencies and sub-issues can cross repositories.
export type IssueRef = { owner: string; name: string; number: number };
// A blocking issue. `merged`: a merged pull request closed it. An issue closed
// by hand does not count: a blocker is done only once its work is merged.
export type Blocker = IssueRef & { merged: boolean };
export type NewIssue = { title: string; body: string; labels?: string[] };
export type NewPullRequest = { head: string; base: string; title: string; body: string; draft: boolean };
// `none`: the commit has no checks, no statuses and the repo no active workflow.
// No CI is no evidence, so such a Ticket never auto-merges.
export type ChecksState = 'pending' | 'success' | 'failure' | 'none';
export type PullRequestState = 'open' | 'closed' | 'merged';
export type FailedJob = { name: string; logTail: string };
export type MergeMethod = 'squash' | 'rebase' | 'merge';
// How GitHub lets this repo merge into `base`. `method`: the first of squash, rebase,
// merge commit that the repo and every rule on `base` allow (null: none, or unreadable).
// `requiresApproval`: branch protection or a ruleset has a pull-request review rule
// of any kind, or a rule the client doesn't recognise, or couldn't be read; the
// Orchestrator then never merges itself (the merge Checkpoint).
// `requiredChecks`: the status checks `base` requires (classic protection and
// rulesets), each with the app it must come from (null: any source). The merge step
// passes exactly these to getPullRequestChecks, so one policy read decides both.
export type RequiredCheck = { context: string; appId: number | null };
// `strict`: the base requires a PR to be up to date with it before merging.
export type MergePolicy = { method: MergeMethod | null; requiresApproval: boolean; strict: boolean; requiredChecks: RequiredCheck[] };
// A PR's CI and exactly what it was read for: its head and its test merge commit
// (null: GitHub hadn't computed one). Only CI read for the PR as it stands counts.
export type PullRequestChecks = { state: ChecksState; head: string; mergeCommit: string | null };
// `mergeCommit`: its current test merge commit, null while GitHub computes it.
// `mergeable`: null while GitHub computes it. `defaultBranch`: the repo's default
// branch now. `upToDate`: the head contains the base's current tip (null: unknown).
export type PullRequestRead = {
  state: PullRequestState;
  base: string;
  head: string;
  mergeCommit: string | null;
  mergeable: boolean | null;
  defaultBranch: string;
  upToDate: boolean | null;
};

// One structured read of a Target Repo (one GraphQL query on real GitHub).
export type RepoSnapshot = {
  issues: {
    number: number;
    state: 'open' | 'closed';
    labels: string[];
    parent: IssueRef | null;
    subIssues: IssueRef[];
    blockedBy: IssueRef[];
  }[];
  pullRequests: {
    number: number;
    title: string;
    head: string; // its branch, so a PR is matched to its Ticket even before the Orchestrator records its number
    // The repository the head branch lives in (`headRepository`; null once a fork is
    // deleted). A fork can use the same branch name, so a match by branch checks it too.
    headRepo: { owner: string; name: string } | null;
    base: string;
    state: PullRequestState;
    // The issues it closes when merged (`closingIssuesReferences`).
    closingIssues: IssueRef[];
  }[];
};

// The answer to a cheap "did anything change?" probe: a REST conditional request
// on real GitHub, where an unchanged answer is a 304 that costs no rate limit.
export type ChangeProbe = { changed: boolean; etag: string };
export class PullRequestHeadChanged extends Error {}
// The issue is gone: deleted (404 or 410). A transferred issue redirects and is still read.
export class IssueNotFound extends Error {}

export interface GitHub {
  getRepo(owner: string, name: string): Promise<RepoInfo>;
  getIssue(owner: string, name: string, number: number): Promise<Issue>;
  closeIssue(owner: string, name: string, number: number): Promise<void>;
  // Changes only the fields given (a Plan amendment rewriting a Ticket or the Spec).
  updateIssue(issue: IssueRef, change: { title?: string; body?: string }): Promise<void>;
  // Label edits one label at a time, so other labels on the issue are never touched.
  addLabels(issue: IssueRef, labels: string[]): Promise<void>;
  removeLabel(issue: IssueRef, label: string): Promise<void>;
  createIssue(repo: Omit<IssueRef, 'number'>, issue: NewIssue): Promise<IssueRef>;
  // The oldest issue (open or closed) whose body contains `marker`, or null. Plan
  // publication looks a hidden marker up before each create, so a create whose answer
  // was lost, or a crash before the answer was saved, never makes the issue twice. It
  // must see an issue created moments ago, so not the eventually consistent search API.
  // `createdSince` (ISO time, the Plan's creation): no older issue can hold the marker.
  findIssueByMarker(repo: Omit<IssueRef, 'number'>, marker: string, createdSince: string): Promise<IssueRef | null>;
  // Post a comment if the issue does not already have one with this exact body.
  // A publication retry after a lost response must see the comment immediately.
  ensureIssueComment(issue: IssueRef, body: string): Promise<void>;
  // Relationship writes are idempotent so a partially published Plan can be retried.
  addSubIssue(parent: IssueRef, child: IssueRef): Promise<void>;
  addBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void>;
  removeBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void>;
  // The issues blocking this one (native GitHub issue dependencies, same repo).
  getBlockers(owner: string, name: string, number: number): Promise<Blocker[]>;
  getPullRequestTitle(owner: string, name: string, number: number): Promise<string>;
  // '' when the PR has no body.
  getPullRequestBody(owner: string, name: string, number: number): Promise<string>;
  reopenPullRequest(owner: string, name: string, number: number): Promise<void>;
  closePullRequest(owner: string, name: string, number: number): Promise<void>;
  createPullRequest(owner: string, name: string, pr: NewPullRequest): Promise<{ number: number }>;
  updatePullRequest(owner: string, name: string, number: number, change: { body: string }): Promise<void>;
  commentOnPullRequest(owner: string, name: string, number: number, body: string): Promise<void>;
  markPullRequestReady(owner: string, name: string, number: number): Promise<void>;
  getChecks(owner: string, name: string, ref: string): Promise<ChecksState>;
  // CI for merging this PR: its head's checks and statuses, its status-check rollup,
  // its test merge commit's, and every check in `required` (from getMergePolicy),
  // each reported by its app. Green only when all are, with every required check present.
  getPullRequestChecks(owner: string, name: string, number: number, required: RequiredCheck[]): Promise<PullRequestChecks>;
  // The failed CI jobs on `ref`, each with the tail of its log.
  getFailedJobs(owner: string, name: string, ref: string): Promise<FailedJob[]>;
  getMergePolicy(owner: string, name: string, base: string): Promise<MergePolicy>;
  // The host must check expectedHead atomically with the merge.
  mergePullRequest(owner: string, name: string, number: number, method: MergeMethod, expectedHead: string): Promise<void>;
  // Pass the previous probe's `etag`, or null on a repo's first probe (always a change).
  detectChanges(owner: string, name: string, etag: string | null): Promise<ChangeProbe>;
  readRepo(owner: string, name: string): Promise<RepoSnapshot>;
  // `base`: the branch it would merge into, which anyone can change on GitHub.
  // `head`: its head commit SHA ('' if its branch is gone).
  getPullRequest(owner: string, name: string, number: number): Promise<PullRequestRead>;
}
