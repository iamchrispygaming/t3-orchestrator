// Housekeeping: Run logs deleted after retention, worktrees and scratch folders
// deleted when a Ticket is Merged, cleanup at startup and daily, and database
// backups before migrations.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from '../src/server/server.ts';
import { SCHEMA_VERSION } from '../src/server/store.ts';
import type { ModelTier, TicketState } from '../src/shared/api.ts';
import { createApiClient, type ApiClient } from '../src/web/api.ts';
import { approve, done, drafted, FakeAgentRunner, hang } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { commitFile, createBareRemote } from './support/git.ts';
import { writeSchemaV1Database } from './support/old-data-folder.ts';
import { createTestFolder } from './support/test-folder.ts';

const tier: ModelTier = { agent: 'claude', model: 'haiku', effort: 'medium' };
const days = (n: number) => n * 24 * 60 * 60_000;

describe('housekeeping', () => {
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
    github = new FakeGitHub();
    remote = createBareRemote(root);
    github.addRepo('acme', 'widgets', remote);
    github.addIssue('acme', 'widgets', { number: 7, title: 'Add a greeting file', body: 'Write hello.txt.' });
    agent = new FakeAgentRunner();
    agent.otherwise('run', (req) => {
      commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
      return done();
    });
    agent.otherwise('review', () => approve());
    clock = new FakeClock('2026-01-01T09:00:00.000Z');
  });

  afterEach(async () => {
    for (const server of servers) await server.close();
  });

  function start(): ApiClient {
    const server = createServer({ env: { T3O_DATA_DIR: dataDir }, github, agentRunner: agent, clock, log: () => {} });
    servers.push(server);
    return createApiClient((path, init) => Promise.resolve(server.app.request(path, init)));
  }

  async function restart(): Promise<ApiClient> {
    for (const server of servers.splice(0)) await server.close();
    return start();
  }

  async function mergeTicket(api: ApiClient, name = 'widgets') {
    const repo = await api.addTargetRepo({ owner: 'acme', name });
    const events = await api.events();
    await events.next(); // snapshot
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
    for (let state: TicketState = ticket.state; state !== 'merged'; ) {
      const event = await events.next();
      if (event.type === 'ticket' && event.ticket.id === ticket.id) state = event.ticket.state;
    }
    await events.close();
    return ticket;
  }

  const repoDir = () => join(dataDir, 'repos', 'acme', 'widgets');
  const runLog = (runId: number) => join(dataDir, 'logs', `${runId}.jsonl`);

  it("deletes a Merged Ticket's worktree and scratch folder", async () => {
    const api = start();
    await mergeTicket(api);

    await vi.waitFor(() => {
      expect(existsSync(join(repoDir(), 'work', '7'))).toBe(false);
      expect(existsSync(join(repoDir(), 'scratch', '7'))).toBe(false);
    });
    expect(existsSync(join(repoDir(), 'git'))).toBe(true); // the clone stays
  });

  it('keeps a handed-back worktree until Retry observes the PR was merged', async () => {
    const api = start();
    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    await api.updateSettings({ ciWaitMinutes: 1 });
    const checking = github.holdChecks();
    const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
    await checking;
    try {
      await clock.advance(60_000);
      await vi.waitFor(async () => expect((await api.getTicket(ticket.id)).state).toBe('handback'));
    } finally {
      github.releaseChecks();
    }

    await clock.advance(days(31));
    const worktree = join(repoDir(), 'work', '7');
    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(runLog(1))).toBe(true);

    const { prNumber } = await api.getTicket(ticket.id);
    github.mergeOnGitHub('acme', 'widgets', prNumber!);
    await expect(api.retryTicket(ticket.id, tier)).rejects.toThrow(/409.*already merged/);
    expect((await api.getTicket(ticket.id)).state).toBe('merged');
    await vi.waitFor(() => expect(existsSync(worktree)).toBe(false));
  });

  it('persists Merged when a linked scratch parent blocks cleanup and retries after restart', async () => {
    const external = join(root, 'external-scratch');
    const scratch = join(repoDir(), 'scratch');
    const sentinel = join(external, '7', 'keep.txt');
    // Install the link after the Run and the Review's separate checkout have finished.
    const merge = github.mergePullRequest.bind(github);
    vi.spyOn(github, 'mergePullRequest').mockImplementationOnce(async (...args) => {
      mkdirSync(join(external, '7'), { recursive: true });
      writeFileSync(sentinel, 'keep');
      rmdirSync(join(scratch, '7'));
      rmdirSync(scratch);
      symlinkSync(external, scratch, 'junction');
      await merge(...args);
    });
    const ticket = await mergeTicket(start());
    for (const server of servers.splice(0)) await server.close();

    expect(readFileSync(sentinel, 'utf8')).toBe('keep');
    expect(existsSync(join(repoDir(), 'work', '7'))).toBe(true);
    rmSync(scratch);
    mkdirSync(join(scratch, '7'), { recursive: true });

    const api = start();
    expect((await api.getTicket(ticket.id)).state).toBe('merged');
    await vi.waitFor(() => expect(existsSync(join(scratch, '7'))).toBe(false));
    expect(existsSync(join(repoDir(), 'work', '7'))).toBe(false);
  });

  it('does not delete a file reached through a linked logs parent', async () => {
    await mergeTicket(start());
    const external = join(root, 'external-logs');
    mkdirSync(external);
    const sentinel = join(external, '1.jsonl');
    writeFileSync(sentinel, 'keep');
    rmSync(runLog(1));
    const logs = join(dataDir, 'logs');
    rmdirSync(logs);
    symlinkSync(external, logs, 'junction');

    await clock.advance(days(30));
    expect(readFileSync(sentinel, 'utf8')).toBe('keep');
    rmSync(logs);
    mkdirSync(logs);
    writeFileSync(runLog(1), 'retained log');
    await clock.advance(days(1));
    expect(existsSync(runLog(1))).toBe(false);
  });

  describe('Run logs', () => {
    it('are deleted by the daily cleanup 30 days after the Ticket is Merged; its records stay', async () => {
      const api = start();
      const ticket = await mergeTicket(api);
      const before = await api.getTicket(ticket.id);
      expect(existsSync(runLog(1))).toBe(true); // the first Run in a fresh data folder is Run 1

      await clock.advance(days(29));
      expect(existsSync(runLog(1))).toBe(true);

      await clock.advance(days(1));
      expect(existsSync(runLog(1))).toBe(false);
      const after = await api.getTicket(ticket.id);
      expect(after.runs).toHaveLength(1);
      expect(after.runs).toEqual(before.runs);
      expect(after.reviews).toEqual(before.reviews);
    });

    it('past retention while the Orchestrator was stopped are deleted at startup', async () => {
      const ticket = await mergeTicket(start());
      for (const server of servers.splice(0)) await server.close();
      await clock.advance(days(31));

      const api = start();

      await vi.waitFor(() => expect(existsSync(runLog(1))).toBe(false));
      expect((await api.getTicket(ticket.id)).runs).toHaveLength(1);
    });

    it('keep for the retention period the user sets, 30 days by default', async () => {
      const api = start();
      expect((await api.getSettings()).logRetentionDays).toBe(30);
      expect((await api.updateSettings({ logRetentionDays: 7 })).logRetentionDays).toBe(7);
      await mergeTicket(api);

      await clock.advance(days(6));
      expect(existsSync(runLog(1))).toBe(true);
      await clock.advance(days(1));
      expect(existsSync(runLog(1))).toBe(false);
      expect((await (await restart()).getSettings()).logRetentionDays).toBe(7);
    });

    it('of a Cancelled Ticket go after the retention period; its folders go at once', async () => {
      const api = start();
      const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
      const running = Promise.withResolvers<void>();
      agent.script('run', (req) => {
        running.resolve();
        return hang(req);
      });
      const ticket = await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
      await running.promise;
      expect(existsSync(runLog(1))).toBe(true);

      github.closeIssue('acme', 'widgets', 7);
      await clock.advance(60_000); // the next GitHub poll sees the closed issue
      await vi.waitFor(async () => expect((await api.getTicket(ticket.id)).state).toBe('cancelled'));
      await vi.waitFor(() => {
        expect(existsSync(join(repoDir(), 'work', '7'))).toBe(false);
        expect(existsSync(join(repoDir(), 'scratch', '7'))).toBe(false);
      });

      await clock.advance(days(29));
      expect(existsSync(runLog(1))).toBe(true);
      await clock.advance(days(1));
      expect(existsSync(runLog(1))).toBe(false);
      expect((await api.getTicket(ticket.id)).runs).toHaveLength(1);
    });

    it('refuses a retention period that is not a whole number of days, at least 1', async () => {
      const api = start();

      await expect(api.updateSettings({ logRetentionDays: 0 })).rejects.toThrow(/400/);
      await expect(api.updateSettings({ logRetentionDays: 1.5 })).rejects.toThrow(/400/);
      expect((await api.getSettings()).logRetentionDays).toBe(30);
    });
  });

  describe('Planner logs', () => {
    const plannerLog = (planId: number) => join(dataDir, 'logs', `planner-${planId}.jsonl`);
    const ticketDraft = (key: string) =>
      ({ key, title: key, body: 'Write hello.txt.', tier, tierReason: 'Small', door: 'two-way' as const, blockedBy: [] });

    async function draftPlan(api: ApiClient, keys: string[]) {
      const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
      agent.script('plan', () => drafted({ spec: { title: 'Greetings', body: 'Say hello.' }, tickets: keys.map(ticketDraft) }));
      const plan = await api.startPlan({ repoId: repo.id, idea: 'Say hello.' });
      await vi.waitFor(async () => expect((await api.getPlan(plan.id)).status).toBe('drafted'), { timeout: 10_000 });
      return plan;
    }

    async function reached(api: ApiClient, ids: number[], states: TicketState[]) {
      await vi.waitFor(async () => {
        for (const id of ids) expect(states).toContain((await api.getTicket(id)).state);
      }, { timeout: 10_000 });
    }

    it("hold the Planner's raw output, one line per event", async () => {
      const api = start();
      const plan = await draftPlan(api, ['first']);

      const lines = readFileSync(plannerLog(plan.id), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(lines.at(-1)).toMatchObject({ type: 'result' });
    });

    it('go once every Ticket of the Plan has been Merged for the retention period; the Plan stays', async () => {
      const api = start();
      const plan = await draftPlan(api, ['first']);
      const { tickets } = await api.approvePlan(plan.id);
      await reached(api, tickets.map((t) => t.id), ['merged']);
      const before = await api.getPlan(plan.id);

      await clock.advance(days(29));
      expect(existsSync(plannerLog(plan.id))).toBe(true);
      await clock.advance(days(1));
      expect(existsSync(plannerLog(plan.id))).toBe(false);
      expect(await api.getPlan(plan.id)).toEqual(before);
    });

    it("go for every expired Plan even when one Plan's log can't be deleted", async () => {
      const api = start();
      const first = await draftPlan(api, ['first']);
      const { tickets: firstTickets } = await api.approvePlan(first.id);
      await reached(api, firstTickets.map((t) => t.id), ['merged']);
      agent.script('plan', () => drafted({ spec: { title: 'Farewells', body: 'Say bye.' }, tickets: [ticketDraft('second')] }));
      const second = await api.startPlan({ repoId: firstTickets[0]!.repoId, idea: 'Say bye.' });
      await vi.waitFor(async () => expect((await api.getPlan(second.id)).status).toBe('drafted'), { timeout: 10_000 });
      const { tickets: secondTickets } = await api.approvePlan(second.id);
      await reached(api, secondTickets.map((t) => t.id), ['merged']);
      // The first Plan's log can't be deleted (here: a non-empty folder in its place).
      rmSync(plannerLog(first.id));
      mkdirSync(plannerLog(first.id));
      writeFileSync(join(plannerLog(first.id), 'locked'), '');

      await clock.advance(days(30));

      expect(existsSync(plannerLog(second.id))).toBe(false);
      expect(existsSync(plannerLog(first.id))).toBe(true);
    });

    it('go after retention once the Plan is cancelled', async () => {
      const api = start();
      const plan = await draftPlan(api, ['first']);
      agent.script('run', (req) => hang(req));
      const { tickets } = await api.approvePlan(plan.id);
      await reached(api, tickets.map((t) => t.id), ['running']);

      await api.cancelPlan(plan.id);
      await reached(api, tickets.map((t) => t.id), ['cancelled']);
      await clock.advance(days(29));
      expect(existsSync(plannerLog(plan.id))).toBe(true);
      await clock.advance(days(1));
      expect(existsSync(plannerLog(plan.id))).toBe(false);
      expect((await api.getPlan(plan.id)).status).toBe('cancelled');
    });

    it('stay while any Ticket of the Plan is unfinished', async () => {
      const api = start();
      const plan = await draftPlan(api, ['first', 'second']);
      agent.script('run', (req) => {
        commitFile(req.cwd, 'hello.txt', 'hello\n', 'Add hello.txt');
        return done();
      });
      agent.otherwise('run', (req) => hang(req)); // the second Ticket's Run never ends
      const { tickets } = await api.approvePlan(plan.id);
      await vi.waitFor(async () => {
        const states = await Promise.all(tickets.map(async (t) => (await api.getTicket(t.id)).state));
        expect(states.filter((s) => s === 'merged')).toHaveLength(1);
        expect(states.filter((s) => s === 'running')).toHaveLength(1);
      }, { timeout: 10_000 });

      await clock.advance(days(31));
      expect(existsSync(plannerLog(plan.id))).toBe(true);
    });

    it('go with a discarded draft', async () => {
      const api = start();
      const plan = await draftPlan(api, ['first']);
      expect(existsSync(plannerLog(plan.id))).toBe(true);

      await api.discardPlan(plan.id);

      await vi.waitFor(() => expect(existsSync(plannerLog(plan.id))).toBe(false));
    });

    it('are written only inside the data folder', async () => {
      const external = join(root, 'external-logs');
      mkdirSync(external);
      mkdirSync(dataDir, { recursive: true });
      symlinkSync(external, join(dataDir, 'logs'), 'junction');
      const api = start();

      const plan = await draftPlan(api, ['first']); // a failed log write never fails the turn

      expect(readdirSync(external)).toEqual([]);
      expect((await api.getPlan(plan.id)).draft?.tickets).toHaveLength(1);
      rmSync(join(dataDir, 'logs'));
    });
  });

  it("deletes at startup a Merged Ticket's scratch folder that an earlier delete left behind", async () => {
    await mergeTicket(start());
    for (const server of servers.splice(0)) await server.close();
    mkdirSync(join(repoDir(), 'scratch', '7', 'cache'), { recursive: true }); // as a failed delete leaves it

    start();

    await vi.waitFor(() => expect(existsSync(join(repoDir(), 'scratch', '7'))).toBe(false));
  });

  it('leaves a new registration’s Running Ticket alone when a sweep saw its old Merged Ticket', async () => {
    github.addRepo('acme', 'gadgets', remote);
    const issue = { number: 7, title: 'Add a gadget', body: 'Write hello.txt.' };
    github.addIssue('acme', 'gadgets', issue);
    const api = start();
    const first = await mergeTicket(api);
    const old = await mergeTicket(api, 'gadgets');
    const scratch = join(repoDir(), 'scratch', '7');
    await vi.waitFor(() => expect(existsSync(scratch)).toBe(false));
    mkdirSync(scratch, { recursive: true });

    agent.script('plan', () => drafted({
      spec: { title: 'New widgets', body: 'Add another widget.' },
      tickets: [{ key: 'T1', title: 'Another widget', body: 'Build it.', tier, tierReason: 'Small', door: 'two-way', blockedBy: [] }],
    }));
    const plan = await api.startPlan({ repoId: first.repoId, idea: 'Add another widget.' });
    await vi.waitFor(async () => expect((await api.getPlan(plan.id)).status).toBe('drafted'), { timeout: 10_000 });

    // Hold the first repo's lock through the fake GitHub while the sweep reads its candidates.
    const publishing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(github, 'createIssue').mockImplementationOnce(async () => {
      publishing.resolve();
      await release.promise;
      throw new Error('GitHub temporarily unavailable');
    });
    const approval = api.approvePlan(plan.id).catch(() => undefined);
    await publishing.promise;
    const sweep = clock.advance(days(1));
    try {
      await api.removeTargetRepo(old.repoId);
      const repo = await api.addTargetRepo({ owner: 'ACME', name: 'Gadgets' });
      github.addIssue('acme', 'gadgets', issue);
      const running = Promise.withResolvers<{ cwd: string; scratchDir: string }>();
      agent.script('run', (req) => {
        running.resolve(req);
        return hang(req);
      });
      await api.registerTicket({ repoId: repo.id, issueNumber: 7, tier, door: 'two-way' });
      const { cwd, scratchDir } = await running.promise;
      expect(existsSync(scratch)).toBe(true);
      release.resolve();
      await sweep;
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(cwd)).toBe(true);
      expect(existsSync(scratchDir)).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([approval, sweep]);
    }
  });

  describe('database backups', () => {
    const backupsDir = () => join(dataDir, 'backups');
    // An older data folder whose one Ticket is titled `title`.
    const writeOldDatabase = (title: string) =>
      writeSchemaV1Database(
        dataDir,
        `INSERT INTO target_repos (owner, name, default_branch) VALUES ('acme', 'widgets', 'main');
         INSERT INTO tickets VALUES (1, 1, 7, '${title}', 'Write hello.txt.', 't3o/7-add-a-greeting-file',
           '{"agent":"claude","model":"haiku","effort":"medium"}', 'two-way', 'merged', 1000);`,
      );
    const readBackup = (file: string) => {
      const db = new DatabaseSync(join(backupsDir(), file), { readOnly: true });
      try {
        const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
        const { title } = db.prepare('SELECT title FROM tickets').get() as { title: string };
        return { version: user_version, title };
      } finally {
        db.close();
      }
    };

    // One backup per pending migration of a schema-1 database, numbered on from the last;
    // the last three kept are the three schemas before the current one.
    const perUpgrade = SCHEMA_VERSION - 1;
    const lastThree = (lastSeq: number) =>
      [2, 1, 0].map((back) => `t3o-${String(lastSeq - back).padStart(4, '0')}-v${SCHEMA_VERSION - 1 - back}.db`);

    it('backs up each pending migration in order and keeps the last three old schemas', async () => {
      writeOldDatabase('Add a greeting file');

      const api = start();

      expect((await api.getTicket(1)).title).toBe('Add a greeting file'); // migrated and serving
      const backups = readdirSync(backupsDir()).sort();
      expect(backups).toEqual(lastThree(perUpgrade));
      expect(backups.map(readBackup)).toEqual(
        [3, 2, 1].map((back) => ({ version: SCHEMA_VERSION - back, title: 'Add a greeting file' })),
      );
    });

    it('keeps only the last 3 backups', async () => {
      for (const upgrade of ['first', 'second', 'third', 'fourth']) {
        for (const server of servers.splice(0)) await server.close();
        rmSync(join(dataDir, 't3o.db'), { force: true });
        writeOldDatabase(upgrade);
        start();
      }

      const kept = readdirSync(backupsDir()).sort();
      expect(kept).toEqual(lastThree(4 * perUpgrade));
      expect(kept.map((file) => readBackup(file).title)).toEqual(['fourth', 'fourth', 'fourth']);
    });

    it('keeps published backups on a failed publish and ignores partial copies on retry', async () => {
      writeOldDatabase('first');
      start();
      for (const server of servers.splice(0)) await server.close();
      rmSync(join(dataDir, 't3o.db'));
      writeOldDatabase('second');
      const staged = '.partial-interrupted.db';
      writeFileSync(join(backupsDir(), staged), 'incomplete copy');
      const blocked = `t3o-${String(perUpgrade + 1).padStart(4, '0')}-v1.db`;
      mkdirSync(join(backupsDir(), blocked));

      expect(() => start()).toThrow();
      const published = lastThree(perUpgrade);
      expect(readdirSync(backupsDir()).sort()).toEqual([staged, ...published, blocked]);
      expect(published.map((file) => readBackup(file).title)).toEqual(['first', 'first', 'first']);
      const source = new DatabaseSync(join(dataDir, 't3o.db'), { readOnly: true });
      try {
        expect(source.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
      } finally {
        source.close();
      }

      rmdirSync(join(backupsDir(), blocked));
      expect((await start().getTicket(1)).title).toBe('second');
      const kept = readdirSync(backupsDir()).filter((name) => name.startsWith('t3o-')).sort();
      expect(kept).toEqual(lastThree(2 * perUpgrade));
      expect(kept.map((file) => readBackup(file).title)).toEqual(['second', 'second', 'second']);
    });

    it('refuses to back up or rotate through a linked backups directory', async () => {
      writeOldDatabase('original');
      const external = join(root, 'external-backups');
      mkdirSync(external);
      const sentinel = 't3o-0001-v1.db';
      writeFileSync(join(external, sentinel), 'keep');
      symlinkSync(external, backupsDir(), 'junction');

      expect(() => start()).toThrow(/expected location/);
      expect(readdirSync(external)).toEqual([sentinel]);
      expect(readFileSync(join(external, sentinel), 'utf8')).toBe('keep');
      rmSync(backupsDir());
    });

    it('makes none for a fresh data folder, or when nothing is pending', async () => {
      start();
      await restart();

      expect(existsSync(backupsDir()) ? readdirSync(backupsDir()) : []).toEqual([]);
    });
  });
});
