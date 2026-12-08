import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { Door, ModelTier, Ticket } from '../src/shared/api.ts';
import { createApiClient, type ApiClient } from '../src/web/api.ts';
import type { RunRequest } from '../src/server/agent-runner.ts';
import { approve, done, drafted, FakeAgentRunner } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';

const haiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const sonnet: ModelTier = { agent: 'claude', model: 'sonnet', effort: 'medium' };
const solLow: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };

// Lets the in-process server finish whatever a fired timer started: fakes answer at
// once, and real git work is awaited however long it takes under load.
const settle = untilIdle;

type Deferred = { promise: Promise<void>; release: () => void; oneWay?: boolean };
const deferred = (): Deferred => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};

describe('following GitHub by polling', () => {
  let root: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let server: Server;
  let api: ApiClient;
  let seen: Ticket[];
  let waiters: { test: (t: Ticket) => boolean; resolve: () => void }[];
  let stopEvents: () => Promise<void>;
  // A Run (key `repo#n`) or Review (key `review:repo#n`) in this map waits for its release before it ends.
  let holds: Map<string, Deferred>;
  // Per issue (key `repo#n`): how each of its next Runs goes, in order; then a Run just succeeds.
  let releaseGitHub: (() => void)[];
  let runScript: Map<string, { fail?: boolean; needsPermission?: boolean; hold?: Deferred }[]>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 't3o-test-'));
    github = new FakeGitHub();
    for (const name of ['widgets', 'gadgets']) {
      const remoteRoot = join(root, `${name}-remote`);
      mkdirSync(remoteRoot);
      github.addRepo('acme', name, createBareRemote(remoteRoot));
    }
    agent = new FakeAgentRunner();
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    holds = new Map();
    runScript = new Map();
    releaseGitHub = [];
    for (let i = 0; i < 20; i++) {
      agent.script('run', async (req) => {
        const key = `${basename(join(req.cwd, '..', '..'))}#${basename(req.cwd)}`;
        const step = runScript.get(key)?.shift();
        // Hands back before committing anything, so no PR is published.
        if (step?.needsPermission) return done({ status: 'needs-permission', reason: 'Need a permission' });
        commitFile(req.cwd, `hello-${i}.txt`, 'hello\n', 'Add a hello file');
        if (step) {
          await step.hold?.promise;
          if (step.fail) return done({ status: 'failed', reason: 'scripted failure' });
        }
        const held = holds.get(key);
        if (held) {
          req.signal.addEventListener('abort', held.release, { once: true });
          if (req.signal.aborted) held.release(); // aborted while it was committing
          await held.promise;
        }
        return done(holds.get(key)?.oneWay ? { door: 'one-way' } : {});
      });
      agent.script('review', async (req) => {
        const held = holds.get(`review:${basename(join(req.cwd, '..', '..'))}#${basename(req.cwd)}`);
        await held?.promise;
        return approve(held?.oneWay ? { door: 'one-way' } : {});
      });
    }

    seen = [];
    waiters = [];
    await startServer();
  });

  async function startServer() {
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier: new FakeNotifier() });
    api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    const events = await api.events();
    let open = true;
    const pump = (async () => {
      while (open) {
        const event = await events.next().catch(() => null);
        if (!event) return;
        if (event.type !== 'ticket') continue;
        seen.push(event.ticket);
        for (const w of waiters.filter((w) => w.test(event.ticket))) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve();
        }
      }
    })();
    stopEvents = async () => {
      open = false;
      await events.close();
      await pump;
    };
  }

  // Stops the server, as a quit would, and starts a new one on the same data folder.
  async function restart() {
    await stopEvents();
    await server.close();
    await startServer();
  }

  afterEach(async () => {
    // Free any Run or Review still held, so a failed assertion can't hang server.close().
    for (const hold of holds.values()) hold.release();
    for (const steps of runScript.values()) for (const step of steps) step.hold?.release();
    for (const release of releaseGitHub) release();
    await stopEvents();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  function releaseInTeardown<T extends { release: () => void }>(held: T): T {
    releaseGitHub.push(held.release);
    return held;
  }

  function reached(id: number, test: (t: Ticket) => boolean): Promise<void> {
    if (seen.some((t) => t.id === id && test(t))) return Promise.resolve();
    return new Promise((resolve) => waiters.push({ test: (t) => t.id === id && test(t), resolve }));
  }

  // Advances the fake clock by one poll interval and lets that poll finish.
  async function poll() {
    await settle();
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    await settle();
  }

  async function addRepo(name: 'widgets' | 'gadgets') {
    return api.addTargetRepo({ owner: 'acme', name });
  }

  async function register(
    repo: { id: number; name: string },
    issueNumber: number,
    { tier = haiku, door = 'two-way' as Door, labels = [] as string[], hold = false, holdReview = false } = {},
  ) {
    github.addIssue('acme', repo.name, { number: issueNumber, title: `Issue ${issueNumber}`, body: 'Do it.', labels });
    if (hold) holds.set(`${repo.name}#${issueNumber}`, deferred());
    if (holdReview) holds.set(`review:${repo.name}#${issueNumber}`, deferred());
    return api.registerTicket({ repoId: repo.id, issueNumber, tier, door });
  }

  const release = (repo: string, issueNumber: number) => holds.get(`${repo}#${issueNumber}`)!.release();
  const releaseReview = (repo: string, issueNumber: number) => holds.get(`review:${repo}#${issueNumber}`)!.release();
  const reviewStarted = (repo: string, issueNumber: number) =>
    agent.calls.some((c) => c.mode === 'review' && c.cwd.endsWith(join(repo, 'review', String(issueNumber))));
  const runTiers = (repo: string, issueNumber: number) =>
    agent.calls
      .filter((c: RunRequest) => c.mode === 'run' && c.cwd.endsWith(join(repo, 'work', String(issueNumber))))
      .map((c) => c.tier);

  it('cancels a Ticket closed on GitHub, aborts its Run and clears its folders', async () => {
    const repo = await addRepo('widgets');
    const ticket = await register(repo, 7, { hold: true });
    await untilTrue(() => runTiers('widgets', 7).length > 0, 'the first Run');
    expect(runTiers('widgets', 7)).toEqual([haiku]);
    const run = agent.calls.find((call) => call.mode === 'run')!;
    expect(existsSync(run.cwd)).toBe(true);

    github.closeIssue('acme', 'widgets', 7);
    await poll();

    expect(run.signal.aborted).toBe(true);
    await reached(ticket.id, (t) => t.state === 'cancelled');
    expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
    await untilTrue(() => !existsSync(run.cwd), 'the worktree is deleted');
    await untilTrue(() => !existsSync(join(root, 'data', 'repos', 'acme', 'widgets', 'scratch', '7')), 'the scratch folder is deleted');
    await restart();
    await poll();
    expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
    expect(runTiers('widgets', 7)).toEqual([haiku]);
  });

  async function approveGreetingsPlan() {
    const repo = await addRepo('widgets');
    agent.script('plan', () => drafted({
      spec: { title: 'Greetings', body: 'Say hello.' },
      tickets: ['first', 'second', 'third'].map((key) => ({
        key, title: key, body: 'Say hello.', tier: haiku, tierReason: 'Small edit.',
        door: 'one-way', blockedBy: [],
      })),
    }));
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greetings' });
    await untilTrue(async () => (await api.getPlan(plan.id)).status === 'drafted', 'the Plan is drafted');
    return { draftId: plan.id, ...(await api.approvePlan(plan.id)) };
  }

  it('cancels unmerged Tickets and closes their PRs with a comment when the Spec closes', async () => {
    const { spec, tickets: [first, second, third] } = await approveGreetingsPlan();
    await reached(first!.id, (t) => t.state === 'awaiting-merge');
    await reached(second!.id, (t) => t.state === 'awaiting-merge');
    await reached(third!.id, (t) => t.state === 'awaiting-merge');
    const firstPR = (await api.getTicket(first!.id)).prNumber!;
    github.mergeOnGitHub('acme', 'widgets', firstPR);
    github.closeIssue('acme', 'widgets', spec!.number);
    await poll();

    expect((await api.getTicket(first!.id)).state).toBe('merged');
    for (const ticket of [second!, third!]) {
      const current = await api.getTicket(ticket.id);
      expect(current.state).toBe('cancelled');
      expect(seen.some((event) => event.id === ticket.id && event.state === 'cancelled')).toBe(true);
      await untilTrue(() => github.pulls('acme', 'widgets').find((pr) => pr.number === current.prNumber)?.state === 'closed', 'its PR is closed');
      expect(github.pulls('acme', 'widgets').find((pr) => pr.number === current.prNumber))
        .toMatchObject({ state: 'closed', merged: false, comments: expect.arrayContaining([expect.stringMatching(/plan.*cancelled/i)]) });
    }
  });

  it('cancels a Plan from the API, stops its Review and closes the Spec', async () => {
    const held = deferred();
    holds.set('review:widgets#1001', held);
    const { draftId, spec, tickets } = await approveGreetingsPlan();
    await untilTrue(() => reviewStarted('widgets', 1001), 'the Review starts');
    const review = agent.calls.find((call) => call.mode === 'review' && basename(call.cwd) === '1001')!;

    const response = api.cancelPlan(draftId);
    try {
      await untilTrue(() => review.signal.aborted, 'the Review is aborted');
    } finally {
      held.release();
    }
    expect((await response).status).toBe('cancelled');

    expect((await api.getPlan(draftId)).status).toBe('cancelled');
    expect((await github.getIssue('acme', 'widgets', spec!.number)).state).toBe('closed');
    for (const ticket of tickets) {
      expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
      expect(seen.some((event) => event.id === ticket.id && event.state === 'cancelled')).toBe(true);
    }
    expect(github.pulls('acme', 'widgets')).toContainEqual(expect.objectContaining({
      number: (await api.getTicket(tickets[0]!.id)).prNumber,
      state: 'closed',
      comments: expect.arrayContaining([expect.stringMatching(/plan.*cancelled/i)]),
    }));
  });

  // Merged, not Cancelled: no cancellation comment, and the folders go as for any merge.
  it('keeps a Ticket whose PR merged after the Cancel Plan snapshot Merged', async () => {
    const { draftId, tickets: [first, second] } = await approveGreetingsPlan();
    for (const ticket of [first!, second!]) await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const { prNumber, issueNumber } = await api.getTicket(first!.id);
    const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', String(issueNumber));
    expect(existsSync(worktree)).toBe(true);

    const snapshot = releaseInTeardown(github.holdReadRepo('acme', 'widgets'));
    const response = api.cancelPlan(draftId);
    await snapshot.arrived; // the snapshot still shows the PR open
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    snapshot.release();
    await response;

    await reached(first!.id, (t) => t.state === 'merged');
    expect((await api.getTicket(first!.id)).state).toBe('merged');
    expect((await api.getTicket(second!.id)).state).toBe('cancelled');
    await poll();
    expect((await api.getTicket(first!.id)).state).toBe('merged');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)!.comments)
      .not.toContainEqual(expect.stringMatching(/plan.*cancelled/i));
  });

  // A failed approved merge decision is retried later (#64); a Cancel Plan that can't
  // close the PR leaves its cancellation recorded for the next poll. The retry must
  // honour that record, though the Ticket's issue is still open.
  it('never merges a Ticket from a merge retry once its Plan cancellation has started', async () => {
    const repo = await addRepo('widgets');
    agent.script('plan', () => drafted({
      spec: { title: 'Greetings', body: 'Say hello.' },
      tickets: [{ key: 'first', title: 'first', body: 'Say hello.', tier: haiku, tierReason: 'Small edit.', door: 'two-way', blockedBy: [] }],
    }));
    const held = deferred();
    holds.set('review:widgets#1001', held);
    const draft = await api.startPlan({ repoId: repo.id, idea: 'Greetings' });
    await untilTrue(async () => (await api.getPlan(draft.id)).status === 'drafted', 'the Plan is drafted');
    const { tickets: [ticket] } = await api.approvePlan(draft.id);
    const { issueNumber } = await api.getTicket(ticket!.id);
    expect(issueNumber).toBe(1001);
    await untilTrue(() => reviewStarted('widgets', 1001), 'the Review starts');

    // The approved merge decision fails on a GitHub read, so a retry is armed.
    let failing = true;
    const read = github.getIssue.bind(github);
    vi.spyOn(github, 'getIssue').mockImplementation(async (owner, name, number) => {
      if (number === issueNumber && failing) throw new Error('GitHub getIssue failed: 502 Bad Gateway');
      return read(owner, name, number);
    });
    held.release();
    await untilTrue(async () => (await api.getTicket(ticket!.id)).reviews[0]?.verdict === 'approve', 'the Review approves');
    await settle();
    failing = false;

    // Cancel Plan starts, but GitHub refuses to close the PR.
    github.failNext('closePullRequest', 2);
    await expect(api.cancelPlan(draft.id)).rejects.toThrow();
    // Polls can't read the repo meanwhile, so only the merge retry runs.
    github.failNext('readRepo', 1000);
    github.failNext('detectChanges', 1000);

    for (let minute = 0; minute < 15; minute++) await poll();
    await poll();

    const { prNumber } = await api.getTicket(ticket!.id);
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)).toMatchObject({ merged: false });
    expect((await api.getTicket(ticket!.id)).state).not.toBe('merged');
  });

  it("closes a Taken-over Ticket's own PR, found by branch, when its Plan is cancelled", async () => {
    runScript.set('widgets#1001', [{ needsPermission: true }]);
    const { draftId, tickets: [first] } = await approveGreetingsPlan();
    await reached(first!.id, (t) => t.state === 'handback');
    expect((await api.getTicket(first!.id)).prNumber).toBeNull();
    const { branch } = await api.takeOverTicket(first!.id);
    await reached(first!.id, (t) => t.state === 'taken-over');
    // Opened by hand, with no closing keyword, and not yet seen by a poll.
    const number = github.openPullRequestOnGitHub('acme', 'widgets', { head: branch, base: 'main', title: 'By hand', body: 'Finished it.' });

    await api.cancelPlan(draftId);

    expect((await api.getTicket(first!.id)).state).toBe('cancelled');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === number)).toMatchObject({
      state: 'closed', merged: false, comments: [expect.stringMatching(/plan.*cancelled/i)],
    });
  });

  // Hands a Plan's first Ticket back with no PR, then takes it over.
  async function takenOverPlanTicket() {
    runScript.set('widgets#1001', [{ needsPermission: true }]);
    const approved = await approveGreetingsPlan();
    const first = approved.tickets[0]!;
    await reached(first.id, (t) => t.state === 'handback');
    const location = await api.takeOverTicket(first.id);
    await reached(first.id, (t) => t.state === 'taken-over');
    return { ...approved, first, location };
  }

  it('keeps a Ticket Merged when its PR merges while cancellation reads it', async () => {
    const { draftId, tickets: [first, second] } = await approveGreetingsPlan();
    for (const ticket of [first!, second!]) await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const { prNumber } = await api.getTicket(first!.id);

    const read = releaseInTeardown(github.holdGetPullRequest('acme', 'widgets', prNumber!));
    const response = api.cancelPlan(draftId).then(() => 'done', () => 'failed');
    await read.arrived; // cancellation's fresh read sees the PR open
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    read.release();
    await response;
    await poll();
    await restart();
    await poll();

    expect((await api.getTicket(first!.id)).state).toBe('merged');
    expect((await api.getTicket(second!.id)).state).toBe('cancelled');
  });

  it("resumes closing a Taken-over Ticket's hand-opened PR after a failed close and a restart", async () => {
    const { draftId, first, location } = await takenOverPlanTicket();
    const number = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'By hand', body: 'Finished it.',
    });

    github.failNext('closePullRequest', 2); // the close and its one retry
    await expect(api.cancelPlan(draftId)).rejects.toThrow();
    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: number });
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === number)).toMatchObject({ state: 'open' });

    await restart();
    await reached(first.id, (t) => t.state === 'cancelled');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === number)).toMatchObject({
      state: 'closed', merged: false, comments: [expect.stringMatching(/plan.*cancelled/i)],
    });
    // Cancel Plan again: still one comment.
    await api.cancelPlan(draftId);
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === number)!.comments).toHaveLength(1);
  });

  it("finds a Taken-over Ticket by the title of the PR the user opened, right after the poll that links it (#107)", async () => {
    const { first, location } = await takenOverPlanTicket();
    const number = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'Hand-made salutation', body: 'Finished it.',
    });
    await poll();
    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: number });
    expect((await api.listTickets({ q: 'salutation' })).map((t) => t.id)).toEqual([first.id]);
  });

  it("keeps following a Taken-over Ticket's recorded open PR when another PR from its branch merges", async () => {
    const { first, location } = await takenOverPlanTicket();
    const recorded = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'By hand', body: 'Working on it.',
    });
    await poll();
    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: recorded });
    writeFileSync(join(location.worktree, 'my-notes.txt'), 'uncommitted\n');
    const other = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'Another', body: 'Something else.',
    });
    github.mergeOnGitHub('acme', 'widgets', other);

    await poll();

    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: recorded });
    expect(existsSync(join(location.worktree, 'my-notes.txt'))).toBe(true);
  });

  it("keeps a Taken-over Ticket's recorded PR once it ages out of the snapshot, past a merged PR from its branch", async () => {
    const { first, location } = await takenOverPlanTicket();
    const recorded = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'By hand', body: 'Working on it.',
    });
    await poll();
    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: recorded });
    writeFileSync(join(location.worktree, 'my-notes.txt'), 'uncommitted\n');
    const other = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'Another', body: 'Something else.',
    });
    github.mergeOnGitHub('acme', 'widgets', other);
    github.ageOutOfSnapshot('acme', 'widgets', recorded);

    await poll();

    expect(await api.getTicket(first.id)).toMatchObject({ state: 'taken-over', prNumber: recorded });
    expect(existsSync(join(location.worktree, 'my-notes.txt'))).toBe(true);
  });

  it('cancels a Ticket whose issue is deleted on GitHub, and the next unchanged poll is one probe', async () => {
    const repo = await addRepo('widgets');
    const ticket = await register(repo, 7, { hold: true });
    await untilTrue(() => runTiers('widgets', 7).length > 0, 'the first Run');

    github.deleteIssue('acme', 'widgets', 7);
    await poll();
    await reached(ticket.id, (t) => t.state === 'cancelled');

    github.calls.length = 0;
    await poll(); // unchanged
    expect(github.calls.map((c) => c.method)).toEqual(['detectChanges']);
  });

  it('cancels a Plan whose Spec is deleted on GitHub, and the next unchanged poll is one probe', async () => {
    const { spec, tickets } = await approveGreetingsPlan();
    for (const ticket of tickets) await reached(ticket.id, (t) => t.state === 'awaiting-merge');

    github.deleteIssue('acme', 'widgets', spec!.number);
    await poll();
    for (const ticket of tickets) await reached(ticket.id, (t) => t.state === 'cancelled');
    await poll();

    github.calls.length = 0;
    await poll(); // unchanged
    expect(github.calls.map((c) => c.method)).toEqual(['detectChanges']);
  });

  it("leaves a removed repo's Plan and PRs alone when its Spec read finishes after the removal", async () => {
    const { spec, tickets } = await approveGreetingsPlan();
    for (const ticket of tickets) await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const prs = await Promise.all(tickets.map(async (t) => (await api.getTicket(t.id)).prNumber!));
    const specRead = releaseInTeardown(github.holdGetIssue('acme', 'widgets', spec!.number));
    github.closeIssue('acme', 'widgets', spec!.number);
    await settle();
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    await specRead.arrived; // reconcile waits for the closed Spec's read

    await api.removeTargetRepo(tickets[0]!.repoId);
    specRead.release();
    await settle();

    for (const number of prs) {
      const pr = github.pulls('acme', 'widgets').find((p) => p.number === number)!;
      expect(pr.state).toBe('open');
      expect(pr.comments).not.toContainEqual(expect.stringMatching(/plan.*cancelled/i));
    }
  });

  it("never takes a fork's PR with the same branch name for a Taken-over Ticket's", async () => {
    const { draftId, first, location } = await takenOverPlanTicket();
    const fork = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'From a fork', body: 'Unrelated.', headRepo: { owner: 'someone', name: 'widgets' },
    });

    await api.cancelPlan(draftId);

    expect((await api.getTicket(first.id))).toMatchObject({ state: 'cancelled', prNumber: null });
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === fork)).toMatchObject({ state: 'open', comments: [] });
  });

  it('keeps the folders of handed-back and Taken-over Tickets it cancels, and says where', async () => {
    runScript.set('widgets#1002', [{ needsPermission: true }]);
    const { draftId, first, location, tickets } = await takenOverPlanTicket();
    writeFileSync(join(location.worktree, 'my-notes.txt'), 'uncommitted\n');
    const second = tickets[1]!;
    await reached(second.id, (t) => t.state === 'handback');
    const handbackFolders = {
      worktree: join(root, 'data', 'repos', 'acme', 'widgets', 'work', '1002'),
      scratch: join(root, 'data', 'repos', 'acme', 'widgets', 'scratch', '1002'),
    };

    await api.cancelPlan(draftId);
    await restart();
    await poll();

    expect(await api.getTicket(first.id)).toMatchObject({
      state: 'cancelled', keptFolders: { worktree: location.worktree, scratch: join(root, 'data', 'repos', 'acme', 'widgets', 'scratch', '1001') },
    });
    expect(existsSync(join(location.worktree, 'my-notes.txt'))).toBe(true);
    expect(await api.getTicket(second.id)).toMatchObject({ state: 'cancelled', keptFolders: handbackFolders });
    expect(existsSync(handbackFolders.worktree)).toBe(true);
  });

  // A Plan's first Ticket, handed back because its PR was closed on GitHub.
  async function closedPrHandback() {
    const approved = await approveGreetingsPlan();
    const first = approved.tickets[0]!;
    await reached(first.id, (t) => t.state === 'awaiting-merge');
    const { prNumber } = await api.getTicket(first.id);
    await github.closePullRequest('acme', 'widgets', prNumber!);
    await poll();
    await reached(first.id, (t) => t.state === 'handback');
    return { ...approved, first, prNumber: prNumber! };
  }

  it('refuses Retry and Take over once a cancellation has started', async () => {
    const { draftId, first, prNumber } = await closedPrHandback();
    const ladderTier = (await api.getSettings()).ladder[0]!;

    const read = releaseInTeardown(github.holdGetPullRequest('acme', 'widgets', prNumber));
    const cancelling = api.cancelPlan(draftId);
    await read.arrived; // the cancellation has started and sees the PR closed
    await expect(api.retryTicket(first.id, ladderTier)).rejects.toThrow(/409.*being cancelled/);
    await expect(api.takeOverTicket(first.id)).rejects.toThrow(/409.*being cancelled/);
    read.release();
    await cancelling;

    expect((await api.getTicket(first.id)).state).toBe('cancelled');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)).toMatchObject({ state: 'closed', merged: false });
  });

  it('closes the PR again when it is reopened while the cancellation runs', async () => {
    const { draftId, first, prNumber } = await closedPrHandback();

    const read = releaseInTeardown(github.holdGetPullRequest('acme', 'widgets', prNumber));
    const cancelling = api.cancelPlan(draftId);
    await read.arrived; // sees the PR closed, so there is nothing to close yet
    await github.reopenPullRequest('acme', 'widgets', prNumber); // a Retry's reopen already under way
    read.release();
    await cancelling;

    expect((await api.getTicket(first.id)).state).toBe('cancelled');
    const pr = github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)!;
    expect(pr).toMatchObject({ state: 'closed', merged: false });
    expect(pr.comments.filter((comment) => /plan.*cancelled/i.test(comment))).toHaveLength(1);
  });

  it('closes the PR when a Retry reopens it after the cancellation started', async () => {
    const { draftId, first, prNumber } = await closedPrHandback();
    const ladderTier = (await api.getSettings()).ladder[0]!;

    const reopen = releaseInTeardown(github.holdReopenPullRequest());
    const retrying = api.retryTicket(first.id, ladderTier).then(() => 'ok', (error: Error) => error.message);
    await reopen.arrived; // Retry's reopen is in flight; the PR is still closed on GitHub
    const cancelling = api.cancelPlan(draftId);
    await untilIdle(); // the cancellation has started and waits on the Retry
    reopen.release(); // the reopen lands
    await cancelling;
    expect(await retrying).toMatch(/409.*being cancelled/);
    await poll();

    expect((await api.getTicket(first.id)).state).toBe('cancelled');
    const pr = github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)!;
    expect(pr).toMatchObject({ state: 'closed', merged: false });
    expect(pr.comments.filter((comment) => /plan.*cancelled/i.test(comment))).toHaveLength(1);
  });

  it('leaves a cancellation with no saved PR number to the first poll after a restart', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'] });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const { prNumber } = await api.getTicket(ticket.id);
    await stopEvents();
    await server.close();
    // As if the server died creating the draft PR, just after the cancellation started.
    github.closeIssue('acme', 'widgets', 7);
    const db = new DatabaseSync(join(root, 'data', 't3o.db'));
    try {
      db.prepare('UPDATE tickets SET state = ?, pr_number = NULL, cancellation = ? WHERE id = ?')
        .run('running', JSON.stringify({ from: 'running', reason: 'issue' }), ticket.id);
    } finally {
      db.close();
    }

    await startServer();
    await poll();
    await reached(ticket.id, (t) => t.state === 'cancelled');
    expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'cancelled', prNumber });
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)).toMatchObject({
      state: 'closed', comments: expect.arrayContaining([expect.stringMatching(/issue was closed/i)]),
    });
  });

  it('closes the Spec after its last Ticket merges', async () => {
    const { spec, tickets: [first, second, third] } = await approveGreetingsPlan();
    for (const ticket of [first!, second!, third!]) await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    for (const ticket of [first!, second!]) {
      github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    }
    await poll();
    expect((await github.getIssue('acme', 'widgets', spec!.number)).state).toBe('open');

    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(third!.id)).prNumber!);
    await poll();
    await reached(third!.id, (t) => t.state === 'merged');
    expect((await github.getIssue('acme', 'widgets', spec!.number)).state).toBe('closed');
  });

  it('marks a Ticket Merged within one poll of its PR being merged on GitHub', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way' });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const prNumber = (await api.getTicket(ticket.id)).prNumber!;

    github.mergeOnGitHub('acme', 'widgets', prNumber);
    await poll();

    expect((await api.getTicket(ticket.id)).state).toBe('merged');
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
  });

  it('re-routes a Ticket whose model label changes on GitHub before its first Run', async () => {
    // Both Claude slots are busy, so #9 waits Ready.
    const gadgets = await addRepo('gadgets');
    const widgets = await addRepo('widgets');
    const busy = [await register(gadgets, 1, { hold: true }), await register(widgets, 8, { hold: true })];
    while (agent.calls.length < 2) await settle();
    const ticket = await register(widgets, 9, { tier: haiku, labels: ['model:claude:haiku/medium'] });
    await poll();
    expect((await api.getTicket(ticket.id)).state).toBe('ready');

    github.setLabels('acme', 'widgets', 9, ['model:codex:gpt-6.2-sol/low']);
    await poll();

    // The rerouted Run starts while Claude is full. Its Review needs a Claude slot.
    while (runTiers('widgets', 9).length === 0) await settle();
    expect(runTiers('widgets', 9)).toEqual([solLow]);
    release('gadgets', 1);
    release('widgets', 8);
    await reached(ticket.id, (t) => t.state === 'merged');
    expect((await api.getTicket(ticket.id)).tier).toEqual(solLow);
    for (const t of busy) await reached(t.id, (s) => s.state === 'merged');
  });

  it('starts the first Run at a model label edited after the last poll', async () => {
    const gadgets = await addRepo('gadgets');
    const widgets = await addRepo('widgets');
    const busy = [await register(gadgets, 1, { hold: true }), await register(widgets, 8, { hold: true })];
    while (agent.calls.length < 2) await settle();
    const ticket = await register(widgets, 9, { tier: haiku, labels: ['model:claude:haiku/medium'] });
    await poll();

    // Edited on GitHub, then a slot frees before the next poll.
    github.setLabels('acme', 'widgets', 9, ['model:claude:sonnet/medium']);
    release('gadgets', 1);

    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 9)).toEqual([sonnet]);
    expect((await api.getTicket(ticket.id)).tier).toEqual(sonnet);
    release('widgets', 8);
    for (const t of busy) await reached(t.id, (s) => s.state === 'merged');
  });

  it('moves a waiting Ticket to another Agent when its model label changes after the last poll', async () => {
    const gadgets = await addRepo('gadgets');
    const widgets = await addRepo('widgets');
    const busy = [await register(gadgets, 1, { hold: true }), await register(widgets, 8, { hold: true })];
    while (agent.calls.length < 2) await settle();
    const ticket = await register(widgets, 9, { tier: haiku });
    await poll();

    github.setLabels('acme', 'widgets', 9, ['model:codex:gpt-6.2-sol/low']);
    release('gadgets', 1);

    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 9)).toEqual([solLow]);
    release('widgets', 8);
    for (const t of busy) await reached(t.id, (s) => s.state === 'merged');
  });

  it('uses a newer poll over an older first-Run label read', async () => {
    const widgets = await addRepo('widgets');
    // Let registration's own read through; hold the next one, made on the way to the first Run.
    const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7, { skip: 1 }));
    const ticket = await register(widgets, 7, { tier: haiku, labels: ['model:claude:haiku/medium'] });
    await read.arrived;

    github.setLabels('acme', 'widgets', 7, ['model:claude:sonnet/medium']);
    await poll();
    read.release(); // answers with the haiku label it read before the edit

    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 7)).toEqual([sonnet]);
    expect((await api.getTicket(ticket.id)).tier).toEqual(sonnet);
  });

  it('ignores a model label change once the first Run has started', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { tier: haiku, hold: true });
    // The first Run has started once the Agent has been called (Running begins before worktree setup).
    while (runTiers('widgets', 7).length === 0) await settle();

    github.setLabels('acme', 'widgets', 7, ['model:claude:sonnet/medium']);
    await poll();
    release('widgets', 7);

    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 7)).toEqual([haiku]);
    expect((await api.getTicket(ticket.id)).tier).toEqual(haiku);
    expect(seen.filter((t) => t.id === ticket.id).map((t) => t.tier)).not.toContainEqual(sonnet);
  });

  it('honours a door label tightened to one-way on GitHub before merge', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'two-way', labels: ['door:two-way'], hold: true });
    await reached(ticket.id, (t) => t.state === 'running');

    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    await poll();
    release('widgets', 7);

    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect((await api.getTicket(ticket.id)).door).toBe('one-way');
    expect(github.pulls('acme', 'widgets')[0]?.merged).toBe(false);
  });

  it('honours a door label tightened to one-way after the last poll, just before auto-merge', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'two-way', labels: ['door:two-way'], holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    await poll();

    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    releaseReview('widgets', 7);
    await settle();
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    await poll(); // the fresh read disagreed with the stored door, so the merge waited for this poll

    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    expect((await api.getTicket(ticket.id)).door).toBe('one-way');
  });

  it('never lets a stale pre-merge label read loosen a door a poll already tightened', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'two-way', labels: ['door:two-way'], holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
    releaseReview('widgets', 7);
    await read.arrived; // the pre-merge read, answering door:two-way

    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    await poll();
    expect((await api.getTicket(ticket.id)).door).toBe('one-way');
    read.release();
    await settle();
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    await poll(); // the stale read disagreed with the stored door, so the merge waited for this poll

    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    expect((await api.getTicket(ticket.id)).door).toBe('one-way');
  });

  it('honours a door label loosened to two-way on GitHub before merge', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'], hold: true });
    await reached(ticket.id, (t) => t.state === 'running');

    github.setLabels('acme', 'widgets', 7, ['door:two-way']);
    await poll();
    release('widgets', 7);

    await reached(ticket.id, (t) => t.state === 'merged');
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true, mergeMethod: 'squash' });
  });

  it('still lets the Agent bump a door loosened on GitHub back to one-way', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:two-way'], hold: true });
    holds.get('widgets#7')!.oneWay = true;
    await reached(ticket.id, (t) => t.state === 'running');
    await poll();
    release('widgets', 7);

    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect((await api.getTicket(ticket.id)).door).toBe('two-way');
    expect(github.pulls('acme', 'widgets')[0]?.merged).toBe(false);
  });

  it('drops a pre-merge label read that a later poll overtook, even when that poll changed nothing', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'], holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    github.setLabels('acme', 'widgets', 7, ['door:two-way']); // loosened, not polled yet
    const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
    releaseReview('widgets', 7);
    await read.arrived; // the pre-merge read, answering door:two-way

    github.setLabels('acme', 'widgets', 7, ['door:one-way']); // restored
    await poll(); // sees one-way, which is already the stored door
    read.release();
    await settle();
    await poll(); // the read disagreed with the stored door, so the merge waits for this poll

    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    expect((await api.getTicket(ticket.id)).door).toBe('one-way');
  });

  for (const order of ['the stale poll', 'the fresh read'] as const) {
    it(`starts the first Run at the tier its fresh read saw, whatever an older poll says (${order} lands first)`, async () => {
      // Both Claude slots are busy, so #9 waits Ready while a poll's snapshot is taken.
      const gadgets = await addRepo('gadgets');
      const widgets = await addRepo('widgets');
      const busy = [await register(gadgets, 1, { hold: true }), await register(widgets, 8, { hold: true })];
      while (agent.calls.length < 2) await settle();
      const ticket = await register(widgets, 9, { tier: haiku, labels: ['model:claude:haiku/medium'] });
      github.setLabels('acme', 'widgets', 9, ['model:claude:haiku/medium', 'priority']); // so the poll reads
      const snapshot = releaseInTeardown(github.holdReadRepo('acme', 'widgets'));
      await settle();
      clock.advance(GITHUB_POLL_INTERVAL_MS);
      await snapshot.arrived; // says haiku

      github.setLabels('acme', 'widgets', 9, ['model:claude:sonnet/medium']);
      const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 9));
      release('gadgets', 1); // a slot frees: #9 sets up and reads its labels
      await read.arrived; // says sonnet
      const [first, second] = order === 'the stale poll' ? [snapshot, read] : [read, snapshot];
      first.release();
      await settle();
      second.release();

      await reached(ticket.id, (t) => t.state === 'merged');
      expect(runTiers('widgets', 9)).toEqual([sonnet]);
      release('widgets', 8);
      for (const t of busy) await reached(t.id, (x) => x.state === 'merged');
    });
  }

  it('catches a PR merged on GitHub while the Orchestrator was still creating it', async () => {
    const widgets = await addRepo('widgets');
    const create = releaseInTeardown(github.holdCreatePullRequest());
    const ticket = await register(widgets, 7, { door: 'one-way' });
    const prNumber = await create.arrived; // open on GitHub; its number not yet back

    github.mergeOnGitHub('acme', 'widgets', prNumber);
    await poll();
    create.release();
    await reached(ticket.id, (t) => t.state === 'merged' || t.state === 'awaiting-merge');
    await poll();
    await poll();

    expect((await api.getTicket(ticket.id)).state).toBe('merged');
  });

  it('keeps the worktree of a Ticket that went back to Ready after a re-route to a busy Agent', async () => {
    const gadgets = await addRepo('gadgets');
    const widgets = await addRepo('widgets');
    const busy = [
      await register(gadgets, 1, { tier: solLow, hold: true }),
      await register(widgets, 8, { tier: solLow, hold: true }),
    ];
    while (agent.calls.length < 2) await settle();
    const ticket = await register(widgets, 9, { tier: haiku, labels: ['model:codex:gpt-6.2-sol/low'] });
    // Prepared on Claude, re-routed to Codex, whose slots are both busy: back to Ready.
    const states = () => seen.filter((t) => t.id === ticket.id).map((t) => t.state);
    while (!(states().includes('running') && states().at(-1) === 'ready')) await settle();
    const notes = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '9', 'notes.txt');
    writeFileSync(notes, 'local work\n');
    // Held while it runs: once Merged, the Ticket's worktree is deleted on purpose.
    const running = releaseInTeardown(deferred());
    runScript.set('widgets#9', [{ hold: running }]);

    release('gadgets', 1);

    while (runTiers('widgets', 9).length === 0) await settle();
    expect(existsSync(notes)).toBe(true); // the Run started in the prepared worktree
    running.release();
    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 9)).toEqual([solLow]);
    release('widgets', 8);
    for (const t of busy) await reached(t.id, (s) => s.state === 'merged');
  });

  for (const order of ['the stale poll', 'the fresh read'] as const) {
    it(`never auto-merges while a fresh read says one-way, whatever a stale poll says (${order} lands first)`, async () => {
      const widgets = await addRepo('widgets');
      const ticket = await register(widgets, 7, { door: 'two-way', labels: ['door:two-way'], holdReview: true });
      while (!reviewStarted('widgets', 7)) await settle();
      github.setLabels('acme', 'widgets', 7, ['door:two-way', 'priority']); // a change, so the next poll reads the repo
      const snapshot = releaseInTeardown(github.holdReadRepo('acme', 'widgets'));
      await settle();
      clock.advance(GITHUB_POLL_INTERVAL_MS);
      await snapshot.arrived; // this poll's snapshot says door:two-way

      github.setLabels('acme', 'widgets', 7, ['door:one-way']);
      const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
      releaseReview('widgets', 7);
      await read.arrived; // the pre-merge read says door:one-way
      const [first, second] = order === 'the stale poll' ? [snapshot, read] : [read, snapshot];
      first.release();
      await settle();
      second.release();
      await settle();
      await poll();

      await reached(ticket.id, (t) => t.state === 'awaiting-merge');
      expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    });
  }

  it('waits for the next poll when the stored door is one-way but a fresh read says two-way', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'], holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    github.setLabels('acme', 'widgets', 7, ['door:two-way']); // loosened, not polled yet
    releaseReview('widgets', 7);
    await settle();
    await settle();

    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
    expect((await api.getTicket(ticket.id)).state).toBe('reviewing');

    await poll(); // rechecks the two-way door stored by the fresh read
    await reached(ticket.id, (t) => t.state === 'merged');
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true, mergeMethod: 'squash' });
  });

  for (const [plannedDoor, editedDoor, state] of [
    ['two-way', 'one-way', 'awaiting-merge'],
    ['one-way', 'two-way', 'merged'],
  ] as const) {
    it(`honours a door edited to ${editedDoor} when the pre-merge read overtakes the poll`, async () => {
      const widgets = await addRepo('widgets');
      const ticket = await register(widgets, 7, { door: plannedDoor, labels: [`door:${plannedDoor}`], holdReview: true });
      while (!reviewStarted('widgets', 7)) await settle();
      await poll();

      github.setLabels('acme', 'widgets', 7, [`door:${editedDoor}`]);
      const snapshot = releaseInTeardown(github.holdReadRepo('acme', 'widgets'));
      await poll();
      await snapshot.arrived;
      const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
      releaseReview('widgets', 7);
      await read.arrived;
      read.release();
      await settle();
      const doorBeforePoll = (await api.getTicket(ticket.id)).door;
      snapshot.release();
      await settle();

      github.calls.length = 0;
      await poll(); // no further GitHub change, but the skipped snapshot must be retried
      expect(await api.getTicket(ticket.id)).toMatchObject({ door: editedDoor, state });
      expect(doorBeforePoll).toBe(editedDoor);
      expect(github.calls.map((c) => c.method)).toContain('readRepo');
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject(
        state === 'merged' ? { merged: true, mergeMethod: 'squash' } : { merged: false },
      );
    });
  }

  it('ignores another PR from the same branch once the Ticket has its PR number', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way' });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const { branch, prNumber } = await api.getTicket(ticket.id);

    const other = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: branch,
      base: 'release',
      title: 'Backport',
      body: 'Same branch, other base.',
    });
    github.mergeOnGitHub('acme', 'widgets', other);
    await poll();

    expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
    expect(github.pulls('acme', 'widgets').find((p) => p.number === prNumber)?.merged).toBe(false);
  });

  it('never adopts another PR from the Ticket\'s branch before its own PR exists', async () => {
    const widgets = await addRepo('widgets');
    const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7, { skip: 1 })); // holds the first Run back
    const ticket = await register(widgets, 7);
    await read.arrived;
    const { branch } = await api.getTicket(ticket.id);
    const other = github.openPullRequestOnGitHub('acme', 'widgets', {
      head: branch,
      base: 'release',
      title: 'Backport',
      body: 'Unrelated.',
    });
    await poll();
    read.release();

    await reached(ticket.id, (t) => t.state === 'merged');
    const pulls = github.pulls('acme', 'widgets');
    expect(pulls.find((p) => p.number !== other)).toMatchObject({ base: 'main', merged: true });
    expect(pulls.find((p) => p.number === other)).toMatchObject({ merged: false, body: 'Unrelated.' });
  });

  it('keeps a Ticket Merged when a Run that was still going fails afterwards', async () => {
    const widgets = await addRepo('widgets');
    const held = releaseInTeardown(deferred());
    runScript.set('widgets#7', [{ fail: true }, { fail: true, hold: held }]);
    const ticket = await register(widgets, 7, { tier: haiku });
    while (runTiers('widgets', 7).length < 2) await settle(); // the second Run, after Escalation, is going
    const { prNumber } = await api.getTicket(ticket.id); // the draft PR the first Run's commits opened

    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    await poll();
    await reached(ticket.id, (t) => t.state === 'merged');
    held.release(); // the second Run now fails
    let detail = await api.getTicket(ticket.id);
    while (!detail.runs.some((run) => run.outcome === 'interrupted')) {
      await settle();
      detail = await api.getTicket(ticket.id);
    }

    expect((await api.getTicket(ticket.id)).state).toBe('merged');
    expect(runTiers('widgets', 7)).toHaveLength(2);
    const after = seen.filter((t) => t.id === ticket.id).map((t) => t.state);
    expect(new Set(after.slice(after.indexOf('merged')))).toEqual(new Set(['merged']));
  });

  it('keeps a Ticket Merged when an outstanding Review approves', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    const { prNumber } = await api.getTicket(ticket.id);

    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    await poll();
    await reached(ticket.id, (t) => t.state === 'merged');
    releaseReview('widgets', 7);

    let detail = await api.getTicket(ticket.id);
    while (!detail.reviews.some((review) => review.verdict === 'approve')) {
      await settle();
      detail = await api.getTicket(ticket.id);
    }
    expect(detail.state).toBe('merged');
    expect(github.calls.filter((call) => call.method === 'mergePullRequest')).toEqual([]);
  });

  it('never auto-merges once the Ticket issue is closed, and cancels at the next poll', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    const { prNumber } = await api.getTicket(ticket.id);

    github.closeIssue('acme', 'widgets', 7);
    releaseReview('widgets', 7); // approves before any poll sees the closed issue
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    expect(github.calls.filter((call) => call.method === 'mergePullRequest')).toEqual([]);

    await poll();
    expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)).toMatchObject({ merged: false });
  });

  it('keeps a Ticket Cancelled when its pull request merges on GitHub afterwards', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'] });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    const { prNumber } = await api.getTicket(ticket.id);

    github.closeIssue('acme', 'widgets', 7);
    await poll();
    expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
    expect(github.pulls('acme', 'widgets').find((pr) => pr.number === prNumber)).toMatchObject({
      state: 'closed', comments: expect.arrayContaining([expect.stringMatching(/issue was closed/i)]),
    });

    // Someone reopens and merges it by hand.
    await github.reopenPullRequest('acme', 'widgets', prNumber!);
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    await poll();
    await restart();
    await poll();
    expect((await api.getTicket(ticket.id)).state).toBe('cancelled');
  });

  it('rechecks merge eligibility after an older one-way read settles, without another repo change', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'], holdReview: true });
    while (!reviewStarted('widgets', 7)) await settle();
    const read = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
    releaseReview('widgets', 7);
    await read.arrived; // the pre-merge read says one-way

    github.setLabels('acme', 'widgets', 7, ['door:two-way']);
    await poll(); // a changed poll stores two-way
    expect((await api.getTicket(ticket.id)).door).toBe('two-way');
    const confirmation = releaseInTeardown(github.holdGetIssue('acme', 'widgets', 7));
    let confirming = false;
    void confirmation.arrived.then(() => (confirming = true));
    read.release();
    await settle();
    expect(confirming).toBe(true);
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: false });

    github.calls.length = 0;
    await poll(); // unchanged
    expect(github.calls.map((c) => c.method)).toEqual(['detectChanges']);

    confirmation.release();
    await settle();
    expect((await api.getTicket(ticket.id)).state).toBe('merged');
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true, mergeMethod: 'squash' });
  });

  for (const veto of [null, 'Agent', 'Reviewer'] as const) {
    it(`reconciles a Two-way label at the merge Checkpoint (${veto ? `${veto} veto` : 'planned door only'})`, async () => {
      const widgets = await addRepo('widgets');
      const ticket = await register(widgets, 7, {
        door: 'one-way', labels: ['door:one-way'], hold: veto === 'Agent', holdReview: veto === 'Reviewer',
      });
      if (veto) {
        const held = holds.get(veto === 'Agent' ? 'widgets#7' : 'review:widgets#7')!;
        held.oneWay = true;
        held.release();
      }
      await reached(ticket.id, (t) => t.state === 'awaiting-merge');
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: false });

      github.setLabels('acme', 'widgets', 7, ['door:two-way']);
      await poll();

      expect(await api.getTicket(ticket.id)).toMatchObject({
        door: 'two-way', state: veto ? 'awaiting-merge' : 'merged',
      });
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: !veto });
    });
  }

  it('keeps a Ticket at the merge Checkpoint when CI is no longer green', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7, { door: 'one-way', labels: ['door:one-way'] });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');

    github.setChecks('acme', 'widgets', 'failure');
    github.setLabels('acme', 'widgets', 7, ['door:two-way']);
    await poll();

    expect(await api.getTicket(ticket.id)).toMatchObject({ door: 'two-way', state: 'awaiting-merge' });
    expect(github.calls.filter((c) => c.method === 'mergePullRequest')).toEqual([]);
  });

  it('keeps a re-routed Ticket\'s prepared worktree across a restart and starts its Run there', async () => {
    const gadgets = await addRepo('gadgets');
    const widgets = await addRepo('widgets');
    await register(gadgets, 1, { tier: solLow, hold: true });
    await register(widgets, 8, { tier: solLow, hold: true });
    while (agent.calls.length < 2) await settle();
    const ticket = await register(widgets, 9, { tier: haiku, labels: ['model:codex:gpt-6.2-sol/low'] });
    const states = () => seen.filter((t) => t.id === ticket.id).map((t) => t.state);
    while (!(states().includes('running') && states().at(-1) === 'ready')) await settle();
    expect(runTiers('widgets', 9)).toEqual([]);
    const notes = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '9', 'notes.txt');
    writeFileSync(notes, 'local work\n');
    // Held while it runs: once Merged, the Ticket's worktree is deleted on purpose.
    const running = releaseInTeardown(deferred());
    runScript.set('widgets#9', [{ hold: running }]);

    await restart(); // every slot is free again
    await poll();

    while (runTiers('widgets', 9).length === 0) await settle();
    expect(existsSync(notes)).toBe(true); // the Run started in the prepared worktree
    running.release();
    await reached(ticket.id, (t) => t.state === 'merged');
    expect(runTiers('widgets', 9)).toEqual([solLow]);
  });

  it('costs an unchanged Target Repo only the change probe on each poll', async () => {
    const widgets = await addRepo('widgets');
    const ticket = await register(widgets, 7);
    await reached(ticket.id, (t) => t.state === 'merged');
    await poll(); // picks up the Orchestrator's own PR and merge
    github.calls.length = 0;

    await poll();
    await poll();
    await poll();

    expect(github.calls).toEqual([
      { method: 'detectChanges', repo: 'acme/widgets' },
      { method: 'detectChanges', repo: 'acme/widgets' },
      { method: 'detectChanges', repo: 'acme/widgets' },
    ]);
  });

  it('never writes a status label to GitHub', async () => {
    const widgets = await addRepo('widgets');
    const labels = ['model:claude:haiku/medium', 'door:one-way', 'bug'];
    const ticket = await register(widgets, 7, { door: 'one-way', labels });
    await reached(ticket.id, (t) => t.state === 'awaiting-merge');
    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await poll();
    await reached(ticket.id, (t) => t.state === 'merged');

    expect(github.issue('acme', 'widgets', 7)?.labels).toEqual(labels);
  });
});
