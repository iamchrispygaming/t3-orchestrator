import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, TicketState } from '../src/shared/api.ts';
import { createApiClient } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const minutes = (n: number) => n * 60_000;
const prBody = [
  '## Summary\n\nAdds hello.txt.',
  '## Evidence\n\n- Before: no greeting file.\n- After: hello.txt contains a greeting.',
  '## Merge Danger\n\n**Door:** two-way\n\n**Blast Radius:** greeting',
].join('\n\n');

describe('a hand-made Two-way Ticket on the fake Agent', () => {
  let root: string;
  let dataDir: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let clock: FakeClock;
  let notifier: FakeNotifier;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    root = createTestFolder();
    dataDir = join(root, 'data');
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    github.addIssue('acme', 'widgets', { number: 7, title: 'Add a greeting file!', body: 'Write hello.txt.' });
    agent = new FakeAgentRunner();
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
    notifier = new FakeNotifier();
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
  });

  function start(dataDirOverride: string = dataDir) {
    const server = createServer({ env: { T3O_DATA_DIR: dataDirOverride }, github, agentRunner: agent, clock, notifier });
    servers.push(server);
    return createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  }

  async function register() {
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    await events.next();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
    async function until(state: TicketState) {
      for (;;) {
        const event = await events.next();
        if (event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state === state) return;
      }
    }
    return { api, ticket, events, until };
  }

  function originalRun() {
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Original');
      return done();
    });
  }

  it.each([false, true])('uses the existing branch for a fix-up and escalates only on a second rejection (%s)', async (rejectAgain) => {
    originalRun();
    agent.script('review', () => approve({ verdict: 'changes-needed', findings: 'Add punctuation.' }));
    agent.script('run', (req) => {
      expect(req.tier).toEqual(tier);
      expect(req.instructions).toContain('Add punctuation.');
      expect(git(req.cwd, 'branch', '--show-current')).toBe('t3o/7-add-a-greeting-file');
      expect(git(req.cwd, 'show', 'HEAD:hello.txt')).toBe('hello');
      commitFile(req.cwd, 'hello.txt', 'hello!\n', 'Fix-up');
      return done();
    });
    agent.script('review', (req) => {
      expect(git(req.cwd, 'branch', '--show-current')).toBe('');
      expect(git(req.cwd, 'show', 'HEAD:hello.txt')).toBe('hello!');
      return rejectAgain ? approve({ verdict: 'changes-needed', findings: 'Still missing a greeting test.' }) : approve();
    });
    if (rejectAgain) {
      agent.script('run', (req) => {
        expect(req.tier).toEqual({ agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' });
        expect(req.instructions).toContain('Still missing a greeting test.');
        expect(existsSync(join(req.cwd, 'hello.txt'))).toBe(false);
        commitFile(req.cwd, 'hello.txt', 'hello!\n', 'Escalated implementation');
        return done();
      });
      agent.script('review', () => approve());
    }
    const { api, ticket, events, until } = await register();
    try {
      await until('merged');
      const detail = await api.getTicket(ticket.id);
      expect(detail.runs.map((run) => run.outcome)).toEqual(rejectAgain ? ['done', 'review-rejected', 'done'] : ['done', 'done']);
      expect(github.pulls('acme', 'widgets')).toHaveLength(1);
      expect(github.pulls('acme', 'widgets')[0]?.comments).toHaveLength(rejectAgain ? 3 : 2);
      expect(agent.calls[1]?.cwd).not.toBe(agent.calls[0]?.cwd);
    } finally {
      await events.close();
    }
  });

  it('retries a timed-out Review once and stops for merge when the verdict is unclear', async () => {
    originalRun();
    agent.script('review', (req) => {
      clock.advance(req.timeoutMs);
      return hang(req);
    });
    agent.script('review', () => approve({ verdict: 'unclear', findings: 'No verdict.' }));
    const { api, ticket, events, until } = await register();
    try {
      await until('awaiting-merge');
      const detail = await api.getTicket(ticket.id);
      expect(detail.runs.map((run) => run.outcome)).toEqual(['done']);
      expect(detail.reviews.map((review) => review.verdict)).toEqual(['unclear', 'unclear']);
      await clock.advance(30_000); // the notification batch window
      expect(notifier.sent).toEqual([expect.objectContaining({ title: "Review couldn't run" })]);
      expect(github.pulls('acme', 'widgets')[0]?.merged).toBe(false);
    } finally {
      await events.close();
    }
  });

  async function runToMerged({ issueNumber = 7, dataDirOverride = dataDir, author = tier } = {}) {
    const seenByAgent: { branches: string[]; pulls: number }[] = [];
    agent.script('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      seenByAgent.push({ branches: github.branches('acme', 'widgets'), pulls: github.pulls('acme', 'widgets').length });
      clock.advance(minutes(5));
      return done({ prBody });
    });
    agent.script('review', () => {
      clock.advance(minutes(2));
      return approve();
    });

    const api = start(dataDirOverride);
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    expect((await events.next()).type).toBe('snapshot');

    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber, tier: author, door: 'two-way' });
    const states: TicketState[] = [];
    while (states.at(-1) !== 'merged') {
      const event = await events.next();
      // Ticket events also follow Run, Review and PR changes; keep state changes only.
      if (event.type === 'ticket' && event.ticket.id === ticket.id && event.ticket.state !== states.at(-1)) {
        states.push(event.ticket.state);
      }
    }
    await events.close();
    return { api, ticket, states, seenByAgent };
  }

  it('gives the Run the bundled pr skill and publishes the Agent’s PR body', async () => {
    await runToMerged();

    const run = agent.calls.find((call) => call.mode === 'run');
    const skill = readFileSync(new URL('../src/server/skills/pr/SKILL.md', import.meta.url), 'utf8');
    expect(run?.instructions).toContain(skill);
    expect(run?.instructions).toContain('Return the PR body in prBody');
    expect(github.pulls('acme', 'widgets')[0]?.body).toBe(`${prBody}\n\nCloses #7`);
  });

  it('gives the other Agent the bundled code-review skill', async () => {
    await runToMerged();

    const review = agent.calls.find((call) => call.mode === 'review');
    const skill = readFileSync(new URL('../src/server/skills/code-review/SKILL.md', import.meta.url), 'utf8');
    expect(review?.instructions).toContain(skill);
  });

  // Runs put their Evidence in the PR body, and some Tickets' acceptance names it.
  it('shows the Review the PR body as published on GitHub', async () => {
    await runToMerged();

    const review = agent.calls.find((call) => call.mode === 'review');
    expect(review?.instructions).toContain(`${prBody}\n\nCloses #7`);
  });

  it('still reviews and merges when the PR body cannot be read', async () => {
    github.failNext('getPullRequestBody');
    const { states } = await runToMerged();

    expect(states).toEqual(['ready', 'running', 'reviewing', 'merged']);
    const review = agent.calls.find((call) => call.mode === 'review');
    expect(review?.instructions).toContain('PR #');
    expect(review?.instructions).toContain('body: not available.');
  });

  it('goes Ready, Running, Reviewing, Merged over SSE, ending in one squash-merged PR that closes the issue', async () => {
    const { states, seenByAgent } = await runToMerged();

    expect(states).toEqual(['ready', 'running', 'reviewing', 'merged']);

    expect(github.branches('acme', 'widgets').sort()).toEqual(['main', 't3o/7-add-a-greeting-file']);
    const pulls = github.pulls('acme', 'widgets');
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toMatchObject({
      head: 't3o/7-add-a-greeting-file',
      base: 'main',
      merged: true,
      mergeMethod: 'squash',
    });
    expect(github.issue('acme', 'widgets', 7)?.state).toBe('closed');

    // The Agent only commits: when its Run ended, nothing was pushed and no PR existed.
    expect(seenByAgent).toEqual([{ branches: ['main'], pulls: 0 }]);
    expect(agent.calls.map((c) => c.mode)).toEqual(['run', 'review']);
    expect(pulls[0]).toMatchObject({ comments: [expect.stringContaining('Looks good.')] });
  });

  it.each([
    [tier, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }],
    [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }, { agent: 'claude', model: 'sonnet', effort: 'medium' }],
    [{ agent: 'claude', model: 'sonnet', effort: 'medium' }, { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }],
    [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { agent: 'claude', model: 'opus', effort: 'high' }],
    [{ agent: 'claude', model: 'opus', effort: 'high' }, { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' }],
    [{ agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' }, { agent: 'claude', model: 'opus', effort: 'high' }],
  ] satisfies [ModelTier, ModelTier][])('reviews %j at %j', async (author, reviewer) => {
    const { api, ticket } = await runToMerged({ author });
    expect((await api.getTicket(ticket.id)).reviews[0]?.tier).toEqual(reviewer);
  });

  it('notifies nothing when a Two-way Ticket merges itself', async () => {
    await runToMerged();
    await clock.advance(30_000); // the notification batch window

    expect(notifier.sent).toEqual([]);
  });

  it('still names the branch t3o/<issue#>-<slug> when the title has no ASCII letters or digits', async () => {
    github.addIssue('acme', 'widgets', { number: 8, title: '日本語', body: 'Write hello.txt.' });

    await runToMerged({ issueNumber: 8 });

    expect(github.pulls('acme', 'widgets')[0]?.head).toBe('t3o/8-issue');
  });

  it('keeps the Run and Review records (tier, times, outcome) across a restart', async () => {
    const { ticket } = await runToMerged();
    for (const server of servers.splice(0)) await server.close();

    const detail = await start().getTicket(ticket.id);

    expect(detail.state).toBe('merged');
    expect(detail.runs).toEqual([
      { tier, startedAt: '2026-01-01T09:00:00.000Z', endedAt: '2026-01-01T09:05:00.000Z', outcome: 'done', reason: null },
    ]);
    expect(detail.reviews).toEqual([
      { tier: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' }, startedAt: '2026-01-01T09:05:00.000Z', endedAt: '2026-01-01T09:07:00.000Z', verdict: 'approve', findings: 'Looks good.' },
    ]);
  });

  it('keeps its data in the folder the env var names', async () => {
    await runToMerged();

    expect(existsSync(join(dataDir, 't3o.db'))).toBe(true);
    expect(existsSync(join(dataDir, 'repos', 'acme', 'widgets', 'git'))).toBe(true);
    const repoDir = join(dataDir, 'repos', 'acme', 'widgets');
    expect(agent.calls[0]).toMatchObject({ cwd: join(repoDir, 'work', '7'), scratchDir: join(repoDir, 'scratch', '7') });
  });

  it('accepts a data folder override relative to the working directory', async () => {
    const { states } = await runToMerged({ dataDirOverride: relative(process.cwd(), dataDir) });

    expect(states.at(-1)).toBe('merged');
    expect(existsSync(join(dataDir, 't3o.db'))).toBe(true);
    expect(existsSync(join(dataDir, 'repos', 'acme', 'widgets', 'git'))).toBe(true);
  });
});
