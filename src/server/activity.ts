// Home ("Since you last looked") and the Activity feed, derived from what the
// store already records: Tickets, their Runs and Reviews, Plans and their chat,
// and approved Plans. Nothing here writes; nothing is recorded for these pages.
//
// What the records cannot tell, and how it is read instead:
// - Who merged a Ticket, for Tickets merged before the store recorded it: a merge
//   that followed its approving Review within AUTO_MERGE_WINDOW_MS on a Two-way
//   Ticket, in a Target Repo with auto-merge switched on, is the Orchestrator's
//   auto-merge; any other merge is the user's (at the merge Checkpoint, or on GitHub).
// - When a Handback happened. A Ticket handed back now counts from its last Run
//   or Review; an earlier Handback that was retried since shows only when its Run
//   ended in one (a user stop, a needed permission, the CI wait running out).
// - Retry, Re-plan and Take over keep no time, so they are not in the feed.
import type {
  ActivityEvent,
  ActivityFeed,
  ActivityFilter,
  ActivityQuery,
  Home,
  ModelTier,
  PlanMessage,
  RunOutcomeKind,
  YourTurnItem,
} from '../shared/api.ts';
import { tierLabel } from './ladder.ts';
import type { ActivityRecords } from './store.ts';

// The auto-merge follows the approving Review at once: a merge, a label read, a PR read.
export const AUTO_MERGE_WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 500;

// Run outcomes the Ticket escalates after (unless it was at the top of the Ladder).
const FAILURES: ReadonlySet<RunOutcomeKind> = new Set<RunOutcomeKind>([
  'failed', 'cannot', 'crashed', 'timed-out', 'no-commits', 'ci-failed', 'review-rejected',
]);
// Run outcomes that end in a Handback by themselves.
const HANDBACK_RUNS: ReadonlySet<RunOutcomeKind> = new Set<RunOutcomeKind>(['stopped', 'needs-permission', 'ci-timed-out']);
// Ticket states still on their way; anything else (merged, handed back, taken over,
// or a state added later) is not "still going".
const STILL_GOING: ReadonlySet<string> = new Set(['waiting', 'ready', 'running', 'reviewing', 'paused']);
const PLANS_GOING: ReadonlySet<string> = new Set(['thinking', 'paused', 'publishing']);
const PLANNER_STOPPED = 'The Planner stopped: ';

type Ticket = ActivityRecords['tickets'][number];
type Plan = ActivityRecords['plans'][number];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ticketName = (t: Ticket) => `#${t.issueNumber} ${t.title}`;
const firstLine = (text: string, max = 140) => {
  const line = text.trim().split('\n')[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const later = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a > b ? a : b);

function planTitle(plan: Plan): string {
  const idea = plan.messages.find((m) => m.from === 'user')?.text;
  return plan.draft?.spec.title ?? (idea ? firstLine(idea, 80) : `Plan ${plan.id}`);
}

// Every event on record, oldest first; events at the same time in the order they happened.
function allEvents(records: ActivityRecords): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  const { tickets, runs, reviews, plans, approvedPlans } = records;

  // Approved Plans: through the Planner, or Tickets registered by hand.
  for (const approved of approvedPlans) {
    const plan = plans.find((p) => p.approvedPlanId === approved.id);
    const queued = tickets.filter((t) => t.planId === approved.id);
    if (plan) {
      const oneWay = queued.filter((t) => t.door === 'one-way').length;
      events.push({
        at: approved.approvedAt, kind: 'planner', actor: 'you', repo: approved.repo, planId: plan.id,
        title: `You approved the Plan for "${planTitle(plan)}"`,
        detail: `${plural(queued.length, 'Ticket')}, ${oneWay} one-way`,
      });
    } else if (queued.length > 0) {
      events.push({
        at: approved.approvedAt, kind: 'queued', actor: 'you', repo: approved.repo,
        title: queued.length === 1 ? `You queued ${ticketName(queued[0]!)}` : `You queued ${plural(queued.length, 'Ticket')}`,
        detail: queued.length === 1 ? tierLabel(queued[0]!.tier) : queued.map(ticketName).join(', '),
        ...(queued.length === 1 ? { ticketId: queued[0]!.id } : {}),
      });
    }
  }

  for (const ticket of tickets) {
    const base = { repo: ticket.repo, ticketId: ticket.id };
    const name = ticketName(ticket);
    const ticketRuns = runs.filter((r) => r.ticketId === ticket.id);
    const ticketReviews = reviews.filter((r) => r.ticketId === ticket.id);

    ticketRuns.forEach((run, i) => {
      if (!run.endedAt || !run.outcome) return;
      if (run.outcome === 'done') {
        events.push({ ...base, at: run.endedAt, kind: 'run', actor: run.tier.agent, title: `${name}: Run finished`, detail: tierLabel(run.tier) });
      } else if (FAILURES.has(run.outcome)) {
        // The next Run's tier, or the tier the Ticket waits at for its next Run.
        const next: ModelTier | undefined = ticketRuns[i + 1]?.tier ??
          (i === ticketRuns.length - 1 && STILL_GOING.has(ticket.state) ? ticket.tier : undefined);
        if (next && tierLabel(next) !== tierLabel(run.tier)) {
          events.push({
            ...base, at: run.endedAt, kind: 'escalation', actor: 'orchestrator',
            title: `${name} escalated to ${tierLabel(next)}`,
            detail: `Failed at ${tierLabel(run.tier)} (${run.outcome})${run.reason ? `: ${firstLine(run.reason)}` : ''}`,
          });
        }
      } else if (HANDBACK_RUNS.has(run.outcome)) {
        const byYou = run.outcome === 'stopped';
        events.push({
          ...base, at: run.endedAt, kind: 'handback', actor: byYou ? 'you' : 'orchestrator',
          title: byYou ? `You stopped ${name}` : `${name} handed back`,
          detail: run.reason ? firstLine(run.reason) : null,
        });
      }
    });

    for (const review of ticketReviews) {
      if (!review.endedAt || !review.verdict) continue;
      const verdict = review.verdict === 'approve' ? 'Review approved' : review.verdict === 'changes-needed' ? 'Review asked for changes' : "Review couldn't finish";
      events.push({
        ...base, at: review.endedAt, kind: 'review', actor: review.tier.agent, title: `${name}: ${verdict}`,
        detail: `${tierLabel(review.tier)}${review.findings ? ` · ${firstLine(review.findings)}` : ''}`,
      });
    }

    const handback = handbackOf(ticket, records);
    if (handback && !handback.coveredByRun) {
      events.push({
        ...base, at: handback.at, kind: 'handback', actor: 'orchestrator', title: `${name} handed back`,
        detail: ticket.handbackReason ? firstLine(ticket.handbackReason) : null,
      });
    }

    if (ticket.state === 'merged' && ticket.finishedAt) {
      const pr = ticket.prNumber == null ? '' : ` · PR #${ticket.prNumber}`;
      events.push(autoMerged(ticket, records)
        ? { ...base, at: ticket.finishedAt, kind: 'auto-merged', actor: 'orchestrator', title: `${name} auto-merged`, detail: `Two-way door · Review approved${pr}` }
        : { ...base, at: ticket.finishedAt, kind: 'merged', actor: 'you', title: `${name} merged`, detail: `${ticket.door === 'one-way' ? 'One-way' : 'Two-way'} door${pr}` });
    }
  }

  for (const plan of plans) {
    const title = `"${planTitle(plan)}"`;
    const base = { repo: plan.repo, planId: plan.id };
    plan.messages.forEach((message: PlanMessage, i) => {
      if (message.from === 'user') {
        events.push({
          ...base, at: message.at, kind: 'planner', actor: 'you',
          title: i === 0 ? `You started planning ${title}` : message.justDraft ? `You asked the Planner to draft ${title}` : `You answered the Planner on ${title}`,
          detail: firstLine(message.text),
        });
      } else if (message.round) {
        events.push({
          ...base, at: message.at, kind: 'planner', actor: 'planner',
          title: `The Planner asked ${plural(message.round.questions.length, 'question')} about ${title}`,
          detail: `Interview round ${message.round.number}`,
        });
      } else if (message.text.startsWith(PLANNER_STOPPED)) {
        events.push({ ...base, at: message.at, kind: 'planner', actor: 'planner', title: `The Planner stopped on ${title}`, detail: firstLine(message.text.slice(PLANNER_STOPPED.length)) });
      } else {
        events.push({ ...base, at: message.at, kind: 'planner', actor: 'planner', title: `The Planner drafted ${title}`, detail: firstLine(message.text) || null });
      }
    });
  }

  // Stable: events at the same time keep the order they were added in.
  return events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

// A Ticket handed back now: when (recorded at the Handback; before that was recorded,
// its last Run or Review), and whether that Run's own outcome already shows it in the feed.
function handbackOf(
  ticket: Ticket & { handedBackAt: string | null; handbackRunEndedAt: string | null },
  { runs, reviews }: ActivityRecords,
) {
  if (ticket.state !== 'handback') return undefined;
  const lastRun = runs.findLast((r) => r.ticketId === ticket.id && r.endedAt);
  const lastReview = reviews.findLast((r) => r.ticketId === ticket.id && r.endedAt);
  const last = later(lastRun?.endedAt ?? null, lastReview?.endedAt ?? null);
  const at = ticket.handedBackAt ?? last;
  if (!at) return undefined;
  // Covered when the Handback was that Run's own outcome, as recorded at the Handback
  // (before that was recorded: nothing else on record since the Run).
  const byRun = lastRun?.endedAt != null && lastRun.outcome != null && HANDBACK_RUNS.has(lastRun.outcome);
  const coveredByRun = byRun && (ticket.handedBackAt === null
    ? last === lastRun.endedAt
    : ticket.handbackRunEndedAt !== null && Date.parse(ticket.handbackRunEndedAt) === Date.parse(lastRun.endedAt!));
  return { at, coveredByRun };
}

function autoMerged(ticket: Ticket, { reviews }: ActivityRecords): boolean {
  if (ticket.autoMerged !== null) return ticket.autoMerged;
  const review = reviews.findLast((r) => r.ticketId === ticket.id && r.endedAt);
  if (!ticket.autoMerge || ticket.door !== 'two-way' || review?.verdict !== 'approve' || !ticket.finishedAt) return false;
  const gap = Date.parse(ticket.finishedAt) - Date.parse(review.endedAt!);
  return gap >= 0 && gap <= AUTO_MERGE_WINDOW_MS;
}

function matches(event: ActivityEvent, filter: ActivityFilter): boolean {
  switch (filter) {
    case 'auto-merged': return event.kind === 'auto-merged';
    case 'handbacks': return event.kind === 'handback';
    case 'escalations': return event.kind === 'escalation';
    case 'reviews': return event.kind === 'review';
    case 'planner': return event.kind === 'planner';
    case 'you': return event.actor === 'you';
  }
}

export function activityFeed(records: ActivityRecords, query: ActivityQuery): ActivityFeed {
  const { filter, timeZone = 'UTC', limit = DEFAULT_LIMIT } = query;
  const events = allEvents(records).filter((e) => !filter || matches(e, filter)).reverse().slice(0, limit);
  // en-CA writes dates as YYYY-MM-DD.
  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const days: ActivityFeed['days'] = [];
  for (const event of events) {
    const day = dayOf.format(new Date(event.at));
    if (days.at(-1)?.day === day) days.at(-1)!.events.push(event);
    else days.push({ day, events: [event] });
  }
  return { days };
}

// `since` is an ISO 8601 instant (the server rejects any other); instants are
// compared, not strings, so `09:00:00Z` and `09:00:00.000Z` are the same cutoff.
export function home(records: ActivityRecords, since: string | null): Home {
  const sinceMs = since === null ? null : Date.parse(since);
  if (Number.isNaN(sinceMs)) throw new RangeError(`Not a time: ${since}`);
  const isNew = (at: string | null) => sinceMs === null || (at !== null && Date.parse(at) > sinceMs);
  const yourTurn: YourTurnItem[] = [];

  for (const ticket of records.tickets) {
    const base = { title: ticketName(ticket), repo: ticket.repo };
    if (ticket.state === 'handback') {
      const at = handbackOf(ticket, records)?.at ?? null;
      yourTurn.push({
        ...base, kind: 'handback', at, new: isNew(at), detail: ticket.handbackReason ?? 'Handed back',
        action: { label: 'Retry or take over', target: { type: 'ticket', ticketId: ticket.id } },
      });
    } else if (ticket.state === 'awaiting-merge') {
      const review = records.reviews.findLast((r) => r.ticketId === ticket.id && r.endedAt);
      const run = records.runs.findLast((r) => r.ticketId === ticket.id && r.endedAt);
      const at = later(review?.endedAt ?? null, run?.endedAt ?? null);
      const verdict = review?.verdict === 'approve' ? 'Review approved' : review?.verdict === 'changes-needed' ? 'Review asked for changes' : "Review couldn't run";
      const pr = ticket.prNumber == null ? '' : ` · PR #${ticket.prNumber}`;
      yourTurn.push({
        ...base, kind: 'awaiting-merge', at, new: isNew(at),
        detail: `${ticket.door === 'one-way' ? 'One-way' : 'Two-way'} door${pr} · ${verdict}`,
        action: {
          label: 'Merge',
          target: ticket.prNumber == null
            ? { type: 'ticket', ticketId: ticket.id }
            : { type: 'pull-request', url: `https://github.com/${ticket.repo}/pull/${ticket.prNumber}` },
        },
      });
    }
  }

  for (const plan of records.plans) {
    const base = { title: planTitle(plan), repo: plan.repo };
    const last = plan.messages.findLast((m) => m.from === 'planner');
    const at = last?.at ?? null;
    const target = { type: 'plan' as const, planId: plan.id };
    if (plan.status === 'asking' && last?.from === 'planner' && last.round) {
      yourTurn.push({
        ...base, kind: 'planner-question', at, new: isNew(at),
        detail: `${plural(last.round.questions.length, 'question')} waiting on your answers · round ${last.round.number}`,
        action: { label: 'Answer', target },
      });
    } else if (plan.status === 'drafted') {
      const tickets = plan.draft?.tickets ?? [];
      const oneWay = tickets.filter((t) => t.door === 'one-way').length;
      yourTurn.push({
        ...base, kind: 'plan-ready', at, new: isNew(at), detail: `Spec and ${plural(tickets.length, 'Ticket')} ready to approve (${oneWay} one-way)`,
        action: { label: 'Review plan', target },
      });
    } else if (plan.status === 'failed') {
      yourTurn.push({
        ...base, kind: 'planner-stopped', at, new: isNew(at),
        detail: last ? firstLine(last.text.replace(PLANNER_STOPPED, '')) : 'The Planner stopped',
        action: { label: 'Reply', target },
      });
    }
  }
  // Oldest first; an unknown time last.
  yourTurn.sort((a, b) => (a.at ?? '￿') < (b.at ?? '￿') ? -1 : (a.at ?? '￿') > (b.at ?? '￿') ? 1 : 0);

  const doneWithoutYou = allEvents(records).filter((e) => e.kind === 'auto-merged' && isNew(e.at)).reverse();
  const stillGoing: Home['stillGoing'] = {
    tickets: records.tickets.filter((t) => STILL_GOING.has(t.state)).map((t) => ({
      ticketId: t.id, repo: t.repo, issueNumber: t.issueNumber, title: t.title, state: t.state, tier: t.tier,
    })),
    plans: records.plans.filter((p) => PLANS_GOING.has(p.status)).map((p) => ({
      planId: p.id, repo: p.repo, title: planTitle(p), status: p.status,
    })),
  };

  return { since, headline: headline(doneWithoutYou.length, yourTurn, stillGoing), yourTurn, doneWithoutYou, stillGoing };
}

function headline(autoMergedCount: number, yourTurn: YourTurnItem[], stillGoing: Home['stillGoing']): string {
  const fresh = yourTurn.filter((item) => item.new);
  const count = (kind: YourTurnItem['kind']) => fresh.filter((item) => item.kind === kind);
  const parts: string[] = [];
  if (autoMergedCount > 0) parts.push(`${plural(autoMergedCount, 'Ticket')} merged ${autoMergedCount === 1 ? 'itself' : 'themselves'}`);
  const handbacks = count('handback').length;
  if (handbacks > 0) parts.push(`${plural(handbacks, 'Ticket')} ${handbacks === 1 ? 'was' : 'were'} handed back`);
  const merges = count('awaiting-merge').length;
  if (merges > 0) parts.push(`${plural(merges, 'Ticket')} ${merges === 1 ? 'waits' : 'wait'} for your merge`);
  const questions = count('planner-question');
  if (questions.length === 1) parts.push(`the Planner has questions about "${questions[0]!.title}"`);
  else if (questions.length > 1) parts.push(`the Planner has questions on ${questions.length} Plans`);
  const ready = count('plan-ready').length;
  if (ready > 0) parts.push(`${ready === 1 ? 'a Plan is' : `${ready} Plans are`} ready to approve`);
  const stopped = count('planner-stopped').length;
  if (stopped > 0) parts.push(`the Planner stopped on ${plural(stopped, 'Plan')}`);

  if (parts.length > 0) {
    const list = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)!}`;
    return `While you were away, ${list}.`;
  }
  const waiting = yourTurn.length;
  if (waiting > 0) return `Nothing new since you last looked. ${plural(waiting, 'thing')} still ${waiting === 1 ? 'waits' : 'wait'} on you.`;
  const going = stillGoing.tickets.length + stillGoing.plans.length;
  if (going > 0) return `Nothing new since you last looked. ${going} still going.`;
  return 'Nothing new since you last looked.';
}
