// The user's two actions at the merge Checkpoint: merge from the dashboard, or
// Request changes with written feedback. GitHub review comments trigger nothing.
import { existsSync } from 'node:fs';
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
import { untilIdle, untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier = { agent: 'claude', model: 'haiku', effort: 'medium' } as const;
const HEAD_MOVED = 'The pull request changed on GitHub after the Run published its commits.';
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

async function until(id: number, predicate: (ticket: Ticket) => boolean): Promise<Ticket> {
  for (;;) {
    const event = await events.next();
    if (event.type === 'ticket' && event.ticket.id === id && predicate(event.ticket)) return event.ticket;
  }
}

function commitAndFinish(cwd: string) {
  commitFile(cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
  return done();
}

// A One-way Ticket that ran, passed its Review and waits at the merge Checkpoint.
async function awaitingMerge(): Promise<Ticket> {
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  agent.script('review', () => approve({ door: 'one-way' }));
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'one-way' });
  return until(ticket.id, (t) => t.state === 'awaiting-merge');
}

const pull = () => github.pulls('acme', 'widgets')[0]!;

// Someone pushes to the Ticket's branch on GitHub.
function pushElsewhere(branch: string) {
  const checkout = join(root, 'manual');
  git(root, 'clone', '--branch', branch, join(root, 'remote.git'), checkout);
  commitFile(checkout, 'change.txt', 'changed\n', 'Push a separate change');
  git(checkout, 'push', 'origin', branch);
}

it("merges from the dashboard with the repo's allowed method and marks the Ticket Merged", async () => {
  github.setMergePolicy('acme', 'widgets', { method: 'rebase', requiresApproval: false });
  const ticket = await awaitingMerge();

  const merged = await api.mergeTicket(ticket.id);

  expect(merged.state).toBe('merged');
  expect(pull()).toMatchObject({ merged: true, mergeMethod: 'rebase' });
  expect((await api.getTicket(ticket.id)).state).toBe('merged');
});

it('hands back instead of merging when the PR head moved after the Orchestrator published it', async () => {
  const ticket = await awaitingMerge();
  pushElsewhere(ticket.branch);

  const result = await api.mergeTicket(ticket.id);

  expect(result).toMatchObject({ state: 'handback', handbackReason: HEAD_MOVED });
  expect(pull().merged).toBe(false);
});

it('refuses both actions for a Ticket that is not Awaiting merge', async () => {
  const started = Promise.withResolvers<void>();
  agent.script('run', (req) => {
    started.resolve();
    return hang(req);
  });
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'one-way' });
  await started.promise;

  await expect(api.mergeTicket(ticket.id)).rejects.toThrow(/\(409\)/);
  await expect(api.requestChanges(ticket.id, { feedback: 'Rename it.' })).rejects.toThrow(/\(409\)/);
  expect((await api.getTicket(ticket.id)).state).toBe('running');
});

it('refuses both actions for a Ticket being cancelled', async () => {
  const ticket = await awaitingMerge();
  // Closing the PR keeps failing, so the cancellation stays in progress.
  github.failNext('closePullRequest', 100);
  await github.closeIssue('acme', 'widgets', 7);
  clock.advance(GITHUB_POLL_INTERVAL_MS);
  await untilTrue(() => pull().comments.some((c) => c.startsWith('Closing this pull request')), 'the cancellation started');
  await untilIdle();

  await expect(api.mergeTicket(ticket.id)).rejects.toThrow(/\(409\)/);
  await expect(api.requestChanges(ticket.id, { feedback: 'Rename it.' })).rejects.toThrow(/\(409\)/);
  expect(pull().merged).toBe(false);
  expect(agent.calls).toHaveLength(2);
});

it('starts a same-tier Run on the existing branch with the feedback, then a fresh Review', async () => {
  const ticket = await awaitingMerge();
  const before = pull().head;
  agent.script('run', ({ cwd }) => {
    // The branch is continued, not reset: the first Run's commit is still there.
    expect(existsSync(join(cwd, 'hello.txt'))).toBe(true);
    commitFile(cwd, 'hello.txt', 'hello, world\n', 'Greet the world');
    return done();
  });
  agent.script('review', () => approve({ door: 'one-way' }));

  const requested = await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  expect(requested.state).not.toBe('awaiting-merge');
  await until(ticket.id, (t) => t.state === 'reviewing');
  const back = await until(ticket.id, (t) => t.state === 'awaiting-merge');

  expect(back.tier).toEqual(tier);
  const [first, , fix, review] = agent.calls;
  expect(fix).toMatchObject({ mode: 'run', tier, cwd: first!.cwd, instructions: expect.stringContaining('Say hello to the world.') });
  expect(review).toMatchObject({ mode: 'review' });
  const detail = await api.getTicket(ticket.id);
  expect(detail.runs.map((run) => [run.tier, run.outcome])).toEqual([[tier, 'done'], [tier, 'done']]);
  expect(detail.reviews).toHaveLength(2);
  expect(pull().head).toBe(before); // same branch, same PR
  expect(github.pulls('acme', 'widgets')).toHaveLength(1);
  const log = git(join(root, 'remote.git'), 'log', '--format=%s', ticket.branch);
  expect(log.split('\n').slice(0, 2)).toEqual(['Greet the world', 'Add hello.txt']);
});

it.each([
  ['fails', () => done({ status: 'failed', reason: 'The greeting test keeps failing.' }), 'The greeting test keeps failing.'],
  ['makes no commits', () => done(), 'no commits'],
])('hands back, without escalating, when the Request changes Run %s', async (_, handler, reason) => {
  const ticket = await awaitingMerge();
  agent.script('run', handler);

  await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  // An Escalation would move it to the next Model Tier.
  const handback = await until(ticket.id, (t) => t.state === 'handback' || t.tier.model !== tier.model);

  expect(handback.state).toBe('handback');
  expect(handback.handbackReason).toContain(reason);
  expect(handback.tier).toEqual(tier);
  expect(agent.calls).toHaveLength(3);
});

// The requested fix was pushed, then a GitHub error cut the Run short (#64's backoff
// retries it). The retry finds the feedback already addressed: still a success.
it('reviews a requested fix published before a GitHub error, though the retry adds no commits', async () => {
  const ticket = await awaitingMerge();
  agent.script('run', ({ cwd }) => {
    commitFile(cwd, 'hello.txt', 'hello, world\n', 'Greet the world');
    github.failNext('updatePullRequest');
    return done();
  });
  agent.script('run', () => done()); // nothing left to change
  agent.script('review', () => approve({ door: 'one-way' }));

  await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  await untilTrue(async () => {
    const now = await api.getTicket(ticket.id);
    return now.state === 'ready' && now.runs.length === 2;
  }, 'the Request changes Run is cut short');
  await untilIdle();
  await clock.advance(60_000);
  const after = await until(ticket.id, (t) => t.state === 'awaiting-merge' || t.state === 'handback');

  expect(after).toMatchObject({ state: 'awaiting-merge', tier });
  expect(agent.calls.map((call) => call.mode)).toEqual(['run', 'review', 'run', 'run', 'review']);
  const log = git(join(root, 'remote.git'), 'log', '--format=%s', ticket.branch);
  expect(log.split('\n')[0]).toBe('Greet the world');
});

it('refuses Request changes without written feedback', async () => {
  const ticket = await awaitingMerge();
  await expect(api.requestChanges(ticket.id, { feedback: '  ' })).rejects.toThrow(/\(400\)/);
  expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
});

it('changes no Ticket state when a review comment is added on GitHub', async () => {
  const ticket = await awaitingMerge();
  const reads = () => github.calls.filter((c) => c.method === 'readRepo').length;
  const readsBefore = reads();

  github.reviewOnGitHub('acme', 'widgets', ticket.prNumber!, 'Please rename hello.txt.');
  clock.advance(GITHUB_POLL_INTERVAL_MS);
  await untilTrue(() => reads() > readsBefore, 'the poll read the repo');
  await untilIdle();

  expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
  expect(agent.calls).toHaveLength(2);
  expect(pull()).toMatchObject({ state: 'open', merged: false });
});

it('hands back instead of merging into another base when the PR was retargeted', async () => {
  const ticket = await awaitingMerge();
  github.retargetPullRequest('acme', 'widgets', ticket.prNumber!, 'release');

  const result = await api.mergeTicket(ticket.id);

  expect(result.state).toBe('handback');
  expect(result.handbackReason).toContain('release');
  expect(pull().merged).toBe(false);
  expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
});

it('hands back instead of merging into another base when the PR is retargeted during the policy read', async () => {
  const ticket = await awaitingMerge();
  const hold = github.holdMergePolicy('acme', 'widgets');

  const merging = api.mergeTicket(ticket.id);
  await hold.arrived;
  github.retargetPullRequest('acme', 'widgets', ticket.prNumber!, 'release');
  hold.release();
  const result = await merging;

  expect(result.state).toBe('handback');
  expect(result.handbackReason).toContain('release');
  expect(pull().merged).toBe(false);
  expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
});

// The server comes back with only these Agents connected, on the same data folder.
async function restartWith(agents: ('claude' | 'codex')[], script?: (agent: FakeAgentRunner) => void) {
  await events.close();
  await server.close();
  agent = new FakeAgentRunner({ agents });
  script?.(agent);
  server = createServer({
    env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier: new FakeNotifier(),
  });
  api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  events = await api.events();
  await events.next();
}

it("waits for the authoring Agent, not another tier, when Request changes finds it disconnected", async () => {
  const ticket = await awaitingMerge();
  await restartWith(['codex']);

  await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  await untilIdle();
  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'paused', tier });
  // The user's override still waits for the same tier.
  await api.resumeTicket(ticket.id);
  await untilIdle();
  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'paused', tier });
  expect(agent.calls).toEqual([]);

  // Back with its Agent connected, the Run starts at the authoring tier.
  await restartWith(['claude', 'codex'], (agent) => {
    agent.script('run', ({ cwd }) => {
      commitFile(cwd, 'hello.txt', 'hello, world\n', 'Greet the world');
      return done();
    });
    agent.script('review', () => approve({ door: 'one-way' }));
  });
  await untilTrue(async () => (await api.getTicket(ticket.id)).state === 'awaiting-merge', 'the Ticket is back at the Checkpoint');

  expect(agent.calls[0]).toMatchObject({ mode: 'run', tier, instructions: expect.stringContaining('Say hello to the world.') });
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.tier)).toEqual([tier, tier]);
});

it('restarts an interrupted Request changes Run from the published head after repeated Resumes', async () => {
  const ticket = await awaitingMerge();
  // The Request changes Run commits locally, then the server stops mid-Run.
  agent.script('run', (req) => {
    commitFile(req.cwd, 'unfinished.txt', 'half done\n', 'Unfinished change');
    return hang(req);
  });
  await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  await untilTrue(() => agent.calls.length === 3, 'the Request changes Run started');
  await restartWith(['codex']);
  await untilIdle();
  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'paused', tier });

  // Each Resume still waits for the authoring Agent, and keeps the restart.
  await api.resumeTicket(ticket.id);
  await untilIdle();
  expect((await api.getTicket(ticket.id)).state).toBe('paused');
  await api.resumeTicket(ticket.id);
  await untilIdle();
  expect((await api.getTicket(ticket.id)).state).toBe('paused');

  let unfinished = true;
  await restartWith(['claude', 'codex'], (agent) => {
    agent.script('run', ({ cwd }) => {
      unfinished = existsSync(join(cwd, 'unfinished.txt'));
      commitFile(cwd, 'hello.txt', 'hello, world\n', 'Greet the world');
      return done();
    });
    agent.script('review', () => approve({ door: 'one-way' }));
  });
  await untilTrue(async () => {
    const { state } = await api.getTicket(ticket.id);
    return state === 'awaiting-merge' || state === 'handback';
  }, 'the restarted Run settled');

  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'awaiting-merge', handbackReason: null });
  expect(unfinished).toBe(false);
});

it('reviews the requested changes afresh even with advisory Review switched off', async () => {
  agent.script('run', ({ cwd }) => commitAndFinish(cwd));
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  await api.updateSettings({ repoSettings: { [repo.id]: { advisoryReview: false } } });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'one-way' });
  await until(ticket.id, (t) => t.state === 'awaiting-merge');
  expect((await api.getTicket(ticket.id)).reviews).toEqual([]);
  agent.script('run', ({ cwd }) => {
    commitFile(cwd, 'hello.txt', 'hello, world\n', 'Greet the world');
    return done({ door: 'one-way' });
  });
  agent.script('review', () => approve({ door: 'one-way' }));

  await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
  await until(ticket.id, (t) => t.state === 'reviewing');
  await until(ticket.id, (t) => t.state === 'awaiting-merge');

  expect(agent.calls.map((call) => call.mode)).toEqual(['run', 'run', 'review']);
  expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
});
