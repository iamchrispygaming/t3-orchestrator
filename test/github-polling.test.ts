import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { Door, ModelTier, Ticket } from '../src/shared/api.ts';
import { createApiClient, type ApiClient } from '../src/web/api.ts';
import type { RunRequest } from '../src/server/agent-runner.ts';
import { approve, done, FakeAgentRunner } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle } from './support/idle.ts';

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
  let runScript: Map<string, { fail?: boolean; hold?: Deferred }[]>;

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
        commitFile(req.cwd, `hello-${i}.txt`, 'hello\n', 'Add a hello file');
        const step = runScript.get(key)?.shift();
        if (step) {
          await step.hold?.promise;
          if (step.fail) return done({ status: 'failed', reason: 'scripted failure' });
        }
        const held = holds.get(key);
        if (held) {
          req.signal.addEventListener('abort', held.release, { once: true });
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
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock });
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
