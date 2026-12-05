// What GitHub allows decides whether an approved Two-way Ticket merges itself:
// CI that exists, the repo's merge methods, branch protection and the PR's base.
// The merge step reads everything first, then checks it all with no await
// before the merge call: these tests change GitHub during those reads.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunOutcome } from '../src/server/agent-runner.ts';
import { NOTIFICATION_BATCH_MS } from '../src/server/needs-you.ts';
import { GITHUB_POLL_INTERVAL_MS } from '../src/server/poller.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, Ticket, TicketState } from '../src/shared/api.ts';
import { createApiClient } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe('merging under GitHub\'s branch policy', () => {
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let notifier: FakeNotifier;
  let clock: FakeClock;
  let server: Server;
  // The Agent's door call on the scripted Run: Two-way unless a test says otherwise.
  let runCall: Partial<RunOutcome>;

  beforeEach(() => {
    runCall = {};
    const root = createTestFolder();
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    github.addIssue('acme', 'widgets', { number: 7, title: 'Add a greeting file', body: 'Write hello.txt.', labels: ['door:two-way'] });
    agent = new FakeAgentRunner();
    notifier = new FakeNotifier();
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done(runCall);
    });
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, notifier });
  });

  afterEach(async () => {
    await server.close();
  });

  // Registers issue #7 as a Two-way Ticket. `until` waits for a Ticket event that
  // passes `test`, after the Ticket has been Reviewing.
  async function register() {
    const api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    await events.next();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
    let reviewed = false;
    async function until(test: (t: Ticket) => boolean): Promise<Ticket> {
      for (;;) {
        const event = await events.next();
        if (event.type !== 'ticket' || event.ticket.id !== ticket.id) continue;
        if (event.ticket.state === 'reviewing') reviewed = true;
        if (reviewed && test(event.ticket)) return event.ticket;
      }
    }
    const settled = (...states: TicketState[]) => until((t) => states.includes(t.state));
    return { until, settled, close: () => events.close() };
  }

  const pull = () => github.pulls('acme', 'widgets')[0]!;
  const ended = ['awaiting-merge', 'merged', 'handback'] as const;

  it('stops at the merge Checkpoint when the head has no CI at all', async () => {
    github.setChecks('acme', 'widgets', 'none');
    agent.script('review', () => approve());
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(pull().merged).toBe(false);
    await clock.advance(NOTIFICATION_BATCH_MS);
    expect(notifier.sent).toEqual([expect.objectContaining({ title: 'Awaiting merge' })]);
  });

  it('merges with the method the repo allows when it allows no squash merges', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'merge', requiresApproval: false });
    agent.script('review', () => approve());
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('merged');
    await w.close();
    expect(pull()).toMatchObject({ merged: true, mergeMethod: 'merge' });
  });

  // The door is the most cautious of the planned label, the Agent's call and the
  // reviewer's: any One-way wins, and an unclear or missing call counts as One-way.
  const { door: _door, ...noDoorCall } = approve();
  it.each([
    ['the reviewer calls it One-way', { review: approve({ door: 'one-way' }) }],
    ['the reviewer calls it unclear', { review: approve({ door: 'unclear' }) }],
    ['the reviewer makes no door call', { review: noDoorCall as unknown as ReturnType<typeof approve> }],
    ['the Agent calls it One-way', { run: { door: 'one-way' as const } }],
    ['the Agent calls it unclear', { run: { door: 'unclear' as const } }],
  ])('stops a planned Two-way Ticket at the merge Checkpoint when %s', async (_what, calls) => {
    if ('run' in calls) runCall = calls.run;
    agent.otherwise('review', () => ('review' in calls ? calls.review : approve()));
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
    expect(pull().merged).toBe(false);
  });

  it('stops at the merge Checkpoint when branch policy asks for a human, and never calls merge', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'squash', requiresApproval: true });
    agent.script('review', () => approve());
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  it('hands back a Ticket whose PR was retargeted to another base, without merging', async () => {
    agent.script('review', () => {
      github.retargetPullRequest('acme', 'widgets', pull().number, 'release');
      return approve();
    });
    const w = await register();
    const ticket = await w.settled(...ended);
    await w.close();
    expect(ticket.state).toBe('handback');
    expect(ticket.handbackReason).toContain('release');
    expect(pull().merged).toBe(false);
  });

  it('hands back, not merges, when the PR is retargeted while the merge step reads GitHub', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets');
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.retargetPullRequest('acme', 'widgets', pull().number, 'release');
    hold.release();
    const ticket = await w.settled(...ended);
    await w.close();
    expect(ticket.state).toBe('handback');
    expect(pull().merged).toBe(false);
  });

  it('stops at the Checkpoint when a poll records a One-way door while the merge step reads GitHub', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets');
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    await w.until((t) => t.door === 'one-way');
    hold.release();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(pull().merged).toBe(false);
  });

  // One policy read decides both: a check required after CI was read can't slip past.
  it('reads the merge policy before PR CI and evaluates CI against that policy\'s required checks', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'squash', requiresApproval: false, requiredChecks: [{ context: 'scan', appId: 42 }] });
    agent.script('review', () => approve());
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('merged');
    await w.close();
    const reads = github.calls.map((c) => c.method).filter((m) => m === 'getMergePolicy' || m === 'getPullRequestChecks');
    // Policy, CI against it, then the policy again in the final identity read.
    expect(reads).toEqual(['getMergePolicy', 'getPullRequestChecks', 'getMergePolicy']);
    expect(github.requiredChecksAsked).toEqual([[{ context: 'scan', appId: 42 }]]);
  });

  it('stops at the Checkpoint when strict required checks apply and the PR head lacks the base tip', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'squash', requiresApproval: false, strict: true });
    agent.script('review', () => {
      github.setUpToDate('acme', 'widgets', pull().number, false);
      return approve();
    });
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  it('merges under strict required checks when the PR head has the base tip', async () => {
    github.setMergePolicy('acme', 'widgets', { method: 'squash', requiresApproval: false, strict: true });
    agent.script('review', () => approve());
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('merged');
    await w.close();
  });

  // The user may want the PR merged into the old default or the new one: their call.
  it('stops at the Checkpoint when the repo\'s default branch changed since the Ticket was registered', async () => {
    agent.script('review', () => {
      github.setDefaultBranch('acme', 'widgets', 'release');
      return approve();
    });
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(pull().merged).toBe(false);
  });

  // Closing the issue cancels the Ticket (Spec story 84; Cancelled comes with #141).
  it('does not merge a Ticket whose issue was closed on GitHub before the merge', async () => {
    agent.script('review', () => {
      github.closeIssue('acme', 'widgets', 7);
      return approve();
    });
    const w = await register();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  // The policy is read again in the final identity read: one that changed since the
  // read CI was judged against is never merged on; CI and policy are read again later.
  it.each([
    ['signing becomes required (needs a human)', { method: 'squash' as const, requiresApproval: true }, 'awaiting-merge'],
    ['the allowed method changes', { method: 'rebase' as const, requiresApproval: false }, 'merged'],
  ])('does not merge on the older policy when %s during the CI read, and decides again later', async (_what, changed, finally_) => {
    const hold = github.holdPullRequestChecks();
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.setMergePolicy('acme', 'widgets', changed);
    hold.release();
    while (github.calls.filter((c) => c.method === 'getMergePolicy').length < 2) await settle();
    await settle();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    expect((await w.settled(...ended)).state).toBe(finally_);
    await w.close();
    if (finally_ === 'merged') expect(pull().mergeMethod).toBe('rebase'); // the final policy's method
  });

  // The final identity read takes the policy again first, then the issue and the PR:
  // a door edit or a close during that second policy read is still seen.
  it('stops at the Checkpoint when door:one-way is set during the second policy read', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets', { skip: 1 });
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    hold.release();
    expect(await w.settled(...ended)).toMatchObject({ state: 'awaiting-merge', door: 'one-way' });
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  it('does not merge when the issue closes during the second policy read', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets', { skip: 1 });
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.closeIssue('acme', 'widgets', 7);
    hold.release();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  // The issue is part of the final identity read, after policy and CI.
  it('does not merge when the issue closes while the merge step reads the branch policy', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets');
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.closeIssue('acme', 'widgets', 7);
    hold.release();
    expect((await w.settled(...ended)).state).toBe('awaiting-merge');
    await w.close();
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  // No poll runs here: only the merge step's own (final) label read can see the edit.
  it('stops at the Checkpoint when door:one-way is set on GitHub while the merge step reads the branch policy', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets');
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    hold.release();
    const ticket = await w.settled(...ended);
    await w.close();
    expect(ticket).toMatchObject({ state: 'awaiting-merge', door: 'one-way' });
    expect(github.calls.some((c) => c.method === 'mergePullRequest')).toBe(false);
  });

  it('hands back a retargeted PR even when a One-way door arrived during the same reads', async () => {
    const hold = github.holdMergePolicy('acme', 'widgets');
    agent.script('review', () => approve());
    const w = await register();
    await hold.arrived;
    github.retargetPullRequest('acme', 'widgets', pull().number, 'release');
    github.setLabels('acme', 'widgets', 7, ['door:one-way']);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    await w.until((t) => t.door === 'one-way');
    hold.release();
    expect((await w.settled(...ended)).state).toBe('handback');
    await w.close();
  });

  // GitHub recomputes the test merge commit when the base moves: CI read for the old one is no evidence.
  it('does not merge on CI read for a test merge commit the PR no longer has, and reads the new one later', async () => {
    const hold = github.holdPullRequestChecks();
    agent.script('review', () => approve());
    agent.script('run', (req) => hang(req));
    const w = await register();
    await hold.arrived;
    github.setTestMergeCommit('acme', 'widgets', pull().number, 'test-merge-b');
    github.setPullRequestChecks('acme', 'widgets', pull().number, 'failure'); // red on the new test merge commit
    hold.release();
    while (github.calls.filter((c) => c.method === 'getPullRequest').length < 2) await settle();
    await settle();
    expect(pull().merged).toBe(false);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    expect((await w.until((t) => t.state !== 'reviewing')).state).toBe('ready');
    await w.close();
    expect(pull().merged).toBe(false);
  });

  it.each([
    ['its test merge commit is not computed yet', (n: number) => github.setTestMergeCommit('acme', 'widgets', n, null), (n: number) => github.setTestMergeCommit('acme', 'widgets', n, 'test-merge-c')],
    ['its mergeability is not known yet', (n: number) => github.setMergeable('acme', 'widgets', n, null), (n: number) => github.setMergeable('acme', 'widgets', n, true)],
  ])('waits while %s, then merges', async (_what, unsettle, resolve) => {
    agent.script('review', () => {
      unsettle(pull().number);
      return approve();
    });
    const w = await register();
    await w.settled('reviewing');
    while (!github.calls.some((c) => c.method === 'getPullRequestChecks')) await settle();
    await settle();
    expect(pull().merged).toBe(false);
    resolve(pull().number);
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    expect((await w.settled(...ended)).state).toBe('merged');
    await w.close();
  });

  it('does not merge when the PR\'s CI fails though its head is green, and takes the failed-CI path', async () => {
    agent.script('review', () => {
      github.setPullRequestChecks('acme', 'widgets', pull().number, 'failure');
      return approve();
    });
    agent.script('run', (req) => hang(req));
    const w = await register();
    const ticket = await w.until((t) => t.state !== 'reviewing');
    await w.close();
    expect(ticket.state).toBe('ready');
    expect(ticket.tier).not.toEqual(tier); // escalated one Model Tier up, like red CI after a Run
    expect(pull().merged).toBe(false);
  });

  it('rechecks pending PR CI later instead of leaving the Ticket in Reviewing', async () => {
    agent.script('review', () => {
      github.setPullRequestChecks('acme', 'widgets', pull().number, 'pending');
      return approve();
    });
    const w = await register();
    await w.settled('reviewing');
    while (!github.calls.some((c) => c.method === 'getPullRequestChecks')) await settle();
    await settle();
    expect(pull().merged).toBe(false);
    github.setPullRequestChecks('acme', 'widgets', pull().number, 'success');
    clock.advance(GITHUB_POLL_INTERVAL_MS);
    expect((await w.settled(...ended)).state).toBe('merged');
    await w.close();
  });
});
