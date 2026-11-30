import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];

export function commitFile(cwd: string, file: string, content: string, message: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, 'add', file);
  git(cwd, ...author, 'commit', '--no-gpg-sign', '-m', message);
}

// A local bare repo standing in for the GitHub remote, with one commit on `main`,
// and the `seed` clone that made it. Built with git once per test file, then copied:
// spawning git is the slowest part of a test's setup under a full parallel run.
export function createBareRemote(root: string): string {
  template ??= buildTemplate();
  cpSync(template, root, { recursive: true });
  return join(root, 'remote.git');
}

let template: string | undefined;

function buildTemplate(): string {
  const root = mkdtempSync(join(tmpdir(), 't3o-remote-'));
  process.once('exit', () => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--bare', '--initial-branch=main', join(root, 'remote.git'));
  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(seed, 'init', '--initial-branch=main');
  commitFile(seed, 'README.md', '# Target Repo\n', 'Initial commit');
  git(seed, 'push', join(root, 'remote.git'), 'main');
  return root;
}
