// The API listens on 127.0.0.1, so any web page the user visits can aim
// requests at it. Only the dashboard itself (and the `npm run dev` Vite proxy)
// may use it: no foreign Host (DNS rebinding), no foreign Origin, JSON bodies only.
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import { startDevDashboard } from '../scripts/dev.ts';
import { createServer, type Server } from '../src/server/server.ts';
import { createApiClient } from '../src/web/api.ts';
import { FakeAgentRunner } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { createBareRemote } from './support/git.ts';

const PORT = 4317;
const SELF = `http://127.0.0.1:${PORT}`;

async function listen(server: Server) {
  const http = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const listener = serve({ fetch: server.app.fetch, hostname: '127.0.0.1', port: 0 }, () => resolve(listener));
    listener.once('error', reject);
  });
  return {
    port: (http.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve())),
  };
}

function status(port: number, path: string, headers: Record<string, string>) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      resolve(res.statusCode);
      res.destroy();
    });
    req.on('error', reject);
    req.end();
  });
}

describe('the local API guard', () => {
  let root: string;
  let github: FakeGitHub;
  let server: Server;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 't3o-test-'));
    github = new FakeGitHub();
    github.addRepo('acme', 'widgets', createBareRemote(root));
    server = createServer({
      env: { T3O_DATA_DIR: join(root, 'data') },
      github,
      agentRunner: new FakeAgentRunner(),
      clock: new FakeClock(),
      log: () => {},
      port: PORT,
    });
  });

  afterEach(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const request = (url: string, init?: RequestInit) => Promise.resolve(server.app.request(url, init));
  const addRepo = (url: string, headers: Record<string, string>) =>
    request(url, { method: 'POST', headers, body: JSON.stringify({ owner: 'acme', name: 'widgets' }) });
  const repos = async () => (await request(`${SELF}/api/repos`)).json();

  it('checks the supplied Host on the HTTP listener, including SSE', async () => {
    const { port, close } = await listen(server);
    try {
      expect(await status(port, '/api/repos', { host: `LOCALHOST:${port}` })).toBe(200);
      expect(await status(port, '/api/events', { host: `LOCALHOST:${port}` })).toBe(200);
      expect(await status(port, '/api/repos', { host: 'dashboard.example' })).toBe(403);
      expect(await status(port, '/api/events', { host: 'dashboard.example' })).toBe(403);
      expect(await status(port, '/api/repos', { host: 'localhost:1' })).toBe(403);
    } finally {
      await close();
    }
  });

  it('accepts the Vite dashboard at its own authority and checks Origin before forwarding', async () => {
    const listener = await listen(server);
    try {
      const { vite, port } = await startDevDashboard(listener.port);
      try {
        const origin = `http://127.0.0.1:${port}`;
        const api = createApiClient((path, init) => {
          const headers = new Headers(init?.headers);
          headers.set('origin', origin);
          return fetch(origin + path, { ...init, headers });
        });
        expect((await api.updateSettings({ runTimeLimitMinutes: 45 })).runTimeLimitMinutes).toBe(45);
        const events = await api.events();
        try {
          expect((await events.next()).type).toBe('snapshot');
        } finally {
          await events.close();
        }
        expect(await status(port, '/api/repos', { host: `localhost:${port}`, origin: `http://localhost:${port}` })).toBe(200);
        expect(await status(port, '/api/repos', { host: `localhost:${port}`, origin })).toBe(403);
        expect(await status(port, '/api/repos', { host: 'dashboard.example', origin })).toBe(403);
        expect(await status(listener.port, '/api/repos', { origin })).toBe(403);
      } finally {
        await vite.close();
      }
    } finally {
      await listener.close();
    }
  });

  it('launches Vite on a separate port when the API is configured for port 5173', async () => {
    const { vite, port } = await startDevDashboard(5173);
    try {
      expect(port).not.toBe(5173);
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
    } finally {
      await vite.close();
    }
  });

  it.each([SELF, `http://localhost:${PORT}`])('rejects the other loopback alias as an Origin at %s', async (base) => {
    const origin = base === SELF ? `http://localhost:${PORT}` : SELF;
    const added = await addRepo(`${base}/api/repos`, { origin, 'content-type': 'application/json' });
    expect(added.status).toBe(403);
    expect(await repos()).toEqual([]);
  });

  it('refuses a request whose Host names another domain, the event stream included', async () => {
    const list = await request(`http://rebound.example:${PORT}/api/repos`);
    const events = await request(`http://rebound.example:${PORT}/api/events`);
    const added = await addRepo(`http://rebound.example:${PORT}/api/repos`, { 'content-type': 'application/json' });

    expect(list.status).toBe(403);
    expect(events.status).toBe(403);
    expect(added.status).toBe(403);
    expect(await repos()).toEqual([]);
  });

  it('refuses a POST or PUT sent from another website, and changes nothing', async () => {
    const json = { 'content-type': 'application/json', origin: 'https://evil.example' };
    const added = await addRepo(`${SELF}/api/repos`, json);
    const before = await (await request(`${SELF}/api/settings`)).json();
    const changed = await request(`${SELF}/api/settings`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ plannerTier: { agent: 'codex', model: 'gpt-5.5', effort: 'high' } }),
    });

    expect(added.status).toBe(403);
    expect(changed.status).toBe(403);
    expect(await repos()).toEqual([]);
    expect(await (await request(`${SELF}/api/settings`)).json()).toEqual(before);
  });

  it('refuses a body that is not sent as JSON, and creates nothing', async () => {
    const plain = await addRepo(`${SELF}/api/repos`, { 'content-type': 'text/plain' });
    const untyped = await request(`${SELF}/api/repos`, {
      method: 'POST',
      body: new Blob([JSON.stringify({ owner: 'acme', name: 'widgets' })]),
    });

    expect(plain.status).toBe(415);
    expect(untyped.status).toBe(415);
    expect(await repos()).toEqual([]);
  });

  it.each([
    ['the dashboard itself', SELF, SELF],
    ['the dashboard at localhost', `http://localhost:${PORT}`, `http://localhost:${PORT}`],
  ])('serves %s, the event stream included', async (_, base, origin) => {
    const api = createApiClient((path, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method && init.method !== 'GET') headers.set('origin', origin);
      return request(base + path, { ...init, headers });
    });

    const repo = await api.addTargetRepo({ owner: 'acme', name: 'widgets' });
    const settings = await api.updateSettings({ runTimeLimitMinutes: 45 });
    const events = await api.events();
    const snapshot = await events.next();
    await events.close();

    expect(await api.listTargetRepos()).toEqual([repo]);
    expect(settings.runTimeLimitMinutes).toBe(45);
    expect(snapshot.type).toBe('snapshot');
  });
});
