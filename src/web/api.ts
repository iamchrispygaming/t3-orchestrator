// Typed client for the Orchestrator's API, used by the web UI (and the tests).
// `fetchFn` is the browser's fetch, or the server's in-process handler.
import { z } from 'zod';
import {
  activityFeedSchema,
  approvedPlanSchema,
  discardPlanResponseSchema,
  needsYouSchema,
  homeSchema,
  parallelLimitsSchema,
  planSchema,
  serverEventSchema,
  settingsSchema,
  systemStatusSchema,
  takeoverSchema,
  targetRepoSchema,
  ticketDetailSchema,
  ticketSchema,
  type ActivityQuery,
  type AddTargetRepoRequest,
  type AmendPlanRequest,
  type ReplanTicketRequest,
  type EditPlanDraftRequest,
  type HomeQuery,
  type ListTicketsQuery,
  type ModelTier,
  type RegisterApprovedPlanRequest,
  type RegisterTicketRequest,
  type RequestChangesRequest,
  type ReplyToPlanRequest,
  type StartPlanRequest,
  type ServerEvent,
  type UpdateParallelLimitsRequest,
  type UpdateSettingsRequest,
} from '../shared/api.ts';

export type FetchFn = (path: string, init?: RequestInit) => Promise<Response>;

export type EventStream = {
  next(): Promise<ServerEvent>;
  close(): Promise<void>;
};

export function createApiClient(fetchFn: FetchFn) {
  async function call(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetchFn(path, init);
    const body: unknown = await res.json();
    if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${path} failed (${res.status}): ${JSON.stringify(body)}`);
    return body;
  }
  const send = (method: string, path: string, body: unknown) =>
    call(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const post = (path: string, body: unknown) => send('POST', path, body);

  return {
    async addTargetRepo(req: AddTargetRepoRequest) {
      return targetRepoSchema.parse(await post('/api/repos', req));
    },
    async listTargetRepos() {
      return z.array(targetRepoSchema).parse(await call('/api/repos'));
    },
    async removeTargetRepo(id: number) {
      await call(`/api/repos/${id}`, { method: 'DELETE' });
    },
    async registerTicket(req: RegisterTicketRequest) {
      return ticketSchema.parse(await post('/api/tickets', req));
    },
    async registerApprovedPlan(req: RegisterApprovedPlanRequest) {
      return approvedPlanSchema.parse(await post('/api/approved-plans', req));
    },
    async getParallelLimits() {
      return parallelLimitsSchema.parse(await call('/api/settings/parallel-limits'));
    },
    async updateParallelLimits(req: UpdateParallelLimitsRequest) {
      return parallelLimitsSchema.parse(await send('PATCH', '/api/settings/parallel-limits', req));
    },
    async resumeTicket(id: number) {
      return ticketSchema.parse(await post(`/api/tickets/${id}/resume`, {}));
    },
    async stopTicket(id: number) {
      return ticketSchema.parse(await post(`/api/tickets/${id}/stop`, {}));
    },
    async retryTicket(id: number, tier: ModelTier) {
      return ticketSchema.parse(await post(`/api/tickets/${id}/retry`, { tier }));
    },
    async mergeTicket(id: number) {
      return ticketSchema.parse(await post(`/api/tickets/${id}/merge`, {}));
    },
    async requestChanges(id: number, req: RequestChangesRequest) {
      return ticketSchema.parse(await post(`/api/tickets/${id}/request-changes`, req));
    },
    async takeOverTicket(id: number) {
      return takeoverSchema.parse(await post(`/api/tickets/${id}/take-over`, {}));
    },
    async getTicket(id: number) {
      return ticketDetailSchema.parse(await call(`/api/tickets/${id}`));
    },
    async listTickets(query: ListTicketsQuery, signal?: AbortSignal) {
      return z.array(ticketSchema).parse(await call(withQuery('/api/tickets', query), { signal }));
    },
    async getNeedsYou() {
      return needsYouSchema.parse(await call('/api/needs-you'));
    },
    async getSystem() {
      return systemStatusSchema.parse(await call('/api/system'));
    },
    async getSettings() {
      return settingsSchema.parse(await call('/api/settings'));
    },
    async updateSettings(change: UpdateSettingsRequest) {
      return settingsSchema.parse(await send('PUT', '/api/settings', change));
    },
    async startPlan(req: StartPlanRequest) {
      return planSchema.parse(await post('/api/plans', req));
    },
    async listPlans() {
      return z.array(planSchema).parse(await call('/api/plans'));
    },
    async getPlan(id: number) {
      return planSchema.parse(await call(`/api/plans/${id}`));
    },
    async editPlanDraft(id: number, req: EditPlanDraftRequest) {
      return planSchema.parse(await send('PATCH', `/api/plans/${id}/draft`, req));
    },
    async replyToPlan(id: number, req: ReplyToPlanRequest) {
      return planSchema.parse(await post(`/api/plans/${id}/messages`, req));
    },
    async replanTicket(id: number, req: ReplanTicketRequest = {}) {
      return planSchema.parse(await post(`/api/tickets/${id}/replan`, req));
    },
    async amendPlan(id: number, req: AmendPlanRequest) {
      return planSchema.parse(await post(`/api/plans/${id}/amend`, req));
    },
    async approvePlan(id: number) {
      return approvedPlanSchema.parse(await post(`/api/plans/${id}/approve`, {}));
    },
    async cancelPlan(id: number) {
      return planSchema.parse(await post(`/api/plans/${id}/cancel`, {}));
    },
    // The issues a partly published Plan leaves on GitHub.
    async discardPlan(id: number) {
      return discardPlanResponseSchema.parse(await call(`/api/plans/${id}`, { method: 'DELETE' }));
    },
    async getHome(query: HomeQuery = {}, signal?: AbortSignal) {
      return homeSchema.parse(await call(withQuery('/api/home', query), { signal }));
    },
    async getActivity(query: ActivityQuery = {}, signal?: AbortSignal) {
      return activityFeedSchema.parse(await call(withQuery('/api/activity', query), { signal }));
    },
    async events(): Promise<EventStream> {
      const res = await fetchFn('/api/events', { headers: { accept: 'text/event-stream' } });
      if (!res.ok || !res.body) throw new Error(`GET /api/events failed (${res.status})`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      return {
        async next() {
          for (;;) {
            const end = buffer.indexOf('\n\n');
            if (end >= 0) {
              const frame = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              const data = frame
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n');
              if (data !== '') return serverEventSchema.parse(JSON.parse(data));
              continue;
            }
            const { value, done } = await reader.read();
            if (done) throw new Error('event stream ended');
            buffer += value.replace(/\r\n/g, '\n');
          }
        },
        async close() {
          await reader.cancel();
        },
      };
    },
  };
}

function withQuery(path: string, query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.size ? `${path}?${params}` : path;
}

export type ApiClient = ReturnType<typeof createApiClient>;
