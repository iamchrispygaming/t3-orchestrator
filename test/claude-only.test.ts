// With only Claude Code connected (Codex not wired yet), the Orchestrator never
// starts a Run or Review on a Codex Model Tier: Routing, Escalation and the
// reviewer-tier rule use Claude tiers only. Driven in-process with the fake runner
// reporting which Agents it can start; never real `claude` or `codex`.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunRequest } from '../src/server/agent-runner.ts';
import { createServer, type Server } from '../src/server/server.ts';
import type { ModelTier, Ticket } from '../src/shared/api.ts';
import { createApiClient, type EventStream } from '../src/web/api.ts';
import { approve, done, FakeAgentRunner, rateLimit, streaming } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { createTestFolder } from './support/test-folder.ts';

// The Spec's default Ladder, least to most capable.
const haiku: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const solLow: ModelTier = { agent: 'codex', model: 'gpt-6.2-sol', effort: 'low' };
const sonnet: ModelTier = { agent: 'claude', model: 'sonnet', effort: 'medium' };
const opus: ModelTier = { agent: 'claude', model: 'opus', effort: 'high' };
const astra: ModelTier = { agent: 'codex', model: 'gpt-6.2-astra', effort: 'high' };

type Until = (latest: Ticket) => boolean;
const merged: Until = (t) => t.state === 'merged';
const handedBack: Until = (t) => t.state === 'handback';
const paused: Until = (t) => t.state === 'paused';

describe('Claude Code only (Codex not connected)', () => {
  let root: string;
  let github: FakeGitHub;
  let agent: FakeAgentRunner;
  let servers: Server[];

  beforeEach(() => {
    servers = [];
    root = createTestFolder();
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    for (const number of [7, 8]) {
      github.addIssue('acme', 'widgets', { number, title: `Ticket ${number}`, body: `Do ${number}.` });
    }
    agent = new FakeAgentRunner({ agents: ['claude'] });
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
  });

  function start(runner: FakeAgentRunner = agent) {
    const clock = new FakeClock('2026-01-01T09:00:00.000Z');
    const server = createServer({ env: { T3O_DATA_DIR: join(root, 'data') }, github, agentRunner: runner, clock, log: () => {} });
    servers.push(server);
    return createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  }

  // Registers issue #7 at `tier` and follows it over SSE until `until` holds.
  async function follow(tier: ModelTier, until: Until) {
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const events = await api.events();
    await events.next(); // snapshot
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
    await collect(events, ticket.id, until);
    return { api, ticket };
  }

  async function collect(events: EventStream, id: number, until: Until): Promise<void> {
    for (;;) {
      const event = await events.next();
      if (event.type === 'ticket' && event.ticket.id === id && until(event.ticket)) break;
    }
    await events.close();
  }

  const succeeds = (req: RunRequest) => {
    github.setChecks('acme', 'widgets', 'success');
    commitFile(req.cwd, `${req.tier.model}.txt`, 'hello\n', 'Add a file');
    return done();
  };

  const startedTiers = (mode: RunRequest['mode']) => agent.calls.filter((c) => c.mode === mode).map((c) => c.tier);

  it('reports which Agents are connected', async () => {
    expect(await start().getSystem()).toMatchObject({
      agents: [
        { agent: 'claude', connected: true },
        { agent: 'codex', connected: false },
      ],
    });
  });

  it('reports both Agents connected when the runner can start both', async () => {
    expect(await start(new FakeAgentRunner()).getSystem()).toMatchObject({
      agents: [
        { agent: 'claude', connected: true },
        { agent: 'codex', connected: true },
      ],
    });
  });

  it('routes a Ticket planned on a Codex Model Tier to the next Claude tier above it', async () => {
    agent.otherwise('run', succeeds);
    agent.otherwise('review', () => approve());

    const { api, ticket } = await follow(solLow, merged);

    expect(startedTiers('run')).toEqual([sonnet]);
    expect((await api.getTicket(ticket.id)).tier).toEqual(sonnet);
  });

  it('routes a Ticket on the top Codex tier to the top Claude tier', async () => {
    agent.otherwise('run', succeeds);
    agent.otherwise('review', () => approve());

    await follow(astra, merged);

    expect(startedTiers('run')).toEqual([opus]);
  });

  it('escalates through Claude tiers only and hands back after the top Claude tier fails', async () => {
    agent.otherwise('run', () => done({ status: 'failed', reason: 'stuck' }));

    const { api, ticket } = await follow(haiku, handedBack);

    expect(startedTiers('run')).toEqual([haiku, sonnet, opus]);
    expect((await api.getTicket(ticket.id)).handbackReason).toContain('claude:opus/high');
  });

  it('reviews on the next Claude tier above the author', async () => {
    agent.otherwise('run', succeeds);
    agent.otherwise('review', () => approve());

    await follow(haiku, merged);

    expect(startedTiers('review')).toEqual([sonnet]);
  });

  it('reviews on the top Claude tier when the author is already on it', async () => {
    agent.otherwise('run', succeeds);
    agent.otherwise('review', () => approve());

    await follow(opus, merged);

    expect(startedTiers('review')).toEqual([opus]);
  });

  it('retries a handed-back Ticket at a chosen Codex tier on the next Claude tier above it', async () => {
    agent.script('run', () => done({ status: 'needs-permission', reason: 'Need a token' }));
    agent.otherwise('run', succeeds);
    agent.otherwise('review', () => approve());

    const { api, ticket } = await follow(haiku, handedBack);
    const events = await api.events();
    await events.next(); // snapshot
    expect(await api.retryTicket(ticket.id, solLow)).toMatchObject({ state: 'ready', tier: sonnet });
    await collect(events, ticket.id, merged);

    expect(startedTiers('run')).toEqual([haiku, sonnet]);
  });

  it('pauses rather than moving a Ticket to Codex when Claude is near its quota limit', async () => {
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    agent.script('run', (req) => {
      github.setChecks('acme', 'widgets', 'success');
      commitFile(req.cwd, 'first.txt', 'hello\n', 'Add a file');
      return streaming([rateLimit('claude', 'near-limit', new Date('2026-01-01T12:00:00.000Z'))], done());
    });
    const events = await api.events();
    await events.next(); // snapshot
    const first = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier: haiku, door: 'two-way' });
    // Its Review waits for Claude's quota too: there is no other Agent to review on.
    await collect(events, first.id, (t) => t.state === 'reviewing');

    const again = await api.events();
    await again.next();
    const second = await api.registerTicket({ repoId: repo.id, issueNumber: 8, tier: haiku, door: 'two-way' });
    await collect(again, second.id, paused);

    expect(agent.calls.map((c) => [c.mode, c.tier])).toEqual([['run', haiku]]);
  });
});
