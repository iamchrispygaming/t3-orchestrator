// Request and response schemas for the Orchestrator's HTTP + SSE API.
// Shared by the server and the web UI so both agree on every shape.
import { z } from 'zod';

export const modelTierSchema = z.object({
  agent: z.enum(['claude', 'codex']),
  model: z.string().min(1),
  effort: z.string().min(1),
});
export type ModelTier = z.infer<typeof modelTierSchema>;

export const doorSchema = z.enum(['one-way', 'two-way']);
export type Door = z.infer<typeof doorSchema>;

export const agentSchema = modelTierSchema.shape.agent;
export type Agent = z.infer<typeof agentSchema>;

// paused: quota holds it (every Agent near its limit, or its own Agent ran out
// mid-Run); it returns to its previous state when quota frees or the user resumes it.
export const ticketStateSchema = z.enum(['waiting', 'ready', 'running', 'reviewing', 'awaiting-merge', 'merged', 'cancelled', 'handback', 'paused', 'taken-over']);
export type TicketState = z.infer<typeof ticketStateSchema>;

export const listTicketsQuerySchema = z.object({
  state: ticketStateSchema.optional(),
  agent: agentSchema.optional(),
  repoId: z.coerce.number<number | string>().int().positive().optional(),
  q: z.string().trim().optional(),
});
export type ListTicketsQuery = z.infer<typeof listTicketsQuerySchema>;

// A GitHub `owner/repo`. Anything GitHub itself would not allow (`..`, slashes) is
// refused. Owners may hold `_`: Enterprise Managed User names end in `_<shortcode>`.
export const addTargetRepoRequestSchema = z.object({
  owner: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, 'not a GitHub owner'),
  name: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,100}$/, 'not a GitHub repository name')
    .refine((name) => name !== '.' && name !== '..', 'not a GitHub repository name'),
});
export type AddTargetRepoRequest = z.infer<typeof addTargetRepoRequestSchema>;

export const targetRepoSchema = z.object({
  id: z.number().int(),
  owner: z.string(),
  name: z.string(),
  defaultBranch: z.string(),
});
export type TargetRepo = z.infer<typeof targetRepoSchema>;

const ticketEntrySchema = z.object({
  issueNumber: z.number().int().positive(),
  tier: modelTierSchema,
  door: doorSchema,
});

// One hand-made Ticket: a one-Ticket Plan, approved on registration.
export const registerTicketRequestSchema = ticketEntrySchema.extend({ repoId: z.number().int() });
export type RegisterTicketRequest = z.infer<typeof registerTicketRequestSchema>;

// A hand-made Plan of existing issues, approved on registration. Its Tickets
// queue in the order given. Their blockers come from GitHub's native dependencies.
export const registerApprovedPlanRequestSchema = z.object({
  repoId: z.number().int(),
  tickets: z.array(ticketEntrySchema).min(1),
});
export type RegisterApprovedPlanRequest = z.infer<typeof registerApprovedPlanRequestSchema>;

export const ticketSchema = z.object({
  id: z.number().int(),
  repoId: z.number().int(),
  repo: z.string(), // the Target Repo's `owner/name`
  issueNumber: z.number().int(),
  title: z.string(),
  branch: z.string(),
  tier: modelTierSchema,
  door: doorSchema,
  state: ticketStateSchema,
  reviewTier: modelTierSchema.optional(),
  prNumber: z.number().int().nullable(),
  handbackReason: z.string().nullable(), // why the Ticket is the user's now; set only in Handback
});
export type Ticket = z.infer<typeof ticketSchema>;

export const retryTicketRequestSchema = z.object({ tier: modelTierSchema });
// "Request changes" from Awaiting merge: the user's written feedback for a same-tier Run.
export const requestChangesRequestSchema = z.object({ feedback: z.string().trim().min(1) });
export type RequestChangesRequest = z.infer<typeof requestChangesRequestSchema>;
export const takeoverSchema = z.object({ worktree: z.string(), branch: z.string() });

const issueRefSchema = z.object({ owner: z.string(), name: z.string(), number: z.number().int().positive() });

export const approvedPlanSchema = z.object({
  id: z.number().int(),
  repoId: z.number().int(),
  approvedAt: z.iso.datetime(),
  spec: issueRefSchema.optional(),
  tickets: z.array(ticketSchema),
});
export type ApprovedPlan = z.infer<typeof approvedPlanSchema>;

const parallelLimitSchema = z.number().int().min(1);

// Runs per Agent at once, counted across all Plans and Target Repos.
export const parallelLimitsSchema = z.object({ claude: parallelLimitSchema, codex: parallelLimitSchema });
export type ParallelLimits = z.infer<typeof parallelLimitsSchema>;

export const updateParallelLimitsRequestSchema = parallelLimitsSchema.partial();
export type UpdateParallelLimitsRequest = z.infer<typeof updateParallelLimitsRequestSchema>;

// How a Run ended. The Agent's own report (done, failed, cannot, needs-permission),
// or what the Orchestrator saw: a crash or exit without a result, the Run time limit,
// no commits, red CI. A quota hit, interruption, user stop, or CI wait timeout
// are not failures: they use up no Model Tier.
export const runOutcomeKindSchema = z.enum([
  'done',
  'failed',
  'cannot',
  'needs-permission',
  'crashed',
  'timed-out',
  'no-commits',
  'ci-failed',
  'review-rejected',
  'quota-hit',
  'interrupted',
  'stopped',
  'ci-timed-out',
]);
export type RunOutcomeKind = z.infer<typeof runOutcomeKindSchema>;

export const runRecordSchema = z.object({
  tier: modelTierSchema,
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  outcome: runOutcomeKindSchema.nullable(),
  reason: z.string().nullable(), // why it failed or was cut short; null while running or when it succeeded
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export const reviewRecordSchema = z.object({
  tier: modelTierSchema,
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  verdict: z.enum(['approve', 'changes-needed', 'unclear']).nullable(),
  findings: z.string().nullable(), // null while the Review runs
});
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;

export const ticketDetailSchema = ticketSchema.extend({
  takeover: takeoverSchema.optional(),
  // A Cancelled Ticket that was handed back or Taken over keeps its folders: they may hold the user's work.
  keptFolders: z.object({ worktree: z.string(), scratch: z.string() }).optional(),
  runs: z.array(runRecordSchema),
  reviews: z.array(reviewRecordSchema),
  // Live Agent output of its Runs and Reviews since the server started, oldest first.
  output: z.array(z.string()),
});
export type TicketDetail = z.infer<typeof ticketDetailSchema>;

// A Plan draft as the Planner writes it. Ticket keys are local to the draft;
// `blockedBy` names the keys of the Tickets that must merge first.
export const planDraftSchema = z.object({
  spec: z.object({ title: z.string().min(1), body: z.string() }),
  tickets: z.array(
    z.object({
      key: z.string().min(1),
      title: z.string().min(1),
      body: z.string(),
      tier: modelTierSchema,
      tierReason: z.string(),
      door: doorSchema,
      blockedBy: z.array(z.string()),
    }),
  ),
});
export type PlanDraft = z.infer<typeof planDraftSchema>;

export const editPlanDraftRequestSchema = z.strictObject({
  spec: planDraftSchema.shape.spec.partial().strict().optional(),
  ticket: planDraftSchema.shape.tickets.element
    .pick({ title: true, body: true, tier: true, door: true })
    .partial()
    .extend({ key: z.string().min(1) })
    .strict()
    .optional(),
});
export type EditPlanDraftRequest = z.infer<typeof editPlanDraftRequestSchema>;

export const planQuestionSchema = z.object({ question: z.string().min(1), recommended: z.string() });
export type PlanQuestion = z.infer<typeof planQuestionSchema>;

export const planRoundSchema = z.object({
  number: z.number().int().positive(),
  questions: z.array(planQuestionSchema).min(1),
});
export type PlanRound = z.infer<typeof planRoundSchema>;

// The Planner chat. A user message is the idea, an answer, or "just draft it";
// a Planner message carries the round it asks, if any.
export const planMessageSchema = z.discriminatedUnion('from', [
  z.object({ from: z.literal('user'), text: z.string(), justDraft: z.boolean(), at: z.iso.datetime() }),
  z.object({ from: z.literal('planner'), text: z.string(), round: planRoundSchema.nullable(), at: z.iso.datetime() }),
]);
export type PlanMessage = z.infer<typeof planMessageSchema>;

// thinking: the Planner's turn. asking: a round waits for answers.
// paused: an unanswered turn is waiting for the Planner Agent's quota.
// drafted: a draft and no open questions. failed: the last turn broke; replying retries.
// publishing: approval has started and can be retried. approved: the Tickets are queued.
export const planStatusSchema = z.enum(['thinking', 'asking', 'drafted', 'failed', 'publishing', 'approved', 'paused', 'cancelled']);
export type PlanStatus = z.infer<typeof planStatusSchema>;

// An amendment against the live Plan it amends, by Ticket key. `refused`: changes to
// Tickets that have started (any Run, or a state past Ready; a Handback only for the
// Re-plan of that Ticket), or a Re-plan that leaves its Ticket as it was. While it
// lists any, or any conflict, the amendment cannot be approved.
const planEdgeSchema = z.object({ key: z.string(), blockedBy: z.string() });
export const planDiffSchema = z.object({
  spec: z.boolean(), // the Spec's title or body changed
  added: z.array(z.object({ key: z.string(), title: z.string() })),
  changed: z.array(z.object({
    key: z.string(),
    issueNumber: z.number().int(),
    title: z.string(),
    fields: z.array(z.enum(['title', 'body', 'tier', 'door', 'blockedBy'])),
  })),
  removed: z.array(z.object({ key: z.string(), issueNumber: z.number().int(), title: z.string() })),
  addedEdges: z.array(planEdgeSchema),
  removedEdges: z.array(planEdgeSchema),
  refused: z.array(z.object({ key: z.string(), issueNumber: z.number().int(), reason: z.string() })),
  // Issues edited on GitHub since the amendment started, found when its approval was
  // tried. They are never overwritten: start a new amendment, which starts from GitHub.
  conflicts: z.array(z.object({ key: z.string(), issueNumber: z.number().int(), reason: z.string() })),
});
export type PlanDiff = z.infer<typeof planDiffSchema>;

export const planSchema = z.object({
  id: z.number().int(),
  repoId: z.number().int(),
  tier: modelTierSchema, // the Planner tier this Plan started at; its session stays on it
  seedIssueNumber: z.number().int().positive().optional(),
  status: planStatusSchema,
  createdAt: z.iso.datetime(),
  draft: planDraftSchema.nullable(),
  approvedPlanId: z.number().int().optional(),
  specIssue: issueRefSchema.optional(),
  // An amendment names the approved Plan it amends; the diff is against that live Plan.
  amendsPlanId: z.number().int().optional(),
  // Set once an approved amendment of this Plan replaced it as the live Plan.
  amendedByPlanId: z.number().int().optional(),
  // The handed-back Ticket a Re-plan amendment rewrites.
  replanTicketId: z.number().int().optional(),
  diff: planDiffSchema.optional(),
  // Why the last approval attempt failed; cleared when one succeeds.
  approvalError: z.string().optional(),
  messages: z.array(planMessageSchema),
});
export type Plan = z.infer<typeof planSchema>;

// Discarding a Plan; a new Plan whose approval failed part way leaves these issues on GitHub.
export const discardPlanResponseSchema = z.object({ discarded: z.literal(true), leftOnGitHub: z.array(issueRefSchema) });

// What the user wants changed in an approved Plan.
export const amendPlanRequestSchema = z.object({ text: z.string().min(1) });
export type AmendPlanRequest = z.infer<typeof amendPlanRequestSchema>;

// Re-plan a handed-back Ticket, optionally saying what should change.
export const replanTicketRequestSchema = z.object({ text: z.string().optional() });
export type ReplanTicketRequest = z.infer<typeof replanTicketRequestSchema>;

export const startPlanRequestSchema = z.union([
  z.object({ repoId: z.number().int(), seedIssueNumber: z.number().int().positive(), idea: z.string().min(1).optional() }),
  z.object({ repoId: z.number().int(), idea: z.string().min(1), seedIssueNumber: z.undefined().optional() }),
]);
export type StartPlanRequest = z.infer<typeof startPlanRequestSchema>;

// An answer to the open round, or "just draft it" (with optional words of its own).
export const replyToPlanRequestSchema = z.union([
  z.object({ text: z.string().min(1), justDraft: z.literal(false).optional() }),
  z.object({ text: z.string().optional(), justDraft: z.literal(true) }),
]);
export type ReplyToPlanRequest = z.infer<typeof replyToPlanRequestSchema>;

// The settings the engine reads for Escalation.
export const escalationSettingsSchema = z.object({
  // Least to most capable. Escalation climbs it one Model Tier per failure, so a
  // tier listed twice would be retried forever.
  ladder: z
    .array(modelTierSchema.extend({ note: z.string().optional() }))
    .min(1)
    .refine(
      (ladder) => new Set(ladder.map((t) => `${t.agent}:${t.model}/${t.effort}`)).size === ladder.length,
      'the Ladder lists a Model Tier twice',
    ),
  // At most what a Node timer can hold (2^31 - 1 ms, about 24 days); a longer
  // delay would fire almost at once.
  runTimeLimitMinutes: z
    .number()
    .int()
    .positive()
    .max(Math.floor((2 ** 31 - 1) / 60_000)),
  ciWaitMinutes: z.number().int().positive().max(Math.floor((2 ** 31 - 1) / 60_000)),
});
export type EscalationSettings = z.infer<typeof escalationSettingsSchema>;

const notificationSettingsSchema = z.strictObject({
  plannerQuestion: z.boolean(),
  planDraft: z.boolean(),
  mergeCheckpoint: z.boolean(),
  handback: z.boolean(),
  allPaused: z.boolean(),
  systemTrouble: z.boolean(),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

// What needs the user now, one item per event, each counted until it is handled.
// `type` is the notification type that switches its OS notification on or off.
export const needsYouItemSchema = z.object({
  type: notificationSettingsSchema.keyof(),
  title: z.string(),
  detail: z.string(),
  url: z.string(), // the dashboard at the Ticket or Plan
  since: z.iso.datetime(),
});
export type NeedsYouItem = z.infer<typeof needsYouItemSchema>;

// GET /api/needs-you, and pushed over SSE on every change.
export const needsYouSchema = z.object({
  count: z.number().int().nonnegative(),
  items: z.array(needsYouItemSchema),
});
export type NeedsYou = z.infer<typeof needsYouSchema>;

const repoSettingsSchema = z.strictObject({ autoMerge: z.boolean(), advisoryReview: z.boolean() });
export type RepoSettings = z.infer<typeof repoSettingsSchema>;
const repoIdKeySchema = z.string().regex(/^[1-9][0-9]*$/);

export const settingsSchema = escalationSettingsSchema.extend({
  plannerTier: modelTierSchema,
  parallelLimits: parallelLimitsSchema,
  logRetentionDays: z.number().int().positive(),
  notifications: notificationSettingsSchema,
  repoSettings: z.record(repoIdKeySchema, repoSettingsSchema),
});
export type Settings = z.infer<typeof settingsSchema>;

// PUT /api/settings changes only the settings it names.
export const updateSettingsRequestSchema = settingsSchema.extend({
  parallelLimits: updateParallelLimitsRequestSchema.strict(),
  notifications: notificationSettingsSchema.partial(),
  repoSettings: z.record(repoIdKeySchema, repoSettingsSchema.partial()),
}).partial();
export type UpdateSettingsRequest = z.infer<typeof updateSettingsRequestSchema>;

// GET /api/system: Agent availability and local system health.
export const systemStatusSchema = z.object({
  agents: z.array(z.object({ agent: agentSchema, connected: z.boolean() })),
  slotsInUse: z.record(agentSchema, z.number().int().nonnegative()),
  github: z.enum(['not-polled', 'reachable', 'poll-failed']),
  lastPollAt: z.iso.datetime().nullable(),
  dataFolderBytes: z.number().int().nonnegative().nullable(),
});
export type SystemStatus = z.infer<typeof systemStatusSchema>;

// Server-Sent Events on GET /api/events. The first event is always a snapshot.
export const serverEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('snapshot'), tickets: z.array(ticketSchema), plans: z.array(planSchema), needsYou: needsYouSchema }),
  z.object({ type: z.literal('ticket'), ticket: ticketSchema }),
  z.object({ type: z.literal('plan'), plan: planSchema }),
  z.object({ type: z.literal('plan-discarded'), planId: z.number().int() }),
  // One line of a Run's or Review's live Agent output.
  z.object({ type: z.literal('output'), ticketId: z.number().int(), text: z.string() }),
  z.object({ type: z.literal('needs-you'), needsYou: needsYouSchema }),
]);
export type ServerEvent = z.infer<typeof serverEventSchema>;

export const errorResponseSchema = z.object({ error: z.string() });

// Activity: what happened, derived from the Ticket, Run, Review and Plan records.
// A filter keeps the events of one kind, or (You) every event the user caused.
export const activityFilterSchema = z.enum(['auto-merged', 'handbacks', 'escalations', 'reviews', 'planner', 'you']);
export type ActivityFilter = z.infer<typeof activityFilterSchema>;

// merged: merged by the user (at the merge Checkpoint or on GitHub), not auto-merged.
// queued: Tickets registered by hand, approved on registration.
export const activityKindSchema = z.enum([
  'auto-merged', 'merged', 'handback', 'escalation', 'review', 'run', 'planner', 'queued',
]);
export type ActivityKind = z.infer<typeof activityKindSchema>;

export const activityActorSchema = z.enum(['you', 'planner', 'orchestrator', 'claude', 'codex']);
export type ActivityActor = z.infer<typeof activityActorSchema>;

export const activityEventSchema = z.object({
  at: z.iso.datetime(),
  kind: activityKindSchema,
  actor: activityActorSchema,
  title: z.string(),
  detail: z.string().nullable(),
  repo: z.string(),
  ticketId: z.number().int().optional(),
  planId: z.number().int().optional(),
});
export type ActivityEvent = z.infer<typeof activityEventSchema>;

// An IANA time zone, such as Europe/Berlin: the days are the user's days.
const timeZoneSchema = z.string().refine((zone) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, 'not a time zone');

export const activityQuerySchema = z.object({
  filter: activityFilterSchema.optional(),
  timeZone: timeZoneSchema.optional(), // UTC when absent
  limit: z.coerce.number<number | string>().int().min(1).max(2000).optional(), // the newest events kept, 500 when absent
});
export type ActivityQuery = z.infer<typeof activityQuerySchema>;

// Newest day first, newest event first within a day.
export const activityFeedSchema = z.object({
  days: z.array(z.object({ day: z.iso.date(), events: z.array(activityEventSchema) })),
});
export type ActivityFeed = z.infer<typeof activityFeedSchema>;

// Home: "Since you last looked". `since` is when the user last looked (the browser
// remembers it); without one, everything on record counts as new.
export const homeQuerySchema = z.object({ since: z.iso.datetime().optional() });
export type HomeQuery = z.infer<typeof homeQuerySchema>;

const actionTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ticket'), ticketId: z.number().int() }),
  z.object({ type: z.literal('plan'), planId: z.number().int() }),
  z.object({ type: z.literal('pull-request'), url: z.url() }),
]);

export const yourTurnItemSchema = z.object({
  kind: z.enum(['handback', 'awaiting-merge', 'planner-question', 'plan-ready', 'planner-stopped']),
  title: z.string(),
  detail: z.string(),
  repo: z.string(),
  at: z.iso.datetime().nullable(), // when it became the user's turn, as far as the records tell
  new: z.boolean(), // it became the user's turn after `since`
  action: z.object({ label: z.string(), target: actionTargetSchema }),
});
export type YourTurnItem = z.infer<typeof yourTurnItemSchema>;

export const homeSchema = z.object({
  since: z.iso.datetime().nullable(),
  headline: z.string(),
  yourTurn: z.array(yourTurnItemSchema), // oldest first
  doneWithoutYou: z.array(activityEventSchema), // auto-merged since `since`, newest first
  stillGoing: z.object({
    tickets: z.array(z.object({
      ticketId: z.number().int(),
      repo: z.string(),
      issueNumber: z.number().int(),
      title: z.string(),
      state: ticketStateSchema,
      tier: modelTierSchema,
    })),
    plans: z.array(z.object({ planId: z.number().int(), repo: z.string(), title: z.string(), status: planStatusSchema })),
  }),
});
export type Home = z.infer<typeof homeSchema>;
