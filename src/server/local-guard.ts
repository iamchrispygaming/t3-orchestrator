// Keeps the API to the dashboard. The server listens on 127.0.0.1, so any web
// page the user visits can aim requests at it: a hostile domain re-resolved to
// 127.0.0.1 (DNS rebinding) arrives with its own Host, and a plain cross-site
// request (no preflight) arrives with the other site's Origin.
import type { HttpBindings } from '@hono/node-server';
import type { MiddlewareHandler } from 'hono';

export function loopbackOrigin(host: string | undefined, port: number | undefined): string | undefined {
  if (port === undefined) return;
  const authority = host?.toLowerCase();
  for (const name of ['127.0.0.1', 'localhost']) {
    if (port === 80 && (authority === name || authority === `${name}:80`)) return `http://${name}`;
    if (authority === `${name}:${port}`) return `http://${authority}`;
  }
}

export type LocalApiEnv = { Bindings?: HttpBindings };

export function localGuard(port = 80): MiddlewareHandler<LocalApiEnv> {
  return async (c, next) => {
    // At the listener the request target and the supplied Host are independent.
    // Only in-process API calls may use the URL as a stand-in for Host.
    const incoming = c.env?.incoming;
    const host = incoming ? incoming.headersDistinct.host?.join(',') : c.req.header('host') ?? new URL(c.req.url).host;
    const self = loopbackOrigin(host, incoming ? incoming.socket.localPort : port);
    if (!self) return c.json({ error: 'refused: unknown Host' }, 403);
    const origin = incoming ? incoming.headersDistinct.origin?.join(',') : c.req.header('origin');
    if (origin !== undefined && origin !== self) return c.json({ error: 'refused: foreign Origin' }, 403);
    await next();
  };
}

export class NotJson extends Error {
  constructor() {
    super('refused: the body must be sent as Content-Type: application/json');
  }
}

export function isJson(contentType: string | undefined): boolean {
  return contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json';
}
