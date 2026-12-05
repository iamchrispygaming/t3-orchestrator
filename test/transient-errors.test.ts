// A transient Orchestrator or GitHub error never strands a Ticket (#64, #90): a Run
// cut short by one goes back to Ready and starts again by itself after a backoff on
// the engine's clock, and a failed label read at the merge step is retried, reusing
// the Review. A lasting error never spins and holds no Agent slot while it waits.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelLabel } from '../src/server/labels.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier } from '../src/shared/api.ts';
import { createApiClient, type ApiClient } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { untilIdle } from './support/idle.ts';
import { createTestFolder } from './support/test-folder.ts';

const haiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const sonnet: ModelTier = { agent: 'claude', model: 'sonnet', effort: 'medium' };
const MINUTE = 60_000;
type TicketDetail = Awaited<ReturnType<ApiClient['getTicket']>>;

describe('transient errors', () => {
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let server: Server;
  let api: ApiClient;
  let repoId: number;

  beforeEach(async () => {
    const root = createTestFolder();
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    for (const number of [7, 8]) github.addIssue('acme', 'widgets', { number, title: `Issue ${number}`, body: 'Write hello.txt.' });
    agent = new FakeAgentRunner();
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    agent.otherwise('review', () => approve());
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: agent, clock, log: () => {} });
    api = createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
    repoId = (await api.addTargetRepo({ owner: 'acme', name: 'widgets' })).id;
  });

  afterEach(async () => {
    await server.close();
  });

  async function until(id: number, test: (t: TicketDetail) => boolean, what: string) {
    await vi.waitFor(async () => {
      const ticket = await api.getTicket(id);
      if (!test(ticket)) throw new Error(`waiting until ${what}; now ${ticket.state}`);
    }, { timeout: 15_000 });
  }

  async function advance(ms: number) {
    await untilIdle();
    await clock.advance(ms);
    await untilIdle();
  }

  const register = (issueNumber = 7, tier = haiku) => api.registerTicket({ repoId, issueNumber, tier, door: 'two-way' });
  const runCount = () => agent.calls.filter((c) => c.mode === 'run').length;

  // Fails every getIssue for issue 7 from the `from`-th call on while `failing()` holds.
  function failIssueReads(from: number, failing: () => boolean) {
    const read = github.getIssue.bind(github);
    let calls = 0;
    return vi.spyOn(github, 'getIssue').mockImplementation(async (owner, name, number) => {
      if (number === 7 && ++calls >= from && failing()) throw new Error('GitHub getIssue failed: 502 Bad Gateway');
      return read(owner, name, number);
    });
  }

  describe('a Run cut short by a GitHub error (#90)', () => {
    it('starts again by itself at the same Model Tier once the backoff passes', async () => {
      github.failNext('createPullRequest');
      const ticket = await register();
      await until(ticket.id, (t) => t.state === 'ready' && t.runs.length === 1, 'Ready again');
      expect((await api.getTicket(ticket.id)).runs[0]).toMatchObject({ tier: haiku, outcome: 'interrupted' });

      await advance(MINUTE);

      await until(ticket.id, (t) => t.state === 'merged', 'merged');
      expect((await api.getTicket(ticket.id)).runs.map((r) => [r.tier, r.outcome])).toEqual([[haiku, 'interrupted'], [haiku, 'done']]);
    });

    it('spaces Runs by a growing backoff while the error lasts, up to a cap', async () => {
      github.failNext('createPullRequest', 1000);
      const ticket = await register();
      await until(ticket.id, (t) => t.state === 'ready' && t.runs.length === 1, 'the first Run ends');

      const gaps = [1, 2, 4, 8, 15, 15];
      for (const [index, gap] of gaps.entries()) {
        await advance(gap * MINUTE - 1_000);
        expect(runCount()).toBe(index + 1);
        await advance(1_000);
        await until(ticket.id, (t) => t.state === 'ready' && t.runs.length === index + 2, `Run ${index + 2} ends`);
      }
    });

    it('holds no Agent slot while it waits: the next Ticket in the queue starts', async () => {
      await api.updateParallelLimits({ claude: 1 });
      github.failNext('createPullRequest');
      const first = await register(7);
      await until(first.id, (t) => t.state === 'ready' && t.runs.length === 1, 'the first Ticket waits');
      agent.script('run', (req) => hang(req));

      const second = await register(8);

      await until(second.id, (t) => t.state === 'running' && t.runs.length === 1, 'the second Ticket runs');
    });
  });

  describe('a failed label read (#64)', () => {
    it('at dispatch: no Run, no Escalation; the first Run starts at the current tier once GitHub is back', async () => {
      let failing = true;
      failIssueReads(2, () => failing); // registration reads the issue once; the dispatch read fails
      const ticket = await register();
      await until(ticket.id, (t) => t.state === 'ready', 'Ready again');
      await advance(5 * MINUTE);
      expect(runCount()).toBe(0);

      github.setLabels('acme', 'widgets', 7, [modelLabel(sonnet)]);
      failing = false;
      await advance(15 * MINUTE);

      await until(ticket.id, (t) => t.state === 'merged', 'merged');
      const after = await api.getTicket(ticket.id);
      expect(after.runs.map((r) => r.tier)).toEqual([sonnet]);
    });

    it('after an approving Review: no merge while it fails, then the same Review merges it', async () => {
      let failing = false;
      failIssueReads(1, () => failing);
      agent.script('review', () => {
        failing = true;
        return approve();
      });
      const ticket = await register();
      await until(ticket.id, (t) => t.reviews.length === 1 && t.reviews[0]!.verdict === 'approve', 'approved');
      await advance(5 * MINUTE);
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: false });
      expect((await api.getTicket(ticket.id)).state).not.toBe('merged');

      failing = false;
      await advance(15 * MINUTE);

      await until(ticket.id, (t) => t.state === 'merged', 'merged');
      expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
      expect(runCount()).toBe(1);
    });

    it('after an approving Review: a read that fails on the pending-CI recheck is retried until it merges', async () => {
      let failing = false;
      failIssueReads(1, () => failing);
      agent.script('review', () => {
        github.setChecks('acme', 'widgets', 'pending');
        return approve();
      });
      const ticket = await register();
      await until(ticket.id, (t) => t.reviews.length === 1 && t.reviews[0]!.verdict === 'approve', 'approved');
      await advance(0); // the first decision finds CI pending and schedules a recheck

      failing = true;
      await advance(30_000); // the recheck's label read fails
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: false });

      failing = false;
      github.setChecks('acme', 'widgets', 'success');
      await advance(15 * MINUTE);

      await until(ticket.id, (t) => t.state === 'merged', 'merged');
      expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
    });

    it('after an approving Review: a door changed to one-way meanwhile is honoured', async () => {
      let failing = false;
      failIssueReads(1, () => failing);
      agent.script('review', () => {
        failing = true;
        return approve();
      });
      const ticket = await register();
      await until(ticket.id, (t) => t.reviews.length === 1 && t.reviews[0]!.verdict === 'approve', 'approved');
      github.setLabels('acme', 'widgets', 7, ['door:one-way']);

      failing = false;
      await advance(15 * MINUTE);

      await until(ticket.id, (t) => t.state === 'awaiting-merge', 'the Checkpoint');
      expect(github.pulls('acme', 'widgets')[0]).toMatchObject({ merged: false });
      expect((await api.getTicket(ticket.id)).reviews).toHaveLength(1);
    });

    it('that keeps failing does not spin', async () => {
      const spy = failIssueReads(2, () => true);
      await register();
      await advance(MINUTE);
      const early = spy.mock.calls.length;
      await advance(30 * MINUTE);

      expect(runCount()).toBe(0);
      expect(spy.mock.calls.length - early).toBeLessThanOrEqual(6);
    });
  });
});
