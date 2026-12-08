// The engine: the Ticket state machine. It talks to the outside only through
// the AgentRunner and GitHub ports, the store and the repo workspace.
//
// Waiting -> Ready when every blocker is Merged; Ready -> Running when the
// Ticket's Agent has a free slot, in queue order; then Running -> Reviewing ->
// Merged or Awaiting merge. A failed Run goes back to Ready one Model Tier up;
// failing at the top is a Handback, where the user can Retry or Take over.
// Polling GitHub picks up external merges and model and door label edits.
import { z } from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import {
  escalationSettingsSchema,
  modelTierSchema,
  type Agent,
  type ApprovedPlan,
  type Door,
  type EscalationSettings,
  type ListTicketsQuery,
  type ModelTier,
  type ParallelLimits,
  type PlanDraft,
  type RegisterApprovedPlanRequest,
  type RegisterTicketRequest,
  type RunOutcomeKind,
  type TargetRepo,
  type Ticket,
  type TicketState,
  type UpdateParallelLimitsRequest,
} from '../shared/api.ts';
import {
  reviewOutcomeSchema,
  runOutcomeSchema,
  type AgentRunner,
  type RunEvent,
  type RunMode,
  type RunOutcome,
  type Usage,
} from './agent-runner.ts';
import { amendmentBase, AmendmentRefused, issueText, normalText, planDiff } from './amendment.ts';
import type { Clock } from './clock.ts';
import { appendRunLog, deleteRunLogs } from './data-folder.ts';
import type { ChecksState, FailedJob, GitHub, Issue, IssueRef, MergePolicy, NewIssue, PullRequestState, RepoSnapshot } from './github.ts';
import { doorFromLabels, modelLabel, tierFromLabels } from './labels.ts';
import { IssueNotFound, PullRequestHeadChanged } from './github.ts';
import {
  connectedTier,
  DEFAULT_ESCALATION_SETTINGS,
  nextTier,
  nextTierOf,
  otherAgent,
  reviewerTier,
  tierLabel,
} from './ladder.ts';
import { Quota, type QuotaOwner, type TurnOutcome } from './quota.ts';
import { prSkill } from './pr-skill.ts';
import type { AmendmentConflict, Cancellation, LabelSwap, ReviewContext, Store, StoredPlan, StoredTicket } from './store.ts';
import { priced } from './usage.ts';
import { BranchMoved, RepoWorkspace, type TicketFolders } from './workspace.ts';

// Live output kept in memory per Ticket; older lines drop off.
export const OUTPUT_LINES_KEPT = 2000;

export class NotYetHandled extends Error {}

// A command the Orchestrator turns down as things stand (HTTP 409).
export class Refused extends Error {}

export class NotFound extends Error {}

const CI_POLL_MS = 5_000;
// How soon the merge step looks again at a PR whose CI was still running.
const MERGE_RECHECK_MS = 30_000;
// After an Orchestrator or GitHub error, the next try waits 1, 2, 4, 8, then 15 minutes.
const RETRY_BACKOFF_MS = 60_000;
const RETRY_BACKOFF_CAP_MS = 15 * 60_000;
const retryDelay = (attempts: number) => Math.min(RETRY_BACKOFF_MS * 2 ** (attempts - 1), RETRY_BACKOFF_CAP_MS);
// Run outcomes that are themselves a Handback (Activity shows them through the Run).
const HANDBACK_RUN_OUTCOMES: ReadonlySet<RunOutcomeKind> = new Set<RunOutcomeKind>(['stopped', 'needs-permission', 'ci-timed-out']);
const HEAD_MOVED = 'The pull request changed on GitHub after the Run published its commits.';
const PR_CLOSED = 'The pull request was closed without merging.';
const retargeted = (base: string, defaultBranch: string) =>
  `The pull request now targets ${base}, not ${defaultBranch}; the Orchestrator won't merge it there.`;
const RUN_STOPPED = 'The user stopped the Run.';
const CI_TIMEOUT = "CI didn't finish.";
const REFRESHES_CONFLICTED = 'The default branch moved and conflicted with this Ticket again after two Refreshes in a row.';
// The local branch holds commits the Orchestrator never published.
const LOCAL_BRANCH_MOVED = 'The local Ticket branch moved after publication; the Orchestrator won\'t rebase it.';

type SyncOutcome = 'up-to-date' | 'rebased' | 'refresh';

// Race a GitHub read with shutdown or a deadline without leaving an abort
// listener attached after each poll.
async function untilAborted<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([read, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type EngineDeps = {
  planChanged: (id: number) => void;
  store: Store;
  github: GitHub;
  agentRunner: AgentRunner;
  clock: Clock;
  // A PR stopped at the merge Checkpoint, titled with why; the Needs-you tracker notifies it.
  mergeCheckpoint: (ticketId: number, title: string) => void;
  dataFolder: string;
  log: (message: string, error?: unknown) => void;
  // Stops the Target Repo's Planner work and waits until it has let go of the repo's folder.
  stopPlannerWork: (repoId: number) => Promise<void>;
  resumePausedPlans: () => void;
  // The oldest Paused Plan waiting for this Agent, if any.
  pausedPlanFor: (agent: Agent) => number | undefined;
};

type Call = 'one-way' | 'two-way' | 'unclear';

// How the Agent's side of a Run ended, with the usage it reported, if any.
type AgentEnd<T> = (
  | { kind: 'result'; result: T }
  | { kind: 'crashed'; message: string }
  | { kind: 'timed-out' }
  | { kind: 'quota-hit' }
  | { kind: 'stopped' } // the server is stopping
) & { usage?: Usage };

// How a whole Run ended, once commits and CI are checked.
type RunEnd =
  | { kind: 'succeeded'; run: RunOutcome; runId: number; prNumber: number; head: string }
  | { kind: 'failed'; outcome: RunOutcomeKind; reason: string }
  | { kind: 'not-a-failure' } // Orchestrator or GitHub error: no Model Tier used up
  | { kind: 'quota-hit' }
  | { kind: 'handback'; reason: string } // stopped for the user, no Model Tier used up
  | { kind: 'requeue' } // quota changed before the Agent started: Routing decides again
  | { kind: 'stopped' };

// Any one-way call wins; an unclear call counts as one-way.
function mostCautious(...calls: Call[]): Door {
  return calls.every((c) => c === 'two-way') ? 'two-way' : 'one-way';
}

// Two merge-policy reads agree on everything that decides a merge.
function samePolicy(a: MergePolicy, b: MergePolicy): boolean {
  const checks = (p: MergePolicy) => p.requiredChecks.map((c) => `${c.appId ?? ''}:${c.context}`).sort().join('\n');
  return a.method === b.method && a.requiresApproval === b.requiresApproval && a.strict === b.strict && checks(a) === checks(b);
}

// A hidden line naming one part of one Plan, kept in its issue's body. Plan ids
// restart in a new data folder, so the Plan's creation time is part of its name.
function planMarker(plan: StoredPlan, part: string): string {
  return `<!-- t3o:plan=${plan.id}@${plan.createdAt} ${part} -->`;
}

// One issue an amendment rewrites: the Spec, or a Ticket. `before` is its baseline (GitHub
// when the amendment started), `after` the amendment's; a Ticket's tier and door are labels.
type IssueText = { title: string; body: string; tier?: ModelTier; door?: Door };
type IssueRewrite = { key: string; ref: IssueRef; before: IssueText; after: IssueText };
type IssueField = 'title' | 'body' | 'tier' | 'door';

function onGitHub(issue: Issue, field: IssueField): string | null {
  if (field === 'title') return normalText(issue.title);
  if (field === 'body') return normalText(issueText(issue.body));
  if (field === 'door') return doorFromLabels(issue.labels);
  const tier = tierFromLabels(issue.labels);
  return tier && tierLabel(tier);
}

function inText(text: IssueText, field: IssueField): string | null {
  if (field === 'title') return normalText(text.title);
  if (field === 'body') return normalText(text.body);
  if (field === 'door') return text.door ?? null;
  return text.tier ? tierLabel(text.tier) : null;
}

// The fields the amendment changes on this issue, by the one normalising comparison.
function writtenFields({ before, after }: IssueRewrite): IssueField[] {
  const fields: IssueField[] = ['title', 'body', ...(before.tier ? (['tier', 'door'] as const) : [])];
  return fields.filter((field) => inText(before, field) !== inText(after, field));
}

// Written fields GitHub holds as neither the baseline nor the amendment: edited on
// GitHub since the amendment started. Fields it doesn't write are never compared.
function editedOnGitHub(rewrite: IssueRewrite, issue: Issue, swaps: LabelSwap[]): IssueField[] {
  return writtenFields(rewrite).filter((field) => {
    // A swap this amendment started: only its recorded old and new labels are expected
    // (both while it is cut short); any other routing label is an edit made on GitHub.
    const swap = swapOf(swaps, rewrite.ref, field);
    if (swap) return routingLabels(issue, field).some((l) => l !== swap.old && l !== swap.new);
    const now = onGitHub(issue, field);
    return now !== inText(rewrite.before, field) && now !== inText(rewrite.after, field);
  });
}

const routingLabels = (issue: Issue, field: IssueField) =>
  issue.labels.filter((l) => l.startsWith(field === 'tier' ? 'model:' : 'door:'));

const swapOf = (swaps: LabelSwap[], ref: IssueRef, field: IssueField) =>
  swaps.find((s) => s.issue === issueKey(ref) && s.field === field);

const issueKey = (ref: IssueRef) => `${ref.owner}/${ref.name}#${ref.number}`.toLowerCase();

// The `model:*` or `door:*` label a rewrite puts on its issue, for a label field.
function targetLabel({ after }: IssueRewrite, field: IssueField): string | undefined {
  if (field === 'tier') return after.tier && modelLabel(after.tier);
  if (field === 'door') return after.door && `door:${after.door}`;
  return undefined;
}

const sameTier = (a: ModelTier, b: ModelTier) =>
  a.agent === b.agent && a.model === b.model && a.effort === b.effort;

export function branchName(issueNumber: number, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  // A title with no ASCII letters or digits still gets a slug.
  return `t3o/${issueNumber}-${slug || 'issue'}`;
}

function publicTicket({
  body: _body,
  publishedHead: _head,
  pausedFrom: _pausedFrom,
  quotaHold: _quotaHold,
  fixUp: _fixUp,
  reviewContext,
  cancellation: _cancellation,
  refreshes: _refreshes,
  ...ticket
}: StoredTicket): Ticket {
  return ticket.state === 'reviewing' && reviewContext
    ? { ...ticket, reviewTier: reviewContext.tier }
    : ticket;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Diagnostics = { agentReason?: string; failedJobs?: FailedJob[] };

// What the next Run is told about a failed one: why it failed, the Agent's own
// stated reason, and each failing CI job's name and log tail, whichever exist.
function failureNote(tier: ModelTier, outcome: RunOutcomeKind, reason: string, diagnostics: Diagnostics): string {
  const agentReason = diagnostics.agentReason?.trim();
  const jobs = (diagnostics.failedJobs ?? []).map((job) => `### ${job.name}\n\n\`\`\`\n${job.logTail}\n\`\`\``);
  return [
    `The previous Run, at ${tierLabel(tier)}, ended ${outcome}: ${reason}`,
    ...(agentReason && agentReason !== reason ? [`The Agent said: ${agentReason}`] : []),
    ...(jobs.length > 0 ? ['Failing CI jobs:', ...jobs] : []),
  ].join('\n\n');
}

const codeReviewSkill = readFileSync(new URL('./skills/code-review/SKILL.md', import.meta.url), 'utf8');

function runInstructions(ticket: StoredTicket, note: string | null): string {
  const task = [
    `# ${ticket.title}\n\n${ticket.body}`,
    'Return the PR body in prBody using the bundled pr skill below. Match the door and blast radius in the body to the structured result fields. The Orchestrator publishes the body.',
    prSkill,
  ].join('\n\n');
  if (note === null) return task;
  return `${task}\n\n## Why the previous Run failed\n\n${note}\n\nYou start fresh from the latest default branch. Don't repeat that failure.`;
}


export class Engine {
  private listeners = new Set<(ticket: Ticket) => void>();
  private outputListeners = new Set<(ticketId: number, text: string) => void>();
  private outputs = new Map<number, string[]>();
  private inFlight = new Set<Promise<void>>();
  private stopping = new AbortController();
  private activeWork = new Map<number, { controller: AbortController; settled: Promise<void> }>();
  // Agent executions in progress: a slot is held from the Run's start until the
  // Agent returns, not while the Orchestrator pushes, opens the PR and waits on CI.
  private slotsInUse: Record<Agent, number> = { claude: 0, codex: 0 };
  // Reviews waiting for their Agent's slot or quota, in arrival order: each one's start attempt.
  private waitingReviews = new Map<() => void, { agent: Agent; ticketId: number }>();
  private repoLocks = new Map<string, Promise<void>>();
  private labelReadSequence = 0;
  private labelObservations = new Map<number, number>();
  // Approved merges waiting on the planned door or on conflicting door observations.
  private pendingMerges = new Map<number, { prNumber: number; head: string; read: number }>();
  // Tickets the Orchestrator is merging itself right now (auto-merge).
  private autoMerging = new Set<number>();
  // In-flight merge decisions, so a cancellation can wait for one to finish.
  private decidingMerge = new Map<number, Promise<void>>();
  // `<ticket>:<head>` a merge decision already tried to bring up to date, so a stale
  // "behind" from GitHub can't start another rebase of the same head.
  private syncedAt = new Set<string>();
  // The default branch's remote head each Ticket at the merge Checkpoint was last
  // brought up to date with (see followDefaultBranch).
  private defaultHeads = new Map<number, string>();
  // Rebases or Refreshes in progress after the default branch moved, per Ticket.
  private syncing = new Map<number, Promise<SyncOutcome | undefined>>();
  // Tickets being cancelled: no merge decision may merge them meanwhile.
  private cancelling = new Map<number, Promise<void>>();
  // Retry and Take over in flight, per Ticket: a cancellation waits for them, so a
  // reopen still on its way to GitHub lands before the cancellation's close and re-read.
  private handbackActions = new Map<number, Promise<unknown>>();
  private cancellingPlans = new Map<number, Promise<void>>();
  private cancelledCleanup = new Map<number, Promise<void>>();
  private reconciliationNeeded = new Set<number>();
  private mergeRechecks = new Map<number, () => void>(); // cancels, per Ticket
  // Tickets put back Ready by an Orchestrator or GitHub error: schedule() leaves each
  // alone until its backoff ends, then its timer schedules again. Not persisted: a
  // restart tries at once.
  private retryBackoff = new Map<number, { attempts: number; until: number; cancel: () => void }>();
  // Failed merge decisions in a row, per Ticket, for their retry backoff.
  private mergeAttempts = new Map<number, number>();
  // Failed syncs (rebase or push) in a row under an approval, for their retry backoff.
  private syncFailures = new Map<number, number>();
  // Tickets the user is merging or requesting changes on from the dashboard: no
  // branch sync starts meanwhile, and the action waits for one in flight.
  private userActions = new Set<number>();
  private deps: EngineDeps;
  private quota: Quota;

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.quota = new Quota(deps.store, deps.clock, () => this.quotaFreed());
  }

  subscribe(listener: (ticket: Ticket) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Live Agent output of every Run and Review, line by line.
  subscribeOutput(listener: (ticketId: number, text: string) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  output(ticketId: number): string[] {
    return [...(this.outputs.get(ticketId) ?? [])];
  }

  tickets(): Ticket[] {
    return this.deps.store.listTickets().map(publicTicket);
  }

  async listTickets({ state, agent, repoId, q }: ListTicketsQuery): Promise<Ticket[]> {
    const tickets = this.tickets().filter((ticket) =>
      (state === undefined || ticket.state === state) &&
      (agent === undefined || ticket.tier.agent === agent) &&
      (repoId === undefined || ticket.repoId === repoId)
    );
    const term = q?.toLowerCase();
    if (!term) return tickets;

    const matches = (text: string) => text.toLowerCase().includes(term);
    const matching = await Promise.all(tickets.map(async (ticket) => {
      if (matches(ticket.title) || this.outputs.get(ticket.id)?.some(matches)) return true;
      if (ticket.prNumber === null) return false;
      const [owner, name] = ticket.repo.split('/') as [string, string];
      return matches(await this.deps.github.getPullRequestTitle(owner, name, ticket.prNumber));
    }));
    return tickets.filter((_, index) => matching[index]);
  }

  targetRepos(): TargetRepo[] {
    return this.deps.store.listTargetRepos();
  }

  // Adding and removing one repo never overlap: each takes that repo's lock and
  // checks again inside it, before it touches the repo's folder.
  async addTargetRepo(owner: string, name: string): Promise<TargetRepo> {
    return this.withRepoLock(owner, name, async () => {
      const { store, github, dataFolder } = this.deps;
      const live = store.findTargetRepo(owner, name);
      if (live) throw new Refused(`${live.owner}/${live.name} is already a Target Repo`);
      const info = await github.getRepo(owner, name);
      // No live Target Repo owns this folder (checked above, under the lock), so the
      // clone may clear out whatever a failed clone or removal left there.
      await new RepoWorkspace(dataFolder, owner, name).clone(info.cloneUrl);
      return store.addTargetRepo({ owner, name, defaultBranch: info.defaultBranch });
    });
  }

  // Deletes the Target Repo's clone, worktrees, scratch folders and Run logs. Its
  // Tickets' Runs and Reviews stay on record, so Cost estimates keep their history.
  // The repo stays listed until cleanup has finished, so a failed cleanup can be retried;
  // from the moment cleanup starts it takes no new work, across restarts too.
  async removeTargetRepo(id: number): Promise<void> {
    const found = this.deps.store.getTargetRepo(id);
    if (!found) throw new NotFound(`no Target Repo ${id}`);
    await this.withRepoLock(found.owner, found.name, async () => {
      const { store, clock, dataFolder } = this.deps;
      const repo = store.getTargetRepo(id);
      if (!repo) throw new NotFound(`no Target Repo ${id}`);
      // Reviews use the same Target Repo's workspace and block removal like Runs.
      const busy = store.listTicketsOfRepo(id).find((t) => t.state === 'running' || t.state === 'reviewing');
      if (busy) {
        const now = busy.state === 'running' ? 'Running' : 'Reviewing';
        throw new Refused(
          `${repo.owner}/${repo.name} can't be removed while its Tickets are Running: #${busy.issueNumber} is ${now}`,
        );
      }
      store.markTargetRepoRemoving(id, clock.now()); // no new Ticket or Plan from here
      await this.deps.stopPlannerWork(id);
      await new RepoWorkspace(dataFolder, repo.owner, repo.name).remove();
      await deleteRunLogs(dataFolder, store.listRunIds(id));
      store.markTargetRepoRemoved(id, clock.now());
    });
  }

  // The user's override: a Paused Ticket returns to its previous state and its next
  // Run starts at its own Model Tier whatever the quota readings say.
  resumeTicket(id: number): Ticket {
    const { store } = this.deps;
    const ticket = store.getTicket(id);
    if (!ticket) throw new NotFound(`no Ticket ${id}`);
    if (ticket.state !== 'paused') throw new Refused(`Ticket ${id} is not Paused`);
    // A repeated Resume keeps the override it already gave, and how the Run starts.
    const quotaHold = ticket.quotaHold === 'same-tier' ? 'override-same-tier'
      : ticket.quotaHold === 'restart' ? 'override-restart'
      : ticket.quotaHold === 'override-same-tier' || ticket.quotaHold === 'override-restart' ? ticket.quotaHold
      : 'override';
    store.updateTicket(id, { state: ticket.pausedFrom ?? 'ready', pausedFrom: null, quotaHold });
    this.emit(id);
    this.schedule();
    return publicTicket(store.getTicket(id)!);
  }

  async retryTicket(id: number, tier: ModelTier): Promise<Ticket> {
    return this.withHandback(id, async (ticket, repo) => {
      const { store, github } = this.deps;
      if (!this.settings().ladder.some((candidate) => tierLabel(candidate) === tierLabel(tier))) {
        throw new Refused('Choose a Model Tier on the Ladder');
      }
      // Routing would move a disconnected Agent's tier the same way: show where it will run.
      const chosen = connectedTier(this.routingLadder(), tier, this.deps.agentRunner.agents);
      if (!chosen) throw new Refused('No Agent is connected');
      if (ticket.prNumber !== null) {
        const pr = await github.getPullRequest(repo.owner, repo.name, ticket.prNumber);
        this.assertHandedBack(id);
        if (pr.state === 'merged') {
          await this.merged(ticket);
          throw new Refused(`Ticket ${id} has already merged`);
        }
        if (pr.state === 'closed') {
          await github.reopenPullRequest(repo.owner, repo.name, ticket.prNumber);
          // A cancellation that started meanwhile closes it again (see cancelTicketNow).
          this.assertHandedBack(id);
          // A snapshot taken before the reopen may still be in flight.
          this.labelObservations.set(id, this.beginLabelRead());
        }
      }
      this.assertHandedBack(id);
      store.transaction(() => store.updateTicket(id, {
        state: 'ready', tier: chosen, handbackReason: null, pausedFrom: null, quotaHold: null, fixUp: null,
      }));
      const ready = publicTicket(store.getTicket(id)!);
      this.emit(id);
      this.schedule();
      return ready;
    });
  }

  async takeOverTicket(id: number) {
    return this.withHandback(id, async (ticket, repo) => {
      const workspace = new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
      const { worktree } = workspace.ticketFolders(ticket.issueNumber);
      // Stops during worktree preparation can leave the Ticket without a checkout.
      if (!existsSync(worktree)) {
        await workspace.prepareTicket(ticket.issueNumber, ticket.branch, repo.defaultBranch, {
          canStart: () => true, reset: false,
        });
      }
      this.assertHandedBack(id);
      this.deps.store.transaction(() => this.deps.store.updateTicket(id, {
        state: 'taken-over', handbackReason: null,
      }));
      this.emit(id);
      return { worktree, branch: ticket.branch };
    });
  }

  private async withHandback<T>(id: number, action: (ticket: StoredTicket, repo: TargetRepo) => Promise<T>): Promise<T> {
    const { store } = this.deps;
    const found = store.getTicket(id);
    if (!found) throw new NotFound(`no Ticket ${id}`);
    const repo = store.getTargetRepo(found.repoId);
    if (!repo) throw new Refused('The Target Repo was removed');
    const work = this.withRepoLock(repo.owner, repo.name, async () => {
      const ticket = store.getTicket(id)!;
      if (ticket.state !== 'handback') throw new Refused(`Ticket ${id} is not handed back`);
      this.assertHandedBack(id);
      const amendment = this.amendmentHolds().get(id);
      if (amendment !== undefined) {
        throw new Refused(`Ticket ${id} is held by Plan ${amendment}, an amendment whose approval is unfinished: retry that approval or discard the amendment first`);
      }
      if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) {
        throw new Refused('The Target Repo was removed');
      }
      return action(ticket, repo);
    });
    this.trackHandbackAction(id, work);
    return work;
  }

  // Work that can reopen a handed-back Ticket's PR: a cancellation waits for it to
  // finish before it closes the PR, so a late reopen can't outlive the cancellation.
  private trackHandbackAction(id: number, work: Promise<unknown>): void {
    const settled = work.then(() => undefined, () => undefined);
    this.handbackActions.set(id, settled);
    void settled.then(() => {
      if (this.handbackActions.get(id) === settled) this.handbackActions.delete(id);
    });
  }

  // Retry and Take over act only on a Handback that no cancellation has started on.
  private assertHandedBack(id: number): void {
    const ticket = this.deps.store.getTicket(id)!;
    if (ticket.cancellation) throw new Refused(`Ticket ${id} is being cancelled`);
    if (ticket.state !== 'handback') throw new Refused(`Ticket ${id} is no longer handed back`);
  }

  async stopTicket(id: number): Promise<Ticket> {
    const ticket = this.deps.store.getTicket(id);
    if (!ticket) throw new NotFound(`no Ticket ${id}`);
    const work = this.activeWork.get(id);
    if (ticket.state !== 'running' || !work || work.controller.signal.aborted) {
      throw new Refused(`Ticket ${id} has no Run to stop`);
    }
    work.controller.abort('user');
    await work.settled;
    return this.ticket(id)!;
  }

  ticket(id: number): Ticket | undefined {
    const ticket = this.deps.store.getTicket(id);
    return ticket && publicTicket(ticket);
  }

  // The user merges from the dashboard: only the head the Orchestrator published,
  // with the repo's allowed method. It counts as a merge decision, so a cancellation
  // waits for it and no auto-merge decision runs meanwhile.
  async mergeTicket(id: number): Promise<Ticket> {
    await this.atMergeCheckpoint(id);
    const merging = this.mergeAtCheckpoint(id);
    const settled = merging.then(() => undefined, () => undefined);
    this.decidingMerge.set(id, settled);
    try {
      await merging;
    } finally {
      if (this.decidingMerge.get(id) === settled) this.decidingMerge.delete(id);
      this.userActions.delete(id);
    }
    return publicTicket(this.deps.store.getTicket(id)!);
  }

  private async mergeAtCheckpoint(id: number): Promise<void> {
    const { store, github } = this.deps;
    const ticket = store.getTicket(id)!;
    const repo = store.getTargetRepo(ticket.repoId)!;
    const { prNumber, publishedHead } = ticket;
    if (prNumber === null || !publishedHead) throw new Refused(`Ticket ${id} has no published pull request`);
    // The PR is read after the policy, as for an automatic merge, so a retarget during
    // the policy read is still seen.
    const { method } = await github.getMergePolicy(repo.owner, repo.name, repo.defaultBranch);
    const pr = await github.getPullRequest(repo.owner, repo.name, prNumber);
    // Anything may have moved the Ticket on during those reads.
    const current = store.getTicket(id)!;
    if (current.state !== 'awaiting-merge' || frozen(current) || this.cancelling.has(id)) {
      throw new Refused(`Ticket ${id} is no longer Awaiting merge`);
    }
    if (pr.state !== 'open') {
      await this.observePullState(current, pr.state);
      return;
    }
    // As with an automatic merge, a retargeted base or moved head is a Handback: the
    // policy read and the merge both assume the repo's default branch.
    if (pr.base !== repo.defaultBranch) {
      this.handBack(id, retargeted(pr.base, repo.defaultBranch));
      return;
    }
    if (pr.head !== publishedHead) {
      this.handBack(id, HEAD_MOVED);
      return;
    }
    if (!method) throw new Refused(`${repo.owner}/${repo.name} allows no merge method the Orchestrator can use`);
    try {
      await github.mergePullRequest(repo.owner, repo.name, prNumber, method, publishedHead);
    } catch (error) {
      if (!(error instanceof PullRequestHeadChanged)) throw error;
      if (store.getTicket(id)!.state === 'awaiting-merge') this.handBack(id, HEAD_MOVED);
      return;
    }
    await this.merged(store.getTicket(id)!);
  }

  // "Request changes": a same-tier Run continues the published branch with the
  // user's feedback. Its success gets a fresh Review; its failure is a Handback.
  async requestChanges(id: number, feedback: string): Promise<Ticket> {
    const ticket = await this.atMergeCheckpoint(id);
    const { store } = this.deps;
    try {
      const head = ticket.publishedHead;
      if (ticket.prNumber === null || !head) throw new Refused(`Ticket ${id} has no published pull request`);
      this.pendingMerges.delete(id);
      store.transaction(() => store.updateTicket(id, {
        state: 'ready', fixUp: { head, findings: feedback, requested: true },
      }));
    } finally {
      this.userActions.delete(id);
    }
    this.emit(id);
    this.schedule();
    return publicTicket(store.getTicket(id)!);
  }

  // The user acts only on a Ticket Awaiting merge that no cancellation has started
  // on, once any merge decision in flight has finished.
  private async atMergeCheckpoint(id: number): Promise<StoredTicket> {
    const { store } = this.deps;
    if (!store.getTicket(id)) throw new NotFound(`no Ticket ${id}`);
    for (;;) {
      const busy = this.decidingMerge.get(id) ?? this.syncing.get(id);
      if (!busy) break;
      await busy.catch(() => undefined);
    }
    if (this.userActions.has(id)) throw new Refused(`Ticket ${id} is already being merged or changed`);
    const ticket = store.getTicket(id)!;
    if (ticket.cancellation || this.cancelling.has(id)) throw new Refused(`Ticket ${id} is being cancelled`);
    if (ticket.state !== 'awaiting-merge') throw new Refused(`Ticket ${id} is not Awaiting merge`);
    if (!store.getTargetRepo(ticket.repoId) || store.isTargetRepoRemoving(ticket.repoId)) {
      throw new Refused('The Target Repo was removed');
    }
    // Registered with no await after the checks; the caller releases it.
    this.userActions.add(id);
    return ticket;
  }

  takeoverLocation(id: number) {
    const ticket = this.deps.store.getTicket(id);
    if (ticket?.state !== 'taken-over') return undefined;
    const repo = this.deps.store.getTargetRepo(ticket.repoId);
    if (!repo || this.deps.store.isTargetRepoRemoving(repo.id)) return undefined;
    const workspace = new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
    return { worktree: workspace.ticketFolders(ticket.issueNumber).worktree, branch: ticket.branch };
  }

  async registerTicket({ repoId, ...ticket }: RegisterTicketRequest): Promise<Ticket> {
    const plan = await this.registerApprovedPlan({ repoId, tickets: [ticket] });
    return plan.tickets[0]!;
  }

  async approveDraft(id: number, repoId: number, draft: PlanDraft): Promise<ApprovedPlan> {
    const { github, store } = this.deps;
    const repo = store.getTargetRepo(repoId);
    if (!repo) throw new NotFound(`no Target Repo ${repoId}`);
    const { owner, name } = repo;
    return this.withRepoLock(owner, name, async () => {
      if (!store.getTargetRepo(repoId) || store.isTargetRepoRemoving(repoId)) {
        throw new Refused(`${repo.owner}/${repo.name} is being removed or was removed`);
      }
      const plan = store.getPlan(id)!;
      if (plan.amendsPlanId !== undefined) {
        const work = this.applyAmendment(plan, repo, draft);
        // A Re-plan reopens its Ticket's PR: Cancel Plan waits for it like for a Retry.
        if (plan.replanTicketId !== undefined) this.trackHandbackAction(plan.replanTicketId, work);
        return work;
      }
      const published = plan.publishedIssues;
      // A create whose answer was lost, or a crash before its number was saved, left
      // the issue on GitHub unsaved: its hidden marker finds it instead of a second create.
      async function publish(index: number, part: string, issue: NewIssue): Promise<IssueRef> {
        const saved = published[index];
        if (saved) return saved;
        // From here an issue may exist on GitHub before its number is saved (a lost answer).
        if (!plan.publicationStarted) {
          store.markPublicationStarted(id);
          plan.publicationStarted = true;
        }
        const marker = planMarker(plan, part);
        const created = await github.findIssueByMarker({ owner, name }, marker, plan.createdAt)
          ?? await github.createIssue({ owner, name }, { ...issue, body: `${issue.body}\n\n${marker}` });
        published[index] = created;
        store.savePublishedIssues(id, published);
        return created;
      }

      const spec = await publish(0, 'spec', draft.spec);
      const issues = new Map<string, IssueRef>();
      for (const [index, ticket] of draft.tickets.entries()) {
        const { agent, model, effort } = ticket.tier;
        const issue = await publish(index + 1, `ticket=${encodeURIComponent(ticket.key)}`, {
          title: ticket.title,
          body: ticket.body,
          labels: [`model:${agent}:${model}/${effort}`, `door:${ticket.door}`],
        });
        issues.set(ticket.key, issue);
        await github.addSubIssue(spec, issue);
      }
      for (const ticket of draft.tickets) {
        for (const key of new Set(ticket.blockedBy)) await github.addBlocker(issues.get(ticket.key)!, issues.get(key)!);
      }
      if (plan.seedIssueNumber !== undefined) {
        const url = `https://github.com/${spec.owner}/${spec.name}/issues/${spec.number}`;
        await github.ensureIssueComment({ owner, name, number: plan.seedIssueNumber }, `Planned in [Spec #${spec.number}](${url}).`);
      }
      const approved = await this.registerApprovedPlan({
        repoId,
        tickets: draft.tickets.map(({ key, tier, door }) => ({ issueNumber: issues.get(key)!.number, tier, door })),
      }, id);
      return { ...approved, spec };
    });
  }

  // Applies an approved amendment's diff on GitHub, then locally. Every GitHub write is
  // idempotent (new issues are found by their hidden marker), so a failed or
  // interrupted approval is simply retried. The Tickets it rewrites are held out of
  // the queue meanwhile (see amendmentHolds), so none of them can start under it.
  private async applyAmendment(plan: StoredPlan, repo: TargetRepo, draft: PlanDraft): Promise<ApprovedPlan> {
    const { store, github } = this.deps;
    const { owner, name } = repo;
    const target = store.getPlan(plan.amendsPlanId!);
    if (target?.amendedByPlanId !== undefined) throw new AmendmentRefused(`Plan ${target.id} was amended since: start a new amendment`);
    const live = target && amendmentBase(store, plan);
    if (!live || target.approvedPlanId === undefined) throw new AmendmentRefused(`Plan ${plan.amendsPlanId} is not a live Plan`);
    const approvedPlanId = target.approvedPlanId;
    const diff = planDiff(store, live, draft, plan.replanTicketId);
    if (diff.refused.length > 0) throw new AmendmentRefused(diff.refused.map((r) => r.reason).join('; '));
    const liveByKey = new Map(live.tickets.map((t) => [t.key, t]));
    const changed = new Map(diff.changed.map((c) => [c.key, c.fields]));
    const removed = diff.removed.map((r) => liveByKey.get(r.key)!);
    try {
      // Before anything is written, and again just before each issue is written: the
      // fields an issue's rewrite writes must still read as the baseline (or as this
      // amendment already wrote them, on a retry). An edit made on GitHub since is
      // never overwritten: the approval is refused as a conflict.
      const rewrites: IssueRewrite[] = [
        ...(diff.spec ? [{ key: 'spec', ref: live.spec, before: live.draft.spec, after: draft.spec }] : []),
        ...draft.tickets.flatMap((ticket) => {
          const before = liveByKey.get(ticket.key);
          return before && changed.get(ticket.key)?.some((f) => f !== 'blockedBy')
            ? [{ key: ticket.key, ref: before.issue, before, after: ticket }]
            : [];
        }),
      ];
      const conflictOf = (rewrite: IssueRewrite, issue: Issue) => {
        const fields = editedOnGitHub(rewrite, issue, store.getPlan(plan.id)!.labelSwaps).map((f) => (f === 'tier' ? 'model label' : f === 'door' ? 'door label' : f));
        return fields.length === 0 ? [] : [{
          key: rewrite.key,
          issueNumber: rewrite.ref.number,
          reason: `#${rewrite.ref.number} was edited on GitHub (${fields.join(', ')}) since this amendment started: discard it and amend again, so the change starts from GitHub`,
        }];
      };
      const refuse = (conflicts: AmendmentConflict[]): never => {
        store.setPlanConflicts(plan.id, conflicts);
        throw new AmendmentRefused(conflicts.map((c) => c.reason).join('; '));
      };
      const read = (ref: IssueRef) => github.getIssue(ref.owner, ref.name, ref.number);
      store.setPlanConflicts(plan.id, []);
      const precheck = await Promise.all(rewrites.map(async (rewrite) => conflictOf(rewrite, await read(rewrite.ref))));
      if (precheck.flat().length > 0) refuse(precheck.flat());

      // From the first write on, a refusal leaves the amendment publishing: GitHub has part of it.
      let started = plan.publicationStarted;
      const write = <T>(op: () => Promise<T>): Promise<T> => {
        if (!started) store.markPublicationStarted(plan.id);
        started = true;
        return op();
      };
      // Only the fields the diff changes are sent; labels are swapped one at a time.
      for (const rewrite of rewrites) {
        const issue = await read(rewrite.ref);
        const conflicts = conflictOf(rewrite, issue);
        if (conflicts.length > 0) refuse(conflicts);
        const pending = writtenFields(rewrite).filter((f) => onGitHub(issue, f) !== inText(rewrite.after, f));
        const text: { title?: string; body?: string } = {};
        if (pending.includes('title')) text.title = rewrite.after.title;
        if (pending.includes('body')) {
          text.body = [rewrite.after.body, ...(issue.body.match(/<!-- t3o:[^>]*-->/g) ?? [])].join('\n\n');
        }
        if (text.title !== undefined || text.body !== undefined) await write(() => github.updateIssue(rewrite.ref, text));
        // A label swap is recorded (exact old and new label) before it starts, adds the
        // new label before removing the old one, and on a retry removes only the
        // recorded old label, once the recorded new one is there.
        for (const field of ['tier', 'door'] as const) {
          const label = targetLabel(rewrite, field);
          if (!label || !writtenFields(rewrite).includes(field)) continue;
          const present = routingLabels(issue, field);
          let swap = swapOf(store.getPlan(plan.id)!.labelSwaps, rewrite.ref, field);
          if (!swap) {
            if (present.length === 1 && present[0] === label) continue; // already done
            swap = { issue: issueKey(rewrite.ref), field, old: present[0] ?? null, new: label };
            store.setLabelSwaps(plan.id, [...store.getPlan(plan.id)!.labelSwaps, swap]);
          }
          const { old } = swap;
          if (!present.includes(swap.new)) await write(() => github.addLabels(rewrite.ref, [swap.new]));
          if (old && old !== swap.new && present.includes(old)) await write(() => github.removeLabel(rewrite.ref, old));
        }
      }
      const issues = new Map<string, IssueRef>();
      for (const ticket of draft.tickets) {
        let issue = liveByKey.get(ticket.key)?.issue;
        if (!issue) {
          // A retry finds the issue an earlier attempt created by its hidden marker.
          const marker = planMarker(plan, `ticket=${encodeURIComponent(ticket.key)}`);
          issue = await github.findIssueByMarker({ owner, name }, marker, plan.createdAt)
            ?? await write(() => github.createIssue({ owner, name }, {
              title: ticket.title, body: `${ticket.body}\n\n${marker}`, labels: [modelLabel(ticket.tier), `door:${ticket.door}`],
            }));
          const created = issue;
          await write(() => github.addSubIssue(live.spec, created));
        }
        issues.set(ticket.key, issue);
      }
      for (const edge of diff.removedEdges) {
        await write(() => github.removeBlocker(liveByKey.get(edge.key)!.issue, liveByKey.get(edge.blockedBy)!.issue));
      }
      for (const edge of diff.addedEdges) await write(() => github.addBlocker(issues.get(edge.key)!, issues.get(edge.blockedBy)!));
      // A removed Ticket whose PR merged on GitHub meanwhile stays Merged: the merge wins.
      const mergedRemoved = new Set<number>();
      for (const entry of removed) {
        const prNumber = entry.ticket?.prNumber;
        if (prNumber != null) {
          let state = (await github.getPullRequest(owner, name, prNumber)).state;
          if (state === 'open') {
            try {
              await write(() => github.commentOnPullRequest(owner, name, prNumber, 'Closing this pull request because a Plan amendment removed its Ticket.'));
              await write(() => github.closePullRequest(owner, name, prNumber));
            } catch (error) {
              // GitHub refuses to close a PR that merged meanwhile: read it again to tell.
              state = (await github.getPullRequest(owner, name, prNumber)).state;
              if (state !== 'merged') throw error;
            }
            if (state === 'open') state = (await github.getPullRequest(owner, name, prNumber)).state;
          }
          if (state === 'merged') mergedRemoved.add(entry.ticket!.id);
        }
        await write(() => github.closeIssue(entry.issue.owner, entry.issue.name, entry.issue.number));
      }

      // GitHub now holds the amended Plan: read back what the Tickets need.
      const reads = await Promise.all(draft.tickets.map(async (ticket) => {
        const issue = issues.get(ticket.key)!;
        const rewritten = !liveByKey.has(ticket.key) || changed.has(ticket.key);
        return {
          ticket,
          issue: rewritten ? await github.getIssue(owner, name, issue.number) : undefined,
          blockers: rewritten ? await github.getBlockers(owner, name, issue.number) : undefined,
        };
      }));
      // Only the Re-plan's own Ticket can come back from a Handback (others were refused),
      // and only when the diff keeps it: a removed one was cancelled and its PR closed above.
      for (const kept of draft.tickets) {
        const entry = liveByKey.get(kept.key);
        const ticket = entry?.ticket && store.getTicket(entry.ticket.id);
        // A Ticket being cancelled is left alone: its cancellation closes the PR.
        const requeue = ticket?.state === 'handback' && !ticket.cancellation && ticket.id === plan.replanTicketId;
        if (requeue && ticket.prNumber !== null && (await github.getPullRequest(owner, name, ticket.prNumber)).state === 'closed') {
          await github.reopenPullRequest(owner, name, ticket.prNumber);
          this.labelObservations.set(ticket.id, this.beginLabelRead());
        }
      }
      if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) {
        throw new Refused(`${owner}/${name} was removed while the amendment was applied`);
      }

      const ids = store.transaction(() => {
        const ids = reads.map(({ ticket, issue, blockers }, position) => {
          const existing = liveByKey.get(ticket.key)?.ticket;
          if (!existing) {
            return store.addTicket({
              repoId: repo.id, issueNumber: issue!.number, title: issue!.title, body: issue!.body,
              branch: branchName(issue!.number, issue!.title), tier: ticket.tier, door: ticket.door,
              state: 'waiting', planId: approvedPlanId, planPosition: position, blockers: blockers!,
            }).id;
          }
          const current = store.getTicket(existing.id)!;
          if (issue) {
            store.rewriteTicket(current.id, { title: issue.title, body: issue.body, planPosition: position });
            store.updateTicket(current.id, { tier: ticket.tier, door: ticket.door });
            store.setBlockers(current.id, blockers!);
          } else {
            store.setPlanPosition(current.id, position); // the queue follows the amended order
          }
          if (current.state === 'handback' && current.id === plan.replanTicketId) {
            store.updateTicket(current.id, { state: 'waiting', handbackReason: null, pausedFrom: null, quotaHold: null, fixUp: null });
          }
          return current.id;
        });
        for (const id of ids) {
          const state = store.getTicket(id)!.state;
          if (state === 'waiting' || state === 'ready') store.updateTicket(id, { state: store.unmetBlockers(id) === 0 ? 'ready' : 'waiting' });
        }
        for (const entry of removed) {
          if (entry.ticket && !mergedRemoved.has(entry.ticket.id)) this.endCancelled(store.getTicket(entry.ticket.id)!);
        }
        store.savePublishedIssues(plan.id, [live.spec, ...draft.tickets.map((t) => issues.get(t.key)!)]);
        store.markPlanApproved(plan.id, approvedPlanId);
        store.markPlanAmended(target.id, plan.id);
        return ids;
      });
      for (const id of [...ids, ...removed.flatMap((t) => (t.ticket ? [t.ticket.id] : []))]) this.emit(id);
      for (const entry of removed) {
        const ticket = entry.ticket && store.getTicket(entry.ticket.id)!;
        if (ticket?.state === 'cancelled') this.track(this.stopCancelledTicket(ticket, repo));
        if (ticket && mergedRemoved.has(ticket.id)) this.track(this.merged(ticket));
      }
      const approved = store.getApprovedPlan(approvedPlanId)!;
      return { ...approved, spec: live.spec, tickets: ids.map((id) => publicTicket(store.getTicket(id)!)) };
    } finally {
      this.schedule();
    }
  }

  // Tickets that an amendment being approved rewrites or removes: none starts until the
  // amendment is applied, so no Run works an issue GitHub already shows rewritten. Read
  // from the store, so the hold outlasts a failed attempt and a restart until a retry lands.
  // Before an unfinished amendment is discarded: GitHub is the source of truth for the
  // Tickets it held, so each takes its issue's text, Model Tier and door labels and its
  // native blockers (Ready or Waiting decided as at registration), and a Ticket whose
  // issue the amendment already closed is cancelled.
  // A new Plan's issues on GitHub after a failed approval: the saved ones, plus the next
  // one if its create answer was lost (approval publishes in order and stops at the first
  // failure), found by its hidden marker and saved. Throws if GitHub can't be read.
  async findPublishedIssues(planId: number): Promise<IssueRef[]> {
    const { store, github } = this.deps;
    const plan = store.getPlan(planId);
    if (!plan?.draft || !plan.publicationStarted) return plan?.publishedIssues ?? [];
    const next = plan.publishedIssues.length;
    if (next > plan.draft.tickets.length) return plan.publishedIssues;
    const repo = store.getTargetRepoRecord(plan.repoId);
    if (!repo) return plan.publishedIssues;
    const part = next === 0 ? 'spec' : `ticket=${encodeURIComponent(plan.draft.tickets[next - 1]!.key)}`;
    const lost = await github.findIssueByMarker({ owner: repo.owner, name: repo.name }, planMarker(plan, part), plan.createdAt);
    if (!lost) return plan.publishedIssues;
    const published = [...plan.publishedIssues, lost];
    store.savePublishedIssues(planId, published);
    return published;
  }

  async reconcileAmendment(planId: number): Promise<void> {
    const { store, github } = this.deps;
    const held = [...this.amendmentHolds()].filter(([, plan]) => plan === planId).map(([id]) => id);
    for (const id of held) {
      const ticket = store.getTicket(id)!;
      const repo = store.getTargetRepo(ticket.repoId);
      if (!repo) continue;
      const issue = await github.getIssue(repo.owner, repo.name, ticket.issueNumber);
      const blockers = await github.getBlockers(repo.owner, repo.name, ticket.issueNumber);
      const current = store.getTicket(id)!;
      if (current.state === 'merged' || current.state === 'cancelled') continue;
      store.transaction(() => {
        if (issue.state === 'closed') {
          this.endCancelled(current);
          return;
        }
        store.syncTicketText(id, { title: issue.title, body: issue.body });
        const tier = tierFromLabels(issue.labels);
        const door = doorFromLabels(issue.labels);
        store.updateTicket(id, { ...(tier ? { tier } : {}), ...(door ? { door } : {}) });
        store.setBlockers(id, blockers);
        const { state } = store.getTicket(id)!;
        if (state === 'waiting' || state === 'ready') store.updateTicket(id, { state: store.unmetBlockers(id) === 0 ? 'ready' : 'waiting' });
      });
      this.emit(id);
      const after = store.getTicket(id)!;
      if (after.state === 'cancelled') this.track(this.stopCancelledTicket(after, repo));
    }
  }

  private amendmentHolds(): Map<number, number> {
    const { store } = this.deps;
    const held = new Map<number, number>(); // Ticket id -> the amendment holding it
    for (const plan of store.listPlans()) {
      if (plan.status !== 'publishing' || plan.amendsPlanId === undefined || !plan.draft) continue;
      const live = amendmentBase(store, plan);
      if (!live) continue;
      const diff = planDiff(store, live, plan.draft, plan.replanTicketId);
      const keys = new Set([...diff.changed, ...diff.removed].map((t) => t.key));
      for (const t of live.tickets) if (t.ticket && keys.has(t.key)) held.set(t.ticket.id, plan.id);
    }
    return held;
  }

  // Registers an approved Plan: each Ticket waits on its open blockers, and the
  // Tickets queue in the order given.
  async registerApprovedPlan(req: RegisterApprovedPlanRequest, draftId?: number): Promise<ApprovedPlan> {
    const { store, github, clock } = this.deps;
    const repo = store.getTargetRepo(req.repoId);
    if (!repo) throw new NotFound(`no Target Repo ${req.repoId}`);
    if (store.isTargetRepoRemoving(repo.id)) throw new Refused(`${repo.owner}/${repo.name} is being removed`);
    const entries = await Promise.all(
      req.tickets.map(async (entry) => ({
        entry,
        issue: await github.getIssue(repo.owner, repo.name, entry.issueNumber),
        // A blocker a merged PR already closed is done. Any other blocker holds the
        // Ticket until a merge closes it or the Orchestrator's own Ticket for it is Merged.
        blockers: await github.getBlockers(repo.owner, repo.name, entry.issueNumber),
      })),
    );

    // The repo may have been removed while GitHub answered (a re-add gets a new id, so
    // this registration stays removed). From this check until the Tickets exist nothing
    // awaits, and the scheduler never starts a Ticket on a repo being removed.
    if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) {
      throw new Refused(`${repo.owner}/${repo.name} was removed while the Ticket was being registered`);
    }

    const { plan, ids } = store.transaction(() => {
      const plan = store.addApprovedPlan(repo.id, clock.now());
      const ids = entries.map(({ entry, issue, blockers }, position) =>
        store.addTicket({
          repoId: repo.id,
          issueNumber: issue.number,
          title: issue.title,
          body: issue.body,
          branch: branchName(issue.number, issue.title),
          tier: entry.tier,
          door: entry.door,
          state: 'waiting',
          planId: plan.id,
          planPosition: position,
          blockers,
        }).id,
      );
      // Only once every Ticket of the Plan exists can blockers inside it be resolved.
      for (const id of ids) if (store.unmetBlockers(id) === 0) store.updateTicket(id, { state: 'ready' });
      if (draftId !== undefined) store.markPlanApproved(draftId, plan.id);
      return { plan, ids };
    });

    const tickets = ids.map((id) => publicTicket(store.getTicket(id)!));
    for (const id of ids) this.emit(id);
    this.schedule();
    return { ...plan, tickets };
  }

  beginLabelRead(): number {
    return ++this.labelReadSequence;
  }

  async cancelPlan(id: number): Promise<void> {
    const { store, github } = this.deps;
    const plan = store.getPlan(id);
    if (!plan) throw new NotFound(`no Plan ${id}`);
    if (plan.approvedPlanId === undefined || !plan.publishedIssues[0]) {
      throw new Refused(`Plan ${id} has no published Spec`);
    }
    const repo = store.getTargetRepo(plan.repoId);
    if (!repo || store.isTargetRepoRemoving(repo.id)) throw new Refused('The Target Repo was removed');
    const snapshot = await github.readRepo(repo.owner, repo.name);
    if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) throw new Refused('The Target Repo was removed');
    const work = this.cancelPublishedPlan(plan, repo, snapshot);
    this.track(work);
    try {
      await work;
    } catch (error) {
      this.reconciliationNeeded.add(repo.id);
      throw error;
    }
  }

  needsReconciliation(repoId: number): boolean {
    return this.reconciliationNeeded.has(repoId);
  }

  // Cancels a Ticket: remote first, then local, then destructive. (a) Record that
  // cancellation started, which freezes the Ticket: no new work, no merge decision,
  // no state change from work still in flight. (b) Close its PR on GitHub with a
  // comment. (c) Read the PR again: merged meanwhile means Merged, with its folders
  // kept. (d) Only then mark it Cancelled and clean up. A failed step is retried by
  // the next poll, and startup resumes a cancellation that started.
  private cancelTicket(ticket: StoredTicket, repo: TargetRepo, snapshot: RepoSnapshot, reason: Cancellation['reason']): Promise<void> {
    const existing = this.cancelling.get(ticket.id);
    if (existing) return existing;
    const work = this.cancelTicketNow(ticket.id, repo, snapshot, reason).finally(() => this.cancelling.delete(ticket.id));
    this.cancelling.set(ticket.id, work);
    return work;
  }

  private async cancelTicketNow(id: number, repo: TargetRepo, snapshot: RepoSnapshot, reason: Cancellation['reason']): Promise<void> {
    const { store, github } = this.deps;
    const before = store.getTicket(id)!;
    if (before.state === 'merged') return;
    if (before.state === 'cancelled') return this.stopCancelledTicket(before, repo);
    // (a) Persist the start before any await, so nothing in flight can move the Ticket on.
    if (!before.cancellation) {
      store.updateTicket(id, { cancellation: { from: before.state, reason } });
      this.emit(id);
    }
    this.pendingMerges.delete(id);
    const active = this.activeWork.get(id);
    active?.controller.abort('cancelled');
    await Promise.allSettled([this.decidingMerge.get(id), active?.settled, this.handbackActions.get(id)]);

    // The PR's identity is saved before the first remote write, so a retry or a
    // restart closes the same PR without needing a snapshot that still shows it.
    let current = store.getTicket(id)!;
    if (current.state === 'merged') return;
    if (current.prNumber === null) {
      const found = this.snapshotPull(current, repo, snapshot);
      if (found) {
        store.updateTicket(id, { prNumber: found.number });
        this.emit(id);
        current = store.getTicket(id)!;
      }
    }
    const prNumber = current.prNumber;

    if (prNumber !== null) {
      const comment = current.cancellation!.reason === 'plan'
        ? 'Closing this pull request because the Plan was cancelled.'
        : "Closing this pull request because its Ticket's issue was closed.";
      // (b) Close it on GitHub, (c) then read it again. Something reopened it in between
      // (a Retry already under way): close it again. The comment is posted at most once.
      let state = (await github.getPullRequest(repo.owner, repo.name, prNumber)).state;
      let closeFailed: { error: unknown } | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        closeFailed = undefined;
        if (state === 'open') {
          try {
            await github.ensureIssueComment({ owner: repo.owner, name: repo.name, number: prNumber }, comment);
            await github.closePullRequest(repo.owner, repo.name, prNumber);
          } catch (error) {
            closeFailed = { error }; // GitHub refuses to close a PR that merged meanwhile
          }
        }
        state = (await github.getPullRequest(repo.owner, repo.name, prNumber)).state;
        if (state !== 'open') break;
      }
      // A merge that landed before the close wins.
      if (state === 'merged') {
        await this.merged(store.getTicket(id)!);
        return;
      }
      if (closeFailed) throw closeFailed.error;
      // Still open: leave the cancellation in progress for the next poll to finish.
      if (state === 'open') throw new Error(`Pull request #${prNumber} is still open; cancelling Ticket ${id} again at the next poll`);
    }
    // (d) Commit to Cancelled, then the destructive cleanup.
    if (store.getTicket(id)!.state === 'merged') return;
    this.markCancelled(id);
    await this.stopCancelledTicket(store.getTicket(id)!, repo);
  }

  // A Ticket an amendment removed, or whose issue it already closed: Cancelled the way
  // a cancellation ends, so housekeeping sees when it finished and its folders follow
  // the same rule (a Handback or Taken-over worktree is kept). The caller stops its work
  // and cleans up with stopCancelledTicket once the transaction is committed.
  private endCancelled(ticket: StoredTicket): void {
    const { store, clock } = this.deps;
    if (ticket.state === 'merged') return; // a merge a poll recorded meanwhile wins
    if (!ticket.cancellation) store.updateTicket(ticket.id, { cancellation: { from: ticket.state, reason: 'plan' } });
    store.finishTicket(ticket.id, 'cancelled', clock.now());
  }

  private markCancelled(id: number): void {
    // Merged is terminal: a cancellation arriving after the merge does not undo it.
    if (this.deps.store.getTicket(id)!.state === 'merged') return;
    this.deps.store.finishTicket(id, 'cancelled', this.deps.clock.now());
  }

  // Where a Cancelled Ticket's folders were kept: a Handback or Taken-over worktree
  // may hold the user's uncommitted work, so cancellation never deletes it.
  keptFolders(id: number): TicketFolders | undefined {
    const ticket = this.deps.store.getTicket(id);
    if (ticket?.state !== 'cancelled' || !keepsFolders(ticket)) return undefined;
    const repo = this.deps.store.getTargetRepo(ticket.repoId);
    if (!repo || this.deps.store.isTargetRepoRemoving(repo.id)) return undefined;
    return new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name).ticketFolders(ticket.issueNumber);
  }

  private stopCancelledTicket(ticket: StoredTicket, repo: TargetRepo): Promise<void> {
    const existing = this.cancelledCleanup.get(ticket.id);
    if (existing) return existing;
    const active = this.activeWork.get(ticket.id);
    this.pendingMerges.delete(ticket.id);
    this.labelObservations.delete(ticket.id);
    active?.controller.abort('cancelled');
    this.emit(ticket.id);
    const cleanup = this.cleanCancelledTicket(ticket, repo, active?.settled).catch((error) => {
      this.cancelledCleanup.delete(ticket.id);
      throw error;
    });
    this.cancelledCleanup.set(ticket.id, cleanup);
    return cleanup;
  }

  // A Taken-over Ticket's PR is whichever one the user opened from its branch.
  // A match by branch needs the branch in the Target Repo itself, not a fork.
  private snapshotPull(ticket: StoredTicket, repo: TargetRepo, snapshot: RepoSnapshot) {
    const fromBranch = (pr: RepoSnapshot['pullRequests'][number]) =>
      pr.head === ticket.branch && pr.base === repo.defaultBranch && pr.headRepo !== null &&
      `${pr.headRepo.owner}/${pr.headRepo.name}`.toLowerCase() === `${repo.owner}/${repo.name}`.toLowerCase();
    if (ticket.state === 'taken-over') {
      // The recorded PR while it is open or merged: an older PR from the same branch
      // must not replace it (marking the Ticket Merged would delete the user's worktree).
      // The recorded PR absent from the snapshot (aged out of its most recently updated
      // PRs) stays the Ticket's: an older merged one must not be taken for it. Once it is
      // closed, only a newer PR from the branch is the user's next one.
      if (ticket.prNumber === null) return snapshot.pullRequests.find(fromBranch);
      const recorded = snapshot.pullRequests.find((pr) => pr.number === ticket.prNumber);
      if (!recorded) return undefined;
      if (recorded.state !== 'closed') return recorded;
      return snapshot.pullRequests.find((pr) => fromBranch(pr) && pr.number > ticket.prNumber!);
    }
    if (ticket.prNumber !== null) return snapshot.pullRequests.find((pr) => pr.number === ticket.prNumber);
    return snapshot.pullRequests.find((pr) => fromBranch(pr) &&
      pr.closingIssues.some((issue) => issue.number === ticket.issueNumber &&
        `${issue.owner}/${issue.name}`.toLowerCase() === ticket.repo.toLowerCase()));
  }

  private cancelPublishedPlan(plan: StoredPlan, repo: TargetRepo, snapshot: RepoSnapshot): Promise<void> {
    const current = this.cancellingPlans.get(plan.id);
    if (current) return current;
    const { store, github } = this.deps;
    const tickets = store.listTicketsOfPlan(plan.approvedPlanId!).filter((t) => t.state !== 'merged');
    const merges = tickets.filter((t) => t.state !== 'cancelled' && this.snapshotPull(t, repo, snapshot)?.state === 'merged');
    const cancelled = tickets.filter((t) => !merges.includes(t));
    if (cancelled.length === 0) return Promise.all(merges.map((t) => this.observeExternalMerge(t))).then(() => undefined);

    store.updatePlan(plan.id, { status: 'cancelled' });
    if (plan.status !== 'cancelled') this.deps.planChanged(plan.id);
    const cleanup = cancelled.map((ticket) => this.cancelTicket(ticket, repo, snapshot, 'plan'));
    const spec = plan.publishedIssues[0]!;
    const closeSpec = async () => {
      // A deleted Spec has nothing left to close.
      const current = await github.getIssue(spec.owner, spec.name, spec.number).catch((error: unknown) => {
        if (error instanceof IssueNotFound) return null;
        throw error;
      });
      if (current?.state === 'open') {
        await github.closeIssue(spec.owner, spec.name, spec.number);
      }
    };
    const work = Promise.allSettled([...cleanup, ...merges.map((t) => this.observeExternalMerge(t)), closeSpec()])
      .then((results) => {
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      }).finally(() => this.cancellingPlans.delete(plan.id));
    this.cancellingPlans.set(plan.id, work);
    return work;
  }

  // A merge on GitHub stops a Run, which would only push to a merged branch. An
  // outstanding Review is left to finish: its verdict is recorded and the Ticket stays Merged.
  private observeExternalMerge(ticket: StoredTicket): Promise<void> {
    if (this.deps.store.getTicket(ticket.id)!.state === 'running') this.activeWork.get(ticket.id)?.controller.abort('merged');
    return this.merged(ticket);
  }

  private async cleanCancelledTicket(ticket: StoredTicket, repo: TargetRepo, settled?: Promise<void>): Promise<void> {
    await settled?.catch(() => undefined);
    if (keepsFolders(ticket)) return;
    await this.withRepoLock(repo.owner, repo.name, async () => {
      if (!this.deps.store.getTargetRepo(repo.id)) return;
      await new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name).removeTicket(ticket.issueNumber);
    });
  }

  // A snapshot lists open issues only. A tracked issue missing from it (a live
  // Ticket's, or a live Plan's Spec) was closed, moved or deleted: read it, so closing
  // it on GitHub cancels. Only changed polls get here, and only closed issues cost a
  // read. An issue that can't be read stays undecided and the poll counts as not fully
  // reconciled, so the poller keeps its old ETag and reads again next time.
  private missingTrackedIssues(repo: TargetRepo, snapshot: RepoSnapshot): number[] {
    const { store } = this.deps;
    const listed = new Set(snapshot.issues.map((issue) => issue.number));
    const tracked = new Set<number>();
    for (const ticket of store.listTickets()) {
      if (ticket.repoId === repo.id && ticket.state !== 'merged' && ticket.state !== 'cancelled') tracked.add(ticket.issueNumber);
    }
    for (const plan of store.listPlans()) {
      const spec = plan.publishedIssues[0];
      if (plan.repoId === repo.id && plan.approvedPlanId !== undefined && spec && plan.status !== 'cancelled') tracked.add(spec.number);
    }
    return [...tracked].filter((number) => !listed.has(number));
  }

  private async readMissingIssues(repo: TargetRepo, snapshot: RepoSnapshot, missing: number[]): Promise<{ snapshot: RepoSnapshot; complete: boolean }> {
    const { github } = this.deps;
    const reads = await Promise.allSettled(missing.map((number) => github.getIssue(repo.owner, repo.name, number)));
    let complete = true;
    const found: RepoSnapshot['issues'] = [];
    reads.forEach((read, index) => {
      if (read.status === 'fulfilled') {
        const issue = read.value;
        found.push({ number: issue.number, state: issue.state, labels: issue.labels, parent: null, subIssues: [], blockedBy: [] });
      } else if (read.reason instanceof IssueNotFound) {
        // Deleted on GitHub: as closed, so the poll is decided and its ETag can advance.
        found.push({ number: missing[index]!, state: 'closed', labels: [], parent: null, subIssues: [], blockedBy: [] });
      } else {
        complete = false;
        this.deps.log(`Could not read issue #${missing[index]} on ${repo.owner}/${repo.name}`, read.reason);
      }
    });
    return { snapshot: { ...snapshot, issues: [...snapshot.issues, ...found] }, complete };
  }

  // Applies one read of a Target Repo from GitHub to its Tickets. Matched by
  // repo and issue number together: Target Repos can share issue numbers.
  async reconcile(repoId: number, snapshot: RepoSnapshot, read: number): Promise<boolean> {
    const { store } = this.deps;
    const repo = store.getTargetRepo(repoId);
    if (!repo || store.isTargetRepoRemoving(repoId)) return true;
    // Synchronous unless a tracked issue is missing (it closed): reconciling an
    // ordinary changed poll keeps its timing.
    const missing = this.missingTrackedIssues(repo, snapshot);
    const tracked = missing.length === 0 ? { snapshot, complete: true } : await this.readMissingIssues(repo, snapshot, missing);
    // The reads can outlast a removal that started meanwhile: a removed repo's Plans and PRs stay alone.
    if (missing.length > 0 && (!store.getTargetRepo(repoId) || store.isTargetRepoRemoving(repoId))) return true;
    snapshot = tracked.snapshot;
    this.reconciliationNeeded.delete(repo.id);
    const cancellations = [];
    for (const plan of store.listPlans()) {
      const specRef = plan.publishedIssues[0];
      if (plan.repoId !== repoId || plan.approvedPlanId === undefined || !specRef) continue;
      const spec = snapshot.issues.find((issue) => issue.number === specRef.number);
      if (plan.status === 'cancelled' || spec?.state === 'closed') {
        cancellations.push(this.cancelPublishedPlan(plan, repo, snapshot));
      } else if (spec?.state === 'open') {
        cancellations.push(this.closeCompletedSpec(plan));
      }
    }
    let fullyReconciled = tracked.complete;
    for (const ticket of store.listTickets().filter((t) => t.repoId === repoId)) {
      if (ticket.state === 'cancelled') {
        cancellations.push(this.stopCancelledTicket(ticket, repo));
        continue;
      }
      if (ticket.state === 'merged') continue;
      if (ticket.cancellation) {
        cancellations.push(this.cancelTicket(ticket, repo, snapshot, ticket.cancellation.reason));
        continue;
      }
      const pr = ticket.state === 'taken-over'
        ? this.snapshotPull(ticket, repo, snapshot)
        : snapshot.pullRequests.find((p) => p.number === ticket.prNumber);
      if (ticket.state === 'taken-over' && pr && pr.number !== ticket.prNumber) {
        store.updateTicket(ticket.id, { prNumber: pr.number });
        this.emit(ticket.id);
      }
      const issue = snapshot.issues.find((i) => i.number === ticket.issueNumber);
      if (pr?.state === 'merged' || (issue?.state === 'closed' && !pr &&
        this.snapshotPull(ticket, repo, snapshot)?.state === 'merged')) {
        this.track(this.observeExternalMerge(ticket));
        continue;
      }
      if (issue?.state === 'closed') {
        cancellations.push(this.cancelTicket(ticket, repo, snapshot, 'issue'));
        continue;
      }
      if (read < (this.labelObservations.get(ticket.id) ?? 0)) {
        fullyReconciled = false;
        continue;
      }
      if (pr?.state === 'closed') {
        this.track(this.observePullState(ticket, 'closed'));
        continue;
      }
      if (!issue) continue;
      const updated = this.recordLabels(ticket, issue.labels, read);
      const pending = this.pendingMerges.get(ticket.id);
      if (pending && read > pending.read && (updated.state !== 'awaiting-merge' || updated.door === 'two-way')) {
        this.track(this.decideMerge(ticket.id, pending.prNumber, pending.head));
      }
    }
    this.schedule();
    const results = await Promise.allSettled(cancellations);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) {
      this.reconciliationNeeded.add(repo.id);
      throw failed.reason;
    }
    return fullyReconciled;
  }

  // Called on every poll tick, changed or not: a push to the default branch touches no
  // issue or PR, so the change probe can't see it. One `ls-remote` per repo with
  // Tickets at the merge Checkpoint, compared with the head each was last brought up
  // to date with; a Ticket behind it gets a rebase, or a Refresh on conflict.
  async followDefaultBranch(repoId: number): Promise<void> {
    const { store } = this.deps;
    const repo = store.getTargetRepo(repoId);
    if (!repo || store.isTargetRepoRemoving(repoId)) return;
    const tickets = store.listTickets().filter((t) => t.repoId === repoId && t.state === 'awaiting-merge' &&
      t.prNumber !== null && t.publishedHead !== null && !t.cancellation && !frozen(t));
    if (!tickets.length) return;
    const head = await new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name).remoteHead(repo.defaultBranch);
    if (!head) return;
    for (const { id, publishedHead } of tickets) {
      if (this.defaultHeads.get(id) === head) continue;
      // Listed before the read: only a Ticket still at the Checkpoint with the same
      // published head is synced (a Request changes may have moved it on meanwhile).
      const now = store.getTicket(id);
      if (now?.state !== 'awaiting-merge' || now.publishedHead !== publishedHead || frozen(now)) continue;
      // Recorded only once the sync settles, so a failed one is tried again next tick.
      this.track(this.syncBranch(id, false).then((outcome) => {
        if (outcome) this.defaultHeads.set(id, head);
      }));
    }
  }

  private recordLabels(ticket: StoredTicket, labels: string[], read: number): StoredTicket {
    this.labelObservations.set(ticket.id, read);
    return this.applyLabels(ticket, { door: doorFromLabels(labels), tier: tierFromLabels(labels) });
  }

  // A door label edited before merge replaces the planned door. A model label edited
  // before the first Run re-routes the Ticket; after it, Escalation owns the tier.
  private applyLabels(ticket: StoredTicket, read: { door: Door | null; tier: ModelTier | null }): StoredTicket {
    const { store } = this.deps;
    const change: { door?: Door; tier?: ModelTier } = {};
    const { door, tier } = read;
    if (door && door !== ticket.door) change.door = door;
    if (tier && !sameTier(tier, ticket.tier) && store.listRuns(ticket.id).length === 0) change.tier = tier;
    if (!change.door && !change.tier) return ticket;
    store.updateTicket(ticket.id, change);
    this.emit(ticket.id);
    return store.getTicket(ticket.id)!;
  }

  // Polls can be up to an interval old, so the first Run's tier comes from a fresh
  // label read (the auto-merge reads its own; see decideMerge).
  private async refreshLabels(id: number, signal: AbortSignal): Promise<StoredTicket> {
    const { store, github } = this.deps;
    const ticket = store.getTicket(id)!;
    const repo = store.getTargetRepo(ticket.repoId)!;
    const read = this.beginLabelRead();
    const { labels } = await untilAborted(github.getIssue(repo.owner, repo.name, ticket.issueNumber), signal);
    const current = store.getTicket(id)!;
    // Compare when reads started so an older response cannot overwrite newer labels.
    if (frozen(current) || read < (this.labelObservations.get(id) ?? 0)) return current;
    return this.recordLabels(current, labels, read);
  }

  // Auto-merges a Ticket every Agent called Two-way (its caller checked their door
  // calls) only when everything GitHub says allows it. All GitHub reads come first,
  // in this order: merge policy, PR CI (against its required checks), then the final
  // identity read (policy again, issue, PR with the repo's default branch). Then
  // every check runs with no await until the merge call, so nothing recorded
  // meanwhile (a poll's One-way door) can slip past. A fresh label read and the
  // stored door must both say two-way. Both one-way: the merge Checkpoint. Any
  // disagreement needs a newer snapshot before taking another fresh reading.
  // Accepted residual gap: GitHub's merge call pins the head SHA but not the base,
  // so a retarget, door edit or issue close landing between the final identity read
  // and the merge call can't be caught. Issue and PR are read last to keep it short.
  private decideMerge(id: number, prNumber: number, head: string): Promise<void> {
    if (this.decidingMerge.has(id)) return Promise.resolve();
    const decision = this.decideMergeNow(id, prNumber, head).finally(() => this.decidingMerge.delete(id));
    this.decidingMerge.set(id, decision);
    return decision;
  }

  private async decideMergeNow(id: number, prNumber: number, head: string): Promise<void> {
    const { store, github } = this.deps;
    const ticket = store.getTicket(id)!;
    const repo = store.getTargetRepo(ticket.repoId)!;
    const canMerge = (current: StoredTicket) =>
      (current.state === 'reviewing' || current.state === 'awaiting-merge') &&
      current.prNumber === prNumber && current.publishedHead === head &&
      // A recorded cancellation counts even after its attempt ended (a failed PR close
      // leaves it for the next poll): a merge retry must not land meanwhile.
      !frozen(current) && !this.cancelling.has(id) && !this.stopping.signal.aborted && !this.activeWork.get(id)?.controller.signal.aborted;
    if (!canMerge(ticket)) return;
    for (;;) {
      // The policy comes before CI, so CI is judged against its required checks. It is
      // read again in the final identity read: any change in between (signing turned
      // on, a check newly required, another method) leaves CI pending, never merged on.
      const policy = await github.getMergePolicy(repo.owner, repo.name, repo.defaultBranch);
      // CI may have changed while an approved Ticket waited at the Checkpoint.
      const checks = await github.getPullRequestChecks(repo.owner, repo.name, prNumber, policy.requiredChecks);
      // The final identity read, last before the checks: the merge policy again, then
      // the issue (door labels and state, so a close or a door edit during any read
      // above, the second policy read included, still counts), then the PR (state,
      // base, head, test merge commit) and the repo's default branch.
      const finalPolicy = await github.getMergePolicy(repo.owner, repo.name, repo.defaultBranch);
      const read = this.beginLabelRead();
      const issue = await github.getIssue(repo.owner, repo.name, ticket.issueNumber);
      const { labels } = issue;
      const pr = await github.getPullRequest(repo.owner, repo.name, prNumber);

      // From here to the merge call: no await.
      const before = store.getTicket(id)!;
      if (!canMerge(before)) return;
      if (pr.state !== 'open') {
        await this.observePullState(before, pr.state);
        return;
      }
      // A retargeted base or moved head is a Handback, whatever the door says.
      if (pr.base !== repo.defaultBranch) {
        this.handBack(id, retargeted(pr.base, repo.defaultBranch));
        return;
      }
      if (pr.head !== head) {
        this.handBack(id, HEAD_MOVED);
        return;
      }
      // A closed Ticket issue never merges. It goes to the Checkpoint; the next poll
      // tells a cancellation from an issue closed by the PR merging elsewhere.
      if (issue.state === 'closed') {
        this.pendingMerges.delete(id);
        if (before.state !== 'awaiting-merge') this.awaitMerge(before, 'Awaiting merge');
        return;
      }
      const latest = this.labelObservations.get(id) ?? 0;
      const recorded = read > latest ? this.recordLabels(before, labels, read) : before;
      // Tightening to one-way counts at once. Loosening to two-way needs the door stored
      // before this read to agree with it, so it waits for a poll to confirm.
      const stored = recorded.door === 'one-way' ? recorded : before;
      // With no door label, the planned door stands.
      const fresh = doorFromLabels(labels) ?? stored.door;
      if (stored.door === 'one-way' && (fresh === 'one-way' || latest > read)) {
        this.pendingMerges.set(id, { prNumber, head, read });
        if (stored.state !== 'awaiting-merge') this.awaitMerge(stored, 'Awaiting merge');
        return;
      }
      if (fresh !== stored.door) {
        // A changed poll already reconciled newer labels during this read. Its
        // decision could not run while this one held the per-Ticket guard.
        if (latest > read) continue;
        this.pendingMerges.set(id, { prNumber, head, read });
        return;
      }
      // Branch policy asking for a human is the user's call, even when the token
      // could bypass it; and only a method the repo and its rules allow.
      // The Ticket's target must still be the repo's default branch: if the default
      // moved, the user may want the PR merged either way. A PR behind its base, whether
      // or not the repo's required checks are strict, or one GitHub finds unmergeable,
      // is first brought up to date (a rebase, or a Refresh on conflict); one still
      // behind after that waits.
      if (!finalPolicy.requiresApproval && finalPolicy.method && pr.defaultBranch === repo.defaultBranch &&
        (pr.upToDate === false || pr.mergeable === false) && !this.syncedAt.has(`${id}:${head}`)) {
        this.syncedAt.add(`${id}:${head}`);
        this.track(this.syncThenDecide(stored, prNumber, head));
        return;
      }
      const behind = pr.upToDate === false || (finalPolicy.strict && pr.upToDate !== true);
      if (finalPolicy.requiresApproval || !finalPolicy.method || pr.defaultBranch !== repo.defaultBranch || behind) {
        if (stored.state !== 'awaiting-merge') this.awaitMerge(stored, 'Awaiting merge');
        return;
      }
      // CI counts only if it was read for the PR as it stands now: the same head and
      // the same, computed, test merge commit, with GitHub calling the PR mergeable,
      // under the same policy. Otherwise it is still pending: GitHub is computing, the
      // base moved, or the branch policy changed during the reads.
      const current = samePolicy(policy, finalPolicy) && checks.head === pr.head && pr.mergeCommit !== null &&
        checks.mergeCommit === pr.mergeCommit && pr.mergeable === true;
      const ci = current ? checks.state : 'pending';
      if (ci !== 'success') {
        this.ciNotGreen(stored, ci, prNumber, head);
        return;
      }
      this.pendingMerges.delete(id);
      if (!store.repoSettings(repo.id).autoMerge) {
        if (stored.state !== 'awaiting-merge') this.awaitMerge(stored, 'Awaiting merge');
        return;
      }
      // Marked before the call: a poll that sees this merge first still records it as auto.
      this.autoMerging.add(id);
      try {
        try {
          await github.mergePullRequest(repo.owner, repo.name, prNumber, finalPolicy.method, head);
        } catch (error) {
          // The call failed, so a merge a poll saw meanwhile was the user's, not this one.
          if (store.getTicket(id)!.state === 'merged') {
            store.recordAutoMerged(id, false);
            this.emit(id);
          }
          if (!(error instanceof PullRequestHeadChanged)) throw error;
          if (canMerge(store.getTicket(id)!)) this.handBack(id, HEAD_MOVED);
          return;
        }
        await this.merged(stored);
      } finally {
        this.autoMerging.delete(id);
      }
      return;
    }
  }

  // An approved merge decision that fails on a GitHub error is tried again after a
  // growing backoff, with the same Review; the Ticket stays where it is meanwhile.
  private async decideMergeRetrying(id: number, prNumber: number, head: string): Promise<void> {
    try {
      await this.decideMerge(id, prNumber, head);
      this.mergeAttempts.delete(id);
    } catch (error) {
      const current = this.deps.store.getTicket(id)!;
      if (frozen(current) || this.stopping.signal.aborted || current.publishedHead !== head) return;
      this.deps.log('Merge decision failed; trying again later', error);
      const attempts = (this.mergeAttempts.get(id) ?? 0) + 1;
      this.mergeAttempts.set(id, attempts);
      this.mergeRechecks.get(id)?.();
      const cancel = this.deps.clock.setTimer(retryDelay(attempts), () => {
        this.mergeRechecks.delete(id);
        this.track(this.decideMergeRetrying(id, prNumber, head));
      });
      this.mergeRechecks.set(id, cancel);
    }
  }

  // An approved merge decision found the PR behind or conflicting: rebase, then decide
  // again on the new head (the approval stands). Already up to date as far as the
  // latest fetch can tell: the merge Checkpoint, as before. A rebase or push that
  // fails (git or the network) is tried again shortly, still under the approval: the
  // poll follows only Tickets at the Checkpoint, so nothing else would retry it.
  private async syncThenDecide(ticket: StoredTicket, prNumber: number, head: string): Promise<void> {
    const { id } = ticket;
    let outcome: SyncOutcome | undefined;
    try {
      outcome = await this.syncBranch(id, true);
    } catch (error) {
      if (!this.retryingMerge(id, head)) throw error;
      this.deps.log('Could not bring the branch up to date before merging; trying again shortly', error);
      this.retryMergeDecision(id, prNumber, head);
      return;
    }
    if (outcome) this.syncFailures.delete(id);
    const current = this.deps.store.getTicket(id)!;
    if (outcome === 'up-to-date' && current.state === 'reviewing' && !frozen(current) && !this.cancelling.has(ticket.id)) {
      this.awaitMerge(current, 'Awaiting merge');
    }
  }

  // Whether an approved merge decision that failed still stands: the Ticket is still
  // under that Review at the same head, and nothing has stopped it.
  private retryingMerge(id: number, head: string): boolean {
    const now = this.deps.store.getTicket(id);
    return !!now && now.state === 'reviewing' && now.publishedHead === head && !frozen(now) &&
      !this.cancelling.has(id) && !this.stopping.signal.aborted;
  }

  // A sync under an approval failed (git or the network): the merge is decided again
  // after a backoff that grows while syncs keep failing (1, 2, 4, 8, then 15 minutes),
  // and a failed decision is retried like any other (#64).
  private retryMergeDecision(id: number, prNumber: number, head: string): void {
    this.syncedAt.delete(`${id}:${head}`);
    const attempts = (this.syncFailures.get(id) ?? 0) + 1;
    this.syncFailures.set(id, attempts);
    this.mergeRechecks.get(id)?.();
    const cancel = this.deps.clock.setTimer(retryDelay(attempts), () => {
      this.mergeRechecks.delete(id);
      this.track(this.decideMergeRetrying(id, prNumber, head));
    });
    this.mergeRechecks.set(id, cancel);
  }

  // The default branch moved under the Ticket's open PR. A plain rebase first: when it
  // is clean, the branch is force-pushed and an existing approval stands (`decide`: an
  // approved Two-way merge decision goes on with the new head once CI is green). On
  // conflict, a Refresh: a new Run at the same Model Tier, fresh from the latest
  // default branch, then a fresh Review. A third conflict in a row hands back.
  private syncBranch(id: number, decide: boolean): Promise<SyncOutcome | undefined> {
    const running = this.syncing.get(id);
    if (running) return running;
    // A dashboard Merge or Request changes owns the Ticket meanwhile.
    if (this.userActions.has(id)) return Promise.resolve(undefined);
    const work = this.syncBranchNow(id, decide).finally(() => this.syncing.delete(id));
    this.syncing.set(id, work);
    return work;
  }

  private async syncBranchNow(id: number, decide: boolean): Promise<SyncOutcome | undefined> {
    const { store } = this.deps;
    const ticket = store.getTicket(id)!;
    const repo = store.getTargetRepo(ticket.repoId);
    const { prNumber, publishedHead } = ticket;
    if (!repo || store.isTargetRepoRemoving(repo.id) || prNumber === null || publishedHead === null) return undefined;
    // Only a Ticket under an approved merge decision or at the Checkpoint: one the user
    // sent back for changes since the poll listed it is left alone.
    if (ticket.state !== 'reviewing' && ticket.state !== 'awaiting-merge') return undefined;
    const unchanged = () => {
      const current = store.getTicket(id)!;
      return !frozen(current) && !this.cancelling.has(id) && !this.stopping.signal.aborted &&
        current.state === ticket.state && current.publishedHead === publishedHead;
    };
    if (!unchanged()) return undefined;
    const workspace = new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
    const outcome = await workspace.rebaseOnDefault(ticket.issueNumber, ticket.branch, repo.defaultBranch, publishedHead);
    if (!unchanged()) return undefined;
    // Already up to date says nothing about conflicts (after a restart every Ticket is
    // checked once): the Refresh streak ends only with a clean rebase, an Escalation
    // or a Handback.
    if (outcome === 'up-to-date') return outcome;
    if (outcome === 'moved') {
      this.handBack(id, LOCAL_BRANCH_MOVED);
      return undefined;
    }
    if (outcome === 'conflict') {
      this.refresh(store.getTicket(id)!);
      return 'refresh';
    }
    let head: string;
    try {
      head = await workspace.push(ticket.branch, publishedHead);
    } catch (error) {
      if (!(error instanceof BranchMoved)) throw error;
      if (unchanged()) this.handBack(id, `Not pushing the rebase: ${error.message}. Someone else's commits are on it; the Orchestrator won't overwrite them.`);
      return undefined;
    }
    if (frozen(store.getTicket(id)!)) return undefined;
    store.updateTicket(id, { publishedHead: head, refreshes: 0 });
    this.emit(id);
    const pending = this.pendingMerges.get(id);
    if (pending) this.pendingMerges.set(id, { ...pending, head });
    if (decide) {
      await this.decidingMerge.get(id);
      // On the new head: a GitHub error here is retried with backoff, not dropped.
      await this.decideMergeRetrying(id, prNumber, head);
    }
    return 'rebased';
  }

  // A new Run at the same Model Tier from a reset worktree: not an Escalation, as the
  // Ticket did not fail. Its success gets a fresh Review like any Run's.
  private refresh(ticket: StoredTicket): void {
    const { id } = ticket;
    if (ticket.refreshes >= 2) {
      this.handBack(id, REFRESHES_CONFLICTED);
      return;
    }
    this.pendingMerges.delete(id);
    this.mergeRechecks.get(id)?.();
    this.mergeRechecks.delete(id);
    this.deps.store.transaction(() =>
      this.deps.store.updateTicket(id, { state: 'ready', fixUp: null, refreshes: ticket.refreshes + 1 }));
    this.emit(id);
    this.schedule();
  }

  // The PR's CI isn't green at the merge step. At the Checkpoint the Ticket stays put
  // (a later poll or label edit decides again). After a Review: no CI at all goes to
  // the Checkpoint, pending is checked again shortly, and red CI escalates as red CI
  // after a Run does.
  private ciNotGreen(ticket: StoredTicket, checks: ChecksState, prNumber: number, head: string): void {
    if (ticket.state !== 'reviewing') return;
    if (checks === 'none') {
      this.awaitMerge(ticket, 'Awaiting merge');
    } else if (checks === 'pending') {
      this.mergeRechecks.get(ticket.id)?.();
      const cancel = this.deps.clock.setTimer(MERGE_RECHECK_MS, () => {
        this.mergeRechecks.delete(ticket.id);
        // A GitHub error on the recheck is retried like any failed merge decision.
        this.track(this.decideMergeRetrying(ticket.id, prNumber, head));
      });
      this.mergeRechecks.set(ticket.id, cancel);
    } else {
      this.escalate(ticket.id, 'ci-failed', 'CI failed on the pull request after its Review');
    }
  }

  parallelLimits(): ParallelLimits {
    return this.deps.store.parallelLimits();
  }

  slotUsage(): Readonly<Record<Agent, number>> {
    return { ...this.slotsInUse };
  }

  updateParallelLimits(change: UpdateParallelLimitsRequest): ParallelLimits {
    const limits = this.deps.store.updateParallelLimits(change);
    this.settingsChanged();
    return limits;
  }

  settingsChanged(): void {
    this.schedule(); // a raised limit frees slots
  }

  // Each setting has its own persisted key.
  settings(): EscalationSettings {
    const { store } = this.deps;
    const keys = Object.keys(DEFAULT_ESCALATION_SETTINGS) as (keyof EscalationSettings)[];
    const stored = Object.fromEntries(keys.flatMap((key) => {
      const value = store.getSetting(key);
      return value === undefined ? [] : [[key, value]];
    }));
    return escalationSettingsSchema.parse({ ...DEFAULT_ESCALATION_SETTINGS, ...stored });
  }

  updateSettings(change: Partial<EscalationSettings>): EscalationSettings {
    for (const [key, value] of Object.entries(change)) {
      if (value !== undefined) this.deps.store.setSetting(key, value);
    }
    return this.settings();
  }

  // A reading seen during a Run, Review or Planner turn.
  recordQuota(event: Extract<RunEvent, { type: 'rate-limit' }>): void {
    this.quota.record(event, 'turn');
  }

  // A periodic account quota reading (startup and the minute refresh).
  recordAccountQuota(event: Extract<RunEvent, { type: 'rate-limit' }>): void {
    this.quota.record(event, 'account');
  }

  nearQuotaLimit(agent: Agent, owner?: QuotaOwner): boolean {
    return this.quota.nearLimit(agent, owner);
  }

  quotaTurnStarted(agent: Agent, owner: QuotaOwner): void {
    this.quota.turnStarted(agent, owner);
  }

  quotaTurnEnded(agent: Agent, owner: QuotaOwner, outcome: TurnOutcome): void {
    this.quota.turnEnded(agent, owner, outcome);
  }

  private routingLadder(): ModelTier[] {
    return this.settings().ladder.map((tier) => modelTierSchema.parse(tier));
  }

  // Recover before the quota wake-up dispatches the Ready queue.
  start(initialQuota?: Extract<RunEvent, { type: 'rate-limit' }>): void {
    const { store, clock } = this.deps;
    store.recoverInterruptedRuns(clock.now());
    for (const ticket of store.listTickets()) {
      const repo = store.getTargetRepo(ticket.repoId);
      if (!repo || store.isTargetRepoRemoving(repo.id)) continue;
      if (ticket.state === 'cancelled') this.track(this.stopCancelledTicket(ticket, repo));
      else if (ticket.cancellation && ticket.state !== 'merged') {
        // With no saved PR number, a PR may have been created as the server stopped:
        // leave it to the first poll, whose snapshot can find it by branch.
        if (ticket.prNumber === null) {
          this.reconciliationNeeded.add(repo.id);
          continue;
        }
        // Resume a cancellation that started; the PR number it needs was saved first.
        const resumed = this.cancelTicket(ticket, repo, { issues: [], pullRequests: [] }, ticket.cancellation.reason);
        this.track(resumed.catch((error) => {
          this.reconciliationNeeded.add(repo.id);
          this.deps.log('Could not finish cancelling a Ticket', error);
        }));
      }
    }
    if (initialQuota) this.recordAccountQuota(initialQuota);
    this.quota.start();
    for (const ticket of store.reviewingTickets()) {
      const context = ticket.reviewContext ?? this.legacyReviewContext(ticket);
      store.interruptOpenReviews(ticket.id, clock.now());
      if (context) {
        // Tracked like a Run, so a pull request closed or merged on GitHub stops it too.
        this.startWork(ticket.id, async (signal) => {
          await this.review(ticket, store.getTargetRepo(ticket.repoId)!, context, signal);
          if (signal.aborted) await this.resolveStop(ticket, signal);
        });
      } else {
        this.awaitMerge(ticket, "Review couldn't run");
      }
    }
    this.quotaFreed();
  }

  private reviewerFor(author: ModelTier): ModelTier | undefined {
    return reviewerTier(this.routingLadder(), author, this.deps.agentRunner.agents);
  }

  private legacyReviewContext(ticket: StoredTicket): ReviewContext | undefined {
    const { runId, tier } = this.deps.store.legacyReviewInfo(ticket.id);
    const reviewer = tier ?? this.reviewerFor(ticket.tier);
    if (!reviewer || runId === undefined || ticket.prNumber === null || !ticket.publishedHead) return;
    return { tier: reviewer, runId, prNumber: ticket.prNumber, head: ticket.publishedHead, runDoor: 'unclear' };
  }

  // Stops in-flight Runs and waits for them to wind down.
  async stop(): Promise<void> {
    this.stopping.abort();
    for (const cancel of this.mergeRechecks.values()) cancel();
    this.mergeRechecks.clear();
    this.quota.stop();
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private async withRepoLock<T>(owner: string, name: string, task: () => Promise<T>): Promise<T> {
    const key = `${owner}/${name}`.toLowerCase(); // GitHub ignores case in owner/repo
    const previous = this.repoLocks.get(key) ?? Promise.resolve();
    const result = previous.then(task);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.repoLocks.set(key, settled);
    void settled.then(() => {
      if (this.repoLocks.get(key) === settled) this.repoLocks.delete(key);
    });
    return result;
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((error) => this.deps.log('Ticket work stopped', error));
    this.inFlight.add(tracked);
    void tracked.finally(() => this.inFlight.delete(tracked));
  }

  private setState(id: number, state: TicketState): void {
    // In-flight work cannot reopen a terminal Ticket.
    if (frozen(this.deps.store.getTicket(id)!)) return;
    this.deps.store.updateTicket(id, { state });
    this.emit(id);
  }

  // Sent after every write a Ticket's drawer shows: state, PR, Run and Review records.
  private emit(id: number): void {
    const ticket = publicTicket(this.deps.store.getTicket(id)!);
    for (const listener of this.listeners) listener(ticket);
  }

  // Starts Ready Tickets in queue order while their Agent has a free slot.
  // Synchronous, so two calls can never hand out the same slot.
  private schedule(): void {
    if (this.stopping.signal.aborted) return;
    this.chooseProbes();
    for (const startReview of [...this.waitingReviews.keys()]) startReview();
    const { store } = this.deps;
    const limits = store.parallelLimits();
    let held: Map<number, number> | undefined;
    const now = this.deps.clock.now().getTime();
    for (const ticket of store.readyQueue()) {
      if ((this.retryBackoff.get(ticket.id)?.until ?? 0) > now) continue;
      held ??= this.amendmentHolds();
      if (held.has(ticket.id)) continue;
      const tier = this.route(ticket);
      if (!tier) {
        store.updateTicket(ticket.id, { pausedFrom: 'ready' });
        this.setState(ticket.id, 'paused');
        continue;
      }
      const agent = tier.agent;
      if (this.slotsInUse[agent] >= limits[agent]) continue;
      this.slotsInUse[agent]++;
      if (tierLabel(tier) !== tierLabel(ticket.tier)) store.updateTicket(ticket.id, { tier });
      this.setState(ticket.id, 'running');
      this.startWork(ticket.id, (signal) => this.work(ticket.id, signal));
    }
  }

  // Stop and a pull request closed or merged on GitHub abort the Ticket's work through its signal.
  private startWork(id: number, body: (signal: AbortSignal) => Promise<void>): void {
    const controller = new AbortController();
    const work = body(controller.signal).finally(() => {
      if (this.activeWork.get(id)?.controller === controller) this.activeWork.delete(id);
    });
    this.activeWork.set(id, { controller, settled: work });
    this.track(work);
  }

  private async resolveStop(ticket: StoredTicket, signal: AbortSignal, runsBefore?: number): Promise<void> {
    // A cancellation decides the outcome itself.
    if (signal.reason === 'cancelled' || frozen(this.deps.store.getTicket(ticket.id)!)) return;
    if (signal.reason === 'merged') {
      await this.merged(ticket);
    } else {
      const at = runsBefore === undefined ? undefined : this.handbackRunEnd(ticket.id, runsBefore);
      this.handBack(ticket.id, signal.reason === 'closed' ? PR_CLOSED : RUN_STOPPED, at);
    }
  }

  // The end of the Run this work recorded, if its own outcome is a Handback.
  private handbackRunEnd(id: number, runsBefore: number): string | undefined {
    const runs = this.deps.store.listRuns(id);
    const run = runs.length > runsBefore ? runs.at(-1) : undefined;
    if (!run?.endedAt || !run.outcome || !HANDBACK_RUN_OUTCOMES.has(run.outcome)) return undefined;
    return run.endedAt;
  }

  // Routing at run time: the Ticket's own Model Tier, unless its Agent is near its
  // quota limit; then the other Agent's next more capable tier on the Ladder. None
  // that can start (that Agent is near its limit too, or there is no tier above): Paused.
  // An interrupted Run waits for its own Agent and reruns at the same tier.
  // A tier of an Agent that isn't connected moves up to a connected Agent's tier first,
  // except a Request changes Run's, which waits for its own Agent.
  private route(ticket: StoredTicket): ModelTier | undefined {
    return this.routeWith(ticket, (agent) => !this.quota.nearLimit(agent, `run:${ticket.id}`));
  }

  // Routing given which Agents would take the Ticket's Run now.
  private routeWith(ticket: StoredTicket, admits: (agent: Agent) => boolean): ModelTier | undefined {
    const ladder = this.routingLadder();
    const agents = this.deps.agentRunner.agents;
    // Request changes runs at the authoring tier: while its Agent isn't connected it waits.
    if (ticket.fixUp?.requested && !agents.includes(ticket.tier.agent)) return undefined;
    const own = connectedTier(ladder, ticket.tier, agents);
    if (!own) return undefined;
    if (ticket.quotaHold === 'override' || ticket.quotaHold === 'override-same-tier' ||
        ticket.quotaHold === 'override-restart' || admits(own.agent)) {
      return own;
    }
    if (ticket.quotaHold === 'same-tier' || ticket.quotaHold === 'restart' || ticket.fixUp) return undefined;
    const otherConnected = agents.find((agent) => agent === otherAgent(own.agent));
    const other = otherConnected && nextTierOf(ladder, own, otherConnected);
    return other && admits(other.agent) ? other : undefined;
  }

  // The Agent a waiting Ticket would run on if `probing` (an Agent past its backoff)
  // took it as its probe: Routing as it stands, with that Agent admitting it.
  private waitsOn(ticket: StoredTicket, probing: Agent): boolean {
    const admits = (agent: Agent) => agent === probing || !this.quota.nearLimit(agent, `run:${ticket.id}`);
    return this.routeWith(ticket, admits)?.agent === probing;
  }

  // An Agent whose backoff has ended takes one probe: the oldest waiting Paused Plan,
  // then the oldest waiting Review, then Tickets in queue order (Paused, then Ready).
  // A Ticket counts for the Agent its Run would use after Routing, which may not be its
  // stored tier's (a quota move, a tier mapped to a connected Agent).
  private chooseProbes(): void {
    const { store } = this.deps;
    for (const agent of ['claude', 'codex'] as const) {
      if (!this.quota.needsProbe(agent)) continue;
      const plan = this.deps.pausedPlanFor(agent);
      const review = [...this.waitingReviews.values()].find((waiting) => waiting.agent === agent);
      const ticket = [...store.pausedTickets(), ...store.readyQueue()].find((t) => this.waitsOn(t, agent));
      const owner: QuotaOwner | undefined = plan !== undefined ? `plan:${plan}`
        : review ? `review:${review.ticketId}`
        : ticket ? `run:${ticket.id}` : undefined;
      if (owner) this.quota.chooseProbe(agent, owner);
    }
  }

  // Quota freed: every Paused Ticket that could start now returns to its previous state.
  private quotaFreed(): void {
    if (this.stopping.signal.aborted) return;
    this.chooseProbes();
    this.deps.resumePausedPlans();
    const { store } = this.deps;
    for (const ticket of store.pausedTickets()) {
      if (!this.route(ticket)) continue;
      store.updateTicket(ticket.id, { state: ticket.pausedFrom ?? 'ready', pausedFrom: null });
      this.emit(ticket.id);
    }
    this.schedule();
  }

  // Takes one of the Agent's slots if it has one free.
  private takeSlot(agent: Agent): boolean {
    if (this.slotsInUse[agent] >= this.deps.store.parallelLimits()[agent]) return false;
    this.slotsInUse[agent]++;
    return true;
  }

  private freeSlot(agent: Agent): void {
    this.slotsInUse[agent]--;
    this.schedule();
  }

  private async observePullState(ticket: StoredTicket, state: PullRequestState): Promise<void> {
    if (state === 'open' || (state === 'closed' && ['handback', 'taken-over'].includes(ticket.state))) return;
    const active = this.activeWork.get(ticket.id);
    if (active && (ticket.state === 'running' || ticket.state === 'reviewing')) {
      active.controller.abort(state);
    } else if (state === 'merged') {
      await this.merged(ticket);
    } else {
      this.handBack(ticket.id, PR_CLOSED);
    }
  }

  private async waitForChecks(repo: TargetRepo, head: string, signal: AbortSignal) {
    const { github, clock } = this.deps;
    for (;;) {
      signal.throwIfAborted();
      const checks = await untilAborted(github.getChecks(repo.owner, repo.name, head), signal);
      if (checks !== 'pending') return checks;
      let cancel!: () => void;
      const delay = new Promise<void>((resolve) => { cancel = clock.setTimer(CI_POLL_MS, resolve); });
      try {
        await untilAborted(delay, signal);
      } finally {
        cancel();
      }
    }
  }

  // A merge may unblock Waiting Tickets, in any Target Repo, through the Ticket
  // itself or through every other issue its PR closed. Re-read each Waiting
  // Ticket's blockers from GitHub, the same evidence registration uses.
  private async merged(ticket: StoredTicket): Promise<void> {
    const { store, github, clock } = this.deps;
    if (terminal(store.getTicket(ticket.id)!.state)) return;
    this.pendingMerges.delete(ticket.id);
    this.labelObservations.delete(ticket.id);
    store.finishTicket(ticket.id, 'merged', clock.now(), this.autoMerging.has(ticket.id));
    this.emit(ticket.id);
    // Retry can hold the repo lock, and an external merge can arrive during a Run.
    // Let the caller release the lock and any active work settle before deleting files.
    const active = this.activeWork.get(ticket.id);
    this.track(Promise.allSettled(active ? [active.settled] : []).then(() => this.cleanMergedWorkspace(ticket.id)));
    for (const waiting of store.waitingTickets()) {
      try {
        const repo = store.getTargetRepo(waiting.repoId)!;
        store.recordBlockers(waiting.id, await github.getBlockers(repo.owner, repo.name, waiting.issueNumber));
      } catch (error) {
        this.deps.log(`Could not re-read the blockers of Ticket ${waiting.id}`, error);
      }
      if (store.getTicket(waiting.id)!.state === 'waiting' && store.unmetBlockers(waiting.id) === 0) {
        this.setState(waiting.id, 'ready');
      }
    }
    this.schedule();
    const plan = store.planForTicket(ticket.id);
    if (plan) {
      try {
        await this.closeCompletedSpec(plan);
      } catch (error) {
        this.reconciliationNeeded.add(ticket.repoId);
        this.deps.log('Could not close the completed Spec', error);
      }
    }
  }

  private async closeCompletedSpec(plan: StoredPlan): Promise<void> {
    const { store, github } = this.deps;
    const spec = plan.publishedIssues[0];
    if (!spec || plan.approvedPlanId === undefined || plan.status !== 'approved') return;
    const tickets = store.listTicketsOfPlan(plan.approvedPlanId);
    if (tickets.length === 0 || tickets.some((t) => t.state !== 'merged')) return;
    if ((await github.getIssue(spec.owner, spec.name, spec.number)).state === 'open') {
      await github.closeIssue(spec.owner, spec.name, spec.number);
    }
  }

  // Both merge and housekeeping use the registration lock. An old Ticket can
  // still be around after its repo was removed and re-added at the same path.
  async cleanMergedWorkspace(ticketId: number): Promise<void> {
    const { store, dataFolder, log } = this.deps;
    const ticket = store.getTicket(ticketId);
    if (!ticket) return;
    const repo = store.getTargetRepo(ticket.repoId);
    if (!repo) return;
    await this.withRepoLock(repo.owner, repo.name, async () => {
      if (store.getTicket(ticketId)?.state !== 'merged' || this.activeWork.has(ticketId)) return;
      if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) return;
      const workspace = new RepoWorkspace(dataFolder, repo.owner, repo.name);
      const { worktree, scratch } = workspace.ticketFolders(ticket.issueNumber);
      if (existsSync(worktree) || existsSync(scratch)) await workspace.removeTicket(ticket.issueNumber);
    }).catch((error) => log(`Could not delete the workspace of Ticket ${ticketId}`, error));
  }

  private emitOutput(id: number, text: string): void {
    const lines = this.outputs.get(id) ?? [];
    lines.push(text);
    if (lines.length > OUTPUT_LINES_KEPT) lines.splice(0, lines.length - OUTPUT_LINES_KEPT);
    this.outputs.set(id, lines);
    for (const listener of this.outputListeners) listener(id, text);
  }

  // Runs a Ticket that schedule() started: it holds a slot of its Agent.
  private async work(id: number, signal: AbortSignal): Promise<void> {
    const { store } = this.deps;
    const ticket = store.getTicket(id)!;
    const repo = store.getTargetRepo(ticket.repoId);
    // A Ticket never starts on a Target Repo that is gone or being removed (the ready
    // queue already leaves those out): hand the slot back and leave the Ticket Ready.
    if (!repo || store.isTargetRepoRemoving(repo.id)) {
      this.setState(id, 'ready');
      this.freeSlot(ticket.tier.agent);
      return;
    }
    const runsBefore = store.listRuns(id).length;
    const end = await this.run(id, repo, signal);
    if (signal.aborted) {
      await this.resolveStop(ticket, signal, runsBefore);
      return;
    }
    if (frozen(store.getTicket(id)!)) return;
    if (end.kind !== 'not-a-failure') this.clearBackoff(id);
    switch (end.kind) {
      case 'stopped':
        return; // startup records the interruption and redoes the Run
      case 'not-a-failure':
        // Back in the queue at the same Model Tier, after a backoff that grows while
        // the error lasts, so a lasting GitHub error can't spin.
        this.setState(id, 'ready');
        this.backOff(id);
        return;
      case 'quota-hit':
      case 'requeue':
        // Routing either starts the Ticket with current quota or pauses it.
        this.setState(id, 'ready');
        this.schedule();
        return;
      case 'failed':
        if (ticket.fixUp?.requested) {
          this.handBack(id, `The Request changes Run failed (${end.outcome}): ${end.reason}`);
        } else {
          this.escalate(id, end.outcome, end.reason);
        }
        return;
      case 'handback':
        this.handBack(id, end.reason, this.handbackRunEnd(id, runsBefore));
        return;
      case 'succeeded': {
        const current = store.getTicket(id)!;
        // Requested changes always get a fresh Review, whatever the advisory switch says.
        if (!ticket.fixUp?.requested && !store.repoSettings(repo.id).advisoryReview &&
            mostCautious(current.door, end.run.door) === 'one-way') {
          this.awaitMerge(current, 'Awaiting merge');
          return;
        }
        const reviewer = this.reviewerFor(ticket.tier);
        if (!reviewer) {
          this.awaitMerge(ticket, "Review couldn't run");
          return;
        }
        await this.review(ticket, repo, {
          tier: reviewer, runId: end.runId, prNumber: end.prNumber, head: end.head, runDoor: end.run.door,
        }, signal);
        if (signal.aborted) await this.resolveStop(ticket, signal);
      }
    }
  }

  private backOff(id: number): void {
    const attempts = (this.retryBackoff.get(id)?.attempts ?? 0) + 1;
    this.retryBackoff.get(id)?.cancel();
    const delay = retryDelay(attempts);
    const cancel = this.deps.clock.setTimer(delay, () => this.schedule());
    this.retryBackoff.set(id, { attempts, until: this.deps.clock.now().getTime() + delay, cancel });
  }

  private clearBackoff(id: number): void {
    this.retryBackoff.get(id)?.cancel();
    this.retryBackoff.delete(id);
  }

  // `byRunEndedAt`: the end of the Run whose own outcome this Handback is, so Activity
  // can tell the Run's entry already shows it. Home dates it by when it happened.
  private handBack(id: number, reason: string, byRunEndedAt?: string): void {
    if (frozen(this.deps.store.getTicket(id)!)) return;
    this.pendingMerges.delete(id);
    this.deps.store.transaction(() => this.deps.store.updateTicket(id, {
      state: 'handback', handbackReason: reason, handedBackAt: this.deps.clock.now(),
      handbackRunEndedAt: byRunEndedAt ?? null, fixUp: null, refreshes: 0,
    }));
    this.emit(id);
  }

  // Exactly one Model Tier up per failure. At the top of the Ladder: Handback.
  private escalate(id: number, outcome: RunOutcomeKind, reason: string): void {
    const ticket = this.deps.store.getTicket(id)!;
    if (frozen(ticket)) return;
    const next = nextTier(this.routingLadder(), ticket.tier, this.deps.agentRunner.agents);
    if (!next) {
      const handbackReason = `Failed at ${tierLabel(ticket.tier)}, the most capable Model Tier on the Ladder (${outcome}): ${reason}`;
      this.handBack(id, handbackReason);
      return;
    }
    // A fresh Run at a new tier: Refreshes at the old one no longer count.
    this.deps.store.transaction(() => this.deps.store.updateTicket(id, { state: 'ready', tier: next, fixUp: null, refreshes: 0 }));
    this.emit(id);
    this.schedule(); // the next tier may be another Agent's: it queues for that Agent's slot
  }

  // A new Run prepares a worktree, runs the Agent, then publishes commits and checks CI.
  // The Agent's slot is held until the Agent has wound down, not while the
  // Orchestrator pushes, opens the PR and waits on CI.
  private async run(id: number, repo: TargetRepo, workSignal: AbortSignal): Promise<RunEnd> {
    const { store, github, clock, log } = this.deps;
    const firstRun = store.listRuns(id).length === 0;
    let ticket = store.getTicket(id)!;
    let slotAgent = ticket.tier.agent;
    const workspace = new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
    const { runTimeLimitMinutes, ciWaitMinutes } = this.settings();
    const { fixUp } = ticket;
    const signal = AbortSignal.any([this.stopping.signal, workSignal]);

    let folders: TicketFolders | undefined;
    let priorHead: string | undefined;
    let runId: number;
    let agentEnd: AgentEnd<RunOutcome>;
    const canStart = () => {
      const route = this.route(store.getTicket(id)!);
      return !signal.aborted && route !== undefined && tierLabel(route) === tierLabel(ticket.tier);
    };
    try {
      try {
        if (ticket.prNumber !== null) {
          const pr = await untilAborted(github.getPullRequest(repo.owner, repo.name, ticket.prNumber), signal);
          await this.observePullState(store.getTicket(id)!, pr.state);
          if (signal.aborted) return { kind: 'stopped' };
        }
        const continuing = ticket.quotaHold === 'same-tier' || ticket.quotaHold === 'override-same-tier';
        const restarting = ticket.quotaHold === 'restart' || ticket.quotaHold === 'override-restart';
        const published = fixUp ? ticket.publishedHead ?? fixUp.head : undefined;
        folders = continuing || (fixUp && !restarting)
          ? await workspace.resumeTicket(ticket.issueNumber, ticket.branch)
          : await workspace.prepareTicket(ticket.issueNumber, ticket.branch, repo.defaultBranch, {
              canStart,
              reset: store.hasRun(id),
              base: published,
            });
        if (folders && (continuing || fixUp)) priorHead = await workspace.branchHead(ticket.branch);
        if (folders && fixUp && !continuing && priorHead !== published) {
          return { kind: 'handback', reason: 'The local Ticket branch moved after publication. Review fix-up stopped to preserve its commits.' };
        }
      } catch (error) {
        if (signal.aborted) return { kind: 'stopped' };
        log('Could not prepare the worktree', error);
        return { kind: 'not-a-failure' };
      }
      // Quota may have changed while the worktree was prepared: decide again before the
      // Agent starts. The worktree stays as it is; nothing has run in it.
      if (signal.aborted) return { kind: 'stopped' };
      if (!folders || !canStart()) return { kind: 'requeue' };
      if (firstRun) {
        // The tier is decided only now, so an edit made during worktree setup still counts.
        try {
          ticket = await this.refreshLabels(id, signal);
        } catch (error) {
          if (signal.aborted) return { kind: 'stopped' };
          // No Run has started: nothing is recorded and no Model Tier is used up.
          log('Could not read the Ticket labels before its first Run', error);
          return { kind: 'not-a-failure' };
        }
        const routed = this.route(ticket);
        if (!routed) return { kind: 'requeue' };
        if (routed.agent !== slotAgent) {
          // Re-routed to the other Agent: switch to one of its slots, or wait Ready for
          // one, keeping the prepared worktree.
          if (!this.takeSlot(routed.agent)) return { kind: 'requeue' };
          const previous = slotAgent;
          slotAgent = routed.agent;
          this.freeSlot(previous);
        }
        if (tierLabel(routed) !== tierLabel(ticket.tier)) {
          store.updateTicket(id, { tier: routed });
          ticket = store.getTicket(id)!;
        }
      }
      if (frozen(store.getTicket(id)!)) return { kind: 'not-a-failure' };
      const instructions = fixUp?.requested
        ? `${runInstructions(ticket, null)}\n\n## Requested changes\n\nThe user asked for these changes before merging:\n\n${fixUp.findings}\n\nMake them on the current branch and commit them.`
        : fixUp
        ? `${runInstructions(ticket, null)}\n\n## Review feedback\n\n${fixUp.findings}\n\nAddress these findings on the current branch and commit the fix.`
        : runInstructions(ticket, store.lastFailureNote(id));
      runId = store.transaction(() => {
        store.updateTicket(id, { quotaHold: null }); // the override and the hold cover one start only
        return store.startRun(id, ticket.tier, clock.now());
      });
      this.emit(id);
      agentEnd = await this.runAgent(
        'run', id, ticket.tier, folders, runOutcomeSchema, instructions, runTimeLimitMinutes, signal, { runId },
      );
    } finally {
      this.freeSlot(slotAgent);
    }
    const endedAt = clock.now();
    // Usage is kept whatever the outcome, a quota hit's and a crash's included.
    if (agentEnd.usage) store.recordRunUsage(runId, priced(ticket.tier, agentEnd.usage));
    const mergedOnGitHub = () => store.getTicket(id)!.state === 'merged';
    const interruptedByMerge = (): RunEnd => {
      store.endRun(runId, clock.now(), 'interrupted', 'the Ticket was merged on GitHub meanwhile');
      this.emit(id);
      return { kind: 'stopped' };
    };
    const stopped = (): RunEnd => {
      if (workSignal.aborted) {
        const reason = workSignal.reason === 'cancelled' ? 'The Ticket was cancelled.'
          : workSignal.reason === 'user' ? RUN_STOPPED
          : workSignal.reason === 'closed' ? PR_CLOSED : 'The pull request was merged on GitHub.';
        store.endRun(runId, clock.now(), workSignal.reason === 'user' ? 'stopped' : 'interrupted', reason);
        this.emit(id);
      }
      return { kind: 'stopped' };
    };
    if (signal.aborted || agentEnd.kind === 'stopped') return stopped();
    if (mergedOnGitHub()) return interruptedByMerge();
    if (agentEnd.kind === 'quota-hit') {
      store.updateTicket(id, { quotaHold: 'same-tier' });
      store.endRun(runId, endedAt, 'quota-hit', "the Agent's quota ran out mid-Run");
      this.emit(id);
    }
    // The Run record shows the Agent's own report as soon as the Agent is done;
    // it gets its final outcome (no commits, red CI, ...) once that is known.
    if (agentEnd.kind === 'result') {
      const { status, reason } = agentEnd.result;
      store.endRun(runId, endedAt, status, status === 'done' ? null : reason);
      this.emit(id);
    }

    const fail = (outcome: RunOutcomeKind, reason: string, diagnostics: Diagnostics = {}): RunEnd => {
      if (signal.aborted) return stopped();
      if (mergedOnGitHub()) return interruptedByMerge();
      store.endRun(runId, endedAt, outcome, reason, failureNote(ticket.tier, outcome, reason, diagnostics));
      this.emit(id);
      return { kind: 'failed', outcome, reason };
    };
    // CI results that are already in, for the note only: never waits on CI, and a
    // GitHub error here doesn't change the Run's outcome.
    const redJobsSoFar = async (): Promise<FailedJob[]> => {
      try {
        if ((await github.getChecks(repo.owner, repo.name, ticket.branch)) !== 'failure') return [];
        return await github.getFailedJobs(repo.owner, repo.name, ticket.branch);
      } catch (error) {
        log('Could not read CI results for the failure note', error);
        return [];
      }
    };

    try {
      // Whatever the Run's outcome, its commits go up: the PR opens as a draft
      // after the first Run with commits, and later Runs force-push the branch.
      const commits = await workspace.commitsAhead(ticket.branch, repo.defaultBranch);
      signal.throwIfAborted();
      let prNumber = ticket.prNumber;
      let head: string | undefined;
      if (prNumber !== null) {
        const pr = await untilAborted(github.getPullRequest(repo.owner, repo.name, prNumber), signal);
        await this.observePullState(store.getTicket(id)!, pr.state);
        signal.throwIfAborted();
      }
      if (commits > 0) {
        head = await workspace.push(ticket.branch, ticket.publishedHead);
        if (mergedOnGitHub()) return interruptedByMerge();
        store.updateTicket(id, { publishedHead: head });
        signal.throwIfAborted();
        if (prNumber === null) {
          const run = agentEnd.kind === 'result' ? agentEnd.result : undefined;
          prNumber = await this.openDraftPullRequest(ticket, repo, run);
          // A poll may have seen a merge before creation returned the PR number.
          // Read that exact PR once, then let polling track the recorded number.
          const pr = await untilAborted(github.getPullRequest(repo.owner, repo.name, prNumber), signal);
          await this.observePullState(store.getTicket(id)!, pr.state);
          signal.throwIfAborted();
          if (mergedOnGitHub()) return interruptedByMerge();
        }
      }

      const jobsIfCommitted = () => (commits > 0 ? redJobsSoFar() : Promise.resolve([]));
      switch (agentEnd.kind) {
        case 'quota-hit':
          return { kind: 'quota-hit' };
        case 'crashed':
          return fail('crashed', `the Agent crashed: ${agentEnd.message}`, { failedJobs: await jobsIfCommitted() });
        case 'timed-out':
          return fail('timed-out', `the Run time limit (${runTimeLimitMinutes} min) passed`, {
            failedJobs: await jobsIfCommitted(),
          });
      }
      const run = agentEnd.result;
      if (run.status === 'failed' || run.status === 'cannot') {
        return fail(run.status, run.reason, { failedJobs: await jobsIfCommitted() });
      }
      if (run.status === 'needs-permission') {
        return { kind: 'handback', reason: `The Agent needs a permission: ${run.reason}` };
      }
      // A continuation keeps earlier commits, but those cannot satisfy this Run's success check.
      // Request changes counts from the head the user asked at: an attempt that published
      // the fix before a GitHub error cut it short leaves its retry nothing to add.
      const since = fixUp?.requested ? fixUp.head : priorHead;
      const runCommits = since === undefined
        ? commits
        : await workspace.commitsAhead(ticket.branch, repo.defaultBranch, since);
      if (runCommits === 0 || prNumber === null || head === undefined) {
        return fail('no-commits', 'the Run made no commits', { agentReason: run.reason });
      }

      const deadline = new AbortController();
      const cancelDeadline = clock.setTimer(ciWaitMinutes * 60_000, () => deadline.abort());
      let checks;
      try {
        checks = await this.waitForChecks(repo, head, AbortSignal.any([signal, deadline.signal]));
      } catch (error) {
        signal.throwIfAborted();
        if (!deadline.signal.aborted) throw error;
        store.endRun(runId, clock.now(), 'ci-timed-out', CI_TIMEOUT);
        this.emit(id);
        return { kind: 'handback', reason: CI_TIMEOUT };
      } finally {
        cancelDeadline();
      }
      if (mergedOnGitHub()) return interruptedByMerge();
      if (checks === 'failure') {
        // Red CI is the failure; the job names and log tails are best effort.
        let failedJobs: FailedJob[] = [];
        try {
          failedJobs = await github.getFailedJobs(repo.owner, repo.name, head);
        } catch (error) {
          log('Could not read the failing CI jobs', error);
        }
        const reason = `CI failed: ${failedJobs.map((j) => j.name).join(', ') || 'job logs unavailable'}`;
        return fail('ci-failed', reason, { agentReason: run.reason, failedJobs });
      }
      const pr = await untilAborted(github.getPullRequest(repo.owner, repo.name, prNumber), signal);
      await this.observePullState(store.getTicket(id)!, pr.state);
      signal.throwIfAborted();
      await github.updatePullRequest(repo.owner, repo.name, prNumber, { body: this.pullRequestBody(ticket, run) });
      signal.throwIfAborted();
      await github.markPullRequestReady(repo.owner, repo.name, prNumber);
      signal.throwIfAborted();
      store.endRun(runId, endedAt, 'done', null);
      this.emit(id);
      return { kind: 'succeeded', run, runId, prNumber, head };
    } catch (error) {
      if (signal.aborted) return stopped();
      if (mergedOnGitHub()) return interruptedByMerge();
      if (agentEnd.kind === 'result' && agentEnd.result.status === 'needs-permission') {
        log('Could not publish partial work before Handback', error);
        return { kind: 'handback', reason: `The Agent needs a permission: ${agentEnd.result.reason}` };
      }
      if (error instanceof NotYetHandled) throw error;
      if (error instanceof BranchMoved) {
        // Someone pushed to the Ticket's branch: never overwrite their work. Not the
        // Agent's failure, so no Model Tier is used up; the user decides (#30).
        const reason = `Not pushing: ${error.message}. Someone else's commits are on it; the Orchestrator won't overwrite them.`;
        if (agentEnd.kind !== 'quota-hit') {
          store.endRun(runId, endedAt, 'interrupted', reason);
          this.emit(id);
        }
        return { kind: 'handback', reason };
      }
      // An Orchestrator or GitHub error is not the Agent's failure.
      log('Run cut short by an Orchestrator or GitHub error', error);
      if (agentEnd.kind === 'quota-hit') return { kind: 'quota-hit' };
      store.endRun(runId, endedAt, 'interrupted', `Orchestrator or GitHub error: ${errorMessage(error)}`);
      this.emit(id);
      return { kind: 'not-a-failure' };
    }
  }

  private pullRequestBody(ticket: StoredTicket, run: RunOutcome | undefined): string {
    const body = run?.prBody.trim() ? run.prBody : 'Work in progress: no Run has succeeded yet.';
    return `${body}\n\nCloses #${ticket.issueNumber}`;
  }

  private async openDraftPullRequest(ticket: StoredTicket, repo: TargetRepo, run: RunOutcome | undefined) {
    const pr = await this.deps.github.createPullRequest(repo.owner, repo.name, {
      head: ticket.branch,
      base: repo.defaultBranch,
      title: ticket.title,
      body: this.pullRequestBody(ticket, run),
      draft: true,
    });
    this.deps.store.updateTicket(ticket.id, { prNumber: pr.number });
    this.emit(ticket.id);
    return pr.number;
  }

  // Reviews take their Agent's next available slot ahead of queued Runs.
  private acquireReviewSlot(agent: Agent, ticketId: number, signal: AbortSignal): Promise<boolean> {
    const { store } = this.deps;
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (acquired: boolean) => {
        this.waitingReviews.delete(start);
        signal.removeEventListener('abort', stop);
        resolve(acquired);
      };
      const stop = () => finish(false);
      const start = () => {
        if (this.quota.nearLimit(agent, `review:${ticketId}`)) return;
        if (this.slotsInUse[agent] >= store.parallelLimits()[agent]) return;
        this.slotsInUse[agent]++;
        finish(true);
      };
      this.waitingReviews.set(start, { agent, ticketId });
      signal.addEventListener('abort', stop, { once: true });
      start();
    });
  }

  private awaitMerge(ticket: StoredTicket, title: string): void {
    if (frozen(this.deps.store.getTicket(ticket.id)!)) return;
    this.deps.store.updateTicket(ticket.id, { state: 'awaiting-merge', fixUp: null });
    this.emit(ticket.id);
    this.deps.mergeCheckpoint(ticket.id, title);
  }

  private async review(ticket: StoredTicket, repo: TargetRepo, context: ReviewContext, workSignal: AbortSignal): Promise<void> {
    const { store, github, clock, log } = this.deps;
    const { id } = ticket;
    const { head, runDoor, runId, prNumber, tier } = context;
    const workspace = new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
    const { runTimeLimitMinutes } = this.settings();
    // A Review after a Request changes Run is a fresh one: its first "changes needed"
    // gets a fix-up Run, as after any first Run.
    const afterFixUp = ticket.fixUp !== null && !ticket.fixUp.requested;
    const signal = AbortSignal.any([this.stopping.signal, workSignal]);

    store.beginReview(id, context);
    this.emit(id);
    for (let broken = 0; broken < 2;) {
      if (!(await this.acquireReviewSlot(tier.agent, id, signal))) return;
      let reviewId: number | undefined;
      let end: AgentEnd<z.infer<typeof reviewOutcomeSchema>> | undefined;
      try {
        if (store.getTicket(id)!.state !== 'reviewing') return;
        // The Run's Evidence is in the PR body. Best effort: a failed read only leaves it out.
        let prBody: string | undefined;
        try {
          prBody = await untilAborted(github.getPullRequestBody(repo.owner, repo.name, prNumber), signal);
        } catch (error) {
          if (signal.aborted) return;
          log('Could not read the pull request body for the Review', error);
        }
        end = await workspace.withReviewCheckout(ticket.issueNumber, head, repo.defaultBranch, async (folders, base) => {
          if (signal.aborted || this.quota.nearLimit(tier.agent, `review:${id}`) || store.getTicket(id)!.state !== 'reviewing') return;
          reviewId = store.startReview(id, tier, clock.now());
          this.emit(id);
          const instructions = [
            `# ${ticket.title}\n\n${ticket.body}`,
            `Review PR #${prNumber} at ${head} using the bundled code-review skill below. The fixed point is ${base} and the Ticket above is the spec source.`,
            prBody?.trim()
              ? `The PR body as published on GitHub, written by the Run (its claims are evidence to check, not proof):\n\n<pr-body>\n${prBody}\n</pr-body>`
              : `PR #${prNumber} body: not available.`,
            'Use the read-only tools and patch available to you. Perform both review passes yourself if sub-agents are unavailable. Report your verdict, findings and door call using the result schema.',
            codeReviewSkill,
          ].join('\n\n');
          return this.runAgent(
            'review', id, tier, folders, reviewOutcomeSchema, instructions, runTimeLimitMinutes, signal, { reviewBase: base },
          );
        });
      } catch (error) {
        end = { kind: 'crashed', message: errorMessage(error) };
      } finally {
        this.freeSlot(tier.agent);
      }
      if (reviewId !== undefined && end?.usage) store.recordReviewUsage(reviewId, priced(tier, end.usage));
      // A server stop leaves the Review open: startup records the interruption and reviews again.
      if (signal.aborted) {
        if (workSignal.aborted && reviewId !== undefined) {
          const reason = workSignal.reason === 'cancelled' ? 'The Ticket was cancelled.'
            : 'Review interrupted by a pull request status change.';
          store.endReview(reviewId, clock.now(), 'unclear', reason);
          this.emit(id);
        }
        return;
      }
      if (!end && store.getTicket(id)!.state !== 'reviewing') return;
      if (!end) continue; // Quota changed while the checkout was being prepared.
      reviewId ??= store.startReview(id, tier, clock.now());
      const review = end.kind === 'result' ? end.result : undefined;
      const findings = review?.findings ?? (end.kind === 'crashed' ? end.message : `Review ended ${end.kind}`);
      store.endReview(reviewId, clock.now(), review?.verdict ?? 'unclear', findings);
      this.emit(id);
      if (frozen(store.getTicket(id)!)) return;
      if (end.kind === 'quota-hit') continue;
      if (!review || review.verdict === 'unclear') {
        broken++;
        continue;
      }

      const verdict = review.verdict === 'approve' ? 'Approve' : 'Changes needed';
      try {
        await github.commentOnPullRequest(repo.owner, repo.name, prNumber,
          `**Review at \`${head}\`** · ${tierLabel(tier)} · ${verdict}\n\n${findings}`);
        if (signal.aborted || store.getTicket(id)!.state !== 'reviewing') return;
        if (review.verdict === 'changes-needed') {
          if (afterFixUp) {
            const reason = `Review requested changes again: ${findings}`;
            store.endRun(runId, clock.now(), 'review-rejected', reason, failureNote(ticket.tier, 'review-rejected', reason, {}));
            this.escalate(id, 'review-rejected', reason);
          } else {
            store.transaction(() => store.updateTicket(id, { fixUp: { head, findings }, state: 'ready' }));
            this.emit(id);
            this.schedule();
          }
        } else if (mostCautious(runDoor, review.door) === 'two-way') {
          await this.decideMergeRetrying(id, prNumber, head);
        } else {
          this.awaitMerge(ticket, 'Awaiting merge');
        }
      } catch (error) {
        if (signal.aborted) return;
        log('Could not publish the Review findings or merge the pull request', error);
        if (store.getTicket(id)!.state === 'reviewing') this.awaitMerge(ticket, 'Awaiting merge');
      }
      return;
    }
    this.awaitMerge(ticket, "Review couldn't run");
  }

  // Runs the Agent until its result, a crash, a quota hit, the time limit on the
  // engine's clock, or a server stop, whichever comes first.
  private async runAgent<S extends z.ZodType>(
    mode: RunMode,
    ticketId: number,
    tier: ModelTier,
    folders: TicketFolders,
    schema: S,
    instructions: string,
    timeLimitMinutes: number,
    workSignal: AbortSignal,
    { runId, reviewBase }: { runId?: number; reviewBase?: string },
  ): Promise<AgentEnd<z.infer<S>>> {
    if (workSignal.aborted) return { kind: 'stopped' };
    const owner: QuotaOwner = mode === 'review' ? `review:${ticketId}` : `run:${ticketId}`;
    this.quota.turnStarted(tier.agent, owner);
    const end = await this.agentTurn(mode, ticketId, tier, folders, schema, instructions, timeLimitMinutes, workSignal, { runId, reviewBase });
    this.quota.turnEnded(tier.agent, owner, end.kind === 'result' ? 'result' : end.kind === 'quota-hit' ? 'rejected' : 'other');
    return end;
  }

  private async agentTurn<S extends z.ZodType>(
    mode: RunMode,
    ticketId: number,
    tier: ModelTier,
    folders: TicketFolders,
    schema: S,
    instructions: string,
    timeLimitMinutes: number,
    workSignal: AbortSignal,
    { runId, reviewBase }: { runId?: number; reviewBase?: string },
  ): Promise<AgentEnd<z.infer<S>>> {
    const timeoutMs = timeLimitMinutes * 60_000;
    const timeLimit = new AbortController();
    const cancelTimer = this.deps.clock.setTimer(timeoutMs, () => timeLimit.abort());
    const signal = AbortSignal.any([workSignal, timeLimit.signal]);
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) resolve('aborted');
      signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    });
    let quotaHit = false;
    let result: z.infer<S> | undefined;
    let crash: string | undefined;
    let iterator: AsyncIterator<RunEvent> | undefined;
    try {
      iterator = this.deps.agentRunner
        .start({
          tier,
          cwd: folders.worktree,
          scratchDir: folders.scratch,
          mode,
          instructions,
          ...(reviewBase && { reviewBase }),
          resultSchema: z.toJSONSchema(schema) as Record<string, unknown>,
          timeoutMs,
          signal,
        })
        [Symbol.asyncIterator]();
      // Read to the end of the stream, past the result: the Agent has only finished
      // once it has exited, and a bad exit after a result still fails the Run.
      for (;;) {
        const step = await Promise.race([iterator.next(), aborted]);
        if (step === 'aborted' || step.done) break;
        const event = step.value;
        // A log that can't be written costs the log, never the Run.
        if (runId !== undefined) {
          await appendRunLog(this.deps.dataFolder, runId, event).catch((error) =>
            this.deps.log(`Could not write the log of Run ${runId}`, error),
          );
        }
        if (event.type === 'text') this.emitOutput(ticketId, event.text);
        if (event.type === 'rate-limit') {
          this.recordQuota(event);
          if (event.status === 'rejected' && event.agent === tier.agent) quotaHit = true;
        }
        if (event.type === 'result' && result === undefined) result = schema.parse(event.result);
      }
    } catch (error) {
      crash = errorMessage(error);
    }
    // Always close the stream and wait for the Agent to wind down, so nothing
    // counts commits, pushes or resets the worktree while it is still exiting.
    // The time limit stays armed meanwhile, so an Agent stuck exiting is aborted.
    await iterator?.return?.().catch(() => undefined);
    cancelTimer();

    // A quota hit, once seen, is the outcome: a slow exit that crosses the time
    // limit afterwards must not turn it into a failure. Otherwise the time limit
    // or a bad exit fails the Run even after it reported a result.
    const usage: { usage?: Usage } = result === undefined ? {} : { usage: (result as { usage: Usage }).usage };
    if (workSignal.aborted) return { kind: 'stopped', ...usage };
    if (quotaHit) return { kind: 'quota-hit', ...usage };
    if (timeLimit.signal.aborted) return { kind: 'timed-out', ...usage };
    if (crash !== undefined) return { kind: 'crashed', message: crash, ...usage };
    if (result !== undefined) return { kind: 'result', result, ...usage };
    return { kind: 'crashed', message: `${mode} ended without a result` };
  }
}

function terminal(state: TicketState): boolean {
  return state === 'merged' || state === 'cancelled';
}

// Terminal, or being cancelled: in-flight work cannot move the Ticket on.
function frozen(ticket: StoredTicket): boolean {
  return terminal(ticket.state) || ticket.cancellation !== null;
}

function keepsFolders(ticket: StoredTicket): boolean {
  return ticket.cancellation?.from === 'handback' || ticket.cancellation?.from === 'taken-over';
}
