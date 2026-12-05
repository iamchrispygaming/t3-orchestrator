// What needs the user, and the OS notifications that tell them. Needs-you items are
// derived from Ticket and Plan states (Handback, Awaiting merge, a Planner question,
// a ready draft, all work Paused) plus the Orchestrator's own trouble (gh logged out,
// GitHub unreachable for long). An item appearing is an event: it counts until its
// state is left (handled) and notifies once, batched with the other events of its
// ~30 s window. Kept in memory: after a restart the items are derived again from the
// stored states without notifying again.
import type { NeedsYou, NeedsYouItem, NotificationSettings, Plan, Ticket } from '../shared/api.ts';
import type { Clock } from './clock.ts';
import type { Notification, Notifier } from './notifier.ts';

export const NOTIFICATION_BATCH_MS = 30_000;
export const GITHUB_TROUBLE_AFTER_MS = 10 * 60_000;
export const GH_LOGIN_CHECK_MS = 5 * 60_000;

type Item = NeedsYouItem & { key: string };
type Trouble = 'gh-logged-out' | 'github-unreachable';

export type NeedsYouDeps = {
  clock: Clock;
  notifier: Notifier;
  settings: () => NotificationSettings;
  dashboardUrl: string; // ends in '/'
  tickets: Ticket[];
  plans: Plan[];
  // Whether `gh` is still logged in; checked every few minutes when given.
  ghLoggedIn?: () => Promise<boolean>;
  log: (message: string, error?: unknown) => void;
};

export class NeedsYouTracker {
  private tickets = new Map<number, Ticket>();
  private plans = new Map<number, Plan>();
  private checkpointTitles = new Map<number, string>();
  private trouble = new Set<Trouble>();
  private githubFailingSince: number | null = null;
  private open = new Map<string, Item>();
  private pending = new Set<string>();
  private cancelBatch: (() => void) | null = null;
  private cancelLoginCheck: (() => void) | null = null;
  private loginCheck: Promise<void> | null = null;
  private stopped = false;
  private listeners = new Set<(state: NeedsYou) => void>();

  private deps: NeedsYouDeps;

  constructor(deps: NeedsYouDeps) {
    this.deps = deps;
    for (const ticket of deps.tickets) this.tickets.set(ticket.id, ticket);
    for (const plan of deps.plans) this.plans.set(plan.id, plan);
    this.open = this.derive();
    this.scheduleLoginCheck();
  }

  state(): NeedsYou {
    const items = [...this.open.values()].map(({ key: _key, ...item }) => item);
    return { count: items.length, items };
  }

  subscribe(listener: (state: NeedsYou) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ticketChanged(ticket: Ticket): void {
    this.tickets.set(ticket.id, ticket);
    if (ticket.state !== 'awaiting-merge') this.checkpointTitles.delete(ticket.id);
    this.update();
  }

  planChanged(plan: Plan): void {
    this.plans.set(plan.id, plan);
    this.update();
  }

  planDiscarded(id: number): void {
    this.plans.delete(id);
    this.update();
  }

  // Replaces every Ticket and Plan, for changes that come without an event.
  resync(tickets: Ticket[], plans: Plan[]): void {
    this.tickets = new Map(tickets.map((ticket) => [ticket.id, ticket]));
    this.plans = new Map(plans.map((plan) => [plan.id, plan]));
    this.update();
  }

  // A PR stopped at the merge Checkpoint, and why ("Review couldn't run").
  mergeCheckpoint(ticketId: number, title: string): void {
    this.checkpointTitles.set(ticketId, title);
    this.update();
  }

  // After each GitHub poll: trouble once polls have failed for GITHUB_TROUBLE_AFTER_MS.
  githubPolled(ok: boolean): void {
    const now = this.deps.clock.now().getTime();
    if (ok) this.githubFailingSince = null;
    else this.githubFailingSince ??= now;
    const since = this.githubFailingSince;
    this.setTrouble('github-unreachable', since !== null && now - since >= GITHUB_TROUBLE_AFTER_MS);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelBatch?.();
    this.cancelLoginCheck?.();
    await this.loginCheck;
  }

  private setTrouble(kind: Trouble, on: boolean): void {
    if (this.trouble.has(kind) === on) return;
    if (on) this.trouble.add(kind);
    else this.trouble.delete(kind);
    this.update();
  }

  private scheduleLoginCheck(): void {
    const ghLoggedIn = this.deps.ghLoggedIn;
    if (!ghLoggedIn || this.stopped) return;
    this.cancelLoginCheck = this.deps.clock.setTimer(GH_LOGIN_CHECK_MS, () => {
      this.loginCheck = ghLoggedIn()
        .then((loggedIn) => {
          if (!this.stopped) this.setTrouble('gh-logged-out', !loggedIn);
        })
        .catch((error) => this.deps.log('Could not check the gh login', error))
        .finally(() => {
          this.loginCheck = null;
          this.scheduleLoginCheck();
        });
      return this.loginCheck;
    });
  }

  // Opens new items (queuing their notification), drops handled ones, and pushes changes.
  private update(): void {
    if (this.stopped) return;
    const next = this.derive();
    for (const [key, item] of next) {
      if (!this.open.has(key) && this.deps.settings()[item.type]) this.pending.add(key);
    }
    for (const key of this.pending) if (!next.has(key)) this.pending.delete(key);
    const changed = JSON.stringify([...this.open.values()]) !== JSON.stringify([...next.values()]);
    this.open = next;
    if (this.pending.size && !this.cancelBatch) {
      this.cancelBatch = this.deps.clock.setTimer(NOTIFICATION_BATCH_MS, () => this.flush());
    }
    if (changed) {
      const state = this.state();
      for (const listener of this.listeners) listener(state);
    }
  }

  private flush(): void {
    this.cancelBatch = null;
    const settings = this.deps.settings();
    const items = [...this.open.values()].filter((item) => this.pending.has(item.key) && settings[item.type]);
    this.pending.clear();
    if (items.length) this.deps.notifier.notify(this.compose(items));
  }

  private compose(items: Item[]): Notification {
    const [first] = items;
    if (items.length === 1 && first) return { title: first.title, body: first.detail, url: first.url };
    // One click target for the batch: the item that has waited longest, at its Ticket
    // or Plan. The body names the others; the Needs-you count keeps them all.
    return {
      title: `${items.length} things need you`,
      body: items.map((item) => `${item.title}: ${item.detail}`).join('\n'),
      url: first!.url,
    };
  }

  // Every item that needs the user now; an open item keeps its place and `since`.
  private derive(): Map<string, Item> {
    const base = this.deps.dashboardUrl;
    const now = this.deps.clock.now().toISOString();
    const items = new Map<string, Item>();
    const add = (key: string, item: Omit<NeedsYouItem, 'since'>) =>
      items.set(key, { key, ...item, since: this.open.get(key)?.since ?? now });

    for (const ticket of this.tickets.values()) {
      const detail = `${ticket.repo} #${ticket.issueNumber}: ${ticket.title}`;
      const url = `${base}#/tickets/${ticket.id}`;
      if (ticket.state === 'handback') {
        add(`ticket:${ticket.id}:handback`, { type: 'handback', title: 'Handed back', detail, url });
      } else if (ticket.state === 'awaiting-merge') {
        const title = this.checkpointTitles.get(ticket.id) ?? 'Awaiting merge';
        add(`ticket:${ticket.id}:merge`, { type: 'mergeCheckpoint', title, detail, url });
      }
    }
    for (const plan of this.plans.values()) {
      const url = `${base}#/planner/${plan.id}`;
      if (plan.status === 'asking') {
        const asked = plan.messages.findLast((message) => message.from === 'planner' && message.round);
        const question = asked?.from === 'planner' ? asked.round?.questions[0]?.question : undefined;
        add(`plan:${plan.id}:asking`, { type: 'plannerQuestion', title: 'The Planner has a question', detail: question ?? '', url });
      } else if (plan.status === 'drafted') {
        add(`plan:${plan.id}:drafted`, { type: 'planDraft', title: 'Plan draft ready', detail: plan.draft?.spec.title ?? '', url });
      }
    }
    if (this.allPaused()) {
      add('all-paused', {
        type: 'allPaused',
        title: 'All work is Paused',
        detail: 'Every Agent is near its quota limit. Work resumes by itself when quota frees up.',
        url: `${base}#/tickets`,
      });
    }
    if (this.trouble.has('gh-logged-out')) {
      add('trouble:gh', {
        type: 'systemTrouble',
        title: 'gh is logged out',
        detail: 'Run `gh auth login`: Agents and GitHub polling need the gh login.',
        url: `${base}#/settings`,
      });
    }
    if (this.trouble.has('github-unreachable')) {
      add('trouble:github', {
        type: 'systemTrouble',
        title: 'GitHub is unreachable',
        detail: 'Polling GitHub has failed for ten minutes.',
        url: `${base}#/settings`,
      });
    }

    // Items already open keep their place; new ones follow in the order above.
    const sorted = new Map<string, Item>();
    for (const key of this.open.keys()) {
      const item = items.get(key);
      if (item) sorted.set(key, item);
    }
    for (const [key, item] of items) if (!sorted.has(key)) sorted.set(key, item);
    return sorted;
  }

  // Work is held for quota and nothing is moving: some Ticket or Plan is Paused,
  // and no Ticket is running or in Review and no Planner turn is thinking.
  private allPaused(): boolean {
    const tickets = [...this.tickets.values()];
    const plans = [...this.plans.values()];
    const paused = tickets.some((t) => t.state === 'paused') || plans.some((p) => p.status === 'paused');
    const moving = tickets.some((t) => t.state === 'running' || t.state === 'reviewing') ||
      plans.some((p) => p.status === 'thinking');
    return paused && !moving;
  }
}
