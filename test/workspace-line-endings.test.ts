import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RepoWorkspace } from '../src/server/workspace.ts';
import { createBareRemote } from './support/git.ts';
import { createTestFolder } from './support/test-folder.ts';

// Git for Windows sets core.autocrlf=true in its system config. The Agent's git never
// reads system or global config, so a CRLF checkout looked to it like every text file
// was modified, and `git add -A` would commit line-ending rewrites of the whole repo.
it('checks a Ticket worktree out byte for byte, whatever core.autocrlf the user has', async () => {
  const root = createTestFolder();
  const remote = createBareRemote(root);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'core.autocrlf');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');

  const data = join(root, 'data');
  mkdirSync(data);
  const workspace = new RepoWorkspace(data, 'owner', 'repo');
  await workspace.clone(remote);
  const folders = await workspace.prepareTicket(1, 't3o/1-x', 'main', { canStart: () => true, reset: false });

  const worktree = folders!.worktree;
  expect(readFileSync(join(worktree, 'README.md'), 'utf8')).toBe('# Target Repo\n');
  // As the Agent sees it: no system or global config.
  const agentStatus = execFileSync('git', ['status', '--porcelain'], {
    cwd: worktree,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_COUNT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-gitconfig') },
  });
  expect(agentStatus).toBe('');
});
