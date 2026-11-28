import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { commitFile, createBareRemote, git } from './support/git.ts';
import { createTestFolder } from './support/test-folder.ts';

it('seeds the remote and commits fake Agent work without a configured signer', () => {
  const root = createTestFolder();
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('GIT_CONFIG_COUNT', '3');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'commit.gpgSign');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
  vi.stubEnv('GIT_CONFIG_KEY_1', 'gpg.format');
  vi.stubEnv('GIT_CONFIG_VALUE_1', 'openpgp');
  vi.stubEnv('GIT_CONFIG_KEY_2', 'gpg.openpgp.program');
  vi.stubEnv('GIT_CONFIG_VALUE_2', join(root, 'missing-signer'));

  const remote = createBareRemote(root);
  const work = join(root, 'work');
  git(root, 'clone', remote, work);
  commitFile(work, 'hello.txt', 'hello\n', 'Fake Agent work');

  expect(git(work, 'log', '-2', '--format=%G? %s')).toBe('N Fake Agent work\nN Initial commit');
});
