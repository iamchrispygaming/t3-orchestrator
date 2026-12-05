import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent, RunRequest, Usage } from '../src/server/agent-runner.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, TicketState } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, rateLimit, round, streaming } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';

// The default Ladder, least to most capable.
const claudeHaiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const codexSolLow: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
const claudeSonnet: ModelTier = { agent: 'claude', model: 'sonnet', effort: 'medium' };
const codexSolHigh: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' };

const hours = (n: number) => n * 3_600_000;
const minutes = (n: number) => n * 60_000;

describe('usage, Cost and quota', () => {
  let root: string;
  let dataDir: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let server: Server;
  let api: ApiClient;
  let events: EventStream;
  let pump: Promise<void>;
  let seen: { issue: number; state: TicketState; tier: ModelTier }[];
  let waiters: { issue: number; state: TicketState; resolve: () => void }[];
  // What each Run streams before its result, by issue number; taken once per Run.
  let runEvents: Map<number, Parameters<typeof streaming>[0][]>;
  // Runs started, as [issue, tier].
  let started: [number, ModelTier][];
  // The usage each Run and Review reports, by issue number.
  let runUsage: Map<number, Usage>;
  let reviewUsage: Map<number, Usage>;
  // The account quota refresh's reading (every minute), when a test turns it on.
  type AccountReading = Extract<RunEvent, { type: 'rate-limit' }> | undefined;
  let accountQuota: (() => AccountReading | Promise<AccountReading>) | undefined;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 't3o-test-'));
    dataDir = join(root, 'data');
    github = new FakeGitHub();
    const remoteRoot = join(root, 'remote');
    mkdirSync(remoteRoot);
    github.addRepo('acme', 'widgets', createBareRemote(remoteRoot));
    for (let n = 1; n <= 9; n++) github.addIssue('acme', 'widgets', { number: n, title: `Ticket ${n}`, body: `Do ${n}.` });
    agent = new FakeAgentRunner();
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    seen = [];
    waiters = [];
    runEvents = new Map();
    started = [];
    runUsage = new Map();
    reviewUsage = new Map();
    accountQuota = undefined;

    agent.otherwise('run', (req: RunRequest) => {
      const issue = Number(basename(req.cwd));
      started.push([issue, req.tier]);
      const scripted = runEvents.get(issue)?.shift() ?? [];
      if (scripted.some((e) => e.type === 'rate-limit' && e.status === 'rejected')) return streaming(scripted);
      commitFile(req.cwd, `issue-${issue}.txt`, `${started.length}\n`, `Work issue ${issue}`);
      return streaming(scripted, done(runUsage.has(issue) ? { usage: runUsage.get(issue)! } : {}));
    });
    agent.otherwise('review', (req: RunRequest) => {
      const issue = Number(basename(req.cwd));
      return approve(reviewUsage.has(issue) ? { usage: reviewUsage.get(issue)! } : {});
    });

    await start();
  });

  afterEach(async () => {
    await stop();
    rmSync(root, { recursive: true, force: true });
  });

  async function start() {
    server = createServer({
      env: { T3O_DATA_DIR: dataDir },
      github,
      agentRunner: agent,
      clock,
      notifier: new FakeNotifier(),
      log: () => {},
      ...(accountQuota && { readAgentQuota: async () => accountQuota!() }),
    });
    api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    events = await api.events();
    expect((await events.next()).type).toBe('snapshot');
    pump = (async () => {
      for (;;) {
        const event = await events.next().catch(() => undefined);
        if (!event) return;
        if (event.type !== 'ticket') continue;
        const { issueNumber: issue, state, tier } = event.ticket;
        seen.push({ issue, state, tier });
        for (const w of waiters.filter((w) => w.issue === issue && w.state === state)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      }
    })();
  }

  async function stop() {
    await events.close();
    await pump;
    await server.close();
  }

  // Resolves on the Ticket's next arrival at `state` from now on.
  function next(issue: number, state: TicketState): Promise<void> {
    return new Promise((resolve) => waiters.push({ issue, state, resolve }));
  }

  async function addRepo() {
    return api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  }

  async function register(repoId: number, issueNumber: number, tier: ModelTier = claudeHaiku) {
    const merged = next(issueNumber, 'merged');
    const ticket = await api.registerTicket({ repoId, issueNumber, tier, door: 'two-way' });
    return { ticket, merged };
  }

  // Fails once the server is idle without the condition; no wall-clock deadline.
  const until = (condition: () => Promise<boolean>) => untilTrue(condition);

  const inFuture = (ms: number) => new Date(clock.now().getTime() + ms);

  it("starts a Ticket on the other Agent's next more capable Model Tier when its Agent is near its limit", async () => {
    const repo = await addRepo();
    runEvents.set(1, [[rateLimit('claude', 'near-limit', inFuture(hours(3)))]]);
    await (await register(repo.id, 1)).merged;

    const reviewing = next(2, 'reviewing');
    const { ticket, merged } = await register(repo.id, 2, claudeHaiku);
    await reviewing;

    expect(started).toEqual([
      [1, claudeHaiku],
      [2, codexSolLow],
    ]);
    expect((await api.getTicket(ticket.id)).tier).toEqual(codexSolLow);
    expect((await api.getTicket(ticket.id)).reviews).toEqual([]);
    // From further up the Ladder, the move goes to the other Agent's next tier above.
    const reviewingSonnet = next(3, 'reviewing');
    const sonnet = await register(repo.id, 3, claudeSonnet);
    await reviewingSonnet;
    clock.advance(hours(3));
    await merged;
    await sonnet.merged;
    expect((await api.getTicket(ticket.id)).reviews.map((review) => review.tier)).toEqual([claudeSonnet]);
    expect(started.at(-1)).toEqual([3, codexSolHigh]);
  });

  it('pauses Tickets while every Agent is near its limit and resumes them by itself when quota frees', async () => {
    const repo = await addRepo();
    runEvents.set(1, [[rateLimit('claude', 'near-limit', inFuture(hours(3)))]]);
    runEvents.set(2, [[rateLimit('codex', 'near-limit', inFuture(hours(1)))]]);
    await (await register(repo.id, 1)).merged;
    const reviewing = next(2, 'reviewing');
    const second = await register(repo.id, 2); // moved to Codex, which then nears its limit too
    await reviewing;

    const paused = next(3, 'paused');
    const { ticket, merged } = await register(repo.id, 3);
    await paused;
    expect((await api.getTicket(ticket.id)).state).toBe('paused');
    expect(started.map(([issue]) => issue)).toEqual([1, 2]);

    // Codex frees first: the Ticket resumes to Ready and moves to Codex.
    const reviewingThird = next(3, 'reviewing');
    clock.advance(hours(1));
    await reviewingThird;
    expect((await api.getTicket(ticket.id)).reviews).toEqual([]);
    clock.advance(hours(2));
    await second.merged;
    await merged;
    const states = seen.filter((s) => s.issue === 3).map((s) => s.state);
    expect(states.filter((state, i) => state !== states[i - 1])).toEqual(['ready', 'paused', 'ready', 'running', 'reviewing', 'merged']);
    expect(started.at(-1)).toEqual([3, codexSolLow]);
  });

  it('resumes a Paused Ticket by hand at its own Model Tier, even with its Agent near its limit', async () => {
    const repo = await addRepo();
    runEvents.set(1, [[rateLimit('claude', 'near-limit', inFuture(hours(3)))]]);
    runEvents.set(2, [[rateLimit('codex', 'near-limit', inFuture(hours(3)))]]);
    await (await register(repo.id, 1)).merged;
    const reviewing = next(2, 'reviewing');
    const second = await register(repo.id, 2);
    await reviewing;
    const paused = next(3, 'paused');
    const { ticket, merged } = await register(repo.id, 3);
    await paused;

    const reviewingThird = next(3, 'reviewing');
    const resumed = await api.resumeTicket(ticket.id);
    expect(resumed.state).not.toBe('paused');
    await reviewingThird;
    clock.advance(hours(3));
    await second.merged;
    await merged;
    expect(started.at(-1)).toEqual([3, claudeHaiku]);

    // Only a Paused Ticket can be resumed.
    await expect(api.resumeTicket(ticket.id)).rejects.toThrow(/409/);
  });

  it('reruns a Run its quota stopped at the same Model Tier once that quota frees, without counting a failure', async () => {
    const repo = await addRepo();
    runEvents.set(1, [[rateLimit('claude', 'rejected', inFuture(hours(2)))]]);
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1);
    await paused;
    // Codex has quota, but the rerun stays on the tier the quota cut short.
    expect(started).toEqual([[1, claudeHaiku]]);

    clock.advance(hours(2));
    await merged;
    expect(started).toEqual([
      [1, claudeHaiku],
      [1, claudeHaiku],
    ]);
    const detail = await api.getTicket(ticket.id);
    expect(detail.tier).toEqual(claudeHaiku);
    expect(detail.runs.map((r) => [r.tier, r.outcome])).toEqual([
      [claudeHaiku, 'quota-hit'],
      [claudeHaiku, 'done'],
    ]);
  });

  it('backs a Run off at least 5 minutes, doubling, when its quota rejection reports a past reset', async () => {
    const repo = await addRepo();
    const past = () => [rateLimit('claude', 'rejected', new Date(clock.now().getTime() - minutes(1)))];
    runEvents.set(1, [past(), past(), past()]); // the fourth Run succeeds
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1);
    await paused;
    expect(started).toHaveLength(1);

    for (const window of [5, 10]) {
      const runs = started.length;
      clock.advance(minutes(window) - 1);
      await untilIdle();
      expect((await api.getTicket(ticket.id)).state).toBe('paused');
      expect(started).toHaveLength(runs);
      const pausedAgain = next(1, 'paused');
      clock.advance(1);
      await pausedAgain;
      expect(started).toHaveLength(runs + 1);
    }
    clock.advance(minutes(20));
    await merged;
    expect((await api.getTicket(ticket.id)).runs.map((r) => r.outcome)).toEqual(['quota-hit', 'quota-hit', 'quota-hit', 'done']);
  });

  it("keeps a rejection's backoff when the account quota refresh reports quota allowed mid-backoff", async () => {
    // Codex rejects the Run (no reset time) while its account refresh keeps saying `allowed`.
    runEvents.set(1, [[rateLimit('codex', 'rejected')]]);
    await stop();
    accountQuota = () => ({ type: 'rate-limit', agent: 'codex', status: 'allowed', utilization: 0.1 });
    await start();
    const repo = await addRepo();
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1, codexSolLow);
    await paused;

    for (let minute = 1; minute < 5; minute++) {
      clock.advance(minutes(1)); // a refresh lands each minute
      await untilIdle();
      expect((await api.getTicket(ticket.id)).state).toBe('paused');
      expect(started).toHaveLength(1);
    }
    const running = next(1, 'running');
    clock.advance(minutes(1));
    await running;
    await merged;
    expect(started).toEqual([[1, codexSolLow], [1, codexSolLow]]);
  });

  it('gives the Agent one try per backoff window while a stale account refresh keeps reporting rejected', async () => {
    // Every Run is rejected for real with a reset already past, twice, then succeeds; the
    // account refresh reports a full window whose reset is long past, every minute.
    const past = () => [rateLimit('codex', 'rejected', new Date(clock.now().getTime() - minutes(1)))];
    runEvents.set(1, [past(), past()]);
    await stop();
    const stale = new Date(clock.now().getTime() - hours(1)).toISOString();
    accountQuota = () => ({ type: 'rate-limit', agent: 'codex', status: 'rejected', resetsAt: stale, utilization: 1 });
    await start();
    const repo = await addRepo();
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1, codexSolLow);
    await paused;

    for (const window of [5, 10]) {
      const runs = started.length;
      for (let minute = 1; minute < window; minute++) {
        clock.advance(minutes(1)); // a stale refresh lands each minute
        await untilIdle();
      }
      await untilIdle();
      expect((await api.getTicket(ticket.id)).state).toBe('paused');
      expect(started).toHaveLength(runs);
      const rejected = next(1, 'paused');
      clock.advance(minutes(1));
      await until(async () => started.length > runs);
      expect(started).toHaveLength(runs + 1);
      if (window === 5) await rejected;
    }
    await merged;
    expect((await api.getTicket(ticket.id)).runs.map((r) => r.outcome)).toEqual(['quota-hit', 'quota-hit', 'done']);
  });

  // A Codex Ticket whose Run is rejected (reset already past) at minute 0, so its backoff
  // ends at minute 5; the account refresh says `allowed` each minute. The refresh that
  // starts at minute 4 finishes `late` after the deadline, before the due wake timer runs,
  // with `reading`. Returns once that refresh has been recorded.
  async function refreshLandsAfterDeadline(reading: AccountReading, late: number) {
    runEvents.set(1, [[rateLimit('codex', 'rejected', new Date(clock.now().getTime() - minutes(1)))]]);
    let finishRefresh: (() => void) | undefined;
    const allowed: AccountReading = { type: 'rate-limit', agent: 'codex', status: 'allowed', utilization: 0.1 };
    await stop();
    accountQuota = () => {
      if (clock.now().getTime() < Date.parse('2026-01-01T09:04:00.000Z')) return allowed;
      return new Promise<AccountReading>((resolve) => (finishRefresh = () => resolve(reading)));
    };
    await start();
    const repo = await addRepo();
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1, codexSolLow);
    await paused;
    clock.advance(minutes(4)); // refreshes at minutes 1 to 3 finish; the one at minute 4 hangs
    await until(async () => finishRefresh !== undefined);
    clock.lag(minutes(1) + late); // the backoff's wake timer is now due but has not run
    accountQuota = () => allowed;
    finishRefresh!();
    await untilIdle();
    return { ticket, merged };
  }

  it('resumes a Paused Ticket when an account refresh lands at its deadline before the wake timer runs', async () => {
    const { ticket, merged } = await refreshLandsAfterDeadline({ type: 'rate-limit', agent: 'codex', status: 'allowed', utilization: 0.1 }, 0);
    await until(async () => started.length === 2);
    clock.advance(0);
    await merged;
    expect((await api.getTicket(ticket.id)).runs.map((r) => r.outcome)).toEqual(['quota-hit', 'done']);
  });

  it.each([
    ['allowed', 0, 'allowed'],
    ['allowed', 30_000, 'allowed'],
    ['a stale rejected', 0, 'rejected'],
    ['a stale rejected', 30_000, 'rejected'],
  ] as const)('never leaves work Paused more than one refresh past its hold (%s refresh, %i ms late)', async (_name, late, status) => {
    const stale = status === 'rejected' ? { resetsAt: '2026-01-01T08:00:00.000Z', utilization: 1 } : { utilization: 0.1 };
    const { merged } = await refreshLandsAfterDeadline({ type: 'rate-limit', agent: 'codex', status, ...stale }, late);
    // Fire whatever is due, then at most one refresh interval more.
    for (let s = 0; s <= 60 && started.length < 2; s += 5) {
      clock.advance(s === 0 ? 0 : 5_000);
      await untilIdle();
    }
    await until(async () => started.length === 2);
    expect(clock.now().getTime() - Date.parse('2026-01-01T09:05:00.000Z')).toBeLessThanOrEqual(late + 60_000);
    await merged;
  });

  it.each(['succeeds', 'is rejected'] as const)(
    'sends one probe when a backoff ends, and the rest wait for its outcome (the probe %s)',
    async (outcome) => {
      const repo = await addRepo();
      const past = () => [rateLimit('claude', 'rejected', new Date(clock.now().getTime() - minutes(1)))];
      // Once `gated`, every Agent call waits for the test to release it, with `outcome`.
      let gated = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const calls: string[] = [];
      let runs = 0;
      agent.otherwise('run', async (req) => {
        calls.push('run');
        if (runs++ === 0) return streaming(past());
        if (gated) await gate;
        if (outcome === 'is rejected') return streaming(past());
        commitFile(req.cwd, 'issue-1.txt', 'done\n', 'Work issue 1');
        return done();
      });
      agent.otherwise('plan', async (req) => {
        calls.push(req.instructions.includes('Idea A.') ? 'plan A' : 'plan B');
        if (gated) await gate;
        if (outcome === 'is rejected') return streaming(past(), undefined, 'usage limit');
        return round([{ question: 'Which format?', recommended: 'Plain text.' }]);
      });

      // A Ticket's Run is rejected (reset already past): Claude backs off until minute 5,
      // and two Plans started meanwhile wait Paused with it.
      const paused = next(1, 'paused');
      const { ticket } = await register(repo.id, 1);
      await paused;
      const planA = await api.startPlan({ repoId: repo.id, idea: 'Idea A.' });
      const planB = await api.startPlan({ repoId: repo.id, idea: 'Idea B.' });
      await until(async () => (await api.getPlan(planA.id)).status === 'paused' && (await api.getPlan(planB.id)).status === 'paused');
      expect(calls).toEqual(['run']);

      gated = true;
      await clock.advance(minutes(5));
      await until(async () => calls.length === 2);
      await untilIdle();
      expect(calls).toHaveLength(2);

      if (outcome === 'succeeds') {
        gated = false;
        release();
        await until(async () => calls.length === 4);
        expect(calls.slice(1).sort()).toEqual(['plan A', 'plan B', 'run']);
        await until(async () => (await api.getTicket(ticket.id)).state === 'merged');
        await until(async () => (await api.getPlan(planA.id)).status === 'asking' && (await api.getPlan(planB.id)).status === 'asking');
      } else {
        release();
        await until(async () => (await api.getPlan(planA.id)).status === 'paused' && (await api.getPlan(planB.id)).status === 'paused'
          && (await api.getTicket(ticket.id)).state === 'paused');
        await clock.advance(minutes(10) - 1); // the next step, counted from the probe's rejection
        await untilIdle();
        expect(calls).toHaveLength(2);
      }
    },
  );

  it("probes the Agent a Paused Ticket is waiting on, even when that isn't its stored tier's Agent", async () => {
    const repo = await addRepo();
    // A Planner turn reports Claude near its limit for hours and a Codex rejection (reset
    // already past), then answers: Codex backs off until minute 5 with nobody of its own waiting.
    agent.otherwise('plan', () => streaming(
      [rateLimit('claude', 'near-limit', inFuture(hours(3))), rateLimit('codex', 'rejected', new Date(clock.now().getTime() - minutes(1)))],
      round([{ question: 'Which format?', recommended: 'Plain text.' }]),
    ));
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Add a greeting.' });
    await until(async () => (await api.getPlan(plan.id)).status === 'asking');

    // A Claude Ticket moves to Codex's next tier, which is held: Paused, waiting on Codex.
    const paused = next(1, 'paused');
    const { ticket } = await register(repo.id, 1, claudeHaiku);
    await paused;
    expect((await api.getTicket(ticket.id)).tier).toEqual(claudeHaiku);
    expect(started).toEqual([]);

    // Codex's backoff ends; the Ticket is its probe and runs there within one window.
    await clock.advance(minutes(5));
    for (let s = 0; s < 60 && started.length === 0; s += 5) {
      await untilIdle();
      await clock.advance(5_000);
    }
    await until(async () => started.length === 1);
    expect(started).toEqual([[1, codexSolLow]]);
  });

  it('holds a Review its quota rejected for at least 5 minutes, doubling, when the reset is already past', async () => {
    const repo = await addRepo();
    const reviewer = codexSolLow.agent;
    const rejected = () => streaming([rateLimit(reviewer, 'rejected', new Date(clock.now().getTime() - minutes(1)))]);
    agent.script('review', rejected).script('review', rejected); // the third Review approves
    const reviews = () => agent.calls.filter((call) => call.mode === 'review').length;
    const { ticket, merged } = await register(repo.id, 1);
    // Every Review so far has ended (its rejection recorded), and there are `n` of them.
    const ended = async (n: number) => {
      const recorded = (await api.getTicket(ticket.id)).reviews;
      return recorded.length === n && recorded.every((review) => review.endedAt);
    };
        await until(() => ended(1));

    for (const window of [5, 10]) {
      const calls = reviews();
      clock.advance(minutes(window) - 1);
      await untilIdle();
      expect(reviews()).toBe(calls);
      clock.advance(1);
      await until(() => ended(calls + 1));
      expect(reviews()).toBe(calls + 1);
    }
    await merged;
    expect((await api.getTicket(ticket.id)).reviews.map((r) => r.verdict)).toEqual(['unclear', 'unclear', 'approve']);
  });

  it('keeps measured Cost out of Plan responses even when the Planner echoes its prompt', async () => {
    const repo = await addRepo();
    runUsage.set(1, { inputTokens: 50_000, outputTokens: 4_000, costUsd: 0.4 });
    reviewUsage.set(1, { inputTokens: 9_000, outputTokens: 500, costUsd: 0.06 });
    runUsage.set(2, { inputTokens: 200_000, outputTokens: 40_000 }); // $0.80
    await (await register(repo.id, 1)).merged;
    const second = await register(repo.id, 2, codexSolLow);
    await second.merged;

    await stop();
    await start();
    agent.script('plan', (req) =>
      round([{ question: req.instructions, recommended: req.instructions }], {
        message: req.instructions,
        draft: {
          spec: { title: 'Echo', body: req.instructions },
          tickets: [{ key: 'a', title: 'A', body: req.instructions, tier: claudeHaiku, tierReason: req.instructions, door: 'two-way', blockedBy: [] }],
        },
      }),
    );
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Add a greeting.' });
    await until(async () => (await api.getPlan(plan.id)).status === 'asking');

    const payload = JSON.stringify(await api.getPlan(plan.id));
    expect(payload).toContain('You are the Planner.');
    expect(payload).not.toMatch(/Relative Cost|Run [0-9.]+×|Review [0-9.]+×|\$|token|usd/i);
    expect(JSON.stringify(await api.getTicket(second.ticket.id))).not.toMatch(/cost|usage|token/i);
  });

  it('counts a quota rejection as the outcome even when the Agent then exits with an error', async () => {
    const repo = await addRepo();
    agent.script('run', (req) => {
      started.push([1, req.tier]);
      return streaming([rateLimit('claude', 'rejected', inFuture(hours(2)))], undefined, 'claude exited with code 1');
    });
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1);
    await paused;
    expect((await api.getTicket(ticket.id)).runs.map((r) => [r.tier, r.outcome])).toEqual([[claudeHaiku, 'quota-hit']]);

    clock.advance(hours(2));
    await merged;
    expect(started).toEqual([
      [1, claudeHaiku],
      [1, claudeHaiku],
    ]);
    expect((await api.getTicket(ticket.id)).runs.map((r) => r.outcome)).toEqual(['quota-hit', 'done']);
  });

  it('requires a resumed Run to make its own commits before the draft can merge', async () => {
    const repo = await addRepo();
    agent.script('run', (req) => {
      commitFile(req.cwd, 'partial.txt', 'half done\n', 'Partial commit');
      return streaming([rateLimit('codex', 'rejected', inFuture(hours(2)))]);
    });
    agent.script('run', () => done());

    const paused = next(1, 'paused');
    const { ticket } = await register(repo.id, 1, { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' });
    await paused;
    await api.resumeTicket(ticket.id);
    await until(async () => {
      const { state } = await api.getTicket(ticket.id);
      return state === 'handback' || state === 'merged';
    });

    const detail = await api.getTicket(ticket.id);
    expect(detail.runs.map((run) => run.outcome)).toEqual(['quota-hit', 'no-commits']);
    expect(detail.state).toBe('handback');
  });

  it.each(['automatic', 'manual'])('keeps user edits and partial work through %s quota resume', async (resume) => {
    const repo = await addRepo();
    let worktree = '';
    agent.script('run', (req) => {
      worktree = req.cwd;
      started.push([1, req.tier]);
      commitFile(req.cwd, 'committed.txt', 'already committed\n', 'Partial commit');
      writeFileSync(join(req.cwd, 'partial.txt'), 'half done\n');
      return streaming([rateLimit('claude', 'rejected', inFuture(hours(2)))]);
    });
    let preserved: string[] = [];
    agent.script('run', (req) => {
      started.push([1, req.tier]);
      preserved = ['committed.txt', 'partial.txt', 'mine.txt']
        .filter((file) => existsSync(join(req.cwd, file)))
        .map((file) => readFileSync(join(req.cwd, file), 'utf8'));
      commitFile(req.cwd, 'issue-1.txt', 'done\n', 'Finish issue 1');
      return done();
    });
    const paused = next(1, 'paused');
    const { ticket, merged } = await register(repo.id, 1);
    await paused;
    writeFileSync(join(worktree, 'mine.txt'), 'my edit\n');

    if (resume === 'automatic') clock.advance(hours(2));
    else await api.resumeTicket(ticket.id);
    await merged;

    expect(preserved).toEqual(['already committed\n', 'half done\n', 'my edit\n']);
    expect(started).toEqual([[1, claudeHaiku], [1, claudeHaiku]]);
  });

  it('keeps the quota-hit outcome and same-tier hold when opening the draft PR fails', async () => {
    const repo = await addRepo();
    agent.script('run', (req) => {
      started.push([1, req.tier]);
      commitFile(req.cwd, 'partial.txt', 'half\n', 'Partial commit');
      return streaming([rateLimit('claude', 'rejected', inFuture(hours(2)))]);
    });
    github.failNext('createPullRequest');
    const { ticket, merged } = await register(repo.id, 1);
    await until(async () => (await api.getTicket(ticket.id)).state !== 'running');
    const reviewing = next(2, 'reviewing');
    const second = await register(repo.id, 2);
    await reviewing;

    const detail = await api.getTicket(ticket.id);
    expect(detail.state).toBe('paused');
    expect(detail.runs.map((r) => r.outcome)).toEqual(['quota-hit']);

    clock.advance(hours(2));
    await merged;
    await second.merged;
    expect(started).toEqual([[1, claudeHaiku], [2, codexSolLow], [1, claudeHaiku]]);
  });

  it("leaves a Paused Ticket's worktree and the user's edits in it alone", async () => {
    const repo = await addRepo();
    let worktree = '';
    agent.script('run', (req) => {
      worktree = req.cwd;
      started.push([1, req.tier]);
      writeFileSync(join(req.cwd, 'partial.txt'), 'half done\n');
      return streaming([rateLimit('claude', 'rejected', inFuture(hours(2)))]);
    });
    const paused = next(1, 'paused');
    await register(repo.id, 1);
    await paused;
    writeFileSync(join(worktree, 'mine.txt'), 'my edit\n');

    // Other work moves around it while it waits: a Claude Ticket moves to Codex.
    const reviewing = next(2, 'reviewing');
    await register(repo.id, 2);
    await reviewing;
    clock.advance(hours(1));

    expect(readFileSync(join(worktree, 'partial.txt'), 'utf8')).toBe('half done\n');
    expect(readFileSync(join(worktree, 'mine.txt'), 'utf8')).toBe('my edit\n');
    expect(started).toEqual([
      [1, claudeHaiku],
      [2, codexSolLow],
    ]);
    expect(existsSync(worktree)).toBe(true);
  });

  it('decides Routing again when quota changes while the worktree is being prepared', async () => {
    const repo = await addRepo();
    // Ticket 1 starts first and reports both Agents near their limit as soon as it
    // runs: Ticket 2 already holds a Claude slot and is still preparing its worktree.
    runEvents.set(1, [[rateLimit('claude', 'near-limit', inFuture(hours(3))), rateLimit('codex', 'near-limit', inFuture(hours(3)))]]);
    const paused = next(2, 'paused');
    const merged = next(1, 'merged');
    const reviewing = next(1, 'reviewing');
    await api.registerApprovedPlan({
      repoId: repo.id,
      tickets: [
        { issueNumber: 1, tier: claudeHaiku, door: 'two-way' },
        { issueNumber: 2, tier: claudeHaiku, door: 'two-way' },
      ],
    });
    await reviewing;
    await paused;

    expect(started).toEqual([[1, claudeHaiku]]);
    const states = seen.filter((s) => s.issue === 2).map((s) => s.state);
    // Under load the scheduler can try it once more before the quota news lands:
    // any number of ready/running rounds, never a Run, then Paused.
    const changes = states.filter((state, i) => state !== states[i - 1]);
    expect(changes.slice(0, 3)).toEqual(['ready', 'running', 'ready']);
    expect(changes.at(-1)).toBe('paused');
    expect(changes.slice(0, -1).every((state) => state === 'ready' || state === 'running')).toBe(true);
    clock.advance(hours(3));
    await merged;
  });
});
