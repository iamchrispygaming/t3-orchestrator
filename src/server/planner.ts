// The Planner: a headless, resumable session at the one fixed Planner Model Tier,
// read-only on a fresh checkout of the Target Repo's default branch. It interviews
// the user in numbered rounds and keeps a structured Plan draft, all held locally
// until the Plan is approved or discarded.
import { existsSync } from 'node:fs';
import { z } from 'zod';
import type { QuotaOwner, TurnOutcome } from './quota.ts';
import {
  modelTierSchema,
  type AmendPlanRequest,
  type ReplanTicketRequest,
  planQuestionSchema,
  type Agent,
  type ApprovedPlan,
  type EditPlanDraftRequest,
  type EscalationSettings,
  type PlanDraft,
  type ModelTier,
  type Plan,
  type ReplyToPlanRequest,
  type StartPlanRequest,
  type TargetRepo,
} from '../shared/api.ts';
import { amendmentBase, AmendmentRefused, issueText, livePlan, planDiff, startedReason, type LivePlan } from './amendment.ts';
import { doorFromLabels, tierFromLabels } from './labels.ts';
import { planOutcomeSchema, plannerDraftSchema, type AgentRunner, type PlanOutcome, type RunEvent } from './agent-runner.ts';
import type { Clock } from './clock.ts';
import { appendPlannerLog, deletePlannerLog } from './data-folder.ts';
import type { GitHub, IssueRef } from './github.ts';
import { doorDefinition } from './pr-skill.ts';
import type { Store, StoredPlan } from './store.ts';
import { RepoWorkspace } from './workspace.ts';

export const PLANNER_TURN_LIMIT_MS = 60 * 60_000;

// The most capable Claude tier on the default Ladder. A setting, never chosen by Cost.
export const DEFAULT_PLANNER_TIER: ModelTier = { agent: 'claude', model: 'opus', effort: 'high' };
const PLANNER_TIER_SETTING = 'plannerTier';

export class PlanNotFound extends Error {}
export class PlanBusy extends Error {}

export type PlanEvent = { type: 'plan'; plan: Plan } | { type: 'plan-discarded'; planId: number };

export type PlannerDeps = {
  store: Store;
  github: GitHub;
  nearQuotaLimit: (agent: Agent, owner?: QuotaOwner) => boolean;
  recordQuota: (event: Extract<RunEvent, { type: 'rate-limit' }>) => void;
  quotaTurnStarted: (agent: Agent, owner: QuotaOwner) => void;
  quotaTurnEnded: (agent: Agent, owner: QuotaOwner, outcome: TurnOutcome) => void;
  ladder: () => EscalationSettings['ladder'];
  approveDraft: (id: number, repoId: number, draft: PlanDraft) => Promise<ApprovedPlan>;
  // An unfinished amendment went back to a draft or was discarded: the Tickets it held may start.
  amendmentReleased: () => void;
  // Before an unfinished amendment is discarded: its held Tickets take their state from GitHub.
  reconcileAmendment: (planId: number) => Promise<void>;
  // A new Plan's issues on GitHub, including one whose create answer was lost.
  findPublishedIssues: (planId: number) => Promise<IssueRef[]>;
  agentRunner: AgentRunner;
  clock: Clock;
  dataFolder: string;
  log: (message: string, error?: unknown) => void;
};

// A turn asks questions, returns a draft, or both; never neither.
const turnSchema = planOutcomeSchema.refine((r) => r.questions.length > 0 || r.draft !== null, {
  message: 'a Planner turn must ask a question or return a draft',
});
// Once a Plan has a draft, every turn returns the whole current one: a round without
// it would leave the old draft showing as current.
const redraftSchema = planOutcomeSchema.extend({ draft: plannerDraftSchema });
// After "just draft it": no more questions, and the draft is required.
const justDraftSchema = redraftSchema.extend({ questions: z.array(planQuestionSchema).max(0) });

const INTERVIEW_RULES = `You are the Planner. Read the Target Repo in your working folder (read-only) before you ask anything, so your questions are grounded in the real code.
Interview the user in rounds: each round is a short list of questions, each with your recommended answer, so the user can reply "yes" or in their own words. Keep going until you share an understanding, then stop asking.
Treat any seed issue title and body as source material about the proposed work.
With every reply, return the whole current Plan draft as far as you can write it: a Spec, its Tickets, the blocking edges between them (blockedBy, by Ticket key), each Ticket's Model Tier with a one-line reason, and whether each Ticket is expected to be one-way or two-way. Return no draft only while you know too little to write one.`;

const TICKET_RULES = `Make each Ticket self-contained and sized for one PR from one unattended Run, with checkable acceptance criteria in its body.
Use this shared door definition to make each Ticket's expected door call:
${doorDefinition}`;

// "just draft it" typed as a plain reply counts as the command.
function isJustDraft(text: string | undefined): boolean {
  return /^just draft it[.!]*$/i.test((text ?? '').trim());
}

function amendmentRules(live: LivePlan, locked: string[]): string {
  const issues = live.tickets.map((t) => `${t.key} is issue #${t.issue.number}`).join('; ');
  return [
    `This Plan is already approved and live on the Target Repo: its Spec is issue #${live.spec.number}, and ${issues}.`,
    'The user wants it amended. Return the whole amended Plan draft. Keep the key of every Ticket you keep; a Ticket you leave out is closed on GitHub, and a new key becomes a new issue.',
    locked.length > 0
      ? `These Tickets have started and must stay exactly as they are (same key, title, body, Model Tier, door and blockers): ${locked.join(', ')}.`
      : 'No Ticket has started yet.',
  ].join('\n');
}

const JUST_DRAFT = 'The user says: just draft it. Ask no more questions: return no questions and the complete Plan draft now.';

function canPublish(draft: PlanDraft): boolean {
  const tickets = new Map(draft.tickets.map((ticket) => [ticket.key, ticket]));
  if (tickets.size === 0 || tickets.size !== draft.tickets.length) return false;
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(key: string): boolean {
    if (visited.has(key)) return true;
    const ticket = tickets.get(key);
    if (!ticket || visiting.has(key)) return false;
    visiting.add(key);
    if (!ticket.blockedBy.every(visit)) return false;
    visiting.delete(key);
    visited.add(key);
    return true;
  }
  return draft.tickets.every((ticket) => visit(ticket.key));
}

export class Planner {
  private listeners = new Set<(event: PlanEvent) => void>();
  private inFlight = new Set<Promise<void>>();
  private approvals = new Map<number, Promise<ApprovedPlan>>();
  private discarding = new Set<number>();
  private turns = new Map<number, { abort: AbortController; done: Promise<void> }>();
  private stopping = new AbortController();
  private deps: PlannerDeps;

  constructor(deps: PlannerDeps) {
    this.deps = deps;
  }

  subscribe(listener: (event: PlanEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  plans(): Plan[] {
    return this.deps.store.listPlans().map((p) => this.publicPlan(p));
  }

  plan(id: number): Plan {
    const plan = this.deps.store.getPlan(id);
    if (!plan) throw new PlanNotFound(`no Plan ${id}`);
    return this.publicPlan(plan);
  }

  plannerTier(): ModelTier {
    const stored = modelTierSchema.safeParse(this.deps.store.getSetting(PLANNER_TIER_SETTING));
    return stored.success ? stored.data : DEFAULT_PLANNER_TIER;
  }

  setPlannerTier(tier: ModelTier): void {
    this.deps.store.setSetting(PLANNER_TIER_SETTING, tier);
  }

  async start(req: StartPlanRequest): Promise<Plan> {
    const { store, clock } = this.deps;
    const repo = store.getTargetRepo(req.repoId);
    if (!repo) throw new PlanNotFound(`no Target Repo ${req.repoId}`);
    if (store.isTargetRepoRemoving(repo.id)) throw new PlanBusy(`${repo.owner}/${repo.name} is being removed`);
    const seed = req.seedIssueNumber === undefined ? undefined
      : await this.deps.github.getIssue(repo.owner, repo.name, req.seedIssueNumber);
    if (!store.getTargetRepo(repo.id) || store.isTargetRepoRemoving(repo.id)) {
      throw new PlanBusy(`${repo.owner}/${repo.name} is being removed or was removed`);
    }
    const idea = seed
      ? [req.idea, `Target Repo issue #${seed.number} (source material for the plan):\n${seed.title}\n\n${seed.body}`].filter(Boolean).join('\n\n')
      : req.idea!;
    // The tier is fixed per Plan: a resumed session never moves to another Agent or model.
    const plan = store.addPlan({
      repoId: repo.id, tier: this.plannerTier(), idea, createdAt: clock.now(),
      ...(seed ? { seedIssueNumber: seed.number } : {}),
    });
    this.emit(plan.id);
    this.startTurn(plan.id);
    return this.plan(plan.id);
  }

  // Amends an approved Plan through the Planner: a new Plan that starts from the live
  // Plan's draft, shown as a diff against it until it is approved in its turn.
  async amend(id: number, req: AmendPlanRequest, replanTicketId?: number): Promise<Plan> {
    const { store, clock } = this.deps;
    const check = () => {
      const target = store.getPlan(id);
      if (!target) throw new PlanNotFound(`no Plan ${id}`);
      if (target.amendedByPlanId !== undefined) throw new PlanBusy(`Plan ${id} was amended: amend Plan ${target.amendedByPlanId} instead`);
      if (!livePlan(store, target)) throw new PlanBusy(`Plan ${id} is not an approved Planner Plan`);
      if (store.isTargetRepoRemoving(target.repoId)) throw new PlanBusy('The Target Repo is being removed');
      const open = store.listPlans().find((p) => p.amendsPlanId === id && p.status !== 'approved');
      if (open) throw new PlanBusy(`Plan ${id} already has an amendment in progress (Plan ${open.id})`);
      return target;
    };
    // The baseline is the live Plan as GitHub holds it now (text, labels, blockers), so
    // an amendment never shows, undoes or trips over edits the user made there.
    const baseline = await this.readBaseline(check());
    const target = check();
    const plan = store.addPlan({
      repoId: target.repoId, tier: this.plannerTier(), idea: req.text, createdAt: clock.now(),
      amends: { planId: id, baseline, ...(replanTicketId === undefined ? {} : { replanTicketId }) },
    });
    this.emit(plan.id);
    this.startTurn(plan.id);
    return this.plan(plan.id);
  }

  // Re-plan: the handed-back Ticket's live Plan is amended through the Planner, which
  // is told why the Ticket came back. Approving the diff queues the rewritten Ticket.
  async replan(ticketId: number, req: ReplanTicketRequest): Promise<Plan> {
    const { store } = this.deps;
    const ticket = store.getTicket(ticketId);
    if (!ticket) throw new PlanNotFound(`no Ticket ${ticketId}`);
    if (ticket.state !== 'handback') throw new PlanBusy(`Ticket ${ticketId} is not handed back`);
    const live = store.livePlanForTicket(ticketId);
    if (!live) throw new PlanBusy(`Ticket ${ticketId} is not from a Planner Plan, so there is no Plan to amend`);
    const text = [
      `Re-plan Ticket #${ticket.issueNumber} (${ticket.title}). It was handed back: ${ticket.handbackReason ?? 'no reason recorded'}`,
      'Rewrite it so an unattended Run can finish it, or split or drop it, and adjust the rest of the Plan only as needed.',
      req.text?.trim(),
    ].filter(Boolean).join('\n\n');
    return this.amend(live.id, { text }, ticketId);
  }

  // The live Plan as GitHub holds it now: each issue's title and text, each Ticket's
  // `model:*` and `door:*` labels (the planned ones where a label is missing), and the
  // native blockers between the Plan's Tickets.
  private async readBaseline(target: StoredPlan): Promise<PlanDraft> {
    const { github } = this.deps;
    const draft = structuredClone(target.draft!);
    const [spec, ...refs] = target.publishedIssues;
    const same = (a: IssueRef, b: IssueRef) =>
      a.number === b.number && a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
    const keyOf = (ref: IssueRef) => {
      const index = refs.findIndex((r) => same(r, ref));
      return index < 0 ? [] : [draft.tickets[index]!.key];
    };
    const specIssue = await github.getIssue(spec!.owner, spec!.name, spec!.number);
    draft.spec = { title: specIssue.title, body: issueText(specIssue.body) };
    await Promise.all(draft.tickets.map(async (ticket, index) => {
      const ref = refs[index]!;
      const [issue, blockers] = await Promise.all([
        github.getIssue(ref.owner, ref.name, ref.number),
        github.getBlockers(ref.owner, ref.name, ref.number),
      ]);
      ticket.title = issue.title;
      ticket.body = issueText(issue.body);
      ticket.tier = tierFromLabels(issue.labels) ?? ticket.tier;
      ticket.door = doorFromLabels(issue.labels) ?? ticket.door;
      ticket.blockedBy = blockers.flatMap(keyOf);
    }));
    return draft;
  }

  editDraft(id: number, req: EditPlanDraftRequest): Plan {
    const plan = this.plan(id);
    this.requireEditable(plan);
    if (plan.status === 'thinking' || !plan.draft) throw new PlanBusy(`Plan ${id} has no editable draft`);
    const draft = plan.draft;

    if (req.spec) draft.spec = { ...draft.spec, ...req.spec };
    if (req.ticket) {
      const { key, tier, ...textAndDoor } = req.ticket;
      const ticket = draft.tickets.find((entry) => entry.key === key);
      if (!ticket) throw new PlanNotFound(`no Ticket ${key} on Plan ${id}`);
      Object.assign(ticket, textAndDoor);
      if (tier && (tier.agent !== ticket.tier.agent || tier.model !== ticket.tier.model || tier.effort !== ticket.tier.effort)) {
        ticket.tier = tier;
        ticket.tierReason = '';
      }
    }
    this.deps.store.updatePlan(id, { draft });
    this.emit(id);
    return this.plan(id);
  }

  async approve(id: number): Promise<ApprovedPlan> {
    const plan = this.plan(id);
    if (this.stopping.signal.aborted || this.approvals.has(id) || this.discarding.has(id)) {
      throw new PlanBusy(`Plan ${id} cannot start approval now`);
    }
    if ((plan.status !== 'drafted' && plan.status !== 'publishing') || !plan.draft) throw new PlanBusy(`Plan ${id} is not ready for approval`);
    const draft = plan.draft;
    if (!canPublish(draft)) throw new PlanBusy(`Plan ${id} needs Tickets with unique keys and valid, acyclic blockers`);
    const refused = [...(plan.diff?.refused ?? []), ...(plan.diff?.conflicts ?? [])];
    if (refused.length > 0) throw new PlanBusy(refused.map((r) => r.reason).join('; '));

    this.deps.store.transaction(() => {
      this.deps.store.updatePlan(id, { status: 'publishing' });
      this.deps.store.setPlanApprovalError(id, null);
    });
    const approval = this.deps.approveDraft(id, plan.repoId, draft);
    this.approvals.set(id, approval);
    this.emit(id);
    try {
      const approved = await approval;
      this.emit(id);
      if (plan.amendsPlanId !== undefined) this.emit(plan.amendsPlanId);
      return approved;
    } catch (error) {
      // The failure is kept on the Plan so the dashboard can say why it stopped.
      // Refused before any attempt wrote to GitHub: the amendment is a draft again. Once
      // part of it is on GitHub it stays publishing (its Tickets held) until discarded.
      // A new Plan is a draft again while none of its issues is saved; once one is, it
      // stays publishing so a retry resumes it, or it is discarded.
      const { store } = this.deps;
      const current = store.getPlan(id);
      if (current?.status === 'publishing') {
        store.setPlanApprovalError(id, error instanceof Error ? error.message : String(error));
        if (current.amendsPlanId !== undefined) {
          if (error instanceof AmendmentRefused && !current.publicationStarted) {
            store.updatePlan(id, { status: 'drafted' });
            this.deps.amendmentReleased();
          }
        } else if (await this.nothingPublished(id)) {
          store.updatePlan(id, { status: 'drafted' });
        }
        this.emit(id);
      }
      throw error;
    } finally {
      this.approvals.delete(id);
    }
  }

  // True only when GitHub is known to hold none of the Plan's issues: none saved, and no
  // create whose answer was lost. If GitHub can't be checked, the Plan stays publishing.
  private async nothingPublished(id: number): Promise<boolean> {
    try {
      return (await this.deps.findPublishedIssues(id)).length === 0;
    } catch {
      return false;
    }
  }

  private requireEditable(plan: Pick<Plan, 'id' | 'status'>): void {
    if (plan.status === 'cancelled') throw new PlanBusy(`Plan ${plan.id} was cancelled`);
    if (plan.status === 'approved' || plan.status === 'publishing') {
      throw new PlanBusy(`Plan ${plan.id} is being approved or is already approved`);
    }
  }

  async reply(id: number, req: ReplyToPlanRequest): Promise<Plan> {
    const { store, clock } = this.deps;
    const plan = store.getPlan(id);
    if (!plan) throw new PlanNotFound(`no Plan ${id}`);
    this.requireEditable(plan);
    const justDraft = req.justDraft === true || isJustDraft(req.text);
    // "Just draft it" works at any point: it cuts the running turn short and takes its place.
    if (plan.status === 'thinking' && !justDraft) throw new PlanBusy(`Plan ${id} is waiting on the Planner`);
    const repo = store.getTargetRepo(plan.repoId);
    if (repo && store.isTargetRepoRemoving(repo.id)) throw new PlanBusy(`${repo.owner}/${repo.name} is being removed`);
    if (plan.status === 'thinking') {
      // The pending command survives a restart along with the turn it requested.
      const latest = store.listPlanMessages(id).at(-1);
      const repeatsCommand = req.text === undefined || isJustDraft(req.text) || req.text === latest?.text;
      if (latest?.from === 'user' && latest.justDraft && repeatsCommand) return this.plan(id);
    }
    store.transaction(() => {
      store.addPlanMessage(id, { from: 'user', text: req.text ?? 'Just draft it.', justDraft, at: clock.now().toISOString() });
      store.updatePlan(id, { status: 'thinking' });
    });
    this.startTurn(id);
    this.emit(id);
    return this.plan(id);
  }

  // Drops the draft and its chat. Nothing is undone on GitHub: a new Plan whose approval
  // failed part way leaves the issues it already created there, and they are reported.
  async discard(id: number): Promise<{ leftOnGitHub: IssueRef[] }> {
    const { store } = this.deps;
    const plan = store.getPlan(id);
    if (!plan) throw new PlanNotFound(`no Plan ${id}`);
    const partlyPublished = plan.amendsPlanId === undefined && plan.status === 'publishing';
    if (partlyPublished && (this.approvals.has(id) || this.discarding.has(id))) throw new PlanBusy(`Plan ${id} is being approved or discarded`);
    // An amendment whose approval is unfinished can be discarded (not while it runs):
    // whatever it already applied on GitHub stays. Each Ticket it held first takes its
    // text, Model Tier, door and closure from GitHub, and only then is released.
    const unfinished = plan.amendsPlanId !== undefined && plan.status === 'publishing';
    if (unfinished && (this.approvals.has(id) || this.discarding.has(id))) throw new PlanBusy(`Plan ${id} is being approved or discarded`);
    if (!unfinished && !partlyPublished) this.requireEditable(plan);
    let leftOnGitHub: IssueRef[] = [];
    if (partlyPublished) {
      // The report must be complete, so an issue whose create answer was lost is found
      // first; if GitHub can't be read the discard is refused and can be tried again.
      this.discarding.add(id);
      try {
        leftOnGitHub = await this.deps.findPublishedIssues(id);
      } catch (error) {
        throw new PlanBusy(`Couldn't check GitHub for this Plan's issues, so nothing was discarded: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.discarding.delete(id);
      }
    }
    if (unfinished) {
      this.discarding.add(id);
      try {
        await this.deps.reconcileAmendment(id);
      } finally {
        this.discarding.delete(id);
      }
    }
    this.turns.get(id)?.abort.abort();
    store.deletePlan(id);
    for (const listener of this.listeners) listener({ type: 'plan-discarded', planId: id });
    if (unfinished) this.deps.amendmentReleased();
    await this.deleteLog(id);
    // A removed Target Repo's workspace is already gone.
    const repo = store.getTargetRepo(plan.repoId);
    if (repo) await this.workspace(repo).removePlannerCheckout(id);
    return { leftOnGitHub };
  }

  // After a restart: redo every turn the last server stop cut short.
  resume(): void {
    for (const plan of this.deps.store.listPlans()) {
      if (plan.status === 'thinking') this.startTurn(plan.id);
    }
    this.resumePaused();
  }

  resumePaused(): void {
    if (this.stopping.signal.aborted) return;
    const { store } = this.deps;
    for (const plan of store.listPlans()) {
      if (plan.status !== 'paused' || this.deps.nearQuotaLimit(plan.tier.agent, `plan:${plan.id}`) || store.isTargetRepoRemoving(plan.repoId)) continue;
      store.updatePlan(plan.id, { status: 'thinking' });
      this.emit(plan.id);
      this.startTurn(plan.id);
    }
  }

  // Before a Target Repo's folder is deleted: stops its Plans' turns and waits until
  // they have let go of the folder. Turns cut short end as failed.
  async stopTurnsOn(repoId: number): Promise<void> {
    const { store } = this.deps;
    const plans = store.listPlans().filter((p) => p.repoId === repoId);
    for (const plan of plans) this.turns.get(plan.id)?.abort.abort();
    await Promise.allSettled(plans.map((p) => this.turns.get(p.id)?.done));
    for (const plan of plans) {
      const status = store.getPlan(plan.id)?.status;
      if (status === 'thinking' || status === 'paused') this.fail(plan.id, 'the Target Repo is being removed');
    }
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled(this.approvals.values());
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  // A new turn waits for the Plan's previous one to let go, so one Plan never runs two at once.
  private startTurn(id: number): void {
    const previous = this.turns.get(id);
    const abort = new AbortController();
    const done = (previous?.done ?? Promise.resolve()).catch(() => undefined).then(() => this.turn(id, abort.signal));
    const turn = { abort, done };
    this.turns.set(id, turn);
    previous?.abort.abort();
    this.track(done);
    void done.catch(() => undefined).finally(() => {
      if (this.turns.get(id) === turn) this.turns.delete(id);
    });
  }

  private fail(id: number, reason: string): void {
    const { store, clock } = this.deps;
    store.transaction(() => {
      store.addPlanMessage(id, {
        from: 'planner', text: `The Planner stopped: ${reason}`, round: null, at: clock.now().toISOString(),
      }, { failed: true });
      store.updatePlan(id, { status: 'failed' });
    });
    this.emit(id);
  }

  private track(work: Promise<void>): void {
    const tracked = work.catch((error) => this.deps.log('Planner turn stopped', error));
    this.inFlight.add(tracked);
    void tracked.finally(() => this.inFlight.delete(tracked));
  }

  private workspace(repo: TargetRepo): RepoWorkspace {
    return new RepoWorkspace(this.deps.dataFolder, repo.owner, repo.name);
  }

  private publicPlan(plan: StoredPlan): Plan {
    const { sessionId: _sessionId, publishedIssues, conflicts: _conflicts, baseline: _baseline, publicationStarted: _started, labelSwaps: _swaps, ...rest } = plan;
    const diff = this.diff(plan);
    return {
      ...rest,
      ...(plan.approvedPlanId !== undefined ? { specIssue: publishedIssues[0] } : {}),
      ...(diff ? { diff } : {}),
      messages: this.deps.store.listPlanMessages(plan.id),
    };
  }

  // An amendment not yet approved, against the live Plan as it stands now.
  private diff(plan: StoredPlan) {
    const live = amendmentBase(this.deps.store, plan);
    if (!live || !plan.draft || plan.status === 'approved') return undefined;
    return { ...planDiff(this.deps.store, live, plan.draft, plan.replanTicketId), conflicts: plan.conflicts };
  }


  emit(id: number): void {
    const plan = this.deps.store.getPlan(id);
    if (!plan) return;
    const event: PlanEvent = { type: 'plan', plan: this.publicPlan(plan) };
    for (const listener of this.listeners) listener(event);
  }

  private async turn(id: number, signal: AbortSignal): Promise<void> {
    const { store, clock } = this.deps;
    const plan = store.getPlan(id);
    const cancelled = () => signal.aborted || this.stopping.signal.aborted || !store.getPlan(id);
    if (!plan || cancelled()) return;
    const { repoId } = plan;
    // A repo being removed (or gone) takes no Planner work: its folder is about to go.
    if (!store.getTargetRepo(repoId) || store.isTargetRepoRemoving(repoId)) {
      this.fail(id, 'the Target Repo is being removed');
      return;
    }
    const pause = () => {
      store.updatePlan(id, { status: 'paused' });
      this.emit(id);
    };
    try {
      if (this.deps.nearQuotaLimit(plan.tier.agent, `plan:${id}`)) return pause();
      await this.prepareCheckout(id);
      if (cancelled()) return;
      if (this.deps.nearQuotaLimit(plan.tier.agent, `plan:${id}`)) return pause();
      const result = await this.ask(id, signal);
      if (cancelled()) return; // drop a late result: nothing is saved for a cancelled turn
      if (!result) {
        pause();
        // The reset or an allowed reading may have arrived while the runner was exiting.
        this.resumePaused();
        return;
      }
      const roundsSoFar = store.listPlanMessages(id).filter((m) => m.from === 'planner' && m.round).length;
      const round = result.questions.length > 0 ? { number: roundsSoFar + 1, questions: result.questions } : null;
      store.transaction(() => {
        store.addPlanMessage(id, { from: 'planner', text: result.message, round, at: clock.now().toISOString() });
        store.updatePlan(id, {
          sessionId: result.sessionId,
          status: round ? 'asking' : 'drafted',
          ...(result.draft ? { draft: result.draft } : {}),
        });
      });
      this.emit(id);
    } catch (error) {
      // A server stop leaves the turn 'thinking' so the restart redoes it.
      if (cancelled()) return;
      this.deps.log(`Planner turn on Plan ${id} failed`, error);
      this.fail(id, error instanceof Error ? error.message : String(error));
    } finally {
      // A discard during setup can race the checkout (or a last log line) into existence again; clear it here.
      if (!store.getPlan(id)) {
        await this.deleteLog(id);
        await this.removeCheckout(repoId, id).catch((error) => this.deps.log('Planner checkout cleanup failed', error));
      }
    }
  }

  private async deleteLog(id: number): Promise<void> {
    await deletePlannerLog(this.deps.dataFolder, id).catch((error) => this.deps.log(`Could not delete the Planner log of Plan ${id}`, error));
  }

  // The first turn reads a fresh checkout (redone if a stop cut setup short); later turns reuse it.
  private async prepareCheckout(id: number): Promise<void> {
    const plan = this.deps.store.getPlan(id);
    if (!plan) return;
    const repo = this.deps.store.getTargetRepo(plan.repoId)!;
    const workspace = this.workspace(repo);
    if (plan.sessionId && existsSync(workspace.plannerFolders(id).worktree)) return;
    await workspace.removePlannerCheckout(id);
    await workspace.preparePlannerCheckout(id, repo.defaultBranch);
  }

  private async removeCheckout(repoId: number, id: number): Promise<void> {
    const repo = this.deps.store.getTargetRepo(repoId);
    if (repo) await this.workspace(repo).removePlannerCheckout(id);
  }

  private async ask(id: number, signal: AbortSignal): Promise<PlanOutcome | null> {
    const { store } = this.deps;
    const plan = store.getPlan(id)!;
    const repo = store.getTargetRepo(plan.repoId)!;
    // A resumed session gets every unanswered user message. A fresh session needs the idea too.
    const messages = store.listPlanMessages(id, { sinceLastResult: Boolean(plan.sessionId) });
    const last = messages.at(-1);
    if (last?.from !== 'user') throw new Error('nothing for the Planner to answer');
    const said = messages
      .filter((m) => m.from === 'user')
      .map((m) => m.text)
      .join('\n\n');
    const schema = last.justDraft ? justDraftSchema : plan.draft ? redraftSchema : turnSchema;
    const request = last.justDraft ? `${JUST_DRAFT}\n\n${said}` : said;
    const reply = plan.draft
      ? [request, "Use the current Plan draft below as the basis for your reply, including the user's direct edits. Return the full updated draft when you redraw it.", JSON.stringify(plan.draft, null, 2)].join('\n\n')
      : request;
    // An amendment restates the live Plan and which Tickets have started on every turn.
    const live = amendmentBase(store, plan);
    const amendment = live && amendmentRules(live, live.tickets.filter((t) => startedReason(store, t, plan.replanTicketId) !== null).map((t) => t.key));
    const context = `Target Repo: ${repo.owner}/${repo.name} (default branch ${repo.defaultBranch}).`;
    const conversation = plan.sessionId
      ? [amendment, reply].filter(Boolean).join('\n\n')
      : amendment
        ? `${INTERVIEW_RULES}\n\n${context}\n\n${amendment}\n\nThe change the user asks for:\n\n${reply}`
        : `${INTERVIEW_RULES}\n\n${context}\n\nThe idea:\n\n${reply}`;
    const instructions = `${conversation}\n\nChoose Ticket Model Tiers from the current Ladder (least to most capable). Pick the cheapest capable tier and use the notes as guidance:\n${JSON.stringify(this.deps.ladder())}\n\n${TICKET_RULES}`;
    const folders = this.workspace(repo).plannerFolders(id);

    const owner: QuotaOwner = `plan:${id}`;
    this.deps.quotaTurnStarted(plan.tier.agent, owner);
    let outcome: TurnOutcome = 'other';
    const events = this.deps.agentRunner.start({
      tier: plan.tier,
      cwd: folders.worktree,
      scratchDir: folders.scratch,
      mode: 'plan',
      instructions,
      ...(plan.sessionId ? { resumeSessionId: plan.sessionId } : {}),
      resultSchema: z.toJSONSchema(schema) as Record<string, unknown>,
      timeoutMs: PLANNER_TURN_LIMIT_MS,
      signal: AbortSignal.any([this.stopping.signal, signal, AbortSignal.timeout(PLANNER_TURN_LIMIT_MS)]),
    });
    let rejected = false;
    try {
      try {
        for await (const event of events) {
          // A log that can't be written costs the log, never the turn.
          await appendPlannerLog(this.deps.dataFolder, id, event).catch((error) =>
            this.deps.log(`Could not write the Planner log of Plan ${id}`, error),
          );
          if (event.type === 'rate-limit') {
            this.deps.recordQuota(event);
            if (event.agent === plan.tier.agent && event.status === 'rejected') rejected = true;
          }
          if (event.type === 'result' && !rejected) {
            const result = schema.parse(event.result);
            outcome = 'result';
            return result;
          }
        }
      } catch (error) {
        if (!rejected) throw error;
      }
      if (rejected) {
        outcome = 'rejected';
        return null;
      }
      throw new Error('the Planner ended without a result');
    } finally {
      this.deps.quotaTurnEnded(plan.tier.agent, owner, outcome);
    }
  }

  // The oldest Paused Plan waiting for the Agent: the first to probe it after a backoff.
  pausedPlanFor(agent: Agent): number | undefined {
    const { store } = this.deps;
    return store.listPlans().find((plan) =>
      plan.status === 'paused' && plan.tier.agent === agent && !store.isTargetRepoRemoving(plan.repoId))?.id;
  }
}
