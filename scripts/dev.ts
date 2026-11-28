// `npm run dev`: the server under `node --watch`, and Vite's dev server with hot
// reload in front of it (it proxies /api to the server).
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { loopbackOrigin } from '../src/server/local-guard.ts';
import { DEFAULT_PORT, openBrowser } from '../src/server/main.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

const API_PREFIX = '/api';

export async function startDevDashboard(apiPort: number) {
  const apiOrigin = new URL(`http://127.0.0.1:${apiPort}`).origin;
  const createDashboard = () => createServer({
    configFile: join(root, 'vite.config.ts'),
    server: { proxy: { [API_PREFIX]: { target: apiOrigin, changeOrigin: true } } },
    plugins: [{
      name: 't3o-local-api-proxy',
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith(API_PREFIX)) return next();
          const localPort = req.socket.localPort;
          const host = req.headersDistinct.host?.join(',');
          const self = loopbackOrigin(host, localPort);
          const origin = req.headersDistinct.origin?.join(',');
          if (!self || localPort === apiPort || (origin !== undefined && origin !== self)) {
            res.writeHead(403).end();
            return;
          }
          // Vite rewrites Host. Translate only an Origin validated at this listener.
          if (origin !== undefined) req.headers.origin = apiOrigin;
          next();
        });
      },
    }],
  });

  const portOf = (vite: Awaited<ReturnType<typeof createDashboard>>) => {
    const address = vite.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Vite has no TCP listener');
    return address.port;
  };
  const listen = async (port?: number) => {
    const vite = await createDashboard();
    try {
      await vite.listen(port);
      return { vite, port: portOf(vite) };
    } catch (error) {
      await vite.close();
      throw error;
    }
  };
  const preferred = await listen(apiPort === 5173 ? 5174 : undefined);
  if (preferred.port !== apiPort) return preferred;

  // Vite can scan upward from its default and land on the API port.
  await preferred.vite.close();
  const alternate = await listen(apiPort === 65535 ? 0 : apiPort + 1);
  if (alternate.port !== apiPort) return alternate;
  await alternate.vite.close();
  throw new Error(`Vite and the API cannot both listen on port ${apiPort}`);
}

if (import.meta.main) {
  const { vite, port } = await startDevDashboard(Number(process.env.T3O_PORT ?? DEFAULT_PORT));
  vite.printUrls();
  const api = spawn(process.execPath, ['--watch', join(root, 'src/server/main.ts')], {
    stdio: 'inherit',
    env: { ...process.env, T3O_NO_OPEN: '1' },
  });
  if (process.env.T3O_NO_OPEN !== '1') openBrowser(`http://127.0.0.1:${port}/`);

  const stop = () => {
    api.kill();
    void vite.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
