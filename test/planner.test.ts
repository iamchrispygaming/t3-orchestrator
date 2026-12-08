import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunEvent } from '../src/server/agent-runner.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { Plan, PlanDraft } from '../src/shared/api.ts';
import { createApiClient, type EventStream } from '../src/web/api.ts';
import { drafted, FakeAgentRunner, hang, rateLimit, round, streaming } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { untilIdle, untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const opusHigh = { agent: 'claude', model: 'opus', effort: 'high' } as const;

const draft: PlanDraft = {
  spec: { title: 'Greetings', body: 'Say hello in two files.' },
  tickets: [
    {
      key: 'T1',
      title: 'Add hello.txt',
      body: 'Write hello.txt.',
      tier: { agent: 'claude', model: 'haiku', effort: 'medium' },
      tierReason: 'One small file.',
      door: 'two-way',
      blockedBy: [],
    },
    {
      key: 'T2',
      title: 'Link hello.txt from the README',
      body: 'Add a link.',
      tier: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' },
      tierReason: 'A one-line edit.',
      door: 'two-way',
      blockedBy: ['T1'],
    },
  ],
};

// An issue as GitHub renders it: HTML comments, like the Plan marker, are hidden.
function visible<T extends { body: string }>(issue: T): T {
  return { ...issue, body: issue.body.replace(/\s*<!--[\s\S]*?-->\s*/g, '') };
}

describe('the Planner interview', () => {
  let root: string;
  let dataDir: string;
  let remote: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    root = createTestFolder();
    dataDir = join(root, 'data');
    remote = createBareRemote(root);
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', remote);
    agent = new FakeAgentRunner();
    clock = new FakeClock();
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
  });

  function start(initialQuota?: Extract<RunEvent, { type: 'rate-limit' }>) {
    const server = createServer({ env: { T3O_DATA_DIR: dataDir }, github, agentRunner: agent, clock }, initialQuota);
    servers.push(server);
    return createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  }

  it('pauses at the Planner Agent’s near limit and resumes the same tier after a restart', async () => {
    agent.script('plan', () => drafted(draft));
    let api = start({ type: 'rate-limit', agent: 'claude', status: 'near-limit', resetsAt: '2026-01-01T09:05:00.000Z' });
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    let events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
      expect((await settled(events, plan.id)).status).toBe('paused');
      expect(agent.calls).toHaveLength(0);
      await events.close();
      for (const server of servers.splice(0)) await server.close();

      api = start();
      expect((await api.getPlan(plan.id)).status).toBe('paused');
      events = await api.events();
      clock.advance(5 * 60_000);
      expect((await settled(events, plan.id)).status).toBe('drafted');
      expect(agent.calls.map(({ mode, tier }) => ({ mode, tier }))).toEqual([{ mode: 'plan', tier: opusHigh }]);
    } finally {
      await events.close();
    }
  });

  it('replays an unanswered Planner turn after a quota rejection', async () => {
    const reset = new Date(clock.now().getTime() + 60_000);
    agent
      .script('plan', () => round([{ question: 'Which format?', recommended: 'Plain text.' }], { sessionId: 'planner-1' }))
      .script('plan', () => streaming([rateLimit('claude', 'rejected', reset)], undefined, 'usage limit'))
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
      expect((await settled(events, plan.id)).status).toBe('asking');
      await api.replyToPlan(plan.id, { text: 'Use Markdown.' });
      expect((await settled(events, plan.id)).status).toBe('paused');
      clock.advance(5 * 60_000); // a reset a minute away still waits the minimum backoff
      expect((await settled(events, plan.id)).status).toBe('drafted');
      expect(agent.calls.at(-1)).toMatchObject({
        mode: 'plan', tier: opusHigh, resumeSessionId: 'planner-1', instructions: expect.stringContaining('Use Markdown.'),
      });
    } finally {
      await events.close();
    }
  });

  it('backs off at least 5 minutes, doubling to an hour, when quota rejections report a past reset', async () => {
    const minutes = (n: number) => n * 60_000;
    // Every call is rejected with a reset time already in the past, until the script says otherwise.
    let succeed = false;
    agent.otherwise('plan', () =>
      succeed
        ? round([{ question: 'Which format?', recommended: 'Plain text.' }], { sessionId: 'planner-1' })
        : streaming([rateLimit('claude', 'rejected', new Date(clock.now().getTime() - minutes(1)))], undefined, 'usage limit'),
    );
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
      // Waits out all but the last millisecond of a window: the Plan stays Paused with
      // no new call. The last millisecond releases exactly one call, rejected again.
      const oneCallPer = async (window: number) => {
        const calls = agent.calls.length;
        clock.advance(window - 1);
        await untilIdle();
        expect((await api.getPlan(plan.id)).status).toBe('paused');
        expect(agent.calls).toHaveLength(calls);
        clock.advance(1);
        expect((await settled(events, plan.id)).status).toBe('paused');
        expect(agent.calls).toHaveLength(calls + 1);
      };
      expect((await settled(events, plan.id)).status).toBe('paused');
      expect(agent.calls).toHaveLength(1);
      for (const window of [5, 10, 20, 40, 60, 60]) await oneCallPer(minutes(window));

      // A successful turn resets the backoff to its minimum.
      succeed = true;
      clock.advance(minutes(60));
      expect((await settled(events, plan.id)).status).toBe('asking');
      succeed = false;
      await api.replyToPlan(plan.id, { text: 'Markdown.' });
      expect((await settled(events, plan.id)).status).toBe('paused');
      await oneCallPer(minutes(5));
    } finally {
      await events.close();
    }
  });

  it('holds at least the minimum again after a rejection a moment before the current backoff ends', async () => {
    const minutes = (n: number) => n * 60_000;
    const until = (condition: () => Promise<boolean>) => untilTrue(condition);
    const rejected = () => streaming([rateLimit('claude', 'rejected', new Date(clock.now().getTime() - minutes(1)))], undefined, 'usage limit');
    // Plan A's turn is rejected at once; Plan B's turn is already running and is
    // rejected only when the test releases it, just before A's backoff ends.
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => (releaseB = resolve));
    agent.otherwise('plan', async (req) => {
      if (req.instructions.includes('Idea B.')) await gateB;
      return rejected();
    });
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    try {
      const planB = await api.startPlan({ repoId: repo.id, idea: 'Idea B.' });
      await until(async () => agent.calls.length === 1);
      const planA = await api.startPlan({ repoId: repo.id, idea: 'Idea A.' });
      expect((await settled(events, planA.id)).status).toBe('paused');

      clock.advance(minutes(5) - 1);
      releaseB();
      expect((await settled(events, planB.id)).status).toBe('paused');
      expect(agent.calls).toHaveLength(2);

      // B's rejection holds the Agent 5 more minutes from the moment it came.
      clock.advance(1);
      await untilIdle();
      clock.advance(minutes(5) - 2);
      await untilIdle();
      expect(agent.calls).toHaveLength(2);
      expect((await api.getPlan(planA.id)).status).toBe('paused');
      clock.advance(1);
      // One call when the hold ends; its rejection holds the other Plan again before it calls.
      await until(async () => agent.calls.length === 3);
      await until(async () => (await api.getPlan(planA.id)).status === 'paused' && (await api.getPlan(planB.id)).status === 'paused');
      await untilIdle();
      expect(agent.calls).toHaveLength(3);
    } finally {
      await events.close();
    }
  });

  async function settled(events: EventStream, planId: number): Promise<Plan> {
    for (;;) {
      const event = await events.next();
      if (event.type === 'plan' && event.plan.id === planId && event.plan.status !== 'thinking') return event.plan;
    }
  }

  it('grounds a Plan in the selected Target Repo issue', async () => {
    github.addIssue('acme', 'widgets', { number: 37, title: 'Add a greeting', body: 'The greeting should be localised.' });
    agent.script('plan', () => drafted(draft));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, seedIssueNumber: 37 });
      expect(await settled(events, plan.id)).toMatchObject({ status: 'drafted', seedIssueNumber: 37 });
      expect(agent.calls[0]).toMatchObject({ mode: 'plan', instructions: expect.stringContaining('The greeting should be localised.') });
      expect(agent.calls[0]!.instructions).toContain('Add a greeting');
    } finally {
      await events.close();
    }
  });

  it('links the approved Spec from the seed issue without editing its body, after a restart', async () => {
    const body = 'Keep this **original** text.\n';
    github.addIssue('acme', 'widgets', { number: 37, title: 'Add a greeting', body });
    agent.script('plan', () => drafted(draft));
    agent.otherwise('run', hang);
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, seedIssueNumber: 37 });
      expect((await settled(events, plan.id)).status).toBe('drafted');
      expect(github.issue('acme', 'widgets', 37)!.comments).toEqual([]);
      await events.close();
      for (const server of servers.splice(0)) await server.close();

      api = start();
      const approved = await api.approvePlan(plan.id);
      const seed = github.issue('acme', 'widgets', 37)!;
      expect(seed.body).toBe(body);
      expect(seed.comments).toEqual([
        expect.stringContaining(`https://github.com/acme/widgets/issues/${approved.spec!.number}`),
      ]);
    } finally {
      await events.close();
    }
  });

  it('grounds Ticket drafting in the editable Ladder and the Agents’ door definition', async () => {
    agent.script('plan', () => drafted(draft));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const ladder = [
      { ...draft.tickets[0]!.tier, note: 'Use for small file edits' },
      { ...draft.tickets[1]!.tier, note: 'Use for cross-file changes' },
    ];
    await api.updateSettings({ ladder });
    const events = await api.events();
    try {
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Add greetings.' });
      expect((await settled(events, plan.id)).status).toBe('drafted');
      const { instructions } = agent.calls[0]!;
      expect(instructions).toContain(JSON.stringify(ladder));
      expect(instructions).toContain('You can walk back through two-way doors');
      expect(instructions).toContain('Changes that involve destructive actions or hard-to-reverse decisions are one-way doors.');
      expect(instructions).toMatch(/self-contained.*one PR.*checkable acceptance criteria/);
    } finally {
      await events.close();
    }
  });

  it('starts on "New idea" at the Planner tier, reading a fresh checkout of the default branch, and asks round 1 over SSE', async () => {
    let seenReadme = '';
    agent.script('plan', (req) => {
      seenReadme = readFileSync(join(req.cwd, 'README.md'), 'utf8').trimEnd();
      return round([{ question: 'Plain text or Markdown?', recommended: 'Plain text.' }]);
    });
    const api = start();
    await api.updateSettings({ ladder: [{ ...opusHigh, note: 'Use for involved TypeScript work' }] });
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    expect((await events.next()).type).toBe('snapshot');

    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    expect(plan.status).toBe('thinking');
    const asked = await settled(events, plan.id);
    await events.close();

    expect(asked.status).toBe('asking');
    expect(asked.draft).toBeNull();
    expect(asked.messages).toMatchObject([
      { from: 'user', text: 'Greet people.' },
      { from: 'planner', round: { number: 1, questions: [{ question: 'Plain text or Markdown?', recommended: 'Plain text.' }] } },
    ]);
    expect(agent.calls).toHaveLength(1);
    expect(agent.calls[0]).toMatchObject({ mode: 'plan', tier: opusHigh });
    expect(agent.calls[0]!.instructions).toContain('Greet people.');
    expect(agent.calls[0]!.instructions).toContain('Use for involved TypeScript work');
    expect(seenReadme).toBe('# Target Repo');
    expect(git(agent.calls[0]!.cwd, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'main'));
  });

  it('resumes the same session for each answer, numbers the next round, and pushes the updated draft over SSE', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1' }))
      .script('plan', () => round([{ question: 'Link it from the README?', recommended: 'Yes.' }], { sessionId: 'planner-1', draft }))
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { text: 'Yes.' });
    const second = await settled(events, plan.id);
    expect(second.status).toBe('asking');
    expect(second.draft).toEqual(draft);
    expect(second.messages.at(-1)).toMatchObject({ from: 'planner', round: { number: 2 } });

    await api.replyToPlan(plan.id, { text: 'Yes, link it.' });
    const done = await settled(events, plan.id);
    await events.close();

    expect(done.status).toBe('drafted');
    expect(done.draft).toEqual(draft);
    expect(done.messages.map((m) => m.from)).toEqual(['user', 'planner', 'user', 'planner', 'user', 'planner']);
    expect(done.messages.filter((m) => m.from === 'user').map((m) => m.text)).toEqual(['Greet people.', 'Yes.', 'Yes, link it.']);
    expect(agent.calls.map((c) => c.resumeSessionId)).toEqual([undefined, 'planner-1', 'planner-1']);
    expect(agent.calls[2]!.instructions).toContain('Yes, link it.');
    expect(await api.getPlan(plan.id)).toEqual(done);
  });

  it('refuses a reply while the Planner is still thinking', async () => {
    let finish: (() => void) | undefined;
    agent.script('plan', () => new Promise((resolve) => (finish = () => resolve(round([{ question: 'Q?', recommended: 'A.' }])))));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });

    await expect(api.replyToPlan(plan.id, { text: 'Hurry up.' })).rejects.toThrow(/409/);
    await untilTrue(() => !!finish, 'the turn started');
    finish!();
    await settled(events, plan.id);
    await events.close();
  });

  it('"just draft it" skips the remaining questions and yields a draft', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }]))
      .script('plan', () => drafted(draft));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { justDraft: true, text: 'Keep it small.' });
    const done = await settled(events, plan.id);
    await events.close();

    expect(done.status).toBe('drafted');
    expect(done.draft).toEqual(draft);
    expect(done.messages.at(-2)).toMatchObject({ from: 'user', text: 'Keep it small.', justDraft: true });
    expect(done.messages.at(-1)).toMatchObject({ from: 'planner', round: null });
    expect(agent.calls[1]!.instructions).toContain('Keep it small.');
    expect(agent.calls[1]!.instructions).toMatch(/just draft it.*ask no more questions/is);
  });

  it('"just draft it" never opens another round: a Planner that asks anyway fails the turn', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }]))
      .script('plan', () => round([{ question: 'One more?', recommended: 'No.' }], { draft }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { justDraft: true });
    const after = await settled(events, plan.id);
    await events.close();

    expect(after.status).toBe('failed');
    expect(after.messages.filter((m) => m.from === 'planner' && m.round)).toHaveLength(1);
  });

  it('keeps drafts and their chat across a restart', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1', draft }))
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    let events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    const before = await settled(events, plan.id);
    await events.close();
    for (const server of servers.splice(0)) await server.close();

    api = start();
    expect(await api.listPlans()).toEqual([before]);
    events = await api.events();
    const snapshot = await events.next();
    expect(snapshot.type === 'snapshot' && snapshot.plans).toEqual([before]);

    await api.replyToPlan(plan.id, { text: 'Yes.' });
    const after = await settled(events, plan.id);
    await events.close();
    expect(after.status).toBe('drafted');
    expect(agent.calls[1]!.resumeSessionId).toBe('planner-1');
  });

  it('redoes a Planner turn that a server stop cut short', async () => {
    agent.script('plan', (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('stopped')))));
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await untilTrue(() => agent.calls.length > 0, 'the Planner called its Agent');
    for (const server of servers.splice(0)) await server.close();

    agent.script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }]));
    api = start();
    const events = await api.events();
    const snapshot = await events.next();
    const pending = snapshot.type === 'snapshot' ? snapshot.plans.find((p) => p.id === plan.id) : undefined;
    const asked = pending?.status === 'asking' ? pending : await settled(events, plan.id);
    await events.close();

    expect(asked.status).toBe('asking');
    expect(asked.messages.map((m) => m.from)).toEqual(['user', 'planner']);
    expect(agent.calls).toHaveLength(2);
    expect(agent.calls[1]!.instructions).toContain('Greet people.');
  });

  it('holds several Plans across Target Repos at once, and discarding one leaves the others and touches nothing on GitHub', async () => {
    mkdirSync(join(root, 'second'));
    github.addRepo('acme', 'gadgets', createBareRemote(join(root, 'second')));
    agent
      .script('plan', () => drafted(draft))
      .script('plan', () => round([{ question: 'Q?', recommended: 'A.' }]))
      .script('plan', () => round([{ question: 'Q?', recommended: 'A.' }]));
    const api = start();
    const widgets = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const gadgets = await api.addTargetRepo({ owner: 'acme', name: 'gadgets' });
    const events = await api.events();
    const first = await api.startPlan({ repoId: widgets.id, idea: 'Greet people.' });
    await settled(events, first.id);
    const second = await api.startPlan({ repoId: widgets.id, idea: 'Wave at people.' });
    await settled(events, second.id);
    const third = await api.startPlan({ repoId: gadgets.id, idea: 'Build a gadget.' });
    await settled(events, third.id);
    const checkout = agent.calls[0]!.cwd;
    expect(existsSync(checkout)).toBe(true);

    await api.discardPlan(first.id);
    let discarded: number | undefined;
    while (discarded === undefined) {
      const event = await events.next();
      if (event.type === 'plan-discarded') discarded = event.planId;
    }
    await events.close();

    expect(discarded).toBe(first.id);
    expect((await api.listPlans()).map((p) => [p.id, p.repoId])).toEqual([
      [second.id, widgets.id],
      [third.id, gadgets.id],
    ]);
    await expect(api.getPlan(first.id)).rejects.toThrow(/404/);
    expect(existsSync(checkout)).toBe(false);
    expect(github.issueCount('acme', 'widgets')).toBe(0);
    expect(github.pulls('acme', 'widgets')).toEqual([]);
    expect(github.branches('acme', 'widgets')).toEqual(['main']);
  });

  it('keeps each Plan on the Planner tier it started at; a setting change applies only to new Plans', async () => {
    const codex = { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' } as const;
    agent
      .script('plan', () => round([{ question: 'Q?', recommended: 'A.' }], { sessionId: 'claude-session' }))
      .script('plan', () => drafted(draft, { sessionId: 'claude-session' }))
      .script('plan', () => round([{ question: 'Q?', recommended: 'A.' }], { sessionId: 'codex-session' }));
    const api = start();
    expect((await api.getSettings()).plannerTier).toEqual(opusHigh);
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const open = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, open.id);

    await api.updateSettings({ plannerTier: codex });
    await api.replyToPlan(open.id, { text: 'A.' });
    const answered = await settled(events, open.id);
    const fresh = await api.startPlan({ repoId: repo.id, idea: 'Wave at people.' });
    await settled(events, fresh.id);
    await events.close();

    expect(answered.status).toBe('drafted');
    expect(answered.tier).toEqual(opusHigh);
    expect(agent.calls.map((c) => [c.tier, c.resumeSessionId])).toEqual([
      [opusHigh, undefined],
      [opusHigh, 'claude-session'],
      [codex, undefined],
    ]);
    for (const server of servers.splice(0)) await server.close();
    expect((await start().getSettings()).plannerTier).toEqual(codex);
  });

  it("drops a discarded Plan's late Planner result instead of saving it on another Plan", async () => {
    mkdirSync(join(root, 'second'));
    github.addRepo('acme', 'gadgets', createBareRemote(join(root, 'second')));
    const finish: Array<() => void> = [];
    agent
      .script('plan', () => new Promise((resolve) => finish.push(() => resolve(drafted(draft, { sessionId: 'widgets-session' })))))
      .script('plan', () => new Promise((resolve) => finish.push(() => resolve(round([{ question: 'Gadget Q?', recommended: 'A.' }])))));
    const api = start();
    const widgets = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const gadgets = await api.addTargetRepo({ owner: 'acme', name: 'gadgets' });
    const events = await api.events();
    const gone = await api.startPlan({ repoId: widgets.id, idea: 'Greet people.' });
    await untilTrue(() => finish.length >= 1, 'the first turn started');
    await api.discardPlan(gone.id);
    const kept = await api.startPlan({ repoId: gadgets.id, idea: 'Build a gadget.' });
    await untilTrue(() => finish.length >= 2, 'the second turn started');

    finish[0]!();
    finish[1]!();
    const asked = await settled(events, kept.id);
    await events.close();

    expect(asked).toMatchObject({ repoId: gadgets.id, status: 'asking', draft: null });
    expect(asked.messages.map((m) => m.text)).toEqual(['Build a gadget.', 'A few questions first.']);
    expect(await api.listPlans()).toEqual([asked]);
    expect(agent.calls[1]!.resumeSessionId).toBeUndefined();
  });

  it('shows a new Plan with its idea from the start, and discarding it during setup leaves nothing behind', async () => {
    agent.script('plan', () => round([{ question: 'Q?', recommended: 'A.' }]));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const starting = api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    let listed = await api.listPlans();
    while (listed.length === 0) listed = await api.listPlans();
    expect(listed[0]!.messages).toMatchObject([{ from: 'user', text: 'Greet people.' }]);

    await api.discardPlan(listed[0]!.id);
    await starting;
    for (const server of servers.splice(0)) await server.close();

    expect(await start().listPlans()).toEqual([]);
    expect(existsSync(join(dataDir, 'repos', 'acme', 'widgets', 'plan', String(listed[0]!.id)))).toBe(false);
  });

  it('keeps the idea and asks round 1 when a restart lands during Plan setup', async () => {
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const starting = api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    let listed = await api.listPlans();
    while (listed.length === 0) listed = await api.listPlans();
    for (const server of servers.splice(0)) await server.close();
    await starting.catch(() => undefined);

    agent.script('plan', () => round([{ question: 'Q?', recommended: 'A.' }]));
    api = start();
    const events = await api.events();
    const snapshot = await events.next();
    const pending = snapshot.type === 'snapshot' ? snapshot.plans[0] : undefined;
    const asked = pending && pending.status !== 'thinking' ? pending : await settled(events, listed[0]!.id);
    await events.close();

    expect(asked.status).toBe('asking');
    expect(asked.messages.map((m) => m.text)).toEqual(['Greet people.', 'A few questions first.']);
  });

  it('treats a plain "just draft it" reply like the just-draft command', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }]))
      .script('plan', () => round([{ question: 'One more?', recommended: 'No.' }], { draft }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { text: '  Just Draft It.  ' });
    const after = await settled(events, plan.id);
    await events.close();

    expect(after.messages.at(-2)).toMatchObject({ from: 'user', justDraft: true });
    expect(agent.calls[1]!.instructions).toMatch(/ask no more questions/i);
    expect(after.status).toBe('failed');
    expect(after.messages.filter((m) => m.from === 'planner' && m.round)).toHaveLength(1);
  });

  it('saves direct text, Model Tier and door edits and publishes the draft over SSE', async () => {
    agent.script('plan', () => drafted(draft));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    const edits = {
      spec: { body: 'Say hello and link to it.' },
      ticket: {
        key: 'T1',
        title: 'Add a greeting',
        body: 'Write a greeting in hello.txt.',
        tier: opusHigh,
        door: 'one-way' as const,
      },
    };
    const edited = await api.editPlanDraft(plan.id, edits);
    expect(await settled(events, plan.id)).toEqual(edited);
    await events.close();
    expect(edited.draft).toEqual({
      spec: { title: 'Greetings', body: edits.spec.body },
      tickets: [
        { ...draft.tickets[0], ...edits.ticket, tierReason: '' },
        draft.tickets[1],
      ],
    });
    for (const server of servers.splice(0)) await server.close();
    expect(await start().getPlan(plan.id)).toEqual(edited);
    expect(agent.calls).toHaveLength(1);
    expect(github.issueCount('acme', 'widgets')).toBe(0);
  });

  it('redraws the current draft through the Planner when the user asks to merge Tickets', async () => {
    const redrawn = { ...draft, tickets: [{ ...draft.tickets[0]!, body: 'Write and link hello.txt.' }] };
    agent
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }))
      .script('plan', (req) => {
        expect(req.resumeSessionId).toBe('planner-1');
        expect(req.instructions).toContain('Merge the two Tickets.');
        expect(req.instructions).toContain('Use a friendlier greeting.');
        return drafted(redrawn, { sessionId: 'planner-1' });
      });
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await api.editPlanDraft(plan.id, { ticket: { key: 'T1', body: 'Use a friendlier greeting.' } });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { text: 'Merge the two Tickets.' });
    const updated = await settled(events, plan.id);
    await events.close();
    expect(updated.status).toBe('drafted');
    expect(updated.draft).toEqual(redrawn);
    expect(github.issueCount('acme', 'widgets')).toBe(0);
  });

  it('publishes the Spec, Ticket sub-issues, native blockers and labels before queueing', async () => {
    agent.script('plan', () => drafted(draft));
    agent.script('run', (req) => new Promise((_, reject) => {
      req.signal.throwIfAborted();
      req.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await api.editPlanDraft(plan.id, { ticket: { key: 'T2', door: 'one-way', title: 'Link the greeting' } });
    expect(github.issueCount('acme', 'widgets')).toBe(0);

    const approved = await api.approvePlan(plan.id);
    const [first, second] = approved.tickets;
    expect(approved).toMatchObject({ spec: { owner: 'acme', name: 'widgets', number: 1000 } });
    const spec = 1000;
    expect(visible(github.issue('acme', 'widgets', spec)!)).toMatchObject(draft.spec);
    expect(github.subIssues('acme', 'widgets', spec)).toEqual([first!.issueNumber, second!.issueNumber]);
    expect(visible(github.issue('acme', 'widgets', first!.issueNumber)!)).toMatchObject({
      title: 'Add hello.txt', body: 'Write hello.txt.', labels: ['model:claude:haiku/medium', 'door:two-way'],
    });
    expect(visible(github.issue('acme', 'widgets', second!.issueNumber)!)).toMatchObject({
      title: 'Link the greeting', body: 'Add a link.', labels: ['model:codex:gpt-6.2-sol/low', 'door:one-way'],
    });
    expect(await github.getBlockers('acme', 'widgets', second!.issueNumber)).toEqual([
      { owner: 'acme', name: 'widgets', number: first!.issueNumber, merged: false },
    ]);

    let running = false;
    let published = false;
    while (!running || !published) {
      const event = await events.next();
      if (event.type === 'ticket' && event.ticket.id === first!.id && event.ticket.state === 'running') running = true;
      if (event.type === 'plan' && event.plan.id === plan.id && event.plan.status === 'approved') published = true;
    }
    await events.close();
    expect((await api.getTicket(second!.id)).state).toBe('waiting');
    await expect(api.approvePlan(plan.id)).rejects.toThrow(/409/);
    expect(github.issueCount('acme', 'widgets')).toBe(3);
  });

  it('retries partial publication after a restart without duplicating issues or queueing early', async () => {
    agent.script('plan', () => drafted(draft));
    agent.script('run', (req) => new Promise((_, reject) => {
      req.signal.throwIfAborted();
      req.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await events.close();

    github.failNextSubIssue();
    await expect(api.approvePlan(plan.id)).rejects.toThrow(/temporarily unavailable/);
    expect(github.issueCount('acme', 'widgets')).toBe(2);
    const snapshot = await api.events();
    expect(await snapshot.next()).toMatchObject({ type: 'snapshot', tickets: [] });
    await snapshot.close();
    for (const server of servers.splice(0)) await server.close();

    api = start();
    const approved = await api.approvePlan(plan.id);
    expect(await api.getPlan(plan.id)).toMatchObject({ status: 'approved', approvedPlanId: approved.id, specIssue: approved.spec });
    expect(approved.spec?.number).toBe(1000);
    expect(approved.tickets.map((t) => t.issueNumber)).toEqual([1001, 1002]);
    expect(github.issueCount('acme', 'widgets')).toBe(3);
  });

  it('reuses the issue GitHub created when its create response was lost', async () => {
    agent.script('plan', () => drafted(draft));
    agent.script('run', (req) => new Promise((_, reject) => {
      req.signal.throwIfAborted();
      req.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await events.close();

    github.loseCreateIssueResponse();
    await expect(api.approvePlan(plan.id)).rejects.toThrow(/timed out/);
    expect(github.issueCount('acme', 'widgets')).toBe(1);

    const approved = await api.approvePlan(plan.id);
    expect(approved.spec?.number).toBe(1000);
    expect(approved.tickets.map((t) => t.issueNumber)).toEqual([1001, 1002]);
    expect(github.issueCount('acme', 'widgets')).toBe(3);
    expect(github.subIssues('acme', 'widgets', 1000)).toEqual([1001, 1002]);
  });

  it('reuses a Ticket issue whose create answer was lost, after a restart', async () => {
    agent.script('plan', () => drafted(draft));
    agent.script('run', (req) => new Promise((_, reject) => {
      req.signal.throwIfAborted();
      req.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
    }));
    let api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await events.close();

    // The Spec and first Ticket are saved; the second Ticket's issue exists on
    // GitHub but its number never reaches the store before the server restarts.
    github.loseCreateIssueResponse({ skip: 2 });
    await expect(api.approvePlan(plan.id)).rejects.toThrow(/timed out/);
    expect(github.issueCount('acme', 'widgets')).toBe(3);
    for (const server of servers.splice(0)) await server.close();

    api = start();
    const approved = await api.approvePlan(plan.id);
    expect(approved.spec?.number).toBe(1000);
    expect(approved.tickets.map((t) => t.issueNumber)).toEqual([1001, 1002]);
    expect(github.issueCount('acme', 'widgets')).toBe(3);
    expect(github.subIssues('acme', 'widgets', 1000)).toEqual([1001, 1002]);
    expect(await github.getBlockers('acme', 'widgets', 1002)).toEqual([
      { owner: 'acme', name: 'widgets', number: 1001, merged: false },
    ]);
  });

  describe('a failed approval (#96)', () => {
    async function draftedPlan(api: ReturnType<typeof start>) {
      const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
      const events = await api.events();
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
      await settled(events, plan.id);
      return { repo, plan, events };
    }

    it('puts the Plan back to drafted when nothing was published, so editing, replying and discarding work again', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { plan, events } = await draftedPlan(api);

      github.failNext('createIssue');
      await expect(api.approvePlan(plan.id)).rejects.toThrow(/500/);
      expect(github.issueCount('acme', 'widgets')).toBe(0);
      const failed = await api.getPlan(plan.id);
      expect(failed).toMatchObject({ status: 'drafted', approvalError: expect.stringMatching(/createIssue/) });
      // The failure reached the dashboard over SSE too.
      for (;;) {
        const event = await events.next();
        if (event.type === 'plan' && event.plan.id === plan.id && event.plan.approvalError) {
          expect(event.plan.status).toBe('drafted');
          break;
        }
      }
      await events.close();

      const edited = await api.editPlanDraft(plan.id, { spec: { title: 'Greetings, edited' } });
      expect(edited.draft?.spec.title).toBe('Greetings, edited');
      agent.script('plan', () => drafted(draft));
      expect((await api.replyToPlan(plan.id, { text: 'Also wave.' })).status).toBe('thinking');
      await untilTrue(async () => (await api.getPlan(plan.id)).status === 'drafted');
      await api.discardPlan(plan.id);
      await expect(api.getPlan(plan.id)).rejects.toThrow(/404/);
    });

    it('keeps a partly published Plan publishing with the failure note, and discarding it reports the issues left on GitHub', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { plan, events } = await draftedPlan(api);
      await events.close();

      github.failNextSubIssue();
      await expect(api.approvePlan(plan.id)).rejects.toThrow(/temporarily unavailable/);
      expect(await api.getPlan(plan.id)).toMatchObject({ status: 'publishing', approvalError: expect.stringMatching(/temporarily unavailable/) });
      await expect(api.editPlanDraft(plan.id, { spec: { title: 'x' } })).rejects.toThrow(/409/);

      // Choice: discarding succeeds; the issues already created stay on GitHub and are named.
      const result = await api.discardPlan(plan.id);
      expect(result.leftOnGitHub.map((i) => i.number)).toEqual([1000, 1001]);
      expect(github.issueCount('acme', 'widgets')).toBe(2);
      await expect(api.getPlan(plan.id)).rejects.toThrow(/404/);
    });

    it('counts an issue whose create answer was lost as published: the Plan stays publishing and discard reports it', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { plan, events } = await draftedPlan(api);
      await events.close();

      github.loseCreateIssueResponse(); // the Spec is created, its answer lost
      await expect(api.approvePlan(plan.id)).rejects.toThrow(/timed out/);
      expect(github.issueCount('acme', 'widgets')).toBe(1);
      expect((await api.getPlan(plan.id)).status).toBe('publishing');
      expect((await api.discardPlan(plan.id)).leftOnGitHub.map((i) => i.number)).toEqual([1000]);
    });

    it('reports a Ticket issue whose create answer was lost when discarding', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { plan, events } = await draftedPlan(api);
      await events.close();

      github.loseCreateIssueResponse({ skip: 1 }); // the first Ticket's answer is lost
      await expect(api.approvePlan(plan.id)).rejects.toThrow(/timed out/);
      expect(github.issueCount('acme', 'widgets')).toBe(2);
      expect((await api.discardPlan(plan.id)).leftOnGitHub.map((i) => i.number)).toEqual([1000, 1001]);
    });

    it('clears the failure note once a retried approval succeeds', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { plan, events } = await draftedPlan(api);
      await events.close();
      github.failNextSubIssue();
      await expect(api.approvePlan(plan.id)).rejects.toThrow();
      await api.approvePlan(plan.id);
      const approved = await api.getPlan(plan.id);
      expect(approved.status).toBe('approved');
      expect(approved.approvalError).toBeUndefined();
    });

    it('never leaves a Plan publishing when its Target Repo is removed during approval', async () => {
      agent.script('plan', () => drafted(draft));
      const api = start();
      const { repo, plan, events } = await draftedPlan(api);
      await events.close();

      const removal = api.removeTargetRepo(repo.id);
      const approval = api.approvePlan(plan.id).catch((error: unknown) => error);
      await removal;
      await approval;
      const after = await api.getPlan(plan.id);
      expect(after.status).not.toBe('publishing');
      if (after.status === 'drafted') {
        expect(github.issueCount('acme', 'widgets')).toBe(0);
        await api.discardPlan(plan.id);
        await expect(api.getPlan(plan.id)).rejects.toThrow(/404/);
      }
    });
  });

  it('marks a turn failed when the Planner crashes, and a reply retries it', async () => {
    agent
      .script('plan', () => {
        throw new Error('planner crashed');
      })
      .script('plan', () => round([{ question: 'Q?', recommended: 'A.' }]));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    const failed = await settled(events, plan.id);
    expect(failed.status).toBe('failed');
    expect(failed.messages.at(-1)).toMatchObject({ from: 'planner', text: expect.stringContaining('planner crashed') });

    await api.replyToPlan(plan.id, { text: 'Try again.' });
    const asked = await settled(events, plan.id);
    await events.close();
    expect(asked.status).toBe('asking');
  });

  it('starts two Plans together on one Target Repo after the default branch moved, and both reach the Planner', async () => {
    agent.otherwise('plan', () => round([{ question: 'Q?', recommended: 'A.' }]));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const seed = join(root, 'seed');
    commitFile(seed, 'NEWS.md', 'news\n', 'Move main');
    git(seed, 'push', remote, 'main');
    const events = await api.events();
    const [a, b] = await Promise.all([
      api.startPlan({ repoId: repo.id, idea: 'Greet people.' }),
      api.startPlan({ repoId: repo.id, idea: 'Wave at people.' }),
    ]);
    const settledPlans = new Map<number, Plan>();
    while (settledPlans.size < 2) {
      const event = await events.next();
      if (event.type === 'plan' && event.plan.status !== 'thinking') settledPlans.set(event.plan.id, event.plan);
    }
    await events.close();

    expect([settledPlans.get(a.id)!.status, settledPlans.get(b.id)!.status]).toEqual(['asking', 'asking']);
    expect(agent.calls).toHaveLength(2);
    for (const call of agent.calls) expect(git(call.cwd, 'rev-parse', 'HEAD')).toBe(git(remote, 'rev-parse', 'main'));
  });

  it('keeps the original idea when "just draft it" retries a failed first turn', async () => {
    agent
      .script('plan', () => {
        throw new Error('planner crashed');
      })
      .script('plan', () => drafted(draft));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    expect((await settled(events, plan.id)).status).toBe('failed');

    await api.replyToPlan(plan.id, { justDraft: true });
    const done = await settled(events, plan.id);
    await events.close();

    expect(done.status).toBe('drafted');
    expect(agent.calls[1]!.resumeSessionId).toBeUndefined();
    expect(agent.calls[1]!.instructions).toContain('Greet people.');
    expect(agent.calls[1]!.instructions).toMatch(/ask no more questions/i);
  });

  it('retries a resumed session with every unanswered reply after failed turns', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1' }))
      .script('plan', () => {
        throw new Error('planner crashed');
      })
      .script('plan', () => {
        throw new Error('planner crashed again');
      })
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await api.replyToPlan(plan.id, { text: 'Use HTML.' });
    expect((await settled(events, plan.id)).status).toBe('failed');
    await api.replyToPlan(plan.id, { text: 'Include a heading.' });
    expect((await settled(events, plan.id)).status).toBe('failed');
    await api.replyToPlan(plan.id, { justDraft: true });
    expect((await settled(events, plan.id)).status).toBe('drafted');
    await events.close();

    expect(agent.calls[2]!.instructions.split('\n\nChoose Ticket Model Tiers')[0]).toBe('Use HTML.\n\nInclude a heading.');
    expect(agent.calls[3]!.resumeSessionId).toBe('planner-1');
    expect(agent.calls[3]!.instructions).toMatch(/Use HTML\.\s+Include a heading\.\s+Just draft it\./);
    expect(agent.calls[3]!.instructions).not.toContain('Greet people.');
  });

  it('accepts "just draft it" while a Planner turn is running, and it supersedes that turn', async () => {
    let answering = false;
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1' }))
      .script('plan', (req) => {
        answering = true;
        return hang(req);
      })
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);
    await api.replyToPlan(plan.id, { text: 'Use HTML.' });
    await untilTrue(() => answering, 'the reply turn started');

    expect((await api.replyToPlan(plan.id, { justDraft: true })).status).toBe('thinking');
    const done = await settled(events, plan.id);
    await events.close();

    expect(done.status).toBe('drafted');
    expect(done.draft).toEqual(draft);
    expect(done.messages.filter((m) => m.from === 'planner' && m.round)).toHaveLength(1);
    expect(agent.calls).toHaveLength(3);
    expect(agent.calls[2]!.resumeSessionId).toBe('planner-1');
    expect(agent.calls[2]!.instructions).toContain('Use HTML.');
    expect(agent.calls[2]!.instructions).toMatch(/ask no more questions/i);
  });

  it('keeps distinct draft instructions and coalesces repeated commands while a superseded turn shuts down', async () => {
    let answering = false;
    let windingDown = false;
    const lateResult = Promise.withResolvers<ReturnType<typeof drafted>>();
    const shutdown = Promise.withResolvers<void>();
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1' }))
      .script('plan', () => {
        answering = true;
        return lateResult.promise;
      }, {
        shutdown: () => {
          windingDown = true;
          return shutdown.promise;
        },
      })
      .script('plan', () => drafted(draft, { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    try {
      await settled(events, plan.id);
      await api.replyToPlan(plan.id, { text: 'Use HTML.' });
      await untilTrue(() => answering, 'the reply turn started');

      expect((await api.replyToPlan(plan.id, { justDraft: true, text: 'Use semantic markup.' })).status).toBe('thinking');
      lateResult.resolve(drafted(draft, { message: 'Superseded result' }));
      await untilTrue(() => windingDown, 'the superseded turn began winding down');
      expect((await api.replyToPlan(plan.id, { text: 'just draft it' })).status).toBe('thinking');
      const withHeading = { justDraft: true, text: 'Include a heading.' } as const;
      expect((await api.replyToPlan(plan.id, withHeading)).status).toBe('thinking');
      expect((await api.replyToPlan(plan.id, withHeading)).status).toBe('thinking');
      shutdown.resolve();
      expect((await settled(events, plan.id)).status).toBe('drafted');
    } finally {
      lateResult.resolve(drafted(draft));
      shutdown.resolve();
      await events.close();
    }
    for (const server of servers.splice(0)) await server.close();

    const after = await start().getPlan(plan.id);
    expect(after).toMatchObject({ status: 'drafted', draft });
    expect(after.messages.filter((m) => m.from === 'user' && m.justDraft).map((m) => m.text))
      .toEqual(['Use semantic markup.', 'Include a heading.']);
    expect(after.messages.map((m) => m.text)).not.toContain('Superseded result');
    expect(agent.calls).toHaveLength(3);
    expect(agent.calls[2]!.instructions).toContain('Use semantic markup.');
    expect(agent.calls[2]!.instructions).toContain('Include a heading.');
  });

  it('never publishes a new round next to the previous draft when that round returns no draft', async () => {
    agent
      .script('plan', () => round([{ question: 'Plain text?', recommended: 'Yes.' }], { sessionId: 'planner-1', draft }))
      .script('plan', () => round([{ question: 'Which colour?', recommended: 'Blue.' }], { sessionId: 'planner-1' }));
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    await settled(events, plan.id);

    await api.replyToPlan(plan.id, { text: 'Use HTML.' });
    const after = await settled(events, plan.id);
    await events.close();

    expect(after.status).toBe('failed');
    expect(after.messages.filter((m) => m.from === 'planner' && m.round)).toHaveLength(1);
  });

  it.each([
    ['a blank recommended answer', round([{ question: 'Plain text?', recommended: '   ' }])],
    ['an empty Model Tier reason', drafted({ ...draft, tickets: [{ ...draft.tickets[0]!, tierReason: ' ' }] })],
    ['a blocker key not in the draft', drafted({ ...draft, tickets: [{ ...draft.tickets[0]!, blockedBy: ['T9'] }] })],
  ])('fails a Planner turn that returns %s', async (_, outcome) => {
    agent.script('plan', () => outcome);
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    const plan = await api.startPlan({ repoId: repo.id, idea: 'Greet people.' });
    const after = await settled(events, plan.id);
    await events.close();

    expect(after.status).toBe('failed');
    expect(after.draft).toBeNull();
    expect(after.messages.filter((m) => m.from === 'planner' && m.round)).toHaveLength(0);
  });
});
