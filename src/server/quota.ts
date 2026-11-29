// The last quota reading per Agent, from Run and Review events or an account
// quota refresh. It tells the engine which Agents are near their limit and
// calls back when one frees up.
import type { Agent } from '../shared/api.ts';
import type { RunEvent } from './agent-runner.ts';
import type { Clock } from './clock.ts';
import type { Store } from './store.ts';

// `backoff` is the rejection streak and the earliest time the last rejection frees,
// whatever reset time this or any later reading reports. Later readings carry it on.
export type QuotaBackoff = { streak: number; until: string };
export type QuotaReading = Omit<Extract<RunEvent, { type: 'rate-limit' }>, 'type' | 'agent'> & {
  seenAt: string;
  backoff?: QuotaBackoff;
};

// Where a reading came from: a Run, Review or Planner turn, or the account quota refresh.
export type QuotaSource = 'turn' | 'account';

// A near-limit or rejected reading without a reset time holds for one rolling
// usage window, the longest the subscriptions' short window lasts.
export const HOLD_WITHOUT_RESET_MS = 5 * 3_600_000;
// A rejection always holds at least this long, doubling per consecutive rejection up
// to the cap, so a reset time already past never resumes work straight into another one.
export const MIN_REJECTION_BACKOFF_MS = 5 * 60_000;
export const MAX_REJECTION_BACKOFF_MS = 3_600_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout's limit; a longer wait re-arms

const AGENTS: Agent[] = ['claude', 'codex'];

// The wait for the nth consecutive rejection; a streak a successful turn reset counts as the first.
function backoffStep(streak: number): number {
  return Math.min(MIN_REJECTION_BACKOFF_MS * 2 ** (Math.max(streak, 1) - 1), MAX_REJECTION_BACKOFF_MS);
}

export class Quota {
  private timers = new Map<Agent, () => void>();
  private store: Store;
  private clock: Clock;
  private onFreed: () => void;

  constructor(store: Store, clock: Clock, onFreed: () => void) {
    this.store = store;
    this.clock = clock;
    this.onFreed = onFreed;
  }

  // Arms a timer for every stored reading still in force (after a restart).
  start(): void {
    for (const agent of AGENTS) this.arm(agent);
  }

  stop(): void {
    for (const cancel of this.timers.values()) cancel();
    this.timers.clear();
  }

  // `turn`: seen during a Run, Review or Planner turn. `account`: a periodic account
  // quota reading (startup and the minute refresh), which no Agent call stands behind.
  record(event: Extract<RunEvent, { type: 'rate-limit' }>, source: QuotaSource): void {
    const { type: _type, agent, ...reading } = event;
    // An account reading of `rejected` holds only until a reset still ahead; one whose
    // reset is missing or past is stale, so the next turn after the backoff may try.
    if (source === 'account' && reading.status === 'rejected' &&
        !(reading.resetsAt && Date.parse(reading.resetsAt) > this.clock.now().getTime())) return;
    // Only a turn's rejection starts or doubles the backoff; any other reading keeps it
    // and its streak, so it can lengthen a hold but never cut one short.
    const backoff = source === 'turn' && reading.status === 'rejected'
      ? this.nextBackoff(agent)
      : this.store.getQuotaReading(agent)?.backoff;
    const wasLimited = this.nearLimit(agent);
    this.store.setQuotaReading(agent, { ...reading, seenAt: this.clock.now().toISOString(), ...(backoff && { backoff }) });
    this.arm(agent);
    if (wasLimited && !this.nearLimit(agent)) this.onFreed();
  }

  // A turn the Agent finished (a result, not a rejection) ends the rejection streak, so
  // the next rejection backs off the minimum again. A hold already set stays: the turn
  // may have started before the rejection that set it (parallel Runs).
  turnSucceeded(agent: Agent): void {
    const reading = this.store.getQuotaReading(agent);
    if (!reading?.backoff?.streak) return;
    this.store.setQuotaReading(agent, { ...reading, backoff: { ...reading.backoff, streak: 0 } });
  }

  // Near limit until the last rejection's backoff and the reading's reset time (or the
  // fallback hold) both pass; an `allowed` reading ends the latter, never the former.
  nearLimit(agent: Agent): boolean {
    const freesAt = this.freesAt(agent);
    return freesAt !== undefined && this.clock.now().getTime() < freesAt;
  }

  // A turn's rejection inside the current backoff (parallel calls) keeps its step but
  // holds at least that long from now; the first one after it ends starts the next
  // step, twice as long.
  private nextBackoff(agent: Agent): QuotaBackoff {
    const now = this.clock.now().getTime();
    const current = this.store.getQuotaReading(agent)?.backoff;
    if (current && now < Date.parse(current.until)) {
      const until = Math.max(Date.parse(current.until), now + backoffStep(current.streak));
      return { ...current, until: new Date(until).toISOString() };
    }
    const streak = (current?.streak ?? 0) + 1;
    return { streak, until: new Date(now + backoffStep(streak)).toISOString() };
  }

  private freesAt(agent: Agent): number | undefined {
    const reading = this.store.getQuotaReading(agent);
    if (!reading) return undefined;
    const backoff = reading.backoff ? Date.parse(reading.backoff.until) : undefined;
    if (reading.status === 'allowed') return backoff;
    const reset = reading.resetsAt ? Date.parse(reading.resetsAt) : Date.parse(reading.seenAt) + HOLD_WITHOUT_RESET_MS;
    return backoff === undefined ? reset : Math.max(reset, backoff);
  }

  private arm(agent: Agent): void {
    this.timers.get(agent)?.();
    this.timers.delete(agent);
    if (!this.nearLimit(agent)) return;
    const wait = this.freesAt(agent)! - this.clock.now().getTime();
    const cancel = this.clock.setTimer(Math.min(wait, MAX_TIMER_MS), () => {
      this.timers.delete(agent);
      if (this.nearLimit(agent)) this.arm(agent);
      else this.onFreed();
    });
    this.timers.set(agent, cancel);
  }
}
