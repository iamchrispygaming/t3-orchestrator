import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from '../src/server/server.ts';
import type { Plan, PlanDraft, Ticket } from '../src/shared/api.ts';
import { createApiClient, type ApiClient, type EventStream } from '../src/web/api.ts';
import { done, drafted, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilTrue } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const haiku = { agent: 'claude', model: 'haiku', effort: 'medium' } as const;
const sonnet = { agent: 'claude', model: 'sonnet', effort: 'medium' } as const;

const ticket = (key: string, blockedBy: string[] = [], over: Partial<PlanDraft['tickets'][number]> = {}) => ({
  key,
  title: `Ticket ${key}`,
  body: `Do ${key}.`,
  tier: haiku,
  tierReason: 'Small.',
  door: 'two-way' as const,
  blockedBy,
  ...over,
});

// T1 runs first; T2 and T3 wait on it.
const live: PlanDraft = {
  spec: { title: 'Greetings', body: 'Say hello.' },
  tickets: [ticket('T1'), ticket('T2', ['T1']), ticket('T3', ['T1'])],
};

// Rewrites T2 (body and tier), drops T3 and adds T4 after T2.
const amended: PlanDraft = {
  spec: live.spec,
  tickets: [
    ticket('T1'),
    ticket('T2', ['T1'], { body: 'Do T2 in Markdown.', tier: sonnet }),
    ticket('T4', ['T2'], { title: 'Ticket T4', body: 'Do T4.' }),
  ],
};

// An issue as GitHub renders it: HTML comments, like the Plan marker, are hidden.
function visible<T extends { body: string }>(issue: T): T {
  return { ...issue, body: issue.body.replace(/\s*<!--[\s\S]*?-->\s*/g, '') };
}

// The draft a Planner turn was given to build on: the live Plan as the amendment
// started from it, plus any edits.
function currentDraft(req: { instructions: string }): PlanDraft {
  const start = req.instructions.indexOf('Return the full updated draft when you redraw it.');
  const json = req.instructions.slice(req.instructions.indexOf('{', start), req.instructions.indexOf('\n\nChoose Ticket Model Tiers'));
  return JSON.parse(json) as PlanDraft;
}

function rewrite(draft: PlanDraft, changes: Record<string, Partial<PlanDraft['tickets'][number]>>): PlanDraft {
  return { ...draft, tickets: draft.tickets.map((t) => ({ ...t, ...changes[t.key] })) };
}

describe('Plan amendments', () => {
  let server: Server;
  let api: ApiClient;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let events: EventStream;
  let root: string;
  let repoId: number;

  beforeEach(async () => {
    root = createTestFolder();
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    agent = new FakeAgentRunner();
    server = start();
    api = client(server);
    events = await api.events();
    await events.next();
    repoId = (await api.addTargetRepo({ owner: 'acme', name: 'widgets' })).id;
  });

  afterEach(async () => {
    await events?.close();
    await server?.close();
  });

  function start() {
    return createServer({
      env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock: new FakeClock(), notifier: new FakeNotifier(),
    });
  }

  function client(s: Server) {
    return createApiClient((path, init) => Promise.resolve(s.app.request(path, init)));
  }

  async function settled(planId: number): Promise<Plan> {
    for (;;) {
      const event = await events.next();
      if (event.type === 'plan' && event.plan.id === planId && event.plan.status !== 'thinking') return event.plan;
    }
  }

  async function until(id: number, predicate: (ticket: Ticket) => boolean): Promise<Ticket> {
    for (;;) {
      const event = await events.next();
      if (event.type === 'ticket' && event.ticket.id === id && predicate(event.ticket)) return event.ticket;
    }
  }

  // Approves `live` and waits until T1 is Running (its Run hangs).
  async function approveLive() {
    agent.script('plan', () => drafted(live));
    agent.script('run', hang);
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const approved = await api.approvePlan(plan.id);
    await until(approved.tickets[0]!.id, (t) => t.state === 'running');
    return { plan, approved };
  }

  it('shows an amendment as a diff of added, changed and removed Tickets and edges against the live Plan', async () => {
    const { plan } = await approveLive();
    agent.script('plan', () => drafted(amended));

    const amendment = await api.amendPlan(plan.id, { text: 'Use Markdown for T2, drop T3 and add T4.' });
    expect(amendment).toMatchObject({ amendsPlanId: plan.id, status: 'thinking' });
    const result = await settled(amendment.id);

    expect(result.status).toBe('drafted');
    expect(result.diff).toEqual({
      spec: false,
      added: [{ key: 'T4', title: 'Ticket T4' }],
      changed: [{ key: 'T2', issueNumber: 1002, title: 'Ticket T2', fields: ['body', 'tier'] }],
      removed: [{ key: 'T3', issueNumber: 1003, title: 'Ticket T3' }],
      addedEdges: [{ key: 'T4', blockedBy: 'T2' }],
      removedEdges: [{ key: 'T3', blockedBy: 'T1' }],
      refused: [],
      conflicts: [],
    });
    expect(agent.calls.at(-1)).toMatchObject({ mode: 'plan', instructions: expect.stringContaining('Use Markdown for T2') });
    expect(agent.calls.at(-1)!.instructions).toContain('T1');
    expect(await api.getPlan(amendment.id)).toMatchObject({ diff: result.diff });
  });

  it('applies the approved diff on GitHub once, even when approval is retried after a failure and a restart', async () => {
    const { plan, approved } = await approveLive();
    const [t1, t2, t3] = approved.tickets;
    agent.script('plan', () => drafted(amended));
    const amendment = await api.amendPlan(plan.id, { text: 'Use Markdown for T2, drop T3 and add T4.' });
    await settled(amendment.id);

    github.failNext('removeBlocker');
    await expect(api.approvePlan(amendment.id)).rejects.toThrow();
    await events.close();
    await server.close();
    server = start();
    api = client(server);
    events = await api.events();
    await events.next();
    agent.script('run', hang);

    const reapproved = await api.approvePlan(amendment.id);
    const spec = approved.spec!.number;
    expect(github.issueCount('acme', 'widgets')).toBe(5);
    const t4 = reapproved.tickets.find((t) => t.title === 'Ticket T4')!;
    expect(github.subIssues('acme', 'widgets', spec)).toEqual([t1!.issueNumber, t2!.issueNumber, t3!.issueNumber, t4.issueNumber]);
    expect(visible(github.issue('acme', 'widgets', t2!.issueNumber)!)).toMatchObject({
      body: 'Do T2 in Markdown.', labels: expect.arrayContaining(['model:claude:sonnet/medium', 'door:two-way']), state: 'open',
    });
    // The hidden marker stays, so a later publication still finds the issue.
    expect(github.issue('acme', 'widgets', t2!.issueNumber)!.body).toMatch(/<!-- t3o:plan=\d+@.* ticket=T2 -->/);
    expect(visible(github.issue('acme', 'widgets', t4.issueNumber)!)).toMatchObject({
      title: 'Ticket T4', body: 'Do T4.', labels: ['model:claude:haiku/medium', 'door:two-way'], state: 'open',
    });
    expect(github.issue('acme', 'widgets', t3!.issueNumber)!.state).toBe('closed');
    expect((await github.getBlockers('acme', 'widgets', t4.issueNumber)).map((b) => b.number)).toEqual([t2!.issueNumber]);
    expect(await github.getBlockers('acme', 'widgets', t3!.issueNumber)).toEqual([]);

    expect(reapproved.tickets.map((t) => [t.issueNumber, t.state])).toEqual([
      [t1!.issueNumber, 'running'], [t2!.issueNumber, 'waiting'], [t4.issueNumber, 'waiting'],
    ]);
    expect(await api.getTicket(t2!.id)).toMatchObject({ tier: sonnet });
    expect((await api.getTicket(t3!.id)).state).toBe('cancelled');
    expect(await api.getPlan(amendment.id)).toMatchObject({ status: 'approved', specIssue: approved.spec });
    expect(await api.getPlan(plan.id)).toMatchObject({ amendedByPlanId: amendment.id });
    await expect(api.amendPlan(plan.id, { text: 'Again.' })).rejects.toThrow(/409/);
  });

  it('refuses an amendment that changes or removes a started Ticket and leaves GitHub untouched', async () => {
    const { plan, approved } = await approveLive();
    const [t1] = approved.tickets;
    agent.script('plan', () => drafted({
      spec: live.spec,
      tickets: [ticket('T2', [], { body: 'Do T2 first.' }), ticket('T3', ['T2'])],
    }));
    const amendment = await api.amendPlan(plan.id, { text: 'Drop T1 and start with T2.' });
    const result = await settled(amendment.id);
    expect(agent.calls.at(-1)!.instructions).toContain('These Tickets have started and must stay exactly as they are');

    expect(result.diff!.refused).toEqual([
      { key: 'T1', issueNumber: t1!.issueNumber, reason: expect.stringContaining('has started (running)') },
    ]);
    const before = JSON.stringify([1000, 1001, 1002, 1003].map((n) => github.issue('acme', 'widgets', n)));
    await expect(api.approvePlan(amendment.id)).rejects.toThrow(/409.*has started/);
    expect(JSON.stringify([1000, 1001, 1002, 1003].map((n) => github.issue('acme', 'widgets', n)))).toBe(before);
    expect(await api.getPlan(amendment.id)).toMatchObject({ status: 'drafted' });
    expect((await api.getTicket(t1!.id)).state).toBe('running');
  });

  it('re-plans a handed-back Ticket through the amendment flow and queues the rewritten Ticket once approved', async () => {
    agent.script('plan', () => drafted(live));
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Prepare partial work');
      return done({ status: 'needs-permission', reason: 'Need permission to read the fixture' });
    });
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const approved = await api.approvePlan(plan.id);
    const t1 = approved.tickets[0]!;
    await until(t1.id, (t) => t.state === 'handback');

    agent.script('plan', () => drafted({
      ...live,
      tickets: [ticket('T1', [], { body: 'Do T1 with the fixture in test/data.' }), ...live.tickets.slice(1)],
    }));
    const replan = await api.replanTicket(t1.id, { text: 'Use the fixture in test/data.' });
    expect(replan).toMatchObject({ amendsPlanId: plan.id, replanTicketId: t1.id });
    const result = await settled(replan.id);
    const instructions = agent.calls.at(-1)!.instructions;
    expect(instructions).toContain(`Re-plan Ticket #${t1.issueNumber}`);
    expect(instructions).toContain('Need permission to read the fixture');
    expect(instructions).toContain('Use the fixture in test/data.');
    expect(result.diff).toMatchObject({
      changed: [{ key: 'T1', issueNumber: t1.issueNumber, fields: ['body'] }], added: [], removed: [], refused: [],
    });
    expect((await api.getTicket(t1.id)).state).toBe('handback');

    agent.script('run', hang);
    await api.approvePlan(replan.id);
    expect(await until(t1.id, (t) => t.state === 'running')).toMatchObject({ handbackReason: null });
    await untilTrue(() => agent.calls.filter((c) => c.mode === 'run').length === 2, 'the second Run to start');
    expect(agent.calls.at(-1)).toMatchObject({ mode: 'run', instructions: expect.stringContaining('Do T1 with the fixture in test/data.') });
    expect(visible(github.issue('acme', 'widgets', t1.issueNumber)!).body).toBe('Do T1 with the fixture in test/data.');
  });

  it('keeps a rewritten Ready Ticket from starting until a failed approval is retried', async () => {
    await api.updateParallelLimits({ claude: 1 });
    agent.script('plan', () => drafted({ spec: live.spec, tickets: [ticket('T1'), ticket('T2')] }));
    agent.script('run', hang);
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const [t1, t2] = (await api.approvePlan(plan.id)).tickets;
    await until(t1!.id, (t) => t.state === 'running');
    expect((await api.getTicket(t2!.id)).state).toBe('ready');

    agent.script('plan', () => drafted({ spec: live.spec, tickets: [ticket('T1'), ticket('T2', [], { body: 'Do T2 better.' })] }));
    const amendment = await api.amendPlan(plan.id, { text: 'Improve T2.' });
    await settled(amendment.id);
    github.failNext('getBlockers');
    await expect(api.approvePlan(amendment.id)).rejects.toThrow();
    expect(visible(github.issue('acme', 'widgets', t2!.issueNumber)!).body).toBe('Do T2 better.');

    // The slot frees, but T2 must not start on its old text.
    await api.stopTicket(t1!.id);
    await until(t1!.id, (t) => t.state === 'handback');
    expect((await api.getTicket(t2!.id)).state).toBe('ready');
    expect(agent.calls.filter((c) => c.mode === 'run')).toHaveLength(1);

    agent.script('run', hang);
    await api.approvePlan(amendment.id);
    await untilTrue(() => agent.calls.filter((c) => c.mode === 'run').length === 2, 'the second Run to start');
    expect(agent.calls.at(-1)!.instructions).toContain('Do T2 better.');
  });

  it('refuses to re-plan a Ticket that is not handed back', async () => {
    const { approved } = await approveLive();
    await expect(api.replanTicket(approved.tickets[1]!.id, { text: 'Change it.' })).rejects.toThrow(/409/);
  });

  // Approves `live` and hands T1 back after its first Run asks for a permission.
  async function handBackT1() {
    agent.script('plan', () => drafted(live));
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Prepare partial work');
      return done({ status: 'needs-permission', reason: 'Need permission to read the fixture' });
    });
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const approved = await api.approvePlan(plan.id);
    await until(approved.tickets[0]!.id, (t) => t.state === 'handback');
    return { plan, approved };
  }

  it('writes only the fields an amendment changes and refuses one whose fields were edited on GitHub since it began', async () => {
    const { plan, approved } = await approveLive();
    const [, t2, t3] = approved.tickets;
    const ref = (n: number) => ({ owner: 'acme', name: 'widgets', number: n });
    const edit = async (n: number, change: (issue: { title: string; body: string; labels: string[] }) => Partial<{ title: string; body: string; labels: string[] }>) => {
      const issue = github.issue('acme', 'widgets', n)!;
      await github.updateIssue(ref(n), { title: issue.title, body: issue.body, labels: issue.labels, ...change(issue) });
    };
    // Edited on GitHub before any amendment: the amendment's baseline.
    await edit(t2!.issueNumber, (i) => ({ body: i.body.replace('Do T2.', 'Do T2, as edited on GitHub.'), labels: [...i.labels, 'bug'] }));

    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T2: { title: 'Renamed T2' }, T3: { body: 'Do T3 in Markdown.' } })));
    const first = await api.amendPlan(plan.id, { text: 'Rename T2 and rewrite T3.' });
    expect(first.draft!.tickets.find((t) => t.key === 'T2')!.body).toBe('Do T2, as edited on GitHub.');
    expect((await settled(first.id)).diff!.changed).toEqual([
      { key: 'T2', issueNumber: t2!.issueNumber, title: 'Ticket T2', fields: ['title'] },
      { key: 'T3', issueNumber: t3!.issueNumber, title: 'Ticket T3', fields: ['body'] },
    ]);
    // After it began: T2's body and door (not written by it) and T3's body (written by it).
    await edit(t2!.issueNumber, (i) => ({ body: i.body.replace('as edited', 'as edited twice'), labels: i.labels.map((l) => (l === 'door:two-way' ? 'door:one-way' : l)) }));
    await edit(t3!.issueNumber, (i) => ({ body: i.body.replace('Do T3.', 'Do T3 now.') }));
    const t2Now = github.issue('acme', 'widgets', t2!.issueNumber)!;
    const t3Now = github.issue('acme', 'widgets', t3!.issueNumber)!;

    await expect(api.approvePlan(first.id)).rejects.toThrow(/409.*edited on GitHub/);
    expect(github.issue('acme', 'widgets', t2!.issueNumber)).toEqual(t2Now);
    expect(github.issue('acme', 'widgets', t3!.issueNumber)).toEqual(t3Now);
    expect(await api.getPlan(first.id)).toMatchObject({
      status: 'drafted',
      diff: { conflicts: [{ key: 'T3', issueNumber: t3!.issueNumber, reason: expect.stringContaining('body') }] },
    });

    await api.discardPlan(first.id);
    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T2: { title: 'Renamed T2' }, T3: { tier: sonnet } })));
    const second = await api.amendPlan(plan.id, { text: 'Rename T2; T3 on Sonnet.' });
    expect((await settled(second.id)).diff!.changed.map((c) => [c.key, c.fields])).toEqual([['T2', ['title']], ['T3', ['tier']]]);
    // Edits on GitHub to fields the amendment doesn't write never block it.
    await edit(t2!.issueNumber, (i) => ({ labels: [...i.labels, 'docs'] }));
    await edit(t3!.issueNumber, (i) => ({ body: i.body.replace('Do T3 now.', 'Do T3 right now.') }));
    const before2 = github.issue('acme', 'widgets', t2!.issueNumber)!;
    const before3 = github.issue('acme', 'widgets', t3!.issueNumber)!;
    await api.approvePlan(second.id);
    expect(github.issue('acme', 'widgets', t2!.issueNumber)).toEqual({ ...before2, title: 'Renamed T2' });
    expect(github.issue('acme', 'widgets', t3!.issueNumber)).toEqual({
      ...before3, labels: [...before3.labels.filter((l) => !l.startsWith('model:')), 'model:claude:sonnet/medium'],
    });
  });

  it('takes the Model Tier and door baseline from GitHub labels, so Escalation causes no conflict', async () => {
    agent.script('plan', () => drafted(live));
    agent.script('run', () => done({ status: 'failed', reason: 'Too hard at this tier.' }));
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Prepare partial work');
      return done({ status: 'needs-permission', reason: 'Need permission to read the fixture' });
    });
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const t1 = (await api.approvePlan(plan.id)).tickets[0]!;
    const handedBack = await until(t1.id, (t) => t.state === 'handback');
    expect(handedBack.tier).not.toEqual(haiku); // escalated locally; its label still names Haiku

    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T1: { body: 'Do T1 with the fixture.' } })));
    const replan = await api.replanTicket(t1.id, { text: 'Use the fixture.' });
    expect(replan.draft!.tickets[0]!.tier).toEqual(haiku);
    expect((await settled(replan.id)).diff!.changed).toEqual([{ key: 'T1', issueNumber: t1.issueNumber, title: 'Ticket T1', fields: ['body'] }]);
    agent.script('run', hang);
    await api.approvePlan(replan.id);
    expect(visible(github.issue('acme', 'widgets', t1.issueNumber)!)).toMatchObject({
      body: 'Do T1 with the fixture.', labels: ['model:claude:haiku/medium', 'door:two-way'],
    });
  });

  it('treats a whitespace-only rewrite as no change, so such a Re-plan is refused', async () => {
    const { approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T1: { body: 'Do T1.  \r\n', title: ' Ticket T1' } })));
    const replan = await api.replanTicket(t1.id, { text: 'Try again.' });
    const result = await settled(replan.id);
    expect(result.diff!.changed).toEqual([]);
    expect(result.diff!.refused).toEqual([{ key: 'T1', issueNumber: t1.issueNumber, reason: expect.stringContaining('nothing changed') }]);
    await expect(api.approvePlan(replan.id)).rejects.toThrow(/409.*nothing changed/);
    expect((await api.getTicket(t1.id)).state).toBe('handback');
  });

  it('diffs blocking edges against the native dependencies GitHub holds when the amendment starts', async () => {
    const { plan, approved } = await approveLive();
    const [t1, , t3] = approved.tickets;
    const ref = (n: number) => ({ owner: 'acme', name: 'widgets', number: n });
    await github.removeBlocker(ref(t3!.issueNumber), ref(t1!.issueNumber)); // removed on GitHub

    agent.script('plan', () => drafted(live)); // restores T3 after T1
    const amendment = await api.amendPlan(plan.id, { text: 'T3 waits on T1 again.' });
    expect(amendment.draft!.tickets.find((t) => t.key === 'T3')!.blockedBy).toEqual([]);
    const result = await settled(amendment.id);
    expect(result.diff).toMatchObject({ addedEdges: [{ key: 'T3', blockedBy: 'T1' }], removedEdges: [], changed: [{ key: 'T3', fields: ['blockedBy'] }] });
    await api.approvePlan(amendment.id);
    expect((await github.getBlockers('acme', 'widgets', t3!.issueNumber)).map((b) => b.number)).toEqual([t1!.issueNumber]);
  });

  it('refuses an ordinary amendment that changes a handed-back Ticket; only its Re-plan may', async () => {
    const { plan, approved } = await handBackT1();
    agent.script('plan', () => drafted({ ...live, tickets: [ticket('T1', [], { body: 'Do T1 differently.' }), ...live.tickets.slice(1)] }));
    const amendment = await api.amendPlan(plan.id, { text: 'Rewrite T1.' });
    const result = await settled(amendment.id);
    expect(result.diff!.refused).toEqual([
      { key: 'T1', issueNumber: approved.tickets[0]!.issueNumber, reason: expect.stringContaining('has started (handback)') },
    ]);
    await expect(api.approvePlan(amendment.id)).rejects.toThrow(/409.*has started/);
    expect((await api.getTicket(approved.tickets[0]!.id)).state).toBe('handback');
  });

  it('refuses a Re-plan that leaves the handed-back Ticket unchanged, and the Ticket stays handed back', async () => {
    const { approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    agent.script('plan', () => drafted(live));
    const replan = await api.replanTicket(t1.id, { text: 'Try again.' });
    expect((await settled(replan.id)).diff!.refused).toEqual([
      { key: 'T1', issueNumber: t1.issueNumber, reason: expect.stringContaining('nothing changed') },
    ]);
    await expect(api.approvePlan(replan.id)).rejects.toThrow(/409.*nothing changed/);
    expect(await api.getTicket(t1.id)).toMatchObject({ state: 'handback' });
    expect(agent.calls.filter((c) => c.mode === 'run')).toHaveLength(1);
  });

  it('refuses Retry and Take over while a Re-plan approval is unfinished, until it is discarded', async () => {
    const { approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    agent.script('plan', () => drafted({ ...live, tickets: [ticket('T1', [], { body: 'Do T1 with the fixture.' }), ...live.tickets.slice(1)] }));
    const replan = await api.replanTicket(t1.id, { text: 'Use the fixture.' });
    await settled(replan.id);
    github.failNext('getBlockers'); // GitHub takes the rewrite, then the read after it fails
    await expect(api.approvePlan(replan.id)).rejects.toThrow();
    expect(visible(github.issue('acme', 'widgets', t1.issueNumber)!).body).toBe('Do T1 with the fixture.');
    expect((await api.getPlan(replan.id)).status).toBe('publishing');

    await expect(api.retryTicket(t1.id, haiku)).rejects.toThrow(new RegExp(`409.*Plan ${replan.id}`));
    await expect(api.takeOverTicket(t1.id)).rejects.toThrow(new RegExp(`409.*Plan ${replan.id}`));
    expect((await api.getTicket(t1.id)).state).toBe('handback');

    await api.discardPlan(replan.id);
    agent.script('run', hang);
    expect(await api.retryTicket(t1.id, haiku)).toMatchObject({ state: 'ready' });
    // Discarding took the Ticket's text from GitHub, which already held the rewrite.
    await untilTrue(() => agent.calls.filter((c) => c.mode === 'run').length === 2, 'the second Run to start');
    expect(agent.calls.at(-1)!.instructions).toContain('Do T1 with the fixture.');
  });

  it('cancels a Ticket whose issue a partial approval already closed when the amendment is discarded', async () => {
    const { plan, approved } = await approveLive();
    const t3 = approved.tickets[2]!;
    agent.script('plan', (req) => drafted({
      ...currentDraft(req),
      tickets: [...currentDraft(req).tickets.filter((t) => t.key !== 'T3'), ticket('T4')],
    }));
    const amendment = await api.amendPlan(plan.id, { text: 'Replace T3 with T4.' });
    await settled(amendment.id);
    github.failNext('getBlockers'); // T3's issue is closed, then the read after it fails
    await expect(api.approvePlan(amendment.id)).rejects.toThrow();
    expect(github.issue('acme', 'widgets', t3.issueNumber)!.state).toBe('closed');
    expect((await api.getTicket(t3.id)).state).toBe('waiting');

    await api.discardPlan(amendment.id);
    expect((await api.getTicket(t3.id)).state).toBe('cancelled');
  });

  it.each(['addLabels', 'removeLabel'] as const)('finishes a Model Tier label swap on re-approval after %s failed', async (method) => {
    const { plan, approved } = await approveLive();
    const t2 = approved.tickets[1]!;
    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T2: { tier: sonnet } })));
    const amendment = await api.amendPlan(plan.id, { text: 'T2 on Sonnet.' });
    await settled(amendment.id);

    github.failNext(method);
    await expect(api.approvePlan(amendment.id)).rejects.toThrow(/502/);
    // Never left without a Model Tier label: the new one is added before the old one goes.
    expect(github.issue('acme', 'widgets', t2.issueNumber)!.labels.filter((l) => l.startsWith('model:')))
      .toEqual(method === 'addLabels' ? ['model:claude:haiku/medium'] : ['model:claude:haiku/medium', 'model:claude:sonnet/medium']);

    await api.approvePlan(amendment.id);
    expect(github.issue('acme', 'widgets', t2.issueNumber)!.labels.sort()).toEqual(['door:two-way', 'model:claude:sonnet/medium']);
    expect(await api.getTicket(t2.id)).toMatchObject({ tier: sonnet });
  });

  it('refuses to finish a label swap when a different routing label appeared on GitHub, and removes nothing', async () => {
    const { plan, approved } = await approveLive();
    const t2 = approved.tickets[1]!;
    const ref = { owner: 'acme', name: 'widgets', number: t2.issueNumber };
    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T2: { tier: sonnet } })));
    const amendment = await api.amendPlan(plan.id, { text: 'T2 on Sonnet.' });
    await settled(amendment.id);
    github.failNext('removeLabel');
    await expect(api.approvePlan(amendment.id)).rejects.toThrow(/502/);

    // The user replaces the old Haiku label with Opus on GitHub before the retry.
    await github.removeLabel(ref, 'model:claude:haiku/medium');
    await github.addLabels(ref, ['model:claude:opus/high']);
    const labels = github.issue('acme', 'widgets', t2.issueNumber)!.labels;

    await expect(api.approvePlan(amendment.id)).rejects.toThrow(/409.*edited on GitHub/);
    expect(github.issue('acme', 'widgets', t2.issueNumber)!.labels).toEqual(labels);
    expect(labels).toContain('model:claude:opus/high');
  });

  it('puts a Ticket that gained an unmerged blocker back to Waiting when a partial approval is discarded', async () => {
    await api.updateParallelLimits({ claude: 1 });
    agent.script('plan', () => drafted({ spec: live.spec, tickets: [ticket('T1'), ticket('T2')] }));
    agent.script('run', hang);
    const plan = await api.startPlan({ repoId, idea: 'Greet people.' });
    await settled(plan.id);
    const [t1, t2] = (await api.approvePlan(plan.id)).tickets;
    await until(t1!.id, (t) => t.state === 'running');
    expect((await api.getTicket(t2!.id)).state).toBe('ready');

    agent.script('plan', (req) => drafted(rewrite(currentDraft(req), { T2: { blockedBy: ['T1'] } })));
    const amendment = await api.amendPlan(plan.id, { text: 'T2 after T1.' });
    await settled(amendment.id);
    github.failNext('getBlockers'); // the blocker is added on GitHub, then the read after it fails
    await expect(api.approvePlan(amendment.id)).rejects.toThrow();
    expect((await github.getBlockers('acme', 'widgets', t2!.issueNumber)).map((b) => b.number)).toEqual([t1!.issueNumber]);

    await api.discardPlan(amendment.id);
    expect((await api.getTicket(t2!.id)).state).toBe('waiting');
    await api.stopTicket(t1!.id); // the slot frees while T1 is unmerged
    await until(t1!.id, (t) => t.state === 'handback');
    expect((await api.getTicket(t2!.id)).state).toBe('waiting');
    expect(agent.calls.filter((c) => c.mode === 'run')).toHaveLength(1);
  });

  it('cancels a re-planned Ticket the diff removes and closes its pull request instead of reopening it', async () => {
    const { approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    const { prNumber } = await api.getTicket(t1.id);
    expect(prNumber).not.toBeNull();
    agent.script('plan', (req) => drafted({
      ...currentDraft(req),
      tickets: [ticket('T5', [], { title: 'Ticket T5' }), ...currentDraft(req).tickets.filter((t) => t.key !== 'T1')
        .map((t) => ({ ...t, blockedBy: t.blockedBy.filter((k) => k !== 'T1') }))],
    }));
    const replan = await api.replanTicket(t1.id, { text: 'Replace T1 with T5.' });
    expect((await settled(replan.id)).diff!.removed).toEqual([{ key: 'T1', issueNumber: t1.issueNumber, title: 'Ticket T1' }]);

    await api.approvePlan(replan.id);
    // Cancelled as any cancellation ends: a handed-back worktree is kept, and said where.
    const worktree = join(root, 'data', 'repos', 'acme', 'widgets', 'work', String(t1.issueNumber));
    expect(await api.getTicket(t1.id)).toMatchObject({ state: 'cancelled', keptFolders: { worktree } });
    expect(existsSync(worktree)).toBe(true);
    expect(github.issue('acme', 'widgets', t1.issueNumber)!.state).toBe('closed');
    expect(github.pulls('acme', 'widgets').find((p) => p.number === prNumber)).toMatchObject({
      state: 'closed', merged: false, comments: [expect.stringContaining('removed its Ticket')],
    });
  });

  it('closes the PR a Re-plan reopens when Cancel Plan runs during that approval', async () => {
    const { plan, approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    const { prNumber } = await api.getTicket(t1.id);
    await github.closePullRequest('acme', 'widgets', prNumber!);
    agent.script('plan', () => drafted({
      ...live,
      tickets: [ticket('T1', [], { body: 'Do T1 with the fixture in test/data.' }), ...live.tickets.slice(1)],
    }));
    const replan = await api.replanTicket(t1.id, { text: 'Use the fixture in test/data.' });
    await settled(replan.id);

    const reopen = github.holdReopenPullRequest();
    const approving = api.approvePlan(replan.id).catch((error: unknown) => error);
    await reopen.arrived;
    const cancelling = api.cancelPlan(plan.id).catch((error: unknown) => error);
    for (;;) { // Cancel Plan marks the Plan cancelled and starts cancelling T1 at once
      const event = await events.next();
      if (event.type === 'plan' && event.plan.id === plan.id && event.plan.status === 'cancelled') break;
    }
    reopen.release(); // the reopen lands after Cancel Plan started
    await approving;
    await cancelling;

    await untilTrue(async () => (await api.getTicket(t1.id)).state === 'cancelled', 'T1 is cancelled');
    await untilTrue(() => github.pulls('acme', 'widgets').find((p) => p.number === prNumber)!.state === 'closed', 'its PR is closed');
  });

  it('keeps a removed Ticket Merged when its PR merges on GitHub during the approval', async () => {
    const { approved } = await handBackT1();
    const t1 = approved.tickets[0]!;
    const { prNumber } = await api.getTicket(t1.id);
    agent.script('plan', (req) => drafted({
      ...currentDraft(req),
      tickets: [ticket('T5', [], { title: 'Ticket T5' }), ...currentDraft(req).tickets.filter((t) => t.key !== 'T1')
        .map((t) => ({ ...t, blockedBy: t.blockedBy.filter((k) => k !== 'T1') }))],
    }));
    const replan = await api.replanTicket(t1.id, { text: 'Replace T1 with T5.' });
    await settled(replan.id);

    const read = github.holdGetPullRequest('acme', 'widgets', prNumber!);
    const approving = api.approvePlan(replan.id);
    await read.arrived; // the read answers "open"
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    read.release();
    await approving;

    await untilTrue(async () => (await api.getTicket(t1.id)).state === 'merged', 'T1 stays Merged');
    expect(github.pulls('acme', 'widgets').find((p) => p.number === prNumber)).toMatchObject({ merged: true, comments: [] });
  });
});
