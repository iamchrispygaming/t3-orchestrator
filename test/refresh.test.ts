// Refresh (#31): when the default branch moves under an open PR, a plain rebase
// first; a Refresh (same Model Tier, fresh from the latest default branch, then a
// new Review) only on conflict; two conflicting Refreshes in a row hand back.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { Door, ModelTier } from '../src/shared/api.ts';
import { createApiClient, type ApiClient } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { untilIdle } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const haiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const BRANCH = 't3o/7-add-a-greeting-file';
type TicketDetail = Awaited<ReturnType<ApiClient['getTicket']>>;

describe('Refresh when the default branch moves', () => {
  let root: string;
  let remote: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let server: Server;
  let api: ApiClient;
  let runHeads: string[]; // the commit each Run started from

  beforeEach(() => {
    root = createTestFolder();
    github = new FakeGitHub();
    remote = createBareRemote(root);
    github.addRepo('acme', 'widgets', remote);
    github.addIssue('acme', 'widgets', { number: 7, title: 'Add a greeting file', body: 'Write hello.txt.' });
    agent = new FakeAgentRunner();
    runHeads = [];
    agent.otherwise('run', (req) => {
      runHeads.push(git(req.cwd, 'rev-parse', 'HEAD'));
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done({ door: 'one-way' });
    });
    agent.otherwise('review', () => approve({ door: 'one-way' }));
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, log: () => {} });
    api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  });

  afterEach(async () => {
    await server.close();
  });

  async function poll() {
    await untilIdle();
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await untilIdle();
  }

  async function until(id: number, test: (t: TicketDetail) => boolean, what: string) {
    await vi.waitFor(async () => {
      const ticket = await api.getTicket(id);
      if (!test(ticket)) throw new Error(`waiting until ${what}; now ${ticket.state}`);
    }, { timeout: 15_000 });
  }

  async function register(door: Door) {
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    return api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door });
  }

  const remoteHead = (ref: string) => git(remote, 'rev-parse', `refs/heads/${ref}`);
  const contains = (ancestor: string, ref: string) => {
    try {
      git(remote, 'merge-base', '--is-ancestor', ancestor, `refs/heads/${ref}`);
      return true;
    } catch {
      return false;
    }
  };
  const fileOnBranch = (file: string) => git(remote, 'show', `refs/heads/${BRANCH}:${file}`);

  it('rebases cleanly at the Checkpoint: branch force-pushed, approval kept, no new Run or Review', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    const before = await api.getTicket(ticket.id);
    const oldHead = remoteHead(BRANCH);

    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    await poll();

    await vi.waitFor(() => expect(contains(tip, BRANCH)).toBe(true), { timeout: 15_000 });
    expect(remoteHead(BRANCH)).not.toBe(oldHead);
    expect(fileOnBranch('hello.txt')).toBe('hello');
    const after = await api.getTicket(ticket.id);
    expect(after.state).toBe('awaiting-merge');
    expect(after.runs).toHaveLength(1);
    expect(after.reviews).toEqual(before.reviews);
    expect(github.pulls('acme', 'widgets')).toHaveLength(1);
  });

  it('pushes a clean rebase on the next tick when its push failed before reaching GitHub', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    const oldHead = remoteHead(BRANCH);
    const clone = join(root, 'data', 'repos', 'acme', 'widgets', 'git');
    git(clone, 'config', 'remote.origin.pushurl', join(root, 'unreachable.git'));

    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    await poll();
    expect(remoteHead(BRANCH)).toBe(oldHead); // the push never got there
    // ...though the local branch was rebased already.
    expect(() => git(clone, 'merge-base', '--is-ancestor', tip, `refs/heads/${BRANCH}`)).not.toThrow();

    git(clone, 'config', '--unset', 'remote.origin.pushurl');
    await poll();

    await vi.waitFor(() => expect(contains(tip, BRANCH)).toBe(true), { timeout: 15_000 });
    expect(fileOnBranch('hello.txt')).toBe('hello');
    const after = await api.getTicket(ticket.id);
    expect(after.state).toBe('awaiting-merge');
    expect(after.runs).toHaveLength(1);
  });

  it('rebases again from the published head when the default branch moved on after a failed push', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    const clone = join(root, 'data', 'repos', 'acme', 'widgets', 'git');
    git(clone, 'config', 'remote.origin.pushurl', join(root, 'unreachable.git'));
    github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    await poll();

    git(clone, 'config', '--unset', 'remote.origin.pushurl');
    const tip = github.moveDefaultBranch('acme', 'widgets', 'more.txt', 'more\n');
    await poll();

    await vi.waitFor(() => expect(contains(tip, BRANCH)).toBe(true), { timeout: 15_000 });
    expect(fileOnBranch('hello.txt')).toBe('hello');
    expect(git(remote, 'rev-list', '--count', `refs/heads/main..refs/heads/${BRANCH}`)).toBe('1');
    expect((await api.getTicket(ticket.id))).toMatchObject({ state: 'awaiting-merge', runs: [expect.anything()] });
  });

  it('rebases an approved Two-way PR left behind under strict checks, then merges it once CI is green', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'squash', requiresApproval: false, strict: true });
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent.script('review', async () => {
      reviewing.resolve();
      await release.promise;
      return approve();
    });
    const ticket = await register('two-way');
    await reviewing.promise;
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    release.resolve();

    await until(ticket.id, (t) => t.state === 'merged', 'merged');
    const merged = await api.getTicket(ticket.id);
    expect(merged.runs).toHaveLength(1);
    expect(merged.reviews).toHaveLength(1); // the approval was kept
    expect(contains(tip, BRANCH)).toBe(true);
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true });
  });

  it('rebases an approved Two-way PR left behind without strict checks before merging it', async () => {
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent.script('review', async () => {
      reviewing.resolve();
      await release.promise;
      return approve();
    });
    const ticket = await register('two-way');
    await reviewing.promise;
    const stale = remoteHead(BRANCH);
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    release.resolve();

    await until(ticket.id, (t) => t.state === 'merged', 'merged');
    const merged = await api.getTicket(ticket.id);
    expect(merged.runs).toHaveLength(1);
    expect(merged.reviews).toHaveLength(1); // the approval was kept
    expect(remoteHead(BRANCH)).not.toBe(stale);
    expect(contains(tip, BRANCH)).toBe(true);
    expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true });
  });

  it('retries the push of a clean rebase after an approved Two-way Review, then merges', async () => {
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent.script('review', async () => {
      reviewing.resolve();
      await release.promise;
      return approve();
    });
    const ticket = await register('two-way');
    await reviewing.promise;
    const stale = remoteHead(BRANCH);
    const clone = join(root, 'data', 'repos', 'acme', 'widgets', 'git');
    git(clone, 'config', 'remote.origin.pushurl', join(root, 'unreachable.git'));
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    release.resolve();
    await untilIdle();
    expect(remoteHead(BRANCH)).toBe(stale); // the push never got there
    expect((await api.getTicket(ticket.id)).state).toBe('reviewing');

    git(clone, 'config', '--unset', 'remote.origin.pushurl');
    await poll();
    await poll(); // the retry comes after a minute's backoff

    await until(ticket.id, (t) => t.state === 'merged', 'merged');
    const merged = await api.getTicket(ticket.id);
    expect(merged.runs).toHaveLength(1);
    expect(merged.reviews).toHaveLength(1); // the approval was kept
    expect(contains(tip, BRANCH)).toBe(true);
  });

  it('keeps retrying the approved merge when GitHub also fails the first retry', async () => {
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent.script('review', async () => {
      reviewing.resolve();
      await release.promise;
      return approve();
    });
    const ticket = await register('two-way');
    await reviewing.promise;
    const clone = join(root, 'data', 'repos', 'acme', 'widgets', 'git');
    git(clone, 'config', 'remote.origin.pushurl', join(root, 'unreachable.git'));
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    release.resolve();
    await untilIdle();
    git(clone, 'config', '--unset', 'remote.origin.pushurl');

    github.failNext('getPullRequestChecks'); // the first retry's CI read times out
    await poll();
    await poll(); // the first retry, after a minute
    expect((await api.getTicket(ticket.id)).state).toBe('reviewing');
    for (let tick = 0; tick < 4; tick++) await poll(); // the next, after a growing backoff

    await until(ticket.id, (t) => t.state === 'merged', 'merged');
    expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
    expect(contains(tip, BRANCH)).toBe(true);
  });

  it('starts a Refresh on conflict: same tier, from the latest default branch, then a new Review', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');

    const tip = github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'hello from main\n');
    await poll();

    await until(ticket.id, (t) => t.runs.length === 2 && t.state === 'awaiting-merge' && t.reviews.length === 2, 'the Refresh is reviewed');
    const after = await api.getTicket(ticket.id);
    expect(after.tier).toEqual(haiku);
    expect(after.runs.map((r) => r.tier)).toEqual([haiku, haiku]);
    expect(runHeads[1]).toBe(tip); // fresh from the latest default branch
    expect(contains(tip, BRANCH)).toBe(true);
    expect(github.pulls('acme', 'widgets')).toHaveLength(1); // the same PR
  });

  it('notices a direct push to the default branch that left every issue and PR unchanged', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    await poll();
    await poll(); // every change so far is reconciled
    const reads = () => github.calls.filter((c) => c.method === 'readRepo').length;
    const before = reads();

    const tip = github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'hello from main\n');
    await poll();

    await until(ticket.id, (t) => t.runs.length === 2 && t.state === 'awaiting-merge' && t.reviews.length === 2, 'the Refresh is reviewed');
    expect(runHeads[1]).toBe(tip);
    expect(reads()).toBe(before); // seen without a changed poll
  });

  it('hands back after two conflicting Refreshes in a row', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');

    for (const [runs, version] of [[2, 'one'], [3, 'two']] as const) {
      github.moveDefaultBranch('acme', 'widgets', 'hello.txt', `main ${version}\n`);
      await poll();
      await until(ticket.id, (t) => t.runs.length === runs && t.state === 'awaiting-merge' && t.reviews.length === runs, `Refresh ${runs - 1} is reviewed`);
    }
    github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'main three\n');
    await poll();

    await until(ticket.id, (t) => t.state === 'handback', 'the Handback');
    const after = await api.getTicket(ticket.id);
    expect(after.runs).toHaveLength(3);
    expect(after.tier).toEqual(haiku);
    expect(after.handbackReason).toMatch(/Refresh/);
  });

  it('starts the count again at a new tier: an Escalation after a Refresh ends the streak', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    agent.script('run', () => done({ status: 'failed', reason: 'The Refresh broke the build.' }));

    github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'main one\n');
    await poll();
    // The Refresh fails and escalates; the new tier's Run is reviewed.
    await until(ticket.id, (t) => t.runs.length === 3 && t.state === 'awaiting-merge' && t.reviews.length === 2, 'the escalated Run is reviewed');
    const escalated = (await api.getTicket(ticket.id)).tier;
    expect(escalated).not.toEqual(haiku);

    for (const [runs, version] of [[4, 'two'], [5, 'three']] as const) {
      github.moveDefaultBranch('acme', 'widgets', 'hello.txt', `main ${version}\n`);
      await poll();
      await until(ticket.id, (t) => t.state === 'handback' ||
        (t.runs.length === runs && t.state === 'awaiting-merge' && t.reviews.length === runs - 1), `Refresh at the new tier, ${runs} Runs`);
      expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
    }
    expect((await api.getTicket(ticket.id)).runs.slice(2).map((r) => r.tier)).toEqual([escalated, escalated, escalated]);
  });

  it('keeps the Refresh count across a restart while the default branch stays put', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    for (const [runs, version] of [[2, 'one'], [3, 'two']] as const) {
      github.moveDefaultBranch('acme', 'widgets', 'hello.txt', `main ${version}\n`);
      await poll();
      await until(ticket.id, (t) => t.runs.length === runs && t.state === 'awaiting-merge' && t.reviews.length === runs, `Refresh ${runs - 1} is reviewed`);
    }

    await untilIdle();
    await server.close();
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, log: () => {} });
    api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    await poll(); // the default branch hasn't moved: nothing to rebase
    await poll();

    github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'main three\n');
    await poll();

    await until(ticket.id, (t) => t.state === 'handback', 'the Handback');
    const after = await api.getTicket(ticket.id);
    expect(after.runs).toHaveLength(3);
    expect(after.handbackReason).toMatch(/Refresh/);
  });

  it('counts only Refreshes in a row: a clean rebase in between starts the count again', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');

    const moves = [['hello.txt', 'main one'], ['other.txt', 'clean'], ['hello.txt', 'main two'], ['hello.txt', 'main three']];
    let runs = 1;
    for (const [file, content] of moves) {
      github.moveDefaultBranch('acme', 'widgets', file!, `${content}\n`);
      await poll();
      if (file === 'hello.txt') runs++;
      await until(ticket.id, (t) => t.runs.length === runs && t.state === 'awaiting-merge' && t.reviews.length === runs, `${runs} Runs reviewed`);
      await vi.waitFor(() => expect(contains(remoteHead('main'), BRANCH)).toBe(true), { timeout: 15_000 });
    }

    expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
    expect(readFileSync(join(root, 'data', 'repos', 'acme', 'widgets', 'work', '7', 'hello.txt'), 'utf8')).toBe('hello\n');
  });

  // An approved Two-way Ticket left behind its base, reviewed with the Review held
  // until the default branch has moved.
  async function approvedBehind() {
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const reviewing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    agent.script('review', async () => {
      reviewing.resolve();
      await release.promise;
      return approve();
    });
    const ticket = await register('two-way');
    await reviewing.promise;
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    return { ticket, tip, release: () => release.resolve() };
  }

  it('retries the merge decision on the rebased head when its first read fails after a clean push', async () => {
    const { ticket, tip, release } = await approvedBehind();
    // The first decision's CI read passes; the one on the rebased head times out.
    const read = github.getPullRequestChecks.bind(github);
    let calls = 0;
    vi.spyOn(github, 'getPullRequestChecks').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('GitHub getPullRequestChecks failed: timed out');
      return read(...args);
    });
    release();
    await untilIdle();
    expect(contains(tip, BRANCH)).toBe(true); // the clean rebase was pushed
    expect((await api.getTicket(ticket.id)).state).toBe('reviewing');

    for (let tick = 0; tick < 4; tick++) await poll();

    await until(ticket.id, (t) => t.state === 'merged', 'merged');
    expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
  });

  it('backs off between merge retries while the rebase push keeps failing', async () => {
    const { ticket, release } = await approvedBehind();
    const clone = join(root, 'data', 'repos', 'acme', 'widgets', 'git');
    git(clone, 'config', 'remote.origin.pushurl', join(root, 'unreachable.git'));
    release();
    await untilIdle();
    const decisions = () => github.calls.filter((c) => c.method === 'getMergePolicy').length;
    const before = decisions();

    for (let tick = 0; tick < 60; tick++) await poll(); // 30 minutes

    // 1, 2, 4, 8, 15 minutes apart: at most a handful of decisions, not one every 30 s.
    expect(decisions() - before).toBeLessThanOrEqual(14);
    expect((await api.getTicket(ticket.id)).state).toBe('reviewing');
  });

  it('keeps a Request changes made while the poll reads the default branch', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'hello from main\n'); // a conflict
    const { RepoWorkspace } = await import('../src/server/workspace.ts');
    const remoteHeadOf = RepoWorkspace.prototype.remoteHead;
    vi.spyOn(RepoWorkspace.prototype, 'remoteHead').mockImplementationOnce(async function (this: InstanceType<typeof RepoWorkspace>, branch) {
      await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
      return remoteHeadOf.call(this, branch);
    });

    await poll();
    await until(ticket.id, (t) => t.runs.length === 2 && t.state !== 'running', 'the Request changes Run ends');

    const runs = agent.calls.filter((c) => c.mode === 'run');
    expect(runs).toHaveLength(2);
    expect(runs[1]!.instructions).toContain('Say hello to the world.');
  });

  it('leaves a requested fix under Review alone when the poll listed the Ticket before it', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    github.moveDefaultBranch('acme', 'widgets', 'hello.txt', 'hello from main\n'); // a conflict
    const reviewing = Promise.withResolvers<void>();
    const releaseReview = Promise.withResolvers<void>();
    agent.script('run', (req) => {
      commitFile(req.cwd, 'world.txt', 'world\n', 'Greet the world');
      return done({ door: 'one-way' });
    });
    agent.script('review', async () => {
      reviewing.resolve();
      await releaseReview.promise;
      return approve({ door: 'one-way' });
    });
    const { RepoWorkspace } = await import('../src/server/workspace.ts');
    const remoteHeadOf = RepoWorkspace.prototype.remoteHead;
    vi.spyOn(RepoWorkspace.prototype, 'remoteHead').mockImplementationOnce(async function (this: InstanceType<typeof RepoWorkspace>, branch) {
      // The user asks for changes, and the fix is published and under Review, all
      // while the poll reads the default branch.
      await api.requestChanges(ticket.id, { feedback: 'Say hello to the world.' });
      await reviewing.promise;
      return remoteHeadOf.call(this, branch);
    });

    await poll();
    releaseReview.resolve();
    await until(ticket.id, (t) => t.state === 'awaiting-merge' && t.reviews.length === 2, 'the requested fix is reviewed');

    expect(agent.calls.filter((c) => c.mode === 'run')).toHaveLength(2); // no Refresh Run
    expect(fileOnBranch('world.txt')).toBe('world');
  });

  it('merges from the dashboard after a clean rebase that was being pushed, not a Handback', async () => {
    const ticket = await register('one-way');
    await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
    const tip = github.moveDefaultBranch('acme', 'widgets', 'other.txt', 'unrelated\n');
    const { RepoWorkspace } = await import('../src/server/workspace.ts');
    const pushOf = RepoWorkspace.prototype.push;
    let merging: Promise<unknown> | undefined;
    vi.spyOn(RepoWorkspace.prototype, 'push').mockImplementationOnce(function (this: InstanceType<typeof RepoWorkspace>, branch, expected) {
      merging = api.mergeTicket(ticket.id); // the user clicks Merge while the rebase is pushed
      return pushOf.call(this, branch, expected);
    });

    const merges = vi.spyOn(github, 'mergePullRequest');

    await poll();
    await vi.waitFor(() => expect(merging).toBeDefined(), { timeout: 15_000 });
    await merging;

    const after = await api.getTicket(ticket.id);
    expect(after).toMatchObject({ state: 'merged', handbackReason: null });
    expect(contains(tip, BRANCH)).toBe(true);
    // The rebased head was merged, not the one behind the default branch.
    expect(merges.mock.calls.map((call) => call[4])).toEqual([remoteHead(BRANCH)]);
  });
});
