// Plan amendments: what the live Plan is, and how an amended draft differs from it.
// The Planner shows the diff; the engine applies it on GitHub when it is approved.
import type { PlanDiff, PlanDraft } from '../shared/api.ts';
import type { IssueRef } from './github.ts';
import { tierLabel } from './ladder.ts';
import type { Store, StoredPlan, StoredTicket } from './store.ts';

type DraftTicket = PlanDraft['tickets'][number];

export type LiveTicket = DraftTicket & { issue: IssueRef; ticket: StoredTicket | undefined };

// An approved Plan: its Tickets by key, each with its issue and local Ticket. For an
// amendment, the text, labels and edges are its baseline: GitHub's live state when it started.
export type LivePlan = {
  plan: StoredPlan;
  spec: IssueRef;
  draft: PlanDraft;
  tickets: LiveTicket[];
};

export function livePlan(store: Store, plan: StoredPlan): LivePlan | undefined {
  if (plan.status !== 'approved' || !plan.draft || plan.publishedIssues.length !== plan.draft.tickets.length + 1) return undefined;
  const tickets = plan.draft.tickets.map((entry, index): LiveTicket => {
    const issue = plan.publishedIssues[index + 1]!;
    const ticket = store.findTicket(plan.repoId, issue.number);
    return { ...entry, issue, ticket };
  });
  const draft: PlanDraft = {
    spec: plan.draft.spec,
    tickets: tickets.map(({ issue: _issue, ticket: _ticket, ...entry }) => entry),
  };
  return { plan, spec: plan.publishedIssues[0]!, draft, tickets };
}

// The live Plan an amendment is diffed against and applied to: the Plan it amends,
// with the baseline it read from GitHub when it started.
export function amendmentBase(store: Store, amendment: StoredPlan): LivePlan | undefined {
  if (amendment.amendsPlanId === undefined) return undefined;
  const target = store.getPlan(amendment.amendsPlanId);
  const live = target && livePlan(store, target);
  const baseline = amendment.baseline;
  if (!live || !baseline) return live;
  const byKey = new Map(baseline.tickets.map((t) => [t.key, t]));
  const tickets = live.tickets.map((t) => ({ ...t, ...byKey.get(t.key) }));
  return { ...live, draft: baseline, tickets };
}

// The one comparison for issue text everywhere (diff, Re-plan check, publication):
// line endings and surrounding whitespace don't count.
export function normalText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

export const sameText = (a: string, b: string) => normalText(a) === normalText(b);

// The issue text as the Orchestrator wrote it, without its hidden Plan markers.
export function issueText(body: string): string {
  return body.replace(/\s*<!-- t3o:[^>]*-->/g, '').trimEnd();
}

// Why a Ticket can no longer be amended, or null when it can: it has not started (no
// Run, Waiting or Ready). A handed-back Ticket has started too, except for the Re-plan
// that the user started on that very Ticket.
export function startedReason(store: Store, live: LiveTicket, replanTicketId?: number): string | null {
  const { ticket } = live;
  if (!ticket || (ticket.state === 'handback' && ticket.id === replanTicketId)) return null;
  if ((ticket.state === 'waiting' || ticket.state === 'ready') && !store.hasRun(ticket.id)) return null;
  return `Ticket #${ticket.issueNumber} has started (${ticket.state}): an amendment can't change it`;
}

const edgeKey = (key: string, blockedBy: string) => `${key}\u0000${blockedBy}`;

function edges(draft: PlanDraft): { key: string; blockedBy: string }[] {
  return draft.tickets.flatMap((t) => [...new Set(t.blockedBy)].map((blockedBy) => ({ key: t.key, blockedBy })));
}

function changedFields(before: DraftTicket, after: DraftTicket): PlanDiff['changed'][number]['fields'] {
  const fields: PlanDiff['changed'][number]['fields'] = [];
  if (!sameText(before.title, after.title)) fields.push('title');
  if (!sameText(before.body, after.body)) fields.push('body');
  if (tierLabel(before.tier) !== tierLabel(after.tier)) fields.push('tier');
  if (before.door !== after.door) fields.push('door');
  const was = new Set(before.blockedBy);
  const now = new Set(after.blockedBy);
  if (was.size !== now.size || [...now].some((key) => !was.has(key))) fields.push('blockedBy');
  return fields;
}

export function planDiff(store: Store, live: LivePlan, draft: PlanDraft, replanTicketId?: number): PlanDiff {
  const liveByKey = new Map(live.tickets.map((t) => [t.key, t]));
  const draftKeys = new Set(draft.tickets.map((t) => t.key));
  const diff: PlanDiff = {
    spec: !sameText(live.draft.spec.title, draft.spec.title) || !sameText(live.draft.spec.body, draft.spec.body),
    added: [],
    changed: [],
    removed: [],
    addedEdges: [],
    removedEdges: [],
    refused: [],
    conflicts: [],
  };
  const refuse = (entry: LiveTicket, reason: string | null) => {
    if (reason) diff.refused.push({ key: entry.key, issueNumber: entry.issue.number, reason });
  };
  for (const entry of draft.tickets) {
    const before = liveByKey.get(entry.key);
    if (!before) {
      diff.added.push({ key: entry.key, title: entry.title });
      continue;
    }
    const fields = changedFields(before, entry);
    if (fields.length === 0) continue;
    diff.changed.push({ key: entry.key, issueNumber: before.issue.number, title: before.title, fields });
    refuse(before, startedReason(store, before, replanTicketId));
  }
  // A Re-plan must rewrite its Ticket (or drop it for others): the same instructions
  // would only fail the same way again.
  const replanned = live.tickets.find((t) => t.ticket && t.ticket.id === replanTicketId);
  const rewritten = diff.changed.find((c) => c.key === replanned?.key)?.fields.some((f) => f !== 'blockedBy');
  if (replanned && draftKeys.has(replanned.key) && !rewritten) {
    refuse(replanned, `Re-plan of Ticket #${replanned.issue.number}: nothing changed in its text, Model Tier or door`);
  }
  for (const before of live.tickets) {
    if (draftKeys.has(before.key)) continue;
    diff.removed.push({ key: before.key, issueNumber: before.issue.number, title: before.title });
    // A Ticket already cancelled is out of the work; dropping it changes nothing.
    if (before.ticket?.state !== 'cancelled') refuse(before, startedReason(store, before, replanTicketId));
  }
  const liveEdges = new Set(edges(live.draft).map((e) => edgeKey(e.key, e.blockedBy)));
  const draftEdges = new Set(edges(draft).map((e) => edgeKey(e.key, e.blockedBy)));
  diff.addedEdges = edges(draft).filter((e) => !liveEdges.has(edgeKey(e.key, e.blockedBy)));
  diff.removedEdges = edges(live.draft).filter((e) => !draftEdges.has(edgeKey(e.key, e.blockedBy)));
  return diff;
}

// An approval refused before it wrote anything to GitHub: the amendment goes back to
// drafted, so the user can change, discard or re-amend it.
export class AmendmentRefused extends Error {}
