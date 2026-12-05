import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { Ticket } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier = { agent: 'claude', model: 'haiku', effort: 'medium' } as const;
const otherTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' } as const;
const minute = 60_000;
let server: Server;
let api: ApiClient;
let github: FakeGitHub;
let agent: FakeAgentRunner;
let clock: FakeClock;
let events: EventStream;
let root: string;

beforeEach(async () => {
  root = createTestFolder();
  github = new FakeGitHub();
  github.addRepo('acme', 'widgets', createBareRemote(root));
  github.addIssue('acme', 'widgets', { number: 7, title: 'Add a file', body: 'Write hello.txt.' });
  agent = new FakeAgentRunner();
  clock = new FakeClock();
  server = createServer({
    env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier: new FakeNotifier(),
  });
  api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  events = await api.events();
  await events.next();
});

afterEach(async () => {
  await events?.close();
  await server?.close();
});

async function register() {
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  return api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
}

async function until(id: number, predicate: (ticket: Ticket) => boolean): Promise<Ticket> {
  for (;;) {
    const event = await events.next();
    if (event.type === 'ticket' && event.ticket.id === id && predicate(event.ticket)) return event.ticket;
  }
}

it('hands back an explicit permission request without escalating and keeps the worktree', async () => {
  agent.script('run', (req) => {
    commitFile(req.cwd, 'hello.txt', 'hello\n', 'Prepare partial work');
    return done({ status: 'needs-permission', reason: 'Need permission to read the fixture' });
  });
  const ticket = await register();

  const handback = await until(ticket.id, (t) => t.state === 'handback');
  expect(handback.handbackReason).toContain('Need permission to read the fixture');
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['needs-permission']);
  expect(existsSync(join(agent.calls[0]!.cwd, 'hello.txt'))).toBe(true);
  expect(agent.calls).toHaveLength(1);
});

function commitAndFinish(cwd: string) {
  commitFile(cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
  return done();
}

it('hands back unfinished CI at the configured deadline even if a GitHub read is still in flight', async () => {
  await api.updateSettings({ ciWaitMinutes: 2 });
  const checking = github.holdChecks();
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  const ticket = await register();
  await checking;

  clock.advance(2 * minute - 1);
  expect((await api.getTicket(ticket.id)).state).toBe('running');
  clock.advance(1);
  const handback = await until(ticket.id, (t) => t.state === 'handback');

  expect(handback).toMatchObject({ tier, handbackReason: "CI didn't finish." });
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['ci-timed-out']);
  github.releaseChecks();
  expect(agent.calls).toHaveLength(1);
});

it('checks CI again after a pending result and completes when it turns green', async () => {
  const checking = github.holdChecks();
  github.setChecks('acme', 'widgets', 'pending');
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve());
  const ticket = await register();
  await checking;
  github.releaseChecks();
  // The pending answer is in once the Run sets its 5 s CI re-check timer on the fake
  // clock (no other timer is that close).
  await clock.untilTimerDueWithin(5_000);
  github.setChecks('acme', 'widgets', 'success');
  clock.advance(5_000);
  expect((await until(ticket.id, (t) => t.state === 'merged' || t.state === 'handback')).state).toBe('merged');
});

it.each([false, true])('hands back when the PR head changes before merge (Review fix-up: %s)', async (fixUp) => {
  const reviewed = Promise.withResolvers<void>();
  const finishReview = Promise.withResolvers<void>();
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  if (fixUp) {
    agent.script('review', () => approve({ verdict: 'changes-needed', findings: 'Fix the greeting.' }));
    agent.script('run', ({ cwd }) => {
      commitFile(cwd, 'hello.txt', 'hello!\n', 'Fix the greeting');
      return done();
    });
  }
  agent.script('review', async () => {
    reviewed.resolve();
    await finishReview.promise;
    return approve();
  });
  const ticket = await register();
  await reviewed.promise;

  const checkout = join(root, 'manual');
  git(root, 'clone', '--branch', ticket.branch, join(root, 'remote.git'), checkout);
  commitFile(checkout, 'change.txt', 'changed\n', 'Push a separate change during Review');
  git(checkout, 'push', 'origin', ticket.branch);
  finishReview.resolve();

  expect(await until(ticket.id, (t) => t.state === 'handback' || t.state === 'awaiting-merge')).toMatchObject({
    state: 'handback',
    handbackReason: 'The pull request changed on GitHub after the Run published its commits.',
  });
  expect(github.pulls('acme', 'widgets')).toMatchObject([{ merged: false }]);
});

it('stops and waits for the Run to release its worktree before handing it back', async () => {
  const started = Promise.withResolvers<void>();
  const exiting = Promise.withResolvers<void>();
  const canExit = Promise.withResolvers<void>();
  agent.script('run', (req) => {
    commitAndFinish(req.cwd);
    started.resolve();
    return hang(req);
  }, { shutdown: async () => {
    exiting.resolve();
    await canExit.promise;
  } });
  const ticket = await register();
  await started.promise;

  const stop = api.stopTicket(ticket.id);
  try {
    await exiting.promise;
    expect((await api.getTicket(ticket.id)).state).toBe('running');
    await expect(api.takeOverTicket(ticket.id)).rejects.toThrow(/409/);
  } finally {
    canExit.resolve();
  }
  expect(await stop).toMatchObject({ state: 'handback', tier, handbackReason: 'The user stopped the Run.' });
  expect(await until(ticket.id, (t) => t.state === 'handback')).toMatchObject({ prNumber: null });
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['stopped']);
  expect(existsSync(join(agent.calls[0]!.cwd, 'hello.txt'))).toBe(true);
  expect(agent.calls).toHaveLength(1);
});

it('hands back a closed PR during CI and retries its Ticket at the selected tier using the same PR', async () => {
  const checking = github.holdChecks();
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve());
  const ticket = await register();
  await checking;
  const { prNumber } = await api.getTicket(ticket.id);
  github.closePullRequest('acme', 'widgets', prNumber!);
  clock.advance(GITHUB_POLL_INTERVAL_MS);

  expect(await until(ticket.id, (t) => t.state === 'handback')).toMatchObject({
    tier, handbackReason: 'The pull request was closed without merging.',
  });
  await expect(api.retryTicket(ticket.id, { ...tier, model: 'off-ladder' })).rejects.toThrow(/409/);
  github.releaseChecks();
  expect(await api.retryTicket(ticket.id, otherTier)).toMatchObject({
    state: 'ready', tier: otherTier, handbackReason: null, prNumber,
  });
  await until(ticket.id, (t) => t.state === 'ready' && t.tier.agent === 'codex');
  await until(ticket.id, (t) => t.state === 'merged');
  expect(github.pulls('acme', 'widgets')).toMatchObject([{ number: prNumber, merged: true }]);
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.tier)).toEqual([tier, otherTier]);
});

it.each(['stop', 'close'] as const)('hands back a Review fix-up after %s and retries without stale Review feedback', async (action) => {
  const fixing = Promise.withResolvers<void>();
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve({ verdict: 'changes-needed', findings: 'Fix the greeting.' }));
  agent.script('run', (req) => {
    fixing.resolve();
    return hang(req);
  });
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve());
  const ticket = await register();
  await fixing.promise;

  const retryOutcome = action === 'stop' ? 'stopped' : 'interrupted';
  const { prNumber } = await api.getTicket(ticket.id);
  if (action === 'stop') {
    await api.stopTicket(ticket.id);
  } else {
    github.closePullRequest('acme', 'widgets', prNumber!);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
  }
  await until(ticket.id, (t) => t.state === 'handback');
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['done', retryOutcome]);
  expect(agent.calls[2]).toMatchObject({ tier, instructions: expect.stringContaining('Fix the greeting.') });

  await api.retryTicket(ticket.id, otherTier);
  await untilTrue(() => agent.calls.length > 3, 'the retried Run started');
  expect(agent.calls[3]?.instructions).not.toContain('Fix the greeting.');
  await until(ticket.id, (t) => t.state === 'merged');
  expect((await api.getTicket(ticket.id)).runs[2]?.outcome).toBe('done');
});

it.each(['closed', 'merged'] as const)('polls a Ticket awaiting merge when its PR is %s on GitHub', async (state) => {
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve({ door: 'one-way' }));
  const ticket = await register();
  const { prNumber } = await until(ticket.id, (t) => t.state === 'awaiting-merge');
  if (state === 'merged') {
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
  } else {
    github.closePullRequest('acme', 'widgets', prNumber!);
  }
  clock.advance(GITHUB_POLL_INTERVAL_MS);
  const settled = await until(ticket.id, (t) => t.state === (state === 'merged' ? 'merged' : 'handback'));
  expect(settled.handbackReason).toBe(state === 'closed' ? 'The pull request was closed without merging.' : null);
});

it('applies a PR closure observed across the transition to Awaiting merge', async () => {
  const reviewing = Promise.withResolvers<void>();
  const finishReview = Promise.withResolvers<void>();
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', async () => {
    reviewing.resolve();
    await finishReview.promise;
    return approve({ door: 'one-way' });
  });
  const ticket = await register();
  await reviewing.promise;
  const { prNumber } = await api.getTicket(ticket.id);

  github.closePullRequest('acme', 'widgets', prNumber!);
  const poll = github.holdReadRepo('acme', 'widgets');
  clock.advance(GITHUB_POLL_INTERVAL_MS);
  try {
    await poll.arrived;
    finishReview.resolve();
    await until(ticket.id, (t) => t.state === 'awaiting-merge');
  } finally {
    finishReview.resolve();
    poll.release();
  }
  await untilTrue(async () => (await api.getTicket(ticket.id)).state === 'handback', 'the Ticket was handed back');
});

it('checks the published head when a door label enables auto-merge from Awaiting merge', async () => {
  github.setLabels('acme', 'widgets', 7, ['door:one-way']);
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve());
  const ticket = await register();
  await until(ticket.id, (t) => t.state === 'awaiting-merge');

  const checkout = join(root, 'manual');
  git(root, 'clone', '--branch', ticket.branch, join(root, 'remote.git'), checkout);
  commitFile(checkout, 'change.txt', 'changed\n', 'Push a separate change after approval');
  git(checkout, 'push', 'origin', ticket.branch);
  github.setLabels('acme', 'widgets', 7, ['door:two-way']);
  clock.advance(GITHUB_POLL_INTERVAL_MS);

  await untilTrue(async () => (await api.getTicket(ticket.id)).state === 'handback', 'the Ticket was handed back');
  expect((await api.getTicket(ticket.id)).handbackReason)
    .toBe('The pull request changed on GitHub after the Run published its commits.');
  expect(github.pulls('acme', 'widgets')).toMatchObject([{ merged: false }]);
});

// A fork copies branches: a contributor's PR from the same branch name is not the
// Ticket's, and merging it must not mark the Ticket Merged (which deletes the
// worktree the user took over).
it('ignores a merged fork PR from the Ticket\'s branch name while it is Taken over', async () => {
  agent.script('run', () => done({ status: 'needs-permission', reason: 'Need a permission' }));
  const ticket = await register();
  await until(ticket.id, (t) => t.state === 'handback');
  const location = await api.takeOverTicket(ticket.id);
  await until(ticket.id, (t) => t.state === 'taken-over');
  writeFileSync(join(location.worktree, 'my-work.txt'), 'unsaved');

  const fork = github.openPullRequestOnGitHub('acme', 'widgets', {
    head: location.branch, base: 'main', title: 'From a fork', body: 'Contributor work', headRepo: { owner: 'contributor', name: 'widgets' },
  });
  github.mergeOnGitHub('acme', 'widgets', fork);
  const reads = github.calls.filter((c) => c.method === 'readRepo').length;
  void clock.advance(GITHUB_POLL_INTERVAL_MS);
  while (github.calls.filter((c) => c.method === 'readRepo').length === reads) await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));

  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'taken-over', prNumber: null });
  expect(existsSync(join(location.worktree, 'my-work.txt'))).toBe(true);
});

it.each([true, false])('follows the PR after taking over (already published: %s)', async (published) => {
  agent.script('run', ({ cwd }) => {
    if (published) commitAndFinish(cwd);
    return done({ status: 'needs-permission', reason: 'Need a permission' });
  });
  const ticket = await register();
  const handback = await until(ticket.id, (t) => t.state === 'handback');

  const location = await api.takeOverTicket(ticket.id);
  expect(location).toEqual({ worktree: agent.calls[0]!.cwd, branch: 't3o/7-add-a-file' });
  expect(existsSync(location.worktree)).toBe(true);
  expect(await until(ticket.id, (t) => t.state === 'taken-over')).toMatchObject({ handbackReason: null });
  expect((await api.getTicket(ticket.id)).takeover).toEqual(location);
  await expect(api.retryTicket(ticket.id, tier)).rejects.toThrow(/409/);

  let number = handback.prNumber;
  if (number === null) {
    commitAndFinish(location.worktree);
    git(location.worktree, 'push', 'origin', location.branch);
    number = (await github.createPullRequest('acme', 'widgets', {
      head: location.branch, base: 'main', title: 'Finish manually', body: 'Closes #7', draft: true,
    })).number;
  }
  github.mergeOnGitHub('acme', 'widgets', number);
  clock.advance(GITHUB_POLL_INTERVAL_MS);

  expect(await until(ticket.id, (t) => t.state === 'merged')).toMatchObject({ prNumber: number });
  expect(agent.calls).toHaveLength(1);
});
