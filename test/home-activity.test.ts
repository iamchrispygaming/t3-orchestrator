// Home ("Since you last looked") and the Activity feed, as the dashboard reads
// them: derived from the Tickets, Runs, Reviews and Plans on record.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunRequest } from '../src/server/agent-runner.ts';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ActivityFeed, ModelTier, PlanDraft, Ticket } from '../src/shared/api.ts';
import { createApiClient } from '../src/web/api.ts';
import { approve, done, drafted, FakeAgentRunner, hang, round } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const haiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const solLow: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
const minutes = (n: number) => n * 60_000;

const draft: PlanDraft = {
  spec: { title: 'Greetings', body: 'Say hello.' },
  tickets: [{
    key: 'T1', title: 'Add hello.txt', body: 'Write hello.txt.', tier: haiku, tierReason: 'One small file.',
    door: 'one-way', blockedBy: [],
  }],
};

describe('Home and Activity', () => {
  let root: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    root = createTestFolder();
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    for (const [number, title] of [[7, 'Add a greeting file'], [8, 'Drop the old table'], [9, 'Rename the CLI'], [10, 'Speed up search']] as const) {
      github.addIssue('acme', 'widgets', { number, title, body: `${title}.` });
    }
    agent = new FakeAgentRunner();
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
  });

  function start() {
    const server = createServer({
      env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier: new FakeNotifier(), log: () => {},
    });
    servers.push(server);
    const api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    return { api, request: (path: string) => Promise.resolve(server.app.request(path)) };
  }

  // A Run that commits and finds CI green.
  const succeeds = (req: RunRequest) => {
    github.setChecks('acme', 'widgets', 'success');
    commitFile(req.cwd, 'hello.txt', `hello from ${req.tier.model}\n`, 'Add hello.txt');
    return done();
  };

  async function until(api: ReturnType<typeof start>['api'], id: number, state: Ticket['state']) {
    await untilTrue(async () => (await api.getTicket(id)).state === state, `Ticket ${id} ${state}`);
  }

  // Stops a Ticket's Run once the Run is on record: the user's stop, a Handback.
  async function stopRun(api: ReturnType<typeof start>['api'], id: number) {
    await untilTrue(async () => (await api.getTicket(id)).runs.length > 0, `Ticket ${id}'s Run`);
    await api.stopTicket(id);
    await until(api, id, 'handback');
  }

  const titles = (feed: ActivityFeed) => feed.days.map(({ day, events }) => ({ day, titles: events.map((e) => e.title) }));

  it('sums up since the last-seen time: a headline, Your turn with actions, Done without you and Still going', async () => {
    agent
      .script('run', succeeds) // #7: two-way, auto-merges
      .script('review', () => approve())
      .script('run', succeeds) // #8: one-way, stops at the merge Checkpoint
      .script('review', () => approve({ door: 'one-way' }))
      .script('run', hang) // #9: the user stops it: a Handback
      .script('run', hang); // #10: still running
    agent.script('plan', () => round([{ question: 'Which format?', recommended: 'Plain text.' }]));
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const lastLooked = clock.now().toISOString();
    clock.lag(minutes(1));

    const autoMerged = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await until(api, autoMerged.id, 'merged');
    clock.lag(minutes(1));
    const oneWay = await api.registerTicket({ repoId: repo.id, issueNumber: 8, tier: haiku, door: 'one-way' });
    await until(api, oneWay.id, 'awaiting-merge');
    clock.lag(minutes(1));
    const stopped = await api.registerTicket({ repoId: repo.id, issueNumber: 9, tier: haiku, door: 'two-way' });
    await stopRun(api, stopped.id);
    const running = await api.registerTicket({ repoId: repo.id, issueNumber: 10, tier: solLow, door: 'two-way' });
    await until(api, running.id, 'running');
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
    await untilTrue(async () => (await api.getPlan(plan.id)).status === 'asking', 'the Planner asking');
    const prNumber = (await api.getTicket(oneWay.id)).prNumber;

    const home = await api.getHome({ since: lastLooked });

    expect(home.since).toBe(lastLooked);
    expect(home.headline).toBe(
      'While you were away, 1 Ticket merged itself, 1 Ticket was handed back, 1 Ticket waits for your merge, and the Planner has questions about "Add greetings.".',
    );
    expect(home.yourTurn.map(({ kind, title, new: isNew, action }) => ({ kind, title, new: isNew, action }))).toEqual([
      {
        kind: 'awaiting-merge', title: '#8 Drop the old table', new: true,
        action: { label: 'Merge', target: { type: 'pull-request', url: `https://github.com/acme/widgets/pull/${prNumber}` } },
      },
      {
        kind: 'handback', title: '#9 Rename the CLI', new: true,
        action: { label: 'Retry or take over', target: { type: 'ticket', ticketId: stopped.id } },
      },
      {
        kind: 'planner-question', title: 'Add greetings.', new: true,
        action: { label: 'Answer', target: { type: 'plan', planId: plan.id } },
      },
    ]);
    expect(home.doneWithoutYou).toMatchObject([
      { kind: 'auto-merged', actor: 'orchestrator', ticketId: autoMerged.id, title: '#7 Add a greeting file auto-merged' },
    ]);
    expect(home.stillGoing).toEqual({
      tickets: [{ ticketId: running.id, repo: 'acme/widgets', issueNumber: 10, title: 'Speed up search', state: 'running', tier: solLow }],
      plans: [],
    });

    // Looking again later: nothing new, though the user's turn is still waiting.
    clock.lag(minutes(5));
    const now = clock.now().toISOString();
    const again = await api.getHome({ since: now });
    expect(again.headline).toBe('Nothing new since you last looked. 3 things still wait on you.');
    expect(again.yourTurn.map((item) => item.new)).toEqual([false, false, false]);
    expect(again.doneWithoutYou).toEqual([]);

    // A first look counts everything on record.
    expect((await api.getHome()).doneWithoutYou).toHaveLength(1);
  });

  it('feeds Activity grouped by day, newest first, with each filter', async () => {
    agent
      .script('plan', () => round([{ question: 'Which format?', recommended: 'Plain text.' }]))
      .script('plan', () => drafted(draft));
    agent
      .script('run', () => done({ status: 'failed', reason: 'the tests time out' })) // #7 at haiku: Escalation
      .script('run', succeeds) // #7 at the next tier
      .script('review', () => approve())
      .script('run', hang); // #9: the user stops it
    const { api, request } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });

    // Day one: planning.
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
    await untilTrue(async () => (await api.getPlan(plan.id)).status === 'asking', 'the Planner asking');
    clock.lag(minutes(10));
    await api.replyToPlan(plan.id, { text: 'Plain text.' });
    await untilTrue(async () => (await api.getPlan(plan.id)).status === 'drafted', 'the draft');

    // Day two, 03:00 UTC: building.
    clock.lag(Date.parse('2026-01-02T03:00:00.000Z') - clock.now().getTime());
    const escalated = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await until(api, escalated.id, 'merged');
    clock.lag(minutes(1));
    const stopped = await api.registerTicket({ repoId: repo.id, issueNumber: 9, tier: haiku, door: 'two-way' });
    await stopRun(api, stopped.id);

    const all = await api.getActivity();
    expect(titles(all)).toEqual([
      {
        day: '2026-01-02',
        titles: [
          'You stopped #9 Rename the CLI',
          'You queued #9 Rename the CLI',
          '#7 Add a greeting file auto-merged',
          '#7 Add a greeting file: Review approved',
          '#7 Add a greeting file: Run finished',
          '#7 Add a greeting file escalated to codex:gpt-6.2-sol/low',
          'You queued #7 Add a greeting file',
        ],
      },
      {
        day: '2026-01-01',
        titles: [
          'The Planner drafted "Greetings"',
          'You answered the Planner on "Greetings"',
          'The Planner asked 1 question about "Greetings"',
          'You started planning "Greetings"',
        ],
      },
    ]);
    expect(all.days[0]!.events[5]).toMatchObject({
      kind: 'escalation', actor: 'orchestrator', ticketId: escalated.id, detail: 'Failed at claude:haiku/medium (failed): the tests time out',
    });

    const filtered = async (filter: string) => titles(await api.getActivity({ filter } as never)).flatMap((d) => d.titles);
    expect(await filtered('auto-merged')).toEqual(['#7 Add a greeting file auto-merged']);
    expect(await filtered('handbacks')).toEqual(['You stopped #9 Rename the CLI']);
    expect(await filtered('escalations')).toEqual(['#7 Add a greeting file escalated to codex:gpt-6.2-sol/low']);
    expect(await filtered('reviews')).toEqual(['#7 Add a greeting file: Review approved']);
    expect(await filtered('planner')).toEqual([
      'The Planner drafted "Greetings"',
      'You answered the Planner on "Greetings"',
      'The Planner asked 1 question about "Greetings"',
      'You started planning "Greetings"',
    ]);
    expect(await filtered('you')).toEqual([
      'You stopped #9 Rename the CLI',
      'You queued #9 Rename the CLI',
      'You queued #7 Add a greeting file',
      'You answered the Planner on "Greetings"',
      'You started planning "Greetings"',
    ]);

    // Days are the user's days: 03:00 UTC on the 2nd is still the 1st in Los Angeles.
    const inLosAngeles = await api.getActivity({ timeZone: 'America/Los_Angeles' });
    expect(inLosAngeles.days.map((d) => d.day)).toEqual(['2026-01-01']);
    expect((await api.getActivity({ limit: 2 })).days).toEqual([{ day: '2026-01-02', events: all.days[0]!.events.slice(0, 2) }]);

    expect((await request('/api/activity?filter=everything')).status).toBe(400);
    expect((await request('/api/activity?timeZone=Mars/Olympus')).status).toBe(400);
    expect((await request('/api/home?since=yesterday')).status).toBe(400);
  });

  it('tells a merge at the Checkpoint from an auto-merge, and shows an approved Plan', async () => {
    agent.script('plan', () => drafted(draft));
    agent.script('run', succeeds).script('review', () => approve());
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
    await untilTrue(async () => (await api.getPlan(plan.id)).status === 'drafted', 'the draft');
    const lastLooked = clock.now().toISOString();
    clock.lag(minutes(1));
    const approved = await api.approvePlan(plan.id);
    const ticket = approved.tickets[0]!;
    await until(api, ticket.id, 'awaiting-merge');

    clock.lag(minutes(20));
    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await untilIdle();
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await until(api, ticket.id, 'merged');

    const you = (await api.getActivity({ filter: 'you' })).days.flatMap((d) => d.events);
    expect(you.slice(0, 2)).toMatchObject([
      { kind: 'merged', actor: 'you', title: `#${ticket.issueNumber} Add hello.txt merged`, ticketId: ticket.id },
      { kind: 'planner', actor: 'you', title: 'You approved the Plan for "Greetings"', detail: '1 Ticket, 1 one-way', planId: plan.id },
    ]);
    expect((await api.getActivity({ filter: 'auto-merged' })).days).toEqual([]);
    const home = await api.getHome({ since: lastLooked });
    expect(home.doneWithoutYou).toEqual([]);
    expect(home.yourTurn).toEqual([]);
    expect(home.headline).toBe('Nothing new since you last looked.');
  });

  it("calls a quick merge on GitHub the user's when the Target Repo has auto-merge switched off", async () => {
    agent.script('run', succeeds).script('review', () => approve());
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    await api.updateSettings({ repoSettings: { [repo.id]: { autoMerge: false } } });
    const lastLooked = clock.now().toISOString();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await until(api, ticket.id, 'awaiting-merge');

    // Merged on GitHub at once: one poll later, well inside a minute of the approving Review.
    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await untilIdle();
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await until(api, ticket.id, 'merged');

    expect((await api.getHome({ since: lastLooked })).doneWithoutYou).toEqual([]);
    expect((await api.getActivity({ filter: 'auto-merged' })).days).toEqual([]);
    const you = (await api.getActivity({ filter: 'you' })).days.flatMap((d) => d.events);
    expect(you[0]).toMatchObject({ kind: 'merged', actor: 'you', title: '#7 Add a greeting file merged', ticketId: ticket.id });
  });

  it("calls a merge on GitHub the user's while auto-merge is still deciding", async () => {
    let preMergeRead: ReturnType<FakeGitHub['holdGetIssue']> | undefined;
    agent.script('run', succeeds).script('review', () => {
      preMergeRead = github.holdGetIssue('acme', 'widgets', 7); // the label read before the merge
      return approve();
    });
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const lastLooked = clock.now().toISOString();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await untilTrue(() => preMergeRead !== undefined, 'the approving Review');
    await preMergeRead!.arrived;

    // Auto-merge is on, but the user merges on GitHub first, well inside a minute.
    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await until(api, ticket.id, 'merged');
    preMergeRead!.release();
    await untilIdle();

    expect((await api.getHome({ since: lastLooked })).doneWithoutYou).toEqual([]);
    expect((await api.getActivity({ filter: 'auto-merged' })).days).toEqual([]);
    const you = (await api.getActivity({ filter: 'you' })).days.flatMap((d) => d.events);
    expect(you[0]).toMatchObject({ kind: 'merged', actor: 'you', ticketId: ticket.id });
  });

  it("calls a merge on GitHub the user's when it lands while the auto-merge call is in flight", async () => {
    agent.script('run', succeeds).script('review', () => approve());
    const merging = github.holdMergePullRequest();
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const lastLooked = clock.now().toISOString();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await merging.arrived;

    // The user merges on GitHub and a poll sees it before the Orchestrator's own call fails.
    github.mergeOnGitHub('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await until(api, ticket.id, 'merged');
    merging.release();
    await untilIdle();

    expect((await api.getHome({ since: lastLooked })).doneWithoutYou).toEqual([]);
    expect((await api.getActivity({ filter: 'auto-merged' })).days).toEqual([]);
    const you = (await api.getActivity({ filter: 'you' })).days.flatMap((d) => d.events);
    expect(you[0]).toMatchObject({ kind: 'merged', actor: 'you', ticketId: ticket.id });
  });

  it("keeps an auto-merge the Orchestrator's after auto-merge is switched off", async () => {
    agent.script('run', succeeds).script('review', () => approve());
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const lastLooked = clock.now().toISOString();
    clock.lag(minutes(1));
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await until(api, ticket.id, 'merged');

    await api.updateSettings({ repoSettings: { [repo.id]: { autoMerge: false } } });

    expect((await api.getActivity({ filter: 'auto-merged' })).days.flatMap((d) => d.events))
      .toMatchObject([{ kind: 'auto-merged', actor: 'orchestrator', ticketId: ticket.id }]);
    expect((await api.getHome({ since: lastLooked })).doneWithoutYou).toMatchObject([{ kind: 'auto-merged', ticketId: ticket.id }]);
  });

  // A Handback with no Run or Review of its own (here a retargeted PR found by the
  // dashboard Merge; also a third conflicting Refresh) is dated when it happened.
  it('dates a Handback at the Checkpoint when it happened, not by the last Review', async () => {
    agent.script('run', succeeds).script('review', () => approve({ door: 'one-way' }));
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'one-way' });
    await until(api, ticket.id, 'awaiting-merge');
    clock.lag(minutes(5));
    const lastLooked = clock.now().toISOString();

    clock.lag(24 * minutes(60)); // the next day
    github.retargetPullRequest('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!, 'release');
    await api.mergeTicket(ticket.id);
    await until(api, ticket.id, 'handback');
    const handedBackAt = clock.now().toISOString();

    const home = await api.getHome({ since: lastLooked });
    expect(home.yourTurn).toMatchObject([{ kind: 'handback', at: handedBackAt, new: true }]);
    expect(home.headline).not.toBe('Nothing new since you last looked.');
    const handbacks = (await api.getActivity({ filter: 'handbacks' })).days.flatMap((d) => d.events);
    expect(handbacks).toMatchObject([{ kind: 'handback', at: handedBackAt }]);
  });

  // The stopped Run shows the first Handback; a later one, with no Run since (the
  // Retry still queued), is listed on its own.
  it('lists a second Handback that no Run of its own explains', async () => {
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    await api.updateParallelLimits({ claude: 1 });
    agent.script('run', (req) => {
      github.setChecks('acme', 'widgets', 'pending'); // the Run waits on CI
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await untilTrue(async () => (await api.getTicket(ticket.id)).prNumber !== null, 'the PR');
    await api.stopTicket(ticket.id);
    await until(api, ticket.id, 'handback');

    // Ticket 8 holds the only slot, so the Retry stays queued.
    agent.script('run', (req) => hang(req));
    const other = await api.registerTicket({ repoId: repo.id, issueNumber: 8, tier: haiku, door: 'two-way' });
    await until(api, other.id, 'running');
    await api.retryTicket(ticket.id, haiku);
    await until(api, ticket.id, 'ready');

    clock.lag(24 * minutes(60)); // the next day
    await github.closePullRequest('acme', 'widgets', (await api.getTicket(ticket.id)).prNumber!);
    await untilIdle();
    await clock.advance(GITHUB_POLL_INTERVAL_MS);
    await until(api, ticket.id, 'handback');
    const handedBackAt = clock.now().toISOString();

    const handbacks = (await api.getActivity({ filter: 'handbacks' })).days.flatMap((d) => d.events);
    expect(handbacks[0]).toMatchObject({ kind: 'handback', at: handedBackAt, detail: 'The pull request was closed without merging.' });
  });

  // The Run ends asking for a permission; its partial work is published before the
  // Handback. A look at Home in between doesn't make the Handback old news.
  it('marks a Run-caused Handback new when it lands after the last look', async () => {
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const publishing = github.holdCreatePullRequest();
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done({ status: 'needs-permission', reason: 'Need network access' });
    });
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await publishing.arrived;
    clock.lag(minutes(5));
    const lastLooked = clock.now().toISOString(); // the Run has ended; no Handback yet
    clock.lag(minutes(1));
    publishing.release();
    await until(api, ticket.id, 'handback');

    const home = await api.getHome({ since: lastLooked });
    expect(home.yourTurn).toMatchObject([{ kind: 'handback', new: true }]);
    // Still shown once in Activity: through the Run that asked for the permission.
    const handbacks = (await api.getActivity({ filter: 'handbacks' })).days.flatMap((d) => d.events);
    expect(handbacks).toHaveLength(1);
  });

  it('compares last-seen times as instants, however they are written', async () => {
    agent.script('run', succeeds).script('review', () => approve());
    const { api } = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    // The Ticket auto-merges at 09:00:00.500Z, half a second after the cutoff.
    clock.lag(500);
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    await until(api, ticket.id, 'merged');
    const [merge] = (await api.getActivity({ filter: 'auto-merged' })).days.flatMap((d) => d.events);
    expect(merge!.at).toBe('2026-01-01T09:00:00.500Z');

    const short = await api.getHome({ since: '2026-01-01T09:00:00Z' });
    const long = await api.getHome({ since: '2026-01-01T09:00:00.000Z' });
    expect(short.doneWithoutYou).toMatchObject([{ kind: 'auto-merged', ticketId: ticket.id }]);
    expect({ ...short, since: null }).toEqual({ ...long, since: null });
  });
});
