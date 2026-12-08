// The Orchestrator's HTTP + SSE API (Hono). Tests drive it in-process through
// `app.request`; the real process will serve the same app on 127.0.0.1.
import { AmendmentRefused } from './amendment.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { z } from 'zod';
import {
  activityQuerySchema,
  addTargetRepoRequestSchema,
  agentSchema,
  editPlanDraftRequestSchema,
  homeQuerySchema,
  listTicketsQuerySchema,
  registerApprovedPlanRequestSchema,
  registerTicketRequestSchema,
  replyToPlanRequestSchema,
  settingsSchema,
  systemStatusSchema,
  requestChangesRequestSchema,
  retryTicketRequestSchema,
  startPlanRequestSchema,
  amendPlanRequestSchema,
  replanTicketRequestSchema,
  updateParallelLimitsRequestSchema,
  type ServerEvent,
  updateSettingsRequestSchema,
  type TicketDetail,
} from '../shared/api.ts';
import { activityFeed, home } from './activity.ts';
import type { AgentRunner, RunEvent } from './agent-runner.ts';
import { systemClock, type Clock } from './clock.ts';
import { dataFolderSize, resolveDataFolder } from './data-folder.ts';
import { Engine, NotFound, Refused } from './engine.ts';
import { GhNotLoggedIn, type GhAuth } from './gh-auth.ts';
import { Housekeeping } from './housekeeping.ts';
import type { GitHub } from './github.ts';
import { isJson, localGuard, NotJson, type LocalApiEnv } from './local-guard.ts';
import { NeedsYouTracker } from './needs-you.ts';
import { silentNotifier, type Notifier } from './notifier.ts';
import { PlanBusy, Planner, PlanNotFound } from './planner.ts';
import { GitHubPoller } from './poller.ts';
import { Store } from './store.ts';
import { readWebFile } from './web-files.ts';

export type ServerDeps = {
  env: Record<string, string | undefined>;
  github: GitHub;
  agentRunner: AgentRunner;
  readAgentQuota?: (signal: AbortSignal) => Promise<Extract<RunEvent, { type: 'rate-limit' }> | undefined>;
  clock?: Clock;
  notifier?: Notifier;
  // When given, `gh` is checked every few minutes and a lost login raised as trouble.
  ghAuth?: GhAuth;
  log?: (message: string, error?: unknown) => void;
  webRoot?: string; // the built web UI, served at /; none in API-only tests
  port?: number; // the port it listens on; none for in-process requests to http://localhost/
};

export type Server = {
  app: Hono<LocalApiEnv>;
  // Returns how many SSE connections were still open at shutdown.
  close(): Promise<number>;
};

export type StartDeps = Omit<ServerDeps, 'github'> & {
  ghAuth: GhAuth;
  // Builds the GitHub client from the gh token, which stays in its memory only.
  github: (token: string) => GitHub;
};

// Startup: reads the gh login first and refuses without one.
export async function startServer(deps: StartDeps): Promise<Server> {
  const token = await deps.ghAuth.token();
  if (!token) throw new GhNotLoggedIn();
  const initialQuota = await deps.readAgentQuota?.(AbortSignal.timeout(10_000)).catch(() => undefined);
  return createServer({ ...deps, github: deps.github(token) }, initialQuota);
}

export function createServer(deps: ServerDeps, initialQuota?: Extract<RunEvent, { type: 'rate-limit' }>): Server {
  const dataFolder = resolveDataFolder(deps.env);
  mkdirSync(dataFolder, { recursive: true });
  const store = new Store(join(dataFolder, 't3o.db'), { dataFolder });
  const clock = deps.clock ?? systemClock;
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error));
  const engine = new Engine({
    planChanged: (id) => planner.emit(id),
    store,
    github: deps.github,
    agentRunner: deps.agentRunner,
    clock,
    mergeCheckpoint: (ticketId, title) => needsYou.mergeCheckpoint(ticketId, title),
    dataFolder,
    log,
    stopPlannerWork: (repoId) => planner.stopTurnsOn(repoId),
    resumePausedPlans: () => planner.resumePaused(),
    pausedPlanFor: (agent) => planner.pausedPlanFor(agent),
  });
  const planner = new Planner({
    store,
    github: deps.github,
    nearQuotaLimit: (agent, owner) => engine.nearQuotaLimit(agent, owner),
    recordQuota: (event) => engine.recordQuota(event),
    quotaTurnStarted: (agent, owner) => engine.quotaTurnStarted(agent, owner),
    quotaTurnEnded: (agent, owner, outcome) => engine.quotaTurnEnded(agent, owner, outcome),
    ladder: () => engine.settings().ladder,
    approveDraft: (id, repoId, draft) => engine.approveDraft(id, repoId, draft),
    amendmentReleased: () => engine.settingsChanged(),
    reconcileAmendment: (planId) => engine.reconcileAmendment(planId),
    findPublishedIssues: (planId) => engine.findPublishedIssues(planId),
    agentRunner: deps.agentRunner,
    clock,
    dataFolder,
    log,
  });
  // Derived from the states as they stand before start-up changes any of them.
  const ghAuth = deps.ghAuth;
  const needsYou = new NeedsYouTracker({
    clock,
    notifier: deps.notifier ?? silentNotifier,
    settings: () => store.notificationSettings(),
    dashboardUrl: deps.port === undefined ? 'http://localhost/' : `http://127.0.0.1:${deps.port}/`,
    tickets: engine.tickets(),
    plans: planner.plans(),
    ...(ghAuth ? { ghLoggedIn: async () => (await ghAuth.token()) !== null } : {}),
    log,
  });
  engine.subscribe((ticket) => needsYou.ticketChanged(ticket));
  planner.subscribe((event) => {
    if (event.type === 'plan') needsYou.planChanged(event.plan);
    else if (event.type === 'plan-discarded') needsYou.planDiscarded(event.planId);
  });
  engine.start(initialQuota);
  planner.resume();
  const quotaStop = new AbortController();
  let cancelQuotaRefresh: (() => void) | undefined;
  let quotaRefresh: Promise<void> | undefined;
  const readAgentQuota = deps.readAgentQuota;
  if (readAgentQuota) {
    const schedule = () => {
      if (quotaStop.signal.aborted) return;
      cancelQuotaRefresh = clock.setTimer(60_000, () => {
        quotaRefresh = readAgentQuota(quotaStop.signal).then((reading) => {
          if (reading && !quotaStop.signal.aborted) engine.recordAccountQuota(reading);
        }).catch(() => {}).finally(schedule);
      });
    };
    schedule();
  }
  const poller = new GitHubPoller({
    store, github: deps.github, engine, clock, log, polled: (ok) => needsYou.githubPolled(ok),
  });
  poller.start();
  const housekeeping = new Housekeeping({
    store,
    clock,
    dataFolder,
    cleanMergedWorkspace: (ticketId) => engine.cleanMergedWorkspace(ticketId),
    log,
  });
  housekeeping.start();
  const openStreams = new Set<() => void>();

  const app = new Hono<LocalApiEnv>();

  app.use('*', localGuard(deps.port));

  // Only a JSON body: a cross-site page can send text/plain without a preflight.
  async function parseBody<S extends z.ZodType>(c: Context, schema: S) {
    if (!isJson(c.req.header('content-type'))) throw new NotJson();
    return schema.safeParse(await c.req.json().catch(() => undefined));
  }

  app.onError((error, c) => {
    if (error instanceof NotJson) return c.json({ error: error.message }, 415);
    if (error instanceof PlanNotFound || error instanceof NotFound) return c.json({ error: error.message }, 404);
    if (error instanceof PlanBusy || error instanceof Refused || error instanceof AmendmentRefused) {
      return c.json({ error: error.message }, 409);
    }
    return c.json({ error: error.message }, 500);
  });

  app.get('/api/system', async (c) => {
    const dataFolderBytes = await dataFolderSize(dataFolder).catch((error) => {
      log('Could not measure the data folder', error);
      return null;
    });
    return c.json(systemStatusSchema.parse({
      agents: agentSchema.options.map((agent) => ({ agent, connected: deps.agentRunner.agents.includes(agent) })),
      slotsInUse: engine.slotUsage(),
      ...poller.status(),
      dataFolderBytes,
    }));
  });

  app.get('/api/needs-you', (c) => c.json(needsYou.state()));

  app.get('/api/repos', (c) => c.json(engine.targetRepos()));

  app.post('/api/repos', async (c) => {
    const req = await parseBody(c, addTargetRepoRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await engine.addTargetRepo(req.data.owner, req.data.name), 201);
  });

  app.delete('/api/repos/:id', async (c) => {
    await engine.removeTargetRepo(Number(c.req.param('id')));
    needsYou.resync(engine.tickets(), planner.plans()); // its Tickets and Plans leave without an event
    return c.json({});
  });

  app.get('/api/tickets', async (c) => {
    const query = listTicketsQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: query.error.message }, 400);
    return c.json(await engine.listTickets(query.data));
  });

  app.post('/api/tickets', async (c) => {
    const req = await parseBody(c, registerTicketRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await engine.registerTicket(req.data), 201);
  });

  app.post('/api/approved-plans', async (c) => {
    const req = await parseBody(c, registerApprovedPlanRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await engine.registerApprovedPlan(req.data), 201);
  });

  app.get('/api/settings/parallel-limits', (c) => c.json(engine.parallelLimits()));

  app.patch('/api/settings/parallel-limits', async (c) => {
    const req = await parseBody(c, updateParallelLimitsRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(engine.updateParallelLimits(req.data));
  });

  app.post('/api/tickets/:id/resume', (c) => c.json(engine.resumeTicket(Number(c.req.param('id')))));
  app.post('/api/tickets/:id/stop', async (c) => c.json(await engine.stopTicket(Number(c.req.param('id')))));
  app.post('/api/tickets/:id/take-over', async (c) => c.json(await engine.takeOverTicket(Number(c.req.param('id')))));
  app.post('/api/tickets/:id/merge', async (c) => c.json(await engine.mergeTicket(Number(c.req.param('id')))));
  app.post('/api/tickets/:id/request-changes', async (c) => {
    const req = await parseBody(c, requestChangesRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await engine.requestChanges(Number(c.req.param('id')), req.data.feedback));
  });
  app.post('/api/tickets/:id/retry', async (c) => {
    const req = await parseBody(c, retryTicketRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await engine.retryTicket(Number(c.req.param('id')), req.data.tier));
  });

  app.get('/api/tickets/:id', (c) => {
    const id = Number(c.req.param('id'));
    const ticket = engine.ticket(id); // a removed Target Repo's Tickets stay readable as history
    if (!ticket) return c.json({ error: `no Ticket ${id}` }, 404);
    const detail: TicketDetail = {
      ...ticket,
      takeover: engine.takeoverLocation(id),
      keptFolders: engine.keptFolders(id),
      runs: store.listRuns(id),
      reviews: store.listReviews(id),
      output: engine.output(id),
    };
    return c.json(detail);
  });

  const settings = () => settingsSchema.parse({
    plannerTier: planner.plannerTier(),
    ...engine.settings(),
    parallelLimits: store.parallelLimits(),
    logRetentionDays: store.getSetting('logRetentionDays') ?? 30,
    notifications: store.notificationSettings(),
    repoSettings: Object.fromEntries(engine.targetRepos().map(({ id }) => [id, store.repoSettings(id)])),
  });

  app.get('/api/settings', (c) => c.json(settings()));

  // Changes only the settings the body names.
  app.put('/api/settings', async (c) => {
    const req = await parseBody(c, updateSettingsRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    const { plannerTier, parallelLimits, logRetentionDays, notifications, repoSettings, ...escalation } = req.data;
    const repoChanges = Object.entries(repoSettings ?? {});
    const activeRepoIds = new Set(engine.targetRepos().map(({ id }) => String(id)));
    if (repoChanges.some(([id]) => !activeRepoIds.has(id))) {
      return c.json({ error: 'Settings name an unknown Target Repo' }, 400);
    }
    store.transaction(() => {
      if (plannerTier) planner.setPlannerTier(plannerTier);
      engine.updateSettings(escalation);
      if (parallelLimits) store.updateParallelLimits(parallelLimits);
      if (logRetentionDays !== undefined) store.setSetting('logRetentionDays', logRetentionDays);
      if (notifications) store.setSetting('notifications', { ...store.notificationSettings(), ...notifications });
      for (const [id, change] of repoChanges) {
        store.setSetting(`repoSettings:${id}`, { ...store.repoSettings(Number(id)), ...change });
      }
    });
    if (parallelLimits) engine.settingsChanged();
    return c.json(settings());
  });

  app.post('/api/plans', async (c) => {
    const req = await parseBody(c, startPlanRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await planner.start(req.data), 201);
  });

  app.get('/api/plans', (c) => c.json(planner.plans()));

  app.get('/api/plans/:id', (c) => c.json(planner.plan(Number(c.req.param('id')))));

  app.patch('/api/plans/:id/draft', async (c) => {
    const req = await parseBody(c, editPlanDraftRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(planner.editDraft(Number(c.req.param('id')), req.data));
  });

  app.post('/api/plans/:id/messages', async (c) => {
    const req = await parseBody(c, replyToPlanRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await planner.reply(Number(c.req.param('id')), req.data));
  });

  app.post('/api/tickets/:id/replan', async (c) => {
    const req = await parseBody(c, replanTicketRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await planner.replan(Number(c.req.param('id')), req.data), 201);
  });

  app.post('/api/plans/:id/amend', async (c) => {
    const req = await parseBody(c, amendPlanRequestSchema);
    if (!req.success) return c.json({ error: req.error.message }, 400);
    return c.json(await planner.amend(Number(c.req.param('id')), req.data), 201);
  });

  app.post('/api/plans/:id/approve', async (c) =>
    c.json(await planner.approve(Number(c.req.param('id'))), 201),
  );

  app.post('/api/plans/:id/cancel', async (c) => {
    const id = Number(c.req.param('id'));
    await engine.cancelPlan(id);
    return c.json(planner.plan(id));
  });

  app.delete('/api/plans/:id', async (c) => {
    const { leftOnGitHub } = await planner.discard(Number(c.req.param('id')));
    return c.json({ discarded: true, leftOnGitHub });
  });

  // Since you last looked: `since` comes from the browser, which remembers when the user last looked.
  app.get('/api/home', (c) => {
    const query = homeQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: query.error.message }, 400);
    return c.json(home(store.activityRecords(), query.data.since ?? null));
  });

  app.get('/api/activity', (c) => {
    const query = activityQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: query.error.message }, 400);
    return c.json(activityFeed(store.activityRecords(), query.data));
  });

  app.get('/api/events', (c) =>
    streamSSE(c, async (stream) => {
      let queue = Promise.resolve();
      const send = (event: ServerEvent) => {
        queue = queue.then(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) }));
      };
      const unsubscribeTickets = engine.subscribe((ticket) => send({ type: 'ticket', ticket }));
      const unsubscribeOutput = engine.subscribeOutput((ticketId, text) => send({ type: 'output', ticketId, text }));
      const unsubscribePlans = planner.subscribe(send);
      const unsubscribeNeedsYou = needsYou.subscribe((state) => send({ type: 'needs-you', needsYou: state }));
      send({ type: 'snapshot', tickets: engine.tickets(), plans: planner.plans(), needsYou: needsYou.state() });
      await new Promise<void>((resolve) => {
        const end = () => {
          openStreams.delete(end);
          resolve();
        };
        openStreams.add(end);
        stream.onAbort(end);
      });
      unsubscribeTickets();
      unsubscribeOutput();
      unsubscribePlans();
      unsubscribeNeedsYou();
      await queue.catch(() => undefined);
    }),
  );

  app.all('/api/*', (c) => c.json({ error: `no route ${c.req.method} ${c.req.path}` }, 404));

  const webRoot = deps.webRoot;
  if (webRoot) {
    app.get('*', async (c) => {
      const file = await readWebFile(webRoot, c.req.path);
      if (!file) return c.text('Not found', 404);
      return c.body(new Uint8Array(file.body), 200, { 'content-type': file.type });
    });
  }

  return {
    app,
    async close() {
      quotaStop.abort();
      cancelQuotaRefresh?.();
      await quotaRefresh;
      await poller.stop();
      await Promise.all([housekeeping.stop(), engine.stop(), planner.stop(), needsYou.stop()]);
      const closedStreams = openStreams.size;
      for (const end of openStreams) end();
      store.close();
      return closedStreams;
    },
  };
}
