// The real process: serves the API and the built web UI on 127.0.0.1.
// `npm start` builds the UI first (scripts/start.ts); `npm run dev` runs this
// with `--watch` next to Vite's dev server (scripts/dev.ts). It boots only
// through `startServer`, so the gh login check runs before a port opens or the
// data folder is written.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { ClaudeCodeRunner } from './claude-code.ts';
import { systemClock } from './clock.ts';
import { ghCliAuth, GhNotLoggedIn } from './gh-auth.ts';
import { silentNotifier } from './notifier.ts';
import { startServer, type StartDeps } from './server.ts';
import { unwiredGitHub } from './unwired.ts';

export const DEFAULT_PORT = 4317;
export const WEB_ROOT = fileURLToPath(new URL('../../dist/web', import.meta.url));

export type RealDependencies = Pick<StartDeps, 'ghAuth' | 'github' | 'agentRunner' | 'clock' | 'notifier'>;

// The one place the real app's dependencies are built. Agents run on the Claude
// Code adapter alone until the Codex adapter (#42) is connected; the GitHub
// stand-in remains until the real client (#43) is.
export function realDependencies(): RealDependencies {
  return {
    ghAuth: ghCliAuth,
    github: () => unwiredGitHub,
    agentRunner: new ClaudeCodeRunner(),
    clock: systemClock,
    notifier: silentNotifier,
  };
}

export function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args as string[], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => console.log(`Open ${url} in your browser.`));
  child.unref();
}

export type OrchestratorOptions = {
  open: boolean;
  env?: Record<string, string | undefined>;
  deps?: RealDependencies;
  print?: (message: string) => void;
  exit?: (code: number) => void;
};

export type Orchestrator = {
  url: string;
  stop(): Promise<void>;
};

class PortInUse extends Error {}

// Boots and listens, or prints why it can't and exits with code 1.
export async function runOrchestrator(options: OrchestratorOptions): Promise<Orchestrator | undefined> {
  const env = options.env ?? process.env;
  const deps = options.deps ?? realDependencies();
  const print = options.print ?? console.log;
  const exit = options.exit ?? ((code) => process.exit(code));
  const port = Number(env.T3O_PORT ?? DEFAULT_PORT);
  const url = `http://127.0.0.1:${port}/`;

  try {
    const server = await startServer({ ...deps, env, webRoot: WEB_ROOT, port });
    const http = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const listener = serve({ fetch: server.app.fetch, hostname: '127.0.0.1', port }, () => resolve(listener));
      listener.once('error', (error: NodeJS.ErrnoException) => {
        void server.close().then(() => reject(error.code === 'EADDRINUSE' ? new PortInUse() : error));
      });
    });
    print(`T3 Orchestrator is running at ${url}  (Ctrl+C stops it)`);
    if (options.open) openBrowser(url);
    let stopped: Promise<void> | undefined;
    return {
      url,
      stop: () => (stopped ??= server.close().then(() => new Promise<void>((resolve) => http.close(() => resolve())))),
    };
  } catch (error) {
    if (error instanceof GhNotLoggedIn) {
      print(error.message);
    } else if (error instanceof PortInUse) {
      print(`Port ${port} is in use: the Orchestrator may already be running at ${url}`);
      if (options.open) openBrowser(url);
    } else {
      throw error;
    }
    exit(1);
    return undefined;
  }
}

// The process entry: `npm start` and `npm run dev` both come through here.
export async function main({ open }: { open: boolean }): Promise<void> {
  const orchestrator = await runOrchestrator({ open, print: console.log, exit: (code) => process.exit(code) });
  if (!orchestrator) return;
  const stop = () => void orchestrator.stop().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.main) await main({ open: process.env.T3O_NO_OPEN !== '1' });
