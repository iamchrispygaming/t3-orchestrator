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
} from '../../src/server/github.ts';
import { IssueNotFound, PullRequestHeadChanged } from '../../src/server/github.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitFile, git } from './git.ts';

export type FakePullRequest = NewPullRequest & {
  headRepo?: { owner: string; name: string } | null; // default: the repo itself
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  mergeMethod: MergeMethod | null;
  comments: string[];
};

// A blocking issue: a number in the same repo, or an issue in another repo.
export type BlockerSpec = number | { owner: string; name: string; number: number };

type FakeIssue = Issue & { parent: IssueRef | null; comments: string[] };

type FakeRepo = {
  owner: string;
  name: string;
  info: RepoInfo;
  issues: Map<number, FakeIssue>;
  children: Map<number, number[]>;
  nextIssueNumber: number;
  blockedBy: Map<number, BlockerSpec[]>; // native issue dependencies, maybe in another repo
  closedByMerge: Set<number>; // issues a merged PR closed

  pulls: FakePullRequest[];
  checks: ChecksState;
  mergePolicy: MergePolicy;
  failedJobs: FailedJob[];
  // Bumped on every change to the repo's issues or PRs; the change probe's ETag.
  version: number;
};

type Hold = { arrived: () => void; released: Promise<void> };

// Holds issues (labels, parent, blockers), PRs and CI status, and can be changed
// "from GitHub" mid-test. Branches live in the local bare repo that stands in for
// the remote, and are read from it. Every port call is recorded in `calls`.
export class FakeGitHub implements GitHub {
  readonly calls: { method: keyof GitHub; repo: string }[] = [];
  private repos = new Map<string, FakeRepo>();
  private nextNumber = 1000;

  async reopenPullRequest(owner: string, name: string, number: number): Promise<void> {
    this.maybeFail('reopenPullRequest');
    const hold = this.reopenHold;
    if (hold) {
      this.reopenHold = undefined;
      hold.arrived();
      await hold.released;
    }
    const pull = this.pull(owner, name, number);
    if (pull.merged) throw new Error(`PR #${number} was merged`);
    pull.state = 'open';
    this.repo(owner, name).version++;
  }

  async closePullRequest(owner: string, name: string, number: number): Promise<void> {
    this.maybeFail('closePullRequest');
    this.openPull(owner, name, number).state = 'closed';
    this.repo(owner, name).version++;
  }
  private subIssueUnavailable = false;
  private checksHeld: PromiseWithResolvers<void> | undefined;
  private checksRequested: PromiseWithResolvers<void> | undefined;
  private issueGate: Promise<void> | null = null;
  private issueLookupStarted: (() => void) | null = null;
  private issueHolds: (Hold & { key: string; skip: number })[] = [];
  private pullHolds: (Hold & { key: string })[] = [];
  private reopenHold: Hold | undefined;
  private createHold: (Hold & { number?: number }) | undefined;
  private mergeHold: Hold | undefined;
  private loseCreateIssueAfter: number | null = null;
  private readRepoHolds = new Map<string, Hold>();
  private agedOut = new Set<string>();
  private prChecks = new Map<string, ChecksState>();
  private mergePolicyHold: (Hold & { skip: number }) | undefined;
  private prChecksHold: Hold | undefined;
  private testMerges = new Map<string, string | null>();
  private mergeables = new Map<string, boolean | null>();

  // Holds issue lookups until release(); `started` resolves when one is waiting.
  holdIssueLookups(): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    this.issueGate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (this.issueLookupStarted = resolve));
    return {
      started,
      release: () => {
        this.issueGate = null;
        release();
      },
    };
  }
  private failing = new Map<keyof GitHub, number>();

  addRepo(owner: string, name: string, remotePath: string, defaultBranch = 'main'): void {
    this.repos.set(`${owner}/${name}`.toLowerCase(), {
      owner,
      name,
      info: { defaultBranch, cloneUrl: remotePath },
      issues: new Map(),
      children: new Map(),
      nextIssueNumber: 1000,
      blockedBy: new Map(),
      closedByMerge: new Set(),
      pulls: [],
      checks: 'success',
      mergePolicy: { method: 'squash', requiresApproval: false, strict: false, requiredChecks: [] },
      failedJobs: [],
      version: 1,
    });
  }

  addIssue(
    owner: string,
    name: string,
    {
      blockedBy = [],
      labels = [],
      parent = null,
      ...issue
    }: { number: number; title: string; body: string; blockedBy?: BlockerSpec[]; labels?: string[]; parent?: IssueRef | null },
  ): void {
    const repo = this.repo(owner, name);
    repo.issues.set(issue.number, { ...issue, labels: [...labels], parent, state: 'open', comments: [] });
    repo.blockedBy.set(issue.number, blockedBy);
    repo.version++;
  }

  // Closes an issue by hand, or as a merged PR naming it would.
  async closeIssue(owner: string, name: string, number: number, { byMergedPullRequest = false } = {}): Promise<void> {
    const repo = this.repo(owner, name);
    const issue = repo.issues.get(number);
    if (!issue) throw new Error(`no issue #${number} on ${owner}/${name}`);
    issue.state = 'closed';
    if (byMergedPullRequest) repo.closedByMerge.add(number);
    repo.version++;
  }

  // The user deletes an issue on GitHub: reading it is a 404 from then on.
  deleteIssue(owner: string, name: string, number: number): void {
    const repo = this.repo(owner, name);
    if (!repo.issues.delete(number)) throw new Error(`no issue #${number} on ${owner}/${name}`);
    repo.version++;
  }

  // The snapshot reads the 100 most recently updated PRs only: this PR has aged out of it.
  ageOutOfSnapshot(owner: string, name: string, number: number): void {
    this.agedOut.add(`${owner}/${name}#${number}`.toLowerCase());
    this.repo(owner, name).version++;
  }

  // The user edits an issue's labels on GitHub.
  setLabels(owner: string, name: string, number: number, labels: string[]): void {
    const repo = this.repo(owner, name);
    const issue = repo.issues.get(number);
    if (!issue) throw new Error(`no issue #${number} on ${owner}/${name}`);
    issue.labels = [...labels];
    repo.version++;
  }

  // The user merges a PR on GitHub.
  mergeOnGitHub(owner: string, name: string, number: number): void {
    this.merge(owner, name, this.openPull(owner, name, number), 'squash');
  }

  // The user leaves a review comment on the PR on GitHub.
  reviewOnGitHub(owner: string, name: string, number: number, body: string): void {
    this.pull(owner, name, number).comments.push(body);
    this.repo(owner, name).version++;
  }

  // The repo's allowed merge method and whether branch protection asks for a human review.
  setMergePolicy(owner: string, name: string, policy: Omit<MergePolicy, 'requiredChecks' | 'strict'> & Partial<MergePolicy>): void {
    this.repo(owner, name).mergePolicy = { requiredChecks: [], strict: false, ...policy };
  }

  // Someone changes the repo's default branch on GitHub.
  setDefaultBranch(owner: string, name: string, branch: string): void {
    this.repo(owner, name).info.defaultBranch = branch;
  }

  // Someone pushes a commit writing `file` to the default branch on GitHub (a direct
  // push, say). Returns the new tip. Like the real issue-list probe, it doesn't count
  // as a change: no issue or pull request was touched.
  moveDefaultBranch(owner: string, name: string, file: string, content: string): string {
    const repo = this.repo(owner, name);
    const clone = mkdtempSync(join(tmpdir(), 't3o-push-'));
    try {
      git(clone, 'clone', '--quiet', '--branch', repo.info.defaultBranch, repo.info.cloneUrl, '.');
      commitFile(clone, file, content, `Change ${file}`);
      git(clone, 'push', '--quiet', 'origin', `HEAD:refs/heads/${repo.info.defaultBranch}`);
      return git(clone, 'rev-parse', 'HEAD');
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  }

  // Whether the PR's head contains its base's current tip (the base moved on: false).
  // Unset: read from the remote's branches.
  setUpToDate(owner: string, name: string, number: number, upToDate: boolean | null): void {
    this.upToDates.set(this.issueKey(owner, name, number), upToDate);
  }
  private upToDates = new Map<string, boolean | null>();

  // The required checks each getPullRequestChecks call was asked to evaluate.
  readonly requiredChecksAsked: RequiredCheck[][] = [];

  // CI on the PR itself (its rollup or test merge commit), apart from its head's.
  setPullRequestChecks(owner: string, name: string, number: number, checks: ChecksState): void {
    this.prChecks.set(this.issueKey(owner, name, number), checks);
  }

  // GitHub computes a new test merge commit for the PR (null: not computed yet),
  // as it does when the base branch moves.
  setTestMergeCommit(owner: string, name: string, number: number, sha: string | null): void {
    this.testMerges.set(this.issueKey(owner, name, number), sha);
  }

  // GitHub's mergeability for the PR (null: still computing).
  setMergeable(owner: string, name: string, number: number, mergeable: boolean | null): void {
    this.mergeables.set(this.issueKey(owner, name, number), mergeable);
  }

  private testMerge(owner: string, name: string, number: number): string | null {
    const key = this.issueKey(owner, name, number);
    return this.testMerges.has(key) ? this.testMerges.get(key)! : `test-merge-${number}`;
  }

  private containsBase(owner: string, name: string, pr: FakePullRequest): boolean {
    try {
      git(this.repo(owner, name).info.cloneUrl, 'merge-base', '--is-ancestor', `refs/heads/${pr.base}`, `refs/heads/${pr.head}`);
      return true;
    } catch {
      return false;
    }
  }

  private pullHead(owner: string, name: string, branch: string): string {
    try {
      return git(this.repo(owner, name).info.cloneUrl, 'rev-parse', `refs/heads/${branch}`);
    } catch {
      return ''; // its branch is gone
    }
  }

  // Delays the answer to the next getPullRequestChecks until `release()`: the answer
  // is the CI GitHub held when the call arrived, so it goes stale while held.
  holdPullRequestChecks() {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.prChecksHold = { arrived: arrival.resolve, released: release.promise };
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Delays the answer to the repo's next getMergePolicy until `release()`.
  // `skip` lets that many policy reads through first (1: hold the merge step's second read).
  holdMergePolicy(owner: string, name: string, { skip = 0 } = {}) {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.mergePolicyHold = { arrived: arrival.resolve, released: release.promise, skip };
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Someone changes the PR's base branch on GitHub.
  retargetPullRequest(owner: string, name: string, number: number, base: string): void {
    this.pull(owner, name, number).base = base;
    this.repo(owner, name).version++;
  }

  // Until released, CI on every repo stays unfinished: getChecks does not answer.
  holdChecks(): Promise<void> {
    if (!this.checksHeld) this.checksHeld = Promise.withResolvers<void>();
    this.checksRequested ??= Promise.withResolvers<void>();
    return this.checksRequested.promise;
  }

  releaseChecks(): void {
    this.checksHeld?.resolve();
    this.checksHeld = undefined;
    this.checksRequested = undefined;
  }

  // CI status for every ref, as GitHub would report it "now".
  setChecks(owner: string, name: string, checks: ChecksState, failedJobs: FailedJob[] = []): void {
    Object.assign(this.repo(owner, name), { checks, failedJobs });
  }

  // The next call to `method` fails, as if GitHub were unreachable.
  // The next `times` calls of `method` fail.
  failNext(method: keyof GitHub, times = 1): void {
    this.failing.set(method, times);
  }

  // Delays the answer to the next getPullRequest for this PR until `release()`: the
  // answer is the PR's state when the call arrived, so it goes stale while held.
  holdGetPullRequest(owner: string, name: string, number: number) {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.pullHolds.push({ key: this.issueKey(owner, name, number), arrived: arrival.resolve, released: release.promise });
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Delays the next reopenPullRequest: the PR reopens on GitHub only at `release()`,
  // as a slow write would land late.
  holdReopenPullRequest() {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.reopenHold = { arrived: arrival.resolve, released: release.promise };
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Delays the answer to a coming getIssue for this issue until `release()`, as a
  // slow network would: the answer is what GitHub held when the call arrived.
  // `skip` lets that many calls through first. `arrived` resolves once the call is in.
  holdGetIssue(owner: string, name: string, number: number, { skip = 0 } = {}) {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.issueHolds.push({ key: this.issueKey(owner, name, number), skip, arrived: arrival.resolve, released: release.promise });
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Delays the next mergePullRequest until `release()`; it then answers as GitHub
  // would at that moment (a PR merged meanwhile is no longer open: an error).
  holdMergePullRequest() {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.mergeHold = { arrived: arrival.resolve, released: release.promise };
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Delays the answer to the next createPullRequest until `release()`. The PR is
  // open on GitHub as soon as the call arrives; `arrived` gives its number.
  holdCreatePullRequest() {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hold: Hold & { number?: number } = { arrived: arrival.resolve, released: release.promise };
    this.createHold = hold;
    return { arrived: arrival.promise.then(() => hold.number!), release: () => release.resolve() };
  }

  // GitHub creates an issue but its answer never arrives (a timeout, a dropped
  // connection, or the process dying first): createIssue throws after the issue
  // exists. `skip` lets that many creates answer first.
  loseCreateIssueResponse({ skip = 0 } = {}): void {
    this.loseCreateIssueAfter = skip;
  }

  // Delays the answer to the repo's next readRepo until `release()`: the snapshot is
  // what GitHub held when the call arrived, so it goes stale while held.
  holdReadRepo(owner: string, name: string) {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.readRepoHolds.set(`${owner}/${name}`.toLowerCase(), { arrived: arrival.resolve, released: release.promise });
    return { arrived: arrival.promise, release: () => release.resolve() };
  }

  // Someone opens a PR on GitHub (not the Orchestrator). Returns its number.
  openPullRequestOnGitHub(
    owner: string,
    name: string,
    pr: Omit<NewPullRequest, 'draft'> & { headRepo?: { owner: string; name: string } | null },
  ): number {
    const repo = this.repo(owner, name);
    const number = this.nextNumber++;
    repo.pulls.push({ ...pr, draft: false, number, state: 'open', merged: false, mergeMethod: null, comments: [] });
    repo.version++;
    return number;
  }

  issue(owner: string, name: string, number: number): FakeIssue | undefined {
    const issue = this.repo(owner, name).issues.get(number);
    return issue && { ...issue, labels: [...issue.labels] };
  }

  issueCount(owner: string, name: string): number {
    return this.repo(owner, name).issues.size;
  }

  pulls(owner: string, name: string): FakePullRequest[] {
    return this.repo(owner, name).pulls.map((pr) => ({ ...pr }));
  }

  renamePullRequest(owner: string, name: string, number: number, title: string): void {
    this.pull(owner, name, number).title = title;
    this.repo(owner, name).version++; // a PR is an issue to GitHub's issue list, so the probe sees it
  }

  branches(owner: string, name: string): string[] {
    const out = git(this.repo(owner, name).info.cloneUrl, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');
    return out === '' ? [] : out.split('\n');
  }

  async getRepo(owner: string, name: string): Promise<RepoInfo> {
    this.record('getRepo', owner, name);
    return { ...this.repo(owner, name).info };
  }

  async getIssue(owner: string, name: string, number: number): Promise<Issue> {
    this.record('getIssue', owner, name);
    if (this.issueGate) {
      this.issueLookupStarted?.();
      await this.issueGate;
    }
    const issue = this.repo(owner, name).issues.get(number);
    if (!issue) throw new IssueNotFound(`no issue #${number} on ${owner}/${name}`);
    const answer = { number: issue.number, title: issue.title, body: issue.body, state: issue.state, labels: [...issue.labels] };
    const hold = this.issueHolds.find((h) => h.key === this.issueKey(owner, name, number));
    if (hold && hold.skip-- === 0) {
      this.issueHolds.splice(this.issueHolds.indexOf(hold), 1);
      hold.arrived();
      await hold.released;
    }
    return answer;
  }

  subIssues(owner: string, name: string, number: number): number[] {
    return [...(this.repo(owner, name).children.get(number) ?? [])];
  }

  async createIssue({ owner, name }: Omit<IssueRef, 'number'>, issue: NewIssue): Promise<IssueRef> {
    const repo = this.repo(owner, name);
    while (repo.issues.has(repo.nextIssueNumber)) repo.nextIssueNumber++;
    const number = repo.nextIssueNumber++;
    repo.issues.set(number, { ...issue, labels: [...(issue.labels ?? [])], parent: null, number, state: 'open', comments: [] });
    repo.version++;
    if (this.loseCreateIssueAfter !== null && this.loseCreateIssueAfter-- === 0) {
      this.loseCreateIssueAfter = null;
      throw new Error('GitHub createIssue timed out');
    }
    return { owner, name, number };
  }

  async findIssueByMarker({ owner, name }: Omit<IssueRef, 'number'>, marker: string, _createdSince: string): Promise<IssueRef | null> {
    this.record('findIssueByMarker', owner, name);
    // The oldest match: issue numbers grow with creation.
    const found = [...this.repo(owner, name).issues.values()]
      .filter((issue) => issue.body.includes(marker))
      .sort((a, b) => a.number - b.number)[0];
    return found ? { owner, name, number: found.number } : null;
  }

  async ensureIssueComment({ owner, name, number }: IssueRef, body: string): Promise<void> {
    this.maybeFail('ensureIssueComment');
    const repo = this.repo(owner, name);
    // Pull requests are issues too on GitHub: a PR number gets a PR comment.
    const target = repo.pulls.find((p) => p.number === number) ?? repo.issues.get(number);
    if (!target) throw new Error(`no issue #${number} on ${owner}/${name}`);
    if (!target.comments.includes(body)) {
      target.comments.push(body);
      repo.version++;
    }
  }

  failNextSubIssue(): void {
    this.subIssueUnavailable = true;
  }

  async addSubIssue(parent: IssueRef, child: IssueRef): Promise<void> {
    if (this.subIssueUnavailable) {
      this.subIssueUnavailable = false;
      throw new Error('GitHub temporarily unavailable');
    }
    await this.getIssue(parent.owner, parent.name, parent.number);
    await this.getIssue(child.owner, child.name, child.number);
    const repo = this.repo(parent.owner, parent.name);
    const children = repo.children.get(parent.number) ?? [];
    repo.children.set(parent.number, [...new Set([...children, child.number])]);
    const childIssue = this.repo(child.owner, child.name).issues.get(child.number)!;
    childIssue.parent = { ...parent };
    repo.version++;
    this.repo(child.owner, child.name).version++;
  }

  // The Orchestrator's port: only the fields given. Tests also use it, with `labels`,
  // to edit an issue "on GitHub".
  async updateIssue({ owner, name, number }: IssueRef, change: { title?: string; body?: string; labels?: string[] }): Promise<void> {
    this.record('updateIssue', owner, name);
    this.maybeFail('updateIssue');
    const issue = this.liveIssue(owner, name, number);
    if (change.title !== undefined) issue.title = change.title;
    if (change.body !== undefined) issue.body = change.body;
    if (change.labels !== undefined) issue.labels = [...change.labels];
    this.repo(owner, name).version++;
  }

  async addLabels({ owner, name, number }: IssueRef, labels: string[]): Promise<void> {
    this.record('addLabels', owner, name);
    this.maybeFail('addLabels');
    const issue = this.liveIssue(owner, name, number);
    issue.labels = [...new Set([...issue.labels, ...labels])];
    this.repo(owner, name).version++;
  }

  async removeLabel({ owner, name, number }: IssueRef, label: string): Promise<void> {
    this.record('removeLabel', owner, name);
    this.maybeFail('removeLabel');
    const issue = this.liveIssue(owner, name, number);
    issue.labels = issue.labels.filter((l) => l !== label);
    this.repo(owner, name).version++;
  }

  private liveIssue(owner: string, name: string, number: number): FakeIssue {
    const issue = this.repo(owner, name).issues.get(number);
    if (!issue) throw new Error(`no issue #${number} on ${owner}/${name}`);
    return issue;
  }

  async removeBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void> {
    this.maybeFail('removeBlocker');
    const repo = this.repo(blocked.owner, blocked.name);
    const same = (ref: IssueRef) => this.issueKey(ref.owner, ref.name, ref.number) === this.issueKey(blocker.owner, blocker.name, blocker.number);
    const blockers = this.blockerRefs(blocked.owner, blocked.name, blocked.number);
    if (!blockers.some(same)) return;
    repo.blockedBy.set(blocked.number, blockers.filter((ref) => !same(ref)));
    repo.version++;
  }

  async addBlocker(blocked: IssueRef, blocker: IssueRef): Promise<void> {
    await this.getIssue(blocked.owner, blocked.name, blocked.number);
    await this.getIssue(blocker.owner, blocker.name, blocker.number);
    const repo = this.repo(blocked.owner, blocked.name);
    const blockers = this.blockerRefs(blocked.owner, blocked.name, blocked.number);
    if (blockers.some((ref) => ref.owner === blocker.owner && ref.name === blocker.name && ref.number === blocker.number)) return;
    repo.blockedBy.set(blocked.number, [...blockers, blocker]);
    repo.version++;
  }

  async getBlockers(owner: string, name: string, number: number): Promise<Blocker[]> {
    this.maybeFail('getBlockers');
    this.record('getBlockers', owner, name);
    return this.blockerRefs(owner, name, number).map((ref) => {
      const blockerRepo = this.repo(ref.owner, ref.name);
      if (!blockerRepo.issues.has(ref.number)) throw new Error(`no issue #${ref.number} on ${ref.owner}/${ref.name}`);
      return { ...ref, merged: blockerRepo.closedByMerge.has(ref.number) };
    });
  }

  async getPullRequestTitle(owner: string, name: string, number: number): Promise<string> {
    this.record('getPullRequestTitle', owner, name);
    this.maybeFail('getPullRequestTitle');
    return this.pull(owner, name, number).title;
  }

  async getPullRequestBody(owner: string, name: string, number: number): Promise<string> {
    this.maybeFail('getPullRequestBody');
    return this.pull(owner, name, number).body ?? '';
  }

  async createPullRequest(owner: string, name: string, pr: NewPullRequest): Promise<{ number: number }> {
    this.record('createPullRequest', owner, name);
    this.maybeFail('createPullRequest');
    const repo = this.repo(owner, name);
    if (!this.branches(owner, name).includes(pr.head)) throw new Error(`branch ${pr.head} was never pushed`);
    const number = this.nextNumber++;
    repo.pulls.push({ ...pr, number, state: 'open', merged: false, mergeMethod: null, comments: [] });
    repo.version++;
    const hold = this.createHold;
    if (hold) {
      this.createHold = undefined;
      hold.number = number;
      hold.arrived();
      await hold.released;
    }
    return { number };
  }

  async updatePullRequest(owner: string, name: string, number: number, change: { body: string }): Promise<void> {
    this.record('updatePullRequest', owner, name);
    this.maybeFail('updatePullRequest');
    Object.assign(this.openPull(owner, name, number), change);
    this.repo(owner, name).version++;
  }

  async markPullRequestReady(owner: string, name: string, number: number): Promise<void> {
    this.record('markPullRequestReady', owner, name);
    this.maybeFail('markPullRequestReady');
    this.openPull(owner, name, number).draft = false;
    this.repo(owner, name).version++;
  }

  async commentOnPullRequest(owner: string, name: string, number: number, body: string): Promise<void> {
    this.maybeFail('commentOnPullRequest');
    this.openPull(owner, name, number).comments.push(body);
  }

  async getChecks(owner: string, name: string, _ref: string): Promise<ChecksState> {
    this.record('getChecks', owner, name);
    this.maybeFail('getChecks');
    this.checksRequested?.resolve();
    while (this.checksHeld) await this.checksHeld.promise;
    return this.repo(owner, name).checks;
  }

  async getFailedJobs(owner: string, name: string, _ref: string): Promise<FailedJob[]> {
    this.record('getFailedJobs', owner, name);
    this.maybeFail('getFailedJobs');
    return this.repo(owner, name).failedJobs.map((job) => ({ ...job }));
  }

  async mergePullRequest(owner: string, name: string, number: number, method: MergeMethod, expectedHead: string): Promise<void> {
    this.record('mergePullRequest', owner, name);
    this.maybeFail('mergePullRequest');
    const hold = this.mergeHold;
    if (hold) {
      this.mergeHold = undefined;
      hold.arrived();
      await hold.released;
    }
    const pr = this.openPull(owner, name, number);
    if (pr.draft) throw new Error(`PR #${number} is still a draft`);
    if (git(this.repo(owner, name).info.cloneUrl, 'rev-parse', `refs/heads/${pr.head}`) !== expectedHead) {
      throw new PullRequestHeadChanged();
    }
    this.merge(owner, name, pr, method);
  }

  async detectChanges(owner: string, name: string, etag: string | null): Promise<ChangeProbe> {
    this.record('detectChanges', owner, name);
    this.maybeFail('detectChanges');
    const current = `"v${this.repo(owner, name).version}"`;
    return { changed: etag !== current, etag: current };
  }

  async readRepo(owner: string, name: string): Promise<RepoSnapshot> {
    this.record('readRepo', owner, name);
    const repo = this.repo(owner, name);
    const snapshot = this.snapshot(repo);
    const hold = this.readRepoHolds.get(`${owner}/${name}`.toLowerCase());
    if (hold) {
      this.readRepoHolds.delete(`${owner}/${name}`.toLowerCase());
      hold.arrived();
      await hold.released;
    }
    return snapshot;
  }

  private snapshot(repo: FakeRepo): RepoSnapshot {
    const { owner, name } = repo;
    return {
      // Open issues only, as the real client's GraphQL query reads them.
      issues: [...repo.issues.values()].filter((i) => i.state === 'open').map((i) => ({
        number: i.number,
        state: i.state,
        labels: [...i.labels],
        parent: i.parent && { ...i.parent },
        subIssues: this.subIssuesOf({ owner, name, number: i.number }),
        blockedBy: this.blockerRefs(owner, name, i.number),
      })),
      // Newest first, as the GraphQL query asks for.
      pullRequests: [...repo.pulls].reverse().filter((p) => !this.agedOut.has(`${owner}/${name}#${p.number}`.toLowerCase())).map((p) => ({
        number: p.number,
        title: p.title,
        head: p.head,
        headRepo: p.headRepo === undefined ? { owner, name } : p.headRepo && { ...p.headRepo },
        base: p.base,
        state: p.merged ? 'merged' : p.state,
        closingIssues: closingIssues(owner, name, p.body),
      })),
    };
  }

  async getMergePolicy(owner: string, name: string, _base: string): Promise<MergePolicy> {
    this.record('getMergePolicy', owner, name);
    const hold = this.mergePolicyHold;
    if (hold && hold.skip-- === 0) {
      this.mergePolicyHold = undefined;
      hold.arrived();
      await hold.released;
    }
    const policy = this.repo(owner, name).mergePolicy;
    return { ...policy, requiredChecks: policy.requiredChecks.map((check) => ({ ...check })) };
  }

  async getPullRequestChecks(owner: string, name: string, number: number, required: RequiredCheck[]): Promise<PullRequestChecks> {
    this.record('getPullRequestChecks', owner, name);
    this.requiredChecksAsked.push(required.map((check) => ({ ...check })));
    this.maybeFail('getPullRequestChecks');
    const answer = {
      state: this.prChecks.get(this.issueKey(owner, name, number)) ?? this.repo(owner, name).checks,
      head: this.pullHead(owner, name, this.pull(owner, name, number).head),
      mergeCommit: this.testMerge(owner, name, number),
    };
    const hold = this.prChecksHold;
    if (hold) {
      this.prChecksHold = undefined;
      hold.arrived();
      await hold.released;
    }
    return answer;
  }

  async getPullRequest(owner: string, name: string, number: number): Promise<PullRequestRead> {
    this.record('getPullRequest', owner, name);
    const pr = this.repo(owner, name).pulls.find((p) => p.number === number);
    if (!pr) throw new Error(`no PR #${number} on ${owner}/${name}`);
    const key = this.issueKey(owner, name, number);
    const answer = {
      state: pr.merged ? 'merged' as const : pr.state,
      base: pr.base,
      head: this.pullHead(owner, name, pr.head),
      mergeCommit: this.testMerge(owner, name, number),
      mergeable: this.mergeables.has(key) ? this.mergeables.get(key)! : true,
      defaultBranch: this.repo(owner, name).info.defaultBranch,
      upToDate: this.upToDates.has(key) ? this.upToDates.get(key)! : this.containsBase(owner, name, pr),
    };
    const hold = this.pullHolds.find((h) => h.key === key);
    if (hold) {
      this.pullHolds.splice(this.pullHolds.indexOf(hold), 1);
      hold.arrived();
      await hold.released;
    }
    return answer;
  }

  private blockerRefs(owner: string, name: string, number: number): IssueRef[] {
    return (this.repo(owner, name).blockedBy.get(number) ?? []).map((spec) =>
      typeof spec === 'number' ? { owner, name, number: spec } : { ...spec },
    );
  }

  // Sub-issues can sit in any repo; each names its parent.
  private subIssuesOf(parent: IssueRef): IssueRef[] {
    const same = (a: IssueRef, b: IssueRef) =>
      this.issueKey(a.owner, a.name, a.number) === this.issueKey(b.owner, b.name, b.number);
    return [...this.repos.values()].flatMap((repo) =>
      [...repo.issues.values()]
        .filter((i) => i.parent && same(i.parent, parent))
        .map((i) => ({ owner: repo.owner, name: repo.name, number: i.number })),
    );
  }

  // Like GitHub: a merged PR closes the issues its body names with "Closes #n".
  private merge(owner: string, name: string, pr: FakePullRequest, method: MergeMethod): void {
    Object.assign(pr, { state: 'closed', merged: true, mergeMethod: method });
    for (const ref of closingIssues(owner, name, pr.body)) {
      const target = this.repos.get(`${ref.owner}/${ref.name}`.toLowerCase());
      const issue = target?.issues.get(ref.number);
      if (target && issue) {
        issue.state = 'closed';
        target.closedByMerge.add(issue.number);
        target.version++;
      }
    }
    this.repo(owner, name).version++;
  }

  private issueKey(owner: string, name: string, number: number): string {
    return `${owner}/${name}#${number}`.toLowerCase();
  }

  private record(method: keyof GitHub, owner: string, name: string): void {
    this.calls.push({ method, repo: `${owner}/${name}` });
  }

  private maybeFail(method: keyof GitHub): void {
    const left = this.failing.get(method);
    if (left === undefined) return;
    if (left <= 1) this.failing.delete(method);
    else this.failing.set(method, left - 1);
    throw new Error(`GitHub ${method} failed: 502 Bad Gateway`);
  }

  private openPull(owner: string, name: string, number: number): FakePullRequest {
    const pr = this.pull(owner, name, number);
    if (pr.state !== 'open') throw new Error(`PR #${number} is not open`);
    return pr;
  }

  private pull(owner: string, name: string, number: number): FakePullRequest {
    const pr = this.repo(owner, name).pulls.find((p) => p.number === number);
    if (!pr) throw new Error(`no PR #${number} on ${owner}/${name}`);
    return pr;
  }

  private repo(owner: string, name: string): FakeRepo {
    // Like GitHub, owner and repo names match whatever their case.
    const repo = this.repos.get(`${owner}/${name}`.toLowerCase());
    if (!repo) throw new Error(`no repo ${owner}/${name}`);
    return repo;
  }
}

// The issues a PR body links with "Closes #n" or "Closes owner/name#n".
function closingIssues(owner: string, name: string, body: string): IssueRef[] {
  return [...body.matchAll(/\bCloses (?:([\w.-]+)\/([\w.-]+))?#(\d+)\b/gi)].map((m) => ({
    owner: m[1] ?? owner,
    name: m[2] ?? name,
    number: Number(m[3]),
  }));
}
