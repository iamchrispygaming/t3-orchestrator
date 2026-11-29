import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, ServerEvent } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang, rateLimit, streaming } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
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
  await expect.poll(async () => (await api.getTicket(ticket.id)).state, { timeout: 10_000 }).toBe('merged');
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
  await expect.poll(async () => (await api.getTicket(ticket.id)).state, { timeout: 10_000 }).toBe('merged');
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
  await expect.poll(() => started[0], { timeout: 5_000 }).toBe(interrupted.issueNumber);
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
