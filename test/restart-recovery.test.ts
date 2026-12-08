import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, ServerEvent } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang, rateLimit, streaming } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
let root: string;
let github: FakeGitHub;
let agent: FakeAgentRunner;
let clock: FakeClock;
let server: Server | undefined;
let api: ApiClient;
let events: EventStream | undefined;

beforeEach(async () => {
  root = createTestFolder();
  github = new FakeGitHub();
  github.addRepo('acme', 'widgets', createBareRemote(root));
  agent = new FakeAgentRunner().otherwise('review', () => approve());
  clock = new FakeClock('2026-01-01T09:00:00.000Z');
  await start();
});

afterEach(stop);

async function start() {
  const instance = createServer({
    env: { T3O_DATA_DIR: join(root, 'data') },
    github,
    agentRunner: agent,
    clock,
    notifier: new FakeNotifier(),
  });
  server = instance;
  api = createApiClient((path, init) => Promise.resolve(instance.app.request(path, init)));
  events = await api.events();
  const snapshot = await events.next();
  if (snapshot.type !== 'snapshot') throw new Error('Expected the Ticket snapshot');
  return snapshot.tickets;
}

async function stop() {
  await events?.close();
  await server?.close();
  events = undefined;
  server = undefined;
}

async function untilEvent(match: (event: ServerEvent) => boolean) {
  for (;;) {
    if (match(await events!.next())) return;
  }
}

// Waits until the Ticket is Merged or handed back, so a wrong ending fails at once,
// a slow one only takes longer, and one that can no longer come fails once idle.
async function settledState(id: number) {
  const settled = async () => ['merged', 'handback'].includes((await api.getTicket(id)).state);
  await untilTrue(settled, `Ticket ${id} was Merged or handed back`);
  return (await api.getTicket(id)).state;
}

it('redoes an interrupted Run at the same Model Tier from a fresh worktree', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Add finished.txt.' });
  let worktree = '';
  agent.script('run', (req) => {
    worktree = req.cwd;
    commitFile(req.cwd, 'partial.txt', 'unfinished\n', 'Partial work');
    return hang(req);
  });
  agent.script('run', (req) => {
    expect(existsSync(join(req.cwd, 'partial.txt'))).toBe(false);
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'output' && event.ticketId === ticket.id);
  expect(existsSync(join(worktree, 'partial.txt'))).toBe(true);
  await stop();
  expect(existsSync(join(worktree, 'partial.txt'))).toBe(true);

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  const detail = await api.getTicket(ticket.id);
  expect(detail.branch).toBe(ticket.branch);
  expect(detail.runs.map((run) => [run.tier, run.outcome])).toEqual([
    [tier, 'interrupted'],
    [tier, 'done'],
  ]);
  expect(github.pulls('acme', 'widgets')).toHaveLength(1);
});

it('waits for the interrupted Model Tier when its Agent is near quota at restart', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Finish the work.' });
  const hour = 3_600_000;
  const resetsAt = new Date(clock.now().getTime() + hour);
  const draining = Promise.withResolvers<void>();
  agent.script('run', (req) => {
    commitFile(req.cwd, 'partial.txt', 'unfinished\n', 'Partial work');
    return streaming([rateLimit('claude', 'near-limit', resetsAt)]);
  }, {
    shutdown: async (req) => {
      draining.resolve();
      await hang(req).catch(() => undefined);
    },
  });
  agent.script('run', (req) => {
    expect(existsSync(join(req.cwd, 'partial.txt'))).toBe(false);
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'output' && event.ticketId === ticket.id);
  await draining.promise;
  await stop();

  const snapshot = await start();
  expect(snapshot.find((t) => t.id === ticket.id)).toMatchObject({ state: 'paused', tier });
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['interrupted']);
  clock.advance(hour);
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).runs.map((run) => [run.tier, run.outcome])).toEqual([
    [tier, 'interrupted'],
    [tier, 'done'],
  ]);
});

it('dispatches persisted Ready Tickets in Plan order and within the saved slot limit', async () => {
  for (const number of [1, 13, 12, 21, 30, 31]) {
    github.addIssue('acme', 'widgets', {
      number,
      title: `Ticket ${number}`,
      body: 'Complete the work.',
      ...(number === 31 ? { blockedBy: [30] } : {}),
    });
  }
  github.closeIssue('acme', 'widgets', 30);
  agent.script('run', hang);
  const started: number[] = [];
  const releases = new Map<number, () => void>();
  agent.otherwise('run', async (req) => {
    const issue = Number(basename(req.cwd));
    const gate = Promise.withResolvers<void>();
    releases.set(issue, gate.resolve);
    started.push(issue);
    await Promise.race([gate.promise, hang(req)]);
    commitFile(req.cwd, `issue-${issue}.txt`, 'done\n', `Resolve issue ${issue}`);
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  await api.updateParallelLimits({ claude: 1 });
  const planned = (issueNumber: number) => ({ issueNumber, tier, door: 'two-way' as const });
  const older = await api.registerApprovedPlan({ repoId: repo.id, tickets: [1, 13, 12, 31].map(planned) });
  clock.advance(1000);
  const newer = await api.registerApprovedPlan({ repoId: repo.id, tickets: [planned(21)] });
  const interrupted = older.tickets[0]!;
  const queued = [...older.tickets.slice(1, 3), ...newer.tickets];
  const waiting = older.tickets[3]!;
  await untilEvent((event) => event.type === 'output' && event.ticketId === interrupted.id);
  for (const ticket of queued) expect((await api.getTicket(ticket.id)).state).toBe('ready');
  expect((await api.getTicket(waiting.id)).state).toBe('waiting');
  await stop();

  await start();
  const order = [interrupted, ...queued];
  await untilTrue(() => started.length > 0, 'a Run started');
  expect(started[0]).toBe(interrupted.issueNumber);
  for (const [index, ticket] of order.entries()) {
    await untilEvent((event) => event.type === 'output' && event.ticketId === ticket.id);
    expect(started).toEqual(order.slice(0, index + 1).map((t) => t.issueNumber));
    for (const later of order.slice(index + 1)) expect((await api.getTicket(later.id)).state).toBe('ready');
    releases.get(ticket.issueNumber)!();
  }
  await untilEvent((event) =>
    event.type === 'ticket' && event.ticket.id === newer.tickets[0]!.id && event.ticket.state === 'merged',
  );
  expect(await api.getTicket(waiting.id)).toMatchObject({ state: 'waiting', runs: [] });
});

it('continues a queued Review fix-up after restart and escalates on a second rejection', async () => {
  for (const number of [1, 2]) {
    github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Complete the work.' });
  }
  agent.script('run', (req) => {
    commitFile(req.cwd, 'reviewed.txt', 'original work\n', 'Original work');
    return done();
  });
  const verdict = Promise.withResolvers<void>();
  agent.script('review', async (req) => {
    await Promise.race([verdict.promise, hang(req)]);
    return approve({ verdict: 'changes-needed', findings: 'Cover the first case.' });
  });
  agent.script('run', hang); // Takes the Claude slot while the Codex Review is still in progress.
  agent.script('run', (req) => {
    expect(req.tier).toEqual(tier);
    expect(req.instructions).toContain('Cover the first case.');
    expect(git(req.cwd, 'show', 'HEAD:reviewed.txt')).toBe('original work');
    commitFile(req.cwd, 'fix.txt', 'first case\n', 'Cover the first case');
    return done();
  });
  agent.script('review', (req) => {
    expect(git(req.cwd, 'show', 'HEAD:reviewed.txt')).toBe('original work');
    return approve({ verdict: 'changes-needed', findings: 'Still missing the second case.' });
  });
  agent.otherwise('run', (req) => {
    if (basename(req.cwd) === '2') {
      commitFile(req.cwd, 'other.txt', 'done\n', 'Complete the other Ticket');
      return done();
    }
    expect(req.tier).toEqual({ agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' });
    expect(req.instructions).toContain('Still missing the second case.');
    commitFile(req.cwd, 'finished.txt', 'all cases\n', 'Complete the work');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  await api.updateParallelLimits({ claude: 1 });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'output' && event.ticketId === ticket.id && event.text === 'fake review started');
  const blocker = await api.registerTicket({ repoId: repo.id, issueNumber: 2, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'output' && event.ticketId === blocker.id);
  verdict.resolve();
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'ready');
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['done']);
  await stop();

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  const detail = await api.getTicket(ticket.id);
  expect(detail.runs.map((run) => run.outcome)).toEqual(['done', 'review-rejected', 'done']);
  expect(github.pulls('acme', 'widgets').filter((pr) => pr.head === ticket.branch)).toHaveLength(1);
});

it('redoes an interrupted Review fix-up from the published work at the same tier', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Complete the work.' });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'reviewed.txt', 'original work\n', 'Original work');
    return done();
  });
  agent.script('review', () => approve({ verdict: 'changes-needed', findings: 'Cover the first case.' }));
  agent.script('run', (req) => {
    commitFile(req.cwd, 'partial.txt', 'unfinished\n', 'Partial fix-up');
    return hang(req);
  });
  agent.script('run', (req) => {
    expect(req.instructions).toContain('Cover the first case.');
    expect(git(req.cwd, 'show', 'HEAD:reviewed.txt')).toBe('original work');
    expect(existsSync(join(req.cwd, 'partial.txt'))).toBe(false);
    commitFile(req.cwd, 'fix.txt', 'first case\n', 'Cover the first case');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  const runStarted = (event: ServerEvent) =>
    event.type === 'output' && event.ticketId === ticket.id && event.text === 'fake run started';
  await untilEvent(runStarted);
  await untilEvent(runStarted);
  await stop();

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).runs.map((run) => [run.tier, run.outcome])).toEqual([
    [tier, 'done'],
    [tier, 'interrupted'],
    [tier, 'done'],
  ]);
});

it('keeps Awaiting merge, Handback and Paused Tickets and their worktrees across restart', async () => {
  for (const number of [1, 2, 3]) {
    github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Complete the work.' });
  }
  const worktrees: string[] = [];
  agent.script('run', (req) => {
    worktrees.push(req.cwd);
    commitFile(req.cwd, 'work.txt', 'awaiting merge\n', 'Complete the work');
    return done();
  });
  agent.script('run', (req) => {
    worktrees.push(req.cwd);
    commitFile(req.cwd, 'work.txt', 'handed back\n', 'Partial work');
    return done({ status: 'cannot', reason: 'Missing specification.' });
  });
  agent.script('run', (req) => {
    worktrees.push(req.cwd);
    commitFile(req.cwd, 'work.txt', 'paused\n', 'Partial work');
    return streaming([rateLimit('claude', 'rejected', new Date(clock.now().getTime() + 3_600_000))]);
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const checkpoint = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'one-way' });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === checkpoint.id && event.ticket.state === 'awaiting-merge');
  const handedBack = await api.registerTicket({
    repoId: repo.id, issueNumber: 2, tier: { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' }, door: 'two-way',
  });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === handedBack.id && event.ticket.state === 'handback');
  const paused = await api.registerTicket({ repoId: repo.id, issueNumber: 3, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === paused.id && event.ticket.state === 'paused');
  const ids = [checkpoint.id, handedBack.id, paused.id];
  const details = () => Promise.all(ids.map(async (id) => {
    const { output: _liveOutput, ...persisted } = await api.getTicket(id);
    return persisted;
  }));
  const before = await details();
  await stop();

  const snapshot = await start();
  expect(snapshot.map((ticket) => ticket.state)).toEqual(['awaiting-merge', 'handback', 'paused']);
  expect(await details()).toEqual(before);
  expect(worktrees.map((cwd) => git(cwd, 'show', 'HEAD:work.txt'))).toEqual(['awaiting merge', 'handed back', 'paused']);
});

it('restarts a stopped Review on the same PR head and Model Tier', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Complete the work.' });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'reviewed.txt', 'ready for review\n', 'Complete the work');
    return done();
  });
  let head = '';
  const reviewerStarted = Promise.withResolvers<void>();
  agent.script('review', (req) => {
    head = git(req.cwd, 'rev-parse', 'HEAD');
    reviewerStarted.resolve();
    return hang(req);
  });
  agent.script('review', (req) => {
    expect(git(req.cwd, 'rev-parse', 'HEAD')).toBe(head);
    expect(req.instructions).toContain(head);
    return approve();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilEvent((event) =>
    event.type === 'output' && event.ticketId === ticket.id && event.text === 'fake review started',
  );
  await reviewerStarted.promise;
  const before = await api.getTicket(ticket.id);
  expect(before.state).toBe('reviewing');
  expect(before.reviews).toHaveLength(1);
  await api.updateSettings({ ladder: [tier, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }] });
  await stop();

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  const after = await api.getTicket(ticket.id);
  expect(after.runs).toEqual(before.runs);
  expect(after.prNumber).toBe(before.prNumber);
  expect(after.reviews).toHaveLength(2);
  expect(after.reviews[0]).toMatchObject({ endedAt: expect.any(String), verdict: null });
  expect(after.reviews[1]).toMatchObject({ tier: before.reviews[0]!.tier, verdict: 'approve' });
  expect(github.pulls('acme', 'widgets')[0]?.comments).toHaveLength(1);
});

it('keeps a handed-back Review fix-up handed back after restart and retries without its findings', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Complete the work.' });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'reviewed.txt', 'original work\n', 'Original work');
    return done();
  });
  agent.script('review', () => approve({ verdict: 'changes-needed', findings: 'Cover the first case.' }));
  agent.script('run', hang);
  agent.script('run', (req) => {
    expect(req.instructions).not.toContain('Cover the first case.');
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  const runStarted = (event: ServerEvent) =>
    event.type === 'output' && event.ticketId === ticket.id && event.text === 'fake run started';
  await untilEvent(runStarted);
  await untilEvent(runStarted);
  expect(await api.stopTicket(ticket.id)).toMatchObject({ state: 'handback' });
  const before = await api.getTicket(ticket.id);
  await stop();

  const snapshot = await start();
  expect(snapshot.find((t) => t.id === ticket.id)).toMatchObject({ state: 'handback', handbackReason: 'The user stopped the Run.' });
  const { output: _before, ...persisted } = before;
  const { output: _after, ...restarted } = await api.getTicket(ticket.id);
  expect(restarted).toEqual(persisted);
  expect(agent.calls).toHaveLength(3);

  await api.retryTicket(ticket.id, tier);
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).runs.map((run) => run.outcome)).toEqual(['done', 'stopped', 'done']);
});

it('hands back a restarted Review whose PR closes, and does not review it again after another restart', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Complete the work.' });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'reviewed.txt', 'ready for review\n', 'Complete the work');
    return done();
  });
  agent.script('review', hang);
  const restartedReview = Promise.withResolvers<void>();
  const reviewStopped = Promise.withResolvers<void>();
  agent.script('review', (req) => {
    restartedReview.resolve();
    return hang(req);
  }, { shutdown: async () => reviewStopped.resolve() });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilEvent((event) =>
    event.type === 'output' && event.ticketId === ticket.id && event.text === 'fake review started',
  );
  await stop();

  await start();
  await restartedReview.promise;
  const { prNumber } = await api.getTicket(ticket.id);
  github.closePullRequest('acme', 'widgets', prNumber!);
  clock.advance(GITHUB_POLL_INTERVAL_MS);
  await reviewStopped.promise;
  expect(await settledState(ticket.id)).toBe('handback');
  const handedBack = await api.getTicket(ticket.id);
  expect(handedBack.handbackReason).toBe('The pull request was closed without merging.');
  expect(handedBack.reviews.map((review) => review.endedAt)).toEqual([expect.any(String), expect.any(String)]);
  await stop();

  const snapshot = await start();
  expect(snapshot.find((t) => t.id === ticket.id)).toMatchObject({ state: 'handback' });
  expect(agent.calls.filter((call) => call.mode === 'review')).toHaveLength(2);
  expect(github.pulls('acme', 'widgets')).toMatchObject([{ merged: false }]);
});

it('starts a re-routed Ready Ticket once, in its prepared worktree, after restart', async () => {
  const codex: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
  for (const number of [1, 2]) {
    github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Keep Codex busy.' });
  }
  github.addIssue('acme', 'widgets', {
    number: 3, title: 'Ticket 3', body: 'Use the notes.', labels: ['model:codex:gpt-6.2-sol/low'],
  });
  // Both Codex slots stay busy until the server stops.
  agent.script('run', hang);
  agent.script('run', hang);
  const started: { cwd: string; notes: string; untracked: string }[] = [];
  agent.otherwise('run', (req) => {
    if (basename(req.cwd) === '3') {
      started.push({
        cwd: req.cwd,
        notes: readFileSync(join(req.cwd, 'notes.txt'), 'utf8'),
        untracked: git(req.cwd, 'ls-files', '--others', '--exclude-standard'),
      });
    }
    commitFile(req.cwd, `issue-${basename(req.cwd)}.txt`, 'done\n', 'Complete the work');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  for (const issueNumber of [1, 2]) await api.registerTicket({ repoId: repo.id, issueNumber, tier: codex, door: 'two-way' });
  await untilTrue(() => agent.calls.filter((call) => call.mode === 'run').length === 2, 'both Codex slots are busy');
  // Prepared on Claude, re-routed by its label to Codex, whose slots are full: back to Ready.
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 3, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'running');
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'ready');
  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'ready', runs: [] });
  const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '3');
  expect(git(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(ticket.branch);
  writeFileSync(join(worktree, 'notes.txt'), 'local work\n');
  await stop();

  await start(); // the restart frees the slots; no API command follows
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).runs.map((run) => [run.tier, run.outcome])).toEqual([[codex, 'done']]);
  expect(started).toEqual([{ cwd: worktree, notes: 'local work\n', untracked: 'notes.txt' }]);
});

it("never starts in another checkout that took a prepared worktree's path; that checkout is set aside", async () => {
  const codex: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
  for (const number of [1, 2]) github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Keep Codex busy.' });
  github.addIssue('acme', 'widgets', { number: 3, title: 'Ticket 3', body: 'Do it.', labels: ['model:codex:gpt-6.2-sol/low'] });
  agent.script('run', hang);
  agent.script('run', hang);
  const started: { cwd: string; files: string[] }[] = [];
  agent.otherwise('run', (req) => {
    if (basename(req.cwd) === '3') started.push({ cwd: req.cwd, files: readdirSync(req.cwd).sort() });
    commitFile(req.cwd, `issue-${basename(req.cwd)}.txt`, 'done\n', 'Complete the work');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  for (const issueNumber of [1, 2]) await api.registerTicket({ repoId: repo.id, issueNumber, tier: codex, door: 'two-way' });
  await untilTrue(() => agent.calls.filter((call) => call.mode === 'run').length === 2, 'both Codex slots are busy');
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 3, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'running');
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'ready');
  const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '3');
  expect(existsSync(join(worktree, '.git'))).toBe(true);
  await stop();
  // The prepared worktree is moved away by hand and the user's own checkout takes its
  // path: the clone still lists the old path for the Ticket's branch.
  renameSync(worktree, `${worktree}-moved`);
  mkdirSync(worktree);
  git(worktree, 'init', '-q', '-b', ticket.branch);
  writeFileSync(join(worktree, 'mine.txt'), 'my own work\n');

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  expect(started).toEqual([{ cwd: worktree, files: ['.git', 'README.md'] }]);
  expect(readFileSync(join(`${worktree}.orphaned-1`, 'mine.txt'), 'utf8')).toBe('my own work\n');
});

it("never reuses a copied .git pointer to a worktree git has moved elsewhere", async () => {
  const codex: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
  for (const number of [1, 2]) github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Keep Codex busy.' });
  github.addIssue('acme', 'widgets', { number: 3, title: 'Ticket 3', body: 'Do it.', labels: ['model:codex:gpt-6.2-sol/low'] });
  agent.script('run', hang);
  agent.script('run', hang);
  const started: string[] = [];
  agent.otherwise('run', (req) => {
    if (basename(req.cwd) === '3') started.push(req.cwd);
    commitFile(req.cwd, `issue-${basename(req.cwd)}.txt`, 'done\n', 'Complete the work');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  for (const issueNumber of [1, 2]) await api.registerTicket({ repoId: repo.id, issueNumber, tier: codex, door: 'two-way' });
  await untilTrue(() => agent.calls.filter((call) => call.mode === 'run').length === 2, 'both Codex slots are busy');
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 3, tier, door: 'two-way' });
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'running');
  await untilEvent((event) => event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === 'ready');
  const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '3');
  await stop();
  // git moves the worktree elsewhere; its `.git` pointer file is copied back to the old path.
  const moved = join(root, 'moved-3');
  git(join(root, 'data', 'repos', 'acme', 'widgets', 'git'), 'worktree', 'move', worktree, moved);
  mkdirSync(worktree);
  copyFileSync(join(moved, '.git'), join(worktree, '.git'));
  const before = { status: git(moved, 'status', '--porcelain'), head: git(moved, 'rev-parse', 'HEAD') };

  await start();
  await untilTrue(() => existsSync(`${worktree}.orphaned-1`), 'the copied pointer is set aside');
  await untilIdle();
  // Nothing staged or committed through the copied pointer.
  expect({ status: git(moved, 'status', '--porcelain'), head: git(moved, 'rev-parse', 'HEAD') }).toEqual(before);
});

it('gives a persisted Ready Ticket with no prepared worktree a fresh one after restart', async () => {
  for (const number of [1, 2]) {
    github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: 'Complete the work.' });
  }
  agent.script('run', hang); // keeps the one Claude slot busy until the server stops
  const started: { cwd: string; files: string[]; head: string }[] = [];
  agent.otherwise('run', (req) => {
    if (basename(req.cwd) === '2') {
      started.push({ cwd: req.cwd, files: readdirSync(req.cwd).sort(), head: git(req.cwd, 'log', '-1', '--format=%s') });
    }
    commitFile(req.cwd, `issue-${basename(req.cwd)}.txt`, 'done\n', 'Complete the work');
    return done();
  });

  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  await api.updateParallelLimits({ claude: 1 });
  await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'two-way' });
  await untilTrue(() => agent.calls.some((call) => call.mode === 'run'), 'the Claude slot is busy');
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 2, tier, door: 'two-way' });
  expect(await api.getTicket(ticket.id)).toMatchObject({ state: 'ready', runs: [] });
  const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', '2');
  expect(existsSync(worktree)).toBe(false);
  await stop();
  // While stopped, the default branch moves on, and a crash during setup left a folder
  // at the Ticket's worktree path that git does not know as a worktree.
  const seed = join(root, 'seed');
  commitFile(seed, 'CHANGELOG.md', 'newer\n', 'Move main on');
  git(seed, 'push', join(root, 'remote.git'), 'main');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'leftover.txt'), 'half-made checkout\n');

  await start();
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).runs.map((run) => [run.tier, run.outcome])).toEqual([[tier, 'done']]);
  expect(started).toEqual([{ cwd: worktree, files: ['.git', 'CHANGELOG.md', 'README.md'], head: 'Move main on' }]);
  // The leftover folder is set aside beside it, never deleted: it may hold the user's work.
  expect(readFileSync(join(`${worktree}.orphaned-1`, 'leftover.txt'), 'utf8')).toBe('half-made checkout\n');
});

// An approved Two-way merge waiting on the door is saved, so polling resumes it after a restart.
async function untilState(id: number, state: string) {
  await untilTrue(async () => (await api.getTicket(id)).state === state, `Ticket ${id} was ${state}`);
}

it('merges a Ticket held at the Checkpoint only by its planned One-way label once a poll after restart records Two-way', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Add finished.txt.', labels: ['door:one-way'] });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done();
  });
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'one-way' });
  await untilState(ticket.id, 'awaiting-merge');
  await stop();

  github.setLabels('acme', 'widgets', 1, ['door:two-way']);
  await start(); // its first poll records door:two-way
  expect(await settledState(ticket.id)).toBe('merged');
  expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: true });
});

it.each([
  ['the Agent', { run: 'one-way', review: 'two-way' }],
  ['the reviewer', { run: 'two-way', review: 'one-way' }],
] as const)('keeps a Ticket at the Checkpoint after restart when %s called One-way, though its label turns Two-way', async (_who, calls) => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Add finished.txt.', labels: ['door:one-way'] });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done({ door: calls.run });
  });
  agent.script('review', () => approve({ door: calls.review }));
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'one-way' });
  await untilState(ticket.id, 'awaiting-merge');
  await stop();

  github.setLabels('acme', 'widgets', 1, ['door:two-way']);
  await start(); // its first poll records door:two-way
  await untilTrue(async () => (await api.getTicket(ticket.id)).door === 'two-way', 'the poll recorded door:two-way');
  await untilIdle();
  expect((await api.getTicket(ticket.id)).state).toBe('awaiting-merge');
  expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
});

it('decides a merge deferred in Reviewing by conflicting door observations on the first poll after restart', async () => {
  github.addIssue('acme', 'widgets', { number: 1, title: 'Ticket 1', body: 'Add finished.txt.', labels: ['door:one-way'] });
  agent.script('run', (req) => {
    commitFile(req.cwd, 'finished.txt', 'done\n', 'Finish the Ticket');
    return done();
  });
  agent.script('review', () => {
    github.setLabels('acme', 'widgets', 1, ['door:two-way']); // loosened, not polled yet
    return approve();
  });
  const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
  const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 1, tier, door: 'one-way' });
  await untilTrue(async () => (await api.getTicket(ticket.id)).reviews.some((r) => r.verdict === 'approve'), 'the Review approved');
  await untilIdle();
  expect((await api.getTicket(ticket.id)).state).toBe('reviewing'); // the fresh read disagreed with the stored door
  await stop();

  await start(); // its first poll sees the issue
  expect(await settledState(ticket.id)).toBe('merged');
  expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1); // decided by the poll, not a new Review
});
