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
// A chosen probe that hasn't started its Agent call this long after being chosen
// (discarded, cancelled, waiting for a slot) gives way to the next candidate.
export const PROBE_GRACE_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout's limit; a longer wait re-arms

// Who may make an Agent call: a Plan's turn, a Ticket's Run, or a Ticket's Review.
export type QuotaOwner = `plan:${number}` | `run:${number}` | `review:${number}`;
// How an Agent turn ended: with a result, with a quota rejection, or neither (a crash,
// a time limit, a stop).
export type TurnOutcome = 'result' | 'rejected' | 'other';
// The one probe allowed for a backoff window (keyed by the backoff's end).
type Probe = { window: string; owner: QuotaOwner; chosenAt: number; started: boolean };

const AGENTS: Agent[] = ['claude', 'codex'];

// The wait for the nth consecutive rejection; a streak a successful turn reset counts as the first.
function backoffStep(streak: number): number {
  return Math.min(MIN_REJECTION_BACKOFF_MS * 2 ** (Math.max(streak, 1) - 1), MAX_REJECTION_BACKOFF_MS);
}

// After a rejection's backoff ends, the Agent is probing until a turn succeeds: one
// owner at a time may call it, and everyone else stays held until that call's outcome.
// A result frees the Agent; a rejection starts the next backoff step; any other end
// releases the window, so the rest go.
export class Quota {
  // One wake timer per Agent: the end of its hold, or the probe's next re-check.
  private timers = new Map<Agent, { at: number; cancel: () => void }>();
  private probes = new Map<Agent, Probe>();
  // Windows whose probe ended without a quota signal: they hold nobody anymore.
  private released = new Map<Agent, string>();
  private store: Store;
  private clock: Clock;
  private onFreed: () => void;
  private running = false;

  constructor(store: Store, clock: Clock, onFreed: () => void) {
    this.store = store;
    this.clock = clock;
    this.onFreed = onFreed;
  }

  // Arms a timer for every stored reading still in force (after a restart). Sweeps
  // start here too: the engine records its startup reading before it has recovered.
  start(): void {
    this.running = true;
    for (const agent of AGENTS) this.arm(agent);
  }

  stop(): void {
    this.running = false;
    for (const timer of this.timers.values()) timer.cancel();
    this.timers.clear();
  }

  // `turn`: seen during a Run, Review or Planner turn. `account`: a periodic account
  // quota reading (startup and the minute refresh), which no Agent call stands behind.
  // Every reading ends in a sweep: when the Agent is free, all work its hold kept
  // Paused resumes, whichever of this reading and the wake timer comes first.
  record(event: Extract<RunEvent, { type: 'rate-limit' }>, source: QuotaSource): void {
    const { type: _type, agent, ...reading } = event;
    // An account reading of `rejected` holds only until a reset still ahead; one whose
    // reset is missing or past is stale, so the next turn after the backoff may try.
    const stale = source === 'account' && reading.status === 'rejected' &&
      !(reading.resetsAt && Date.parse(reading.resetsAt) > this.clock.now().getTime());
    if (!stale) {
      // Only a turn's rejection starts or doubles the backoff; any other reading keeps it
      // and its streak, so it can lengthen a hold but never cut one short.
      const backoff = source === 'turn' && reading.status === 'rejected'
        ? this.nextBackoff(agent)
        : this.store.getQuotaReading(agent)?.backoff;
      this.store.setQuotaReading(agent, { ...reading, seenAt: this.clock.now().toISOString(), ...(backoff && { backoff }) });
    }
    this.arm(agent);
    this.sweep(agent);
  }

  // Just before an Agent call: marks the probe as under way, so it isn't handed on.
  turnStarted(agent: Agent, owner: QuotaOwner): void {
    const probe = this.currentProbe(agent);
    if (probe?.owner === owner) probe.started = true;
  }

  // A result ends the rejection streak, so the next rejection backs off the minimum
  // again; a hold already set stays (the turn may have started before the rejection
  // that set it). A rejection was recorded as it streamed. Any other end of the probe
  // releases its window. Then everyone the Agent can take now goes.
  turnEnded(agent: Agent, owner: QuotaOwner, outcome: TurnOutcome): void {
    const reading = this.store.getQuotaReading(agent);
    if (outcome === 'result' && reading?.backoff?.streak) {
      this.store.setQuotaReading(agent, { ...reading, backoff: { ...reading.backoff, streak: 0 } });
    }
    const probe = this.currentProbe(agent);
    if (outcome === 'other' && probe?.owner === owner && probe.started) this.released.set(agent, probe.window);
    this.arm(agent);
    this.sweep(agent);
  }

  // Near limit until the last rejection's backoff and the reading's reset time (or the
  // fallback hold) both pass; an `allowed` reading ends the latter, never the former.
  // While the Agent is probing, it is near its limit for everyone but the probe's owner.
  nearLimit(agent: Agent, owner?: QuotaOwner): boolean {
    if (this.held(agent)) return true;
    if (this.probeWindow(agent) === undefined) return false;
    return !(owner && this.currentProbe(agent)?.owner === owner);
  }

  // The Agent is probing and needs an owner: none yet, or the chosen one never started.
  needsProbe(agent: Agent): boolean {
    if (this.held(agent) || this.probeWindow(agent) === undefined) return false;
    const probe = this.currentProbe(agent);
    return !probe || (!probe.started && this.clock.now().getTime() >= probe.chosenAt + PROBE_GRACE_MS);
  }

  // The engine names the oldest waiting candidate; only it may call the Agent next.
  chooseProbe(agent: Agent, owner: QuotaOwner): void {
    const window = this.probeWindow(agent);
    if (window === undefined || !this.needsProbe(agent)) return;
    this.probes.set(agent, { window, owner, chosenAt: this.clock.now().getTime(), started: false });
    this.arm(agent);
  }

  private held(agent: Agent): boolean {
    const freesAt = this.freesAt(agent);
    return freesAt !== undefined && this.clock.now().getTime() < freesAt;
  }

  // The backoff window that has ended with no turn's result since (and wasn't released).
  private probeWindow(agent: Agent): string | undefined {
    const backoff = this.store.getQuotaReading(agent)?.backoff;
    if (!backoff?.streak || this.released.get(agent) === backoff.until) return undefined;
    return this.clock.now().getTime() >= Date.parse(backoff.until) ? backoff.until : undefined;
  }

  private currentProbe(agent: Agent): Probe | undefined {
    const probe = this.probes.get(agent);
    return probe && probe.window === this.probeWindow(agent) ? probe : undefined;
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

  // When the Agent is free or needs a probe, the engine resumes what it can.
  private sweep(agent: Agent): void {
    if (this.running && (!this.nearLimit(agent) || this.needsProbe(agent))) this.onFreed();
  }

  // When the Agent next needs a sweep: its hold's end, or while probing, the moment a
  // chosen probe that hasn't started gives way (a grace period on when none is chosen).
  private wakeAt(agent: Agent): number | undefined {
    const now = this.clock.now().getTime();
    if (this.held(agent)) return this.freesAt(agent)!;
    if (this.probeWindow(agent) === undefined) return undefined;
    const probe = this.currentProbe(agent);
    if (probe?.started) return undefined; // its end sweeps
    // A chosen probe gives way at the end of its grace; with none (or a stale one and no
    // one else waiting), check again a grace period on.
    return probe && !this.needsProbe(agent) ? probe.chosenAt + PROBE_GRACE_MS : now + PROBE_GRACE_MS;
  }

  // Idempotent: keeps the wake timer when its time is unchanged and moves it when it
  // moves. A free Agent needs none; the caller's sweep resumes its work. Nothing is
  // armed before start or after stop (a turn can end while the server shuts down).
  private arm(agent: Agent): void {
    if (!this.running) return;
    const current = this.timers.get(agent);
    const wake = this.wakeAt(agent);
    const now = this.clock.now().getTime();
    const at = wake === undefined ? undefined : Math.min(wake, now + MAX_TIMER_MS);
    if (current && current.at === at) return;
    current?.cancel();
    this.timers.delete(agent);
    if (at === undefined) return;
    const cancel = this.clock.setTimer(at - now, () => {
      if (this.timers.get(agent)?.cancel === cancel) this.timers.delete(agent);
      this.arm(agent); // a hold longer than one timer re-arms
      this.sweep(agent);
    });
    this.timers.set(agent, { at, cancel });
  }
}
