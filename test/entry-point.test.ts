// The real entry point (`npm start`, `npm run dev`): it boots only through
// `startServer`, so the gh login check runs before a port opens or the data
// folder is written. Driven with the fakes and a fake `GhAuth`; never real `gh`.
import { existsSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realDependencies, runOrchestrator, type Orchestrator } from '../src/server/main.ts';
import { FakeAgentRunner } from './support/fake-agent-runner.ts';
import { FakeClock } from './support/fake-clock.ts';
import { FakeGhAuth } from './support/fake-gh-auth.ts';
import { FakeGitHub } from './support/fake-github.ts';
import { FakeNotifier } from './support/fake-notifier.ts';
import { createTestFolder } from './support/test-folder.ts';

const TOKEN = 'gho_fakeTokenForTheEntryPoint';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// True when something accepts connections on the port.
function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once('error', () => resolve(true));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(false)));
  });
}

describe('the real entry point', () => {
  let dataDir: string;
  let port: number;
  let ghAuth: FakeGhAuth;
  let tokensGivenToGitHub: string[];
  let printed: string[];
  let exitCodes: number[];
  let running: Orchestrator[];

  beforeEach(async () => {
    dataDir = join(createTestFolder(), 'data');
    port = await freePort();
    ghAuth = new FakeGhAuth(TOKEN);
    tokensGivenToGitHub = [];
    printed = [];
    exitCodes = [];
    running = [];
  });

  afterEach(async () => {
    for (const orchestrator of running) await orchestrator.stop();
  });

  async function boot() {
    const github = new FakeGitHub();
    const orchestrator = await runOrchestrator({
      open: false,
      env: { T3O_DATA_DIR: dataDir, T3O_PORT: String(port) },
      deps: {
        ghAuth,
        github: (token) => {
          tokensGivenToGitHub.push(token);
          return github;
        },
        agentRunner: new FakeAgentRunner(),
        clock: new FakeClock(),
        notifier: new FakeNotifier(),
      },
      print: (message) => printed.push(message),
      exit: (code) => exitCodes.push(code),
    });
    if (orchestrator) running.push(orchestrator);
    return orchestrator;
  }

  it('builds the GitHub client from the gh token and serves the API on 127.0.0.1', async () => {
    const orchestrator = await boot();

    expect(orchestrator?.url).toBe(`http://127.0.0.1:${port}/`);
    expect(tokensGivenToGitHub).toEqual([TOKEN]);
    const res = await fetch(`http://127.0.0.1:${port}/api/repos`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect(exitCodes).toEqual([]);
  });

  it('with gh logged out, names `gh auth login` and exits non-zero before opening a port or writing the data folder', async () => {
    ghAuth.logOut();

    const orchestrator = await boot();

    expect(orchestrator).toBeUndefined();
    expect(exitCodes).toEqual([1]);
    expect(printed.join('\n')).toContain('gh auth login');
    expect(tokensGivenToGitHub).toEqual([]);
    expect(await isListening(port)).toBe(false);
    expect(existsSync(dataDir)).toBe(false);
  });

  it('exits non-zero when the port is already taken, after closing the server', async () => {
    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
    try {
      const orchestrator = await boot();

      expect(orchestrator).toBeUndefined();
      expect(exitCodes).toEqual([1]);
      expect(printed.join('\n')).toContain(`Port ${port} is in use`);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('builds the real dependencies in one place, asking gh for the login', async () => {
    const { ghCliAuth } = await import('../src/server/gh-auth.ts');
    expect(realDependencies().ghAuth).toBe(ghCliAuth);
  });

  // Only built, never called: no test reaches GitHub.
  it('talks to GitHub with the real client, on the token gh gave', async () => {
    const { OctokitGitHub } = await import('../src/server/github-client.ts');
    expect(realDependencies().github('t0ken')).toBeInstanceOf(OctokitGitHub);
  });

  // Only built, never started: no test runs real `claude`.
  it('runs Agents with the Claude Code adapter when the Codex executable is unavailable', async () => {
    const { agentRunner } = realDependencies({ T3O_CODEX_EXE: 'not-an-absolute-executable' });
    expect(agentRunner.agents).toEqual(['claude']);
  });
});
