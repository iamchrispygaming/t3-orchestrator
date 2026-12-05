import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RunEvent } from '../src/server/agent-runner.ts';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { NeedsYou, PlanDraft, ServerEvent } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, drafted, FakeAgentRunner, round } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGhAuth } from './support/fake-gh-auth.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const haiku = { agent: 'claude', model: 'haiku', effort: 'medium' } as const;
const BATCH_MS = 30_000;
const DASHBOARD = 'http://localhost/';

const draft: PlanDraft = {
  spec: { title: 'Greetings', body: 'Say hello.' },
  tickets: [{ key: 'T1', title: 'Add hello.txt', body: 'Write hello.txt.', tier: haiku, tierReason: 'Small.', door: 'two-way', blockedBy: [] }],
};

let root: string;
let github: FakeGitHub;
let agent: FakeAgentRunner;
let clock: FakeClock;
let notifier: FakeNotifier;
let ghAuth: FakeGhAuth | undefined;
let server: Server;
let api: ApiClient;
let events: EventStream;
let latest: NeedsYou;
let repoId: number;

beforeEach(() => {
  root = createTestFolder();
  github = new FakeGitHub();
  github.addRepo('acme', 'widgets', createBareRemote(root));
  for (const number of [7, 8]) github.addIssue('acme', 'widgets', { number, title: `Issue ${number}`, body: 'Write hello.txt.' });
  agent = new FakeAgentRunner();
  clock = new FakeClock();
  notifier = new FakeNotifier();
  ghAuth = undefined;
});

afterEach(async () => {
  await events?.close();
  await server?.close();
});

async function start(initialQuota?: Extract<RunEvent, { type: 'rate-limit' }>) {
  server = createServer(
    { env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier, ...(ghAuth ? { ghAuth } : {}) },
    initialQuota,
  );
  api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  repoId = (await api.addTargetRepo({ owner: 'acme', name: 'widgets' })).id;
  events = await api.events();
  const snapshot = await events.next();
  if (snapshot.type !== 'snapshot') throw new Error('the stream did not start with a snapshot');
  latest = snapshot.needsYou;
  // Keeps `latest` at the last Needs-you state pushed over SSE.
  const stream = events;
  void (async () => {
    for (;;) {
      const event: ServerEvent | null = await stream.next().catch(() => null);
      if (!event) return;
      if (event.type === 'needs-you') latest = event.needsYou;
    }
  })();
}

// Waits until the Needs-you state pushed over SSE satisfies `predicate`; fails once the
// server is idle without it.
async function needsYou(predicate: (state: NeedsYou) => boolean): Promise<NeedsYou> {
  await untilTrue(() => predicate(latest), 'the pushed Needs-you state matched');
  return latest;
}

const handBack = () => agent.script('run', () => done({ status: 'needs-permission', reason: 'Need a secret' }));

function succeeds() {
  agent.script('run', (req) => {
    commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
    return done();
  });
  agent.script('review', () => approve());
}

const register = (issueNumber: number, door: 'one-way' | 'two-way' = 'two-way') =>
  api.registerTicket({ repoId, issueNumber, tier: haiku, door });

it('sends one notification per batch window, each with its click-through URL', async () => {
  handBack();
  agent.script('plan', () => round([{ question: 'Plain text or Markdown?', recommended: 'Plain text.' }]));
  await start();
  const ticket = await register(7);
  await needsYou((state) => state.count === 1);
  const plan = await api.startPlan({ repoId, idea: 'Add greetings.' });
  await needsYou((state) => state.count === 2);
  expect(notifier.sent).toEqual([]);

  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([
    {
      title: '2 things need you',
      body: expect.stringMatching(/Handed back: acme\/widgets #7: Issue 7[\s\S]*The Planner has a question/),
      url: `${DASHBOARD}#/tickets/${ticket.id}`, // the item that has waited longest
    },
  ]);

  succeeds();
  const second = await register(8, 'one-way');
  await needsYou((state) => state.count === 3);
  await clock.advance(BATCH_MS);
  expect(notifier.sent.slice(1)).toEqual([
    { title: 'Awaiting merge', body: 'acme/widgets #8: Issue 8', url: `${DASHBOARD}#/tickets/${second.id}` },
  ]);

  // Nothing new: the next window sends nothing, and events already sent are not sent again.
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toHaveLength(2);
  expect((await api.getNeedsYou()).items.map(({ type, url }) => ({ type, url }))).toEqual([
    { type: 'handback', url: `${DASHBOARD}#/tickets/${ticket.id}` },
    { type: 'plannerQuestion', url: `${DASHBOARD}#/planner/${plan.id}` },
    { type: 'mergeCheckpoint', url: `${DASHBOARD}#/tickets/${second.id}` },
  ]);
});

it('notifies a ready Plan draft with a link to the Plan', async () => {
  agent.script('plan', () => drafted(draft));
  await start();
  const plan = await api.startPlan({ repoId, idea: 'Add greetings.' });
  await needsYou((state) => state.count === 1);
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([{ title: 'Plan draft ready', body: 'Greetings', url: `${DASHBOARD}#/planner/${plan.id}` }]);
});

it('sends nothing for an auto-merge', async () => {
  succeeds();
  await start();
  const ticket = await register(7);
  await untilTrue(async () => (await api.getTicket(ticket.id)).state === 'merged', 'the Ticket merged');
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([]);
  expect((await api.getNeedsYou()).count).toBe(0);
});

it('counts each event until it is handled, pushing every change over SSE', async () => {
  handBack();
  agent
    .script('plan', () => round([{ question: 'Plain text or Markdown?', recommended: 'Plain text.' }]))
    .script('plan', () => drafted(draft));
  await start();
  expect(latest).toEqual({ count: 0, items: [] });

  const ticket = await register(7);
  expect((await needsYou((state) => state.count === 1)).items).toEqual([
    expect.objectContaining({ type: 'handback', title: 'Handed back', url: `${DASHBOARD}#/tickets/${ticket.id}` }),
  ]);
  const plan = await api.startPlan({ repoId, idea: 'Add greetings.' });
  await needsYou((state) => state.count === 2);
  expect((await api.getNeedsYou()).count).toBe(2);

  await api.takeOverTicket(ticket.id);
  expect((await needsYou((state) => state.count === 1)).items).toEqual([expect.objectContaining({ type: 'plannerQuestion' })]);

  // Answering hands the question back to the Planner, whose draft is a new event.
  await api.replyToPlan(plan.id, { text: 'Markdown.' });
  expect((await needsYou((state) => state.items[0]?.type === 'planDraft')).count).toBe(1);
  await api.discardPlan(plan.id);
  await needsYou((state) => state.count === 0);
  expect(await api.getNeedsYou()).toEqual({ count: 0, items: [] });
});

it('does not notify a switched-off type but still counts it', async () => {
  handBack();
  await start();
  await api.updateSettings({ notifications: { handback: false } });
  await register(7);
  await needsYou((state) => state.count === 1);
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([]);
  expect((await api.getNeedsYou()).items).toEqual([expect.objectContaining({ type: 'handback' })]);
});

it('drops an event handled before its batch window closes', async () => {
  handBack();
  await start();
  const ticket = await register(7);
  await needsYou((state) => state.count === 1);
  await api.takeOverTicket(ticket.id);
  await needsYou((state) => state.count === 0);
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([]);
});

it('stops counting the Tickets of a removed Target Repo', async () => {
  handBack();
  await start();
  await register(7);
  await needsYou((state) => state.count === 1);
  await api.removeTargetRepo(repoId);
  await needsYou((state) => state.count === 0);
});

it('notifies when all work is Paused and stops counting it once work resumes', async () => {
  agent.script('plan', () => drafted(draft));
  await start({ type: 'rate-limit', agent: 'claude', status: 'near-limit', resetsAt: '2026-01-01T09:05:00.000Z' });
  await api.startPlan({ repoId, idea: 'Add greetings.' });
  await needsYou((state) => state.count === 1);
  await clock.advance(BATCH_MS);
  expect(notifier.sent).toEqual([expect.objectContaining({ title: 'All work is Paused', url: `${DASHBOARD}#/tickets` })]);

  await clock.advance(5 * 60_000);
  expect((await needsYou((state) => state.items[0]?.type === 'planDraft')).count).toBe(1);
});

it('raises system trouble when GitHub stays unreachable for ten minutes, and clears it when polls succeed', async () => {
  await start();
  // Polls every 30 s: the 21st failed poll is ten minutes after the first, the 23rd succeeds.
  github.failNext('detectChanges', 22);
  const poll = async () => {
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await untilIdle();
  };
  for (let failed = 0; failed < 20; failed++) {
    await poll();
    expect((await api.getNeedsYou()).count).toBe(0);
  }
  await poll();
  expect((await needsYou((state) => state.count === 1)).items).toEqual([
    expect.objectContaining({ type: 'systemTrouble', title: 'GitHub is unreachable', url: `${DASHBOARD}#/settings` }),
  ]);
  await poll();
  expect(notifier.sent).toEqual([expect.objectContaining({ title: 'GitHub is unreachable' })]);

  await poll();
  await needsYou((state) => state.count === 0);
});

it('raises system trouble when gh is logged out, until it is logged in again', async () => {
  ghAuth = new FakeGhAuth('gho_test');
  await start();
  ghAuth.logOut();
  await clock.advance(5 * 60_000);
  expect((await needsYou((state) => state.count === 1)).items).toEqual([
    expect.objectContaining({ type: 'systemTrouble', title: 'gh is logged out' }),
  ]);
  ghAuth.logIn('gho_test');
  await clock.advance(5 * 60_000);
  await needsYou((state) => state.count === 0);
});
