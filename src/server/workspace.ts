// The repo workspace: per Target Repo a bare clone, per-Ticket worktrees and
// scratch folders, under `<data>/repos/<owner>/<repo>/{git,work/<n>,scratch/<n>}`.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { assertDataPath, repoFolder } from './data-folder.ts';

const run = promisify(execFile);

// Check out the repo's bytes as they are. The Agent's git reads no system or global
// config, so a checkout converted by the user's core.autocrlf (Git for Windows sets it
// in system config) looked to the Agent like every text file had changed.
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

async function isAncestor(gitDir: string, ancestor: string, ref: string): Promise<boolean> {
  try {
    await git(gitDir, 'merge-base', '--is-ancestor', ancestor, ref);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

// A rebase writes commits as the committer. Use the user's git identity; with none
// configured, name the Orchestrator rather than fail (authors are kept either way).
async function committer(cwd: string): Promise<string[]> {
  try {
    await git(cwd, 'var', 'GIT_COMMITTER_IDENT');
    return [];
  } catch {
    return ['-c', 'user.name=T3 Orchestrator', '-c', 'user.email=t3-orchestrator@localhost'];
  }
}

// Where a clean rebase records its result until it is pushed (see rebaseOnDefault).
function rebasedRef(branch: string): string {
  return `refs/t3o/rebased/${branch}`;
}

export type TicketFolders = { worktree: string; scratch: string };

// Git operations on one bare clone run one at a time: Tickets of the same Target
// Repo start in parallel, and concurrent fetches or worktree adds race on git's locks.
const queues = new Map<string, Promise<unknown>>();

function serially<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = result.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

export class RepoWorkspace {
  readonly root: string;
  private readonly dataFolder: string;
  private readonly gitDir: string;

  // One folder per repo whatever the spelling: GitHub ignores case in owner/repo,
  // and so do the default Windows and macOS filesystems.
  constructor(dataFolder: string, owner: string, name: string) {
    this.dataFolder = dataFolder;
    this.root = repoFolder(dataFolder, owner, name);
    this.gitDir = join(this.root, 'git');
  }

  // Recursively deletes whatever is in the repo's folder first (left by a failed clone
  // or removal). The caller must make sure no live Target Repo owns that folder.
  async clone(url: string): Promise<void> {
    await this.remove();
    await mkdir(this.root, { recursive: true });
    await git(this.root, 'clone', '--bare', url, this.gitDir);
    // A bare clone maps remote branches onto local ones; track them as origin/* instead
    // so fetching never touches the Ticket branches checked out in worktrees.
    await git(this.gitDir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    await git(this.gitDir, 'fetch', '--prune', 'origin');
  }

  ticketFolders(issueNumber: number): TicketFolders {
    return {
      worktree: join(this.root, 'work', String(issueNumber)),
      scratch: join(this.root, 'scratch', String(issueNumber)),
    };
  }

  // Deletes the Ticket's worktree, scratch and Review folders; its branch stays in the clone.
  removeTicket(issueNumber: number): Promise<void> {
    return serially(this.gitDir, async () => {
      const { worktree, scratch } = this.ticketFolders(issueNumber);
      const paths = [worktree, scratch, join(this.root, 'review', String(issueNumber)),
        join(this.root, 'scratch', `review-${issueNumber}`)];
      // Check every path before deleting any: a link anywhere leaves all of them in place.
      for (const path of [...paths, join(this.gitDir, 'worktrees')]) assertDataPath(this.dataFolder, path);
      for (const path of paths) {
        assertDataPath(this.dataFolder, path);
        await rm(path, { recursive: true, force: true, maxRetries: 5 });
      }
      if (existsSync(this.gitDir)) await git(this.gitDir, 'worktree', 'prune');
    });
  }

  // First dispatch can reuse a prepared checkout. Escalation resets to the latest
  // default branch once Routing confirms the reserved Agent can still start.
  prepareTicket(
    issueNumber: number,
    branch: string,
    defaultBranch: string,
    { canStart, reset, base }: { canStart: () => boolean; reset: boolean; base?: string | undefined },
  ): Promise<TicketFolders | undefined> {
    return serially(this.gitDir, async () => {
      const folders = this.ticketFolders(issueNumber);
      const { worktree, scratch } = folders;
      await git(this.gitDir, 'fetch', '--prune', 'origin');
      if (!canStart()) return undefined;
      assertDataPath(this.dataFolder, worktree);
      assertDataPath(this.dataFolder, scratch);
      assertDataPath(this.dataFolder, join(this.gitDir, 'worktrees'));
      if (existsSync(worktree)) {
        // Rediscovered from git, so a checkout prepared before a restart is kept too.
        const checkedOut = await this.ownCheckout(worktree);
        if (checkedOut === undefined) {
          // Not a checkout of this clone (a crash during setup, or someone else's): never
          // deleted, since it may hold the user's only copy of some work. Set aside instead.
          await this.setAside(worktree);
        } else if (!reset) {
          if (checkedOut !== branch) throw new Error(`Expected ${branch} in ${worktree}, found ${checkedOut ?? 'a detached HEAD'}`);
          await mkdir(scratch, { recursive: true });
          return folders;
        } else {
          await git(this.gitDir, 'worktree', 'remove', '--force', worktree);
        }
      }
      await git(this.gitDir, 'worktree', 'prune');
      await git(this.gitDir, 'worktree', 'add', '-B', branch, worktree, base ?? `origin/${defaultBranch}`);
      await mkdir(scratch, { recursive: true });
      return folders;
    });
  }

  // The branch checked out in `path` if the folder itself is a worktree of this clone,
  // asked from inside it (a stale registration in the clone can name a path that now
  // holds another checkout): null for a detached HEAD, undefined if it isn't one.
  private async ownCheckout(path: string): Promise<string | null | undefined> {
    if (!existsSync(join(path, '.git'))) return undefined; // never let git look in a parent folder
    try {
      const top = await git(path, 'rev-parse', '--show-toplevel');
      const common = await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      if (comparablePath(top) !== comparablePath(path) || comparablePath(common) !== comparablePath(this.gitDir)) return undefined;
      // The clone's own record of this worktree must point back here: a `.git` file
      // copied from a worktree that was moved elsewhere passes the checks above.
      const admin = await git(path, 'rev-parse', '--path-format=absolute', '--git-dir');
      // Relative when worktree.useRelativePaths is on: relative to the admin folder.
      const registered = resolve(admin, (await readFile(join(admin, 'gitdir'), 'utf8')).trim());
      if (comparablePath(registered) !== comparablePath(join(path, '.git'))) return undefined;
    } catch {
      return undefined;
    }
    const ref = await git(path, 'symbolic-ref', '-q', 'HEAD').catch(() => '');
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  }

  // Moves a folder that isn't ours out of a Ticket's path, beside it as
  // `<path>.orphaned-<n>`; an empty one is just removed.
  private async setAside(path: string): Promise<void> {
    try {
      await rmdir(path); // never recursive: a file saved meanwhile makes this fail, not vanish
      return;
    } catch {
      // Not empty (or not removable): set it aside whole.
    }
    let n = 1;
    while (existsSync(`${path}.orphaned-${n}`)) n++;
    const aside = `${path}.orphaned-${n}`;
    assertDataPath(this.dataFolder, aside);
    assertDataPath(this.dataFolder, path);
    await rename(path, aside);
  }

  // A quota retry continues the Ticket's work, including unpublished commits.
  resumeTicket(issueNumber: number, branch: string): Promise<TicketFolders> {
    return serially(this.gitDir, async () => {
      const folders = this.ticketFolders(issueNumber);
      if (!existsSync(folders.worktree)) {
        await git(this.gitDir, 'worktree', 'prune');
        await git(this.gitDir, 'worktree', 'add', folders.worktree, branch);
      }
      await mkdir(folders.scratch, { recursive: true });
      return folders;
    });
  }

  branchHead(branch: string): Promise<string> {
    return git(this.gitDir, 'rev-parse', `refs/heads/${branch}`);
  }

  async commitsAhead(branch: string, defaultBranch: string, priorHead?: string): Promise<number> {
    const excluded = priorHead === undefined ? [] : [`^${priorHead}`];
    return Number(await git(this.gitDir, 'rev-list', '--count', `origin/${defaultBranch}..${branch}`, ...excluded));
  }

  async withReviewCheckout<T>(
    issueNumber: number,
    head: string,
    defaultBranch: string,
    review: (folders: TicketFolders, base: string) => Promise<T>,
  ): Promise<T> {
    const worktree = join(this.root, 'review', String(issueNumber));
    const scratch = join(this.root, 'scratch', `review-${issueNumber}`);
    try {
      const base = await serially(this.gitDir, async () => {
        if (existsSync(worktree)) await git(this.gitDir, 'worktree', 'remove', '--force', worktree);
        await git(this.gitDir, 'worktree', 'prune');
        await git(this.gitDir, 'worktree', 'add', '--detach', worktree, head);
        return git(this.gitDir, 'merge-base', head, `origin/${defaultBranch}`);
      });
      await mkdir(scratch, { recursive: true });
      return await review({ worktree, scratch }, base);
    } finally {
      await serially(this.gitDir, async () => {
        if (existsSync(worktree)) await git(this.gitDir, 'worktree', 'remove', '--force', worktree);
        await rm(scratch, { recursive: true, force: true });
      });
    }
  }

  // A fresh detached checkout of the latest default branch for a Planner session to read.
  // Queued with the Tickets' git work: Plans start in parallel on one bare clone too.
  preparePlannerCheckout(planId: number, defaultBranch: string): Promise<TicketFolders> {
    return serially(this.gitDir, async () => {
      const { worktree, scratch } = this.plannerFolders(planId);
      await git(this.gitDir, 'fetch', '--prune', 'origin');
      await git(this.gitDir, 'worktree', 'add', '--detach', worktree, `origin/${defaultBranch}`);
      await mkdir(scratch, { recursive: true });
      return { worktree, scratch };
    });
  }

  plannerFolders(planId: number): TicketFolders {
    return { worktree: join(this.root, 'plan', String(planId)), scratch: join(this.root, 'scratch', `plan-${planId}`) };
  }

  async removePlannerCheckout(planId: number): Promise<void> {
    const { worktree, scratch } = this.plannerFolders(planId);
    assertDataPath(this.dataFolder, worktree);
    assertDataPath(this.dataFolder, scratch);
    assertDataPath(this.dataFolder, join(this.gitDir, 'worktrees'));
    await rm(worktree, { recursive: true, force: true });
    assertDataPath(this.dataFolder, scratch);
    await rm(scratch, { recursive: true, force: true });
    await serially(this.gitDir, () => git(this.gitDir, 'worktree', 'prune'));
  }

  // Deletes the clone along with every worktree and scratch folder.
  async remove(): Promise<void> {
    assertDataPath(this.dataFolder, this.root);
    await rm(this.root, { recursive: true, force: true, maxRetries: 5 });
  }

  // The default branch's head on the remote right now, without fetching (no GitHub
  // API call, so no rate limit). Null when there is no clone or no such branch.
  async remoteHead(branch: string): Promise<string | null> {
    if (!existsSync(this.gitDir)) return null;
    const line = await git(this.gitDir, 'ls-remote', 'origin', `refs/heads/${branch}`);
    return line.split(/\s/)[0] || null;
  }

  // Brings a published Ticket branch up to date with the latest default branch by a
  // plain rebase in its worktree. Decided from `published`, the head on GitHub, not
  // the local branch: a rebase whose push failed moved only the local branch, and is
  // `rebased` again so the caller pushes it. `moved`: the local branch holds other
  // work the Orchestrator never published. `conflict`: the rebase was aborted and the
  // branch is as it was. Nothing is pushed here.
  rebaseOnDefault(
    issueNumber: number,
    branch: string,
    defaultBranch: string,
    published: string,
  ): Promise<'up-to-date' | 'rebased' | 'conflict' | 'moved'> {
    return serially(this.gitDir, async () => {
      const { worktree } = this.ticketFolders(issueNumber);
      const ref = `refs/heads/${branch}`;
      await git(this.gitDir, 'fetch', '--prune', 'origin');
      if (await isAncestor(this.gitDir, `origin/${defaultBranch}`, published)) return 'up-to-date';
      const local = await git(this.gitDir, 'rev-parse', ref);
      const unpushed = local !== published && local === (await git(this.gitDir, 'rev-parse', '--verify', '--quiet', rebasedRef(branch)).catch(() => ''));
      if (local !== published && !unpushed) return 'moved';
      // Still on the latest default branch: push it as it is.
      if (unpushed && (await isAncestor(this.gitDir, `origin/${defaultBranch}`, ref))) return 'rebased';
      assertDataPath(this.dataFolder, worktree);
      if (!existsSync(worktree)) {
        await git(this.gitDir, 'worktree', 'prune');
        await git(this.gitDir, 'worktree', 'add', worktree, branch);
      }
      if ((await git(worktree, 'symbolic-ref', '--short', 'HEAD')) !== branch) return 'moved';
      if ((await git(worktree, 'status', '--porcelain')) !== '') return 'moved';
      // An unpushed rebase onto an older default branch: start again from what GitHub has.
      if (unpushed) await git(worktree, 'reset', '--quiet', '--hard', published);
      try {
        await git(worktree, ...(await committer(worktree)), 'rebase', '--quiet', `origin/${defaultBranch}`);
        // Marks the result as the Orchestrator's own, until a push publishes it.
        await git(this.gitDir, 'update-ref', rebasedRef(branch), ref);
        return 'rebased';
      } catch (error) {
        await git(worktree, 'rebase', '--abort').catch(() => undefined);
        // Only a conflict, with the branch back where it was, is a conflict. Anything
        // else (git itself failing) is an Orchestrator error, not the Ticket's.
        const output = `${String((error as { stdout?: unknown }).stdout ?? '')}${String((error as { stderr?: unknown }).stderr ?? '')}`;
        const restored = (await git(this.gitDir, 'rev-parse', `refs/heads/${branch}`)) === published;
        if (restored && /conflict/i.test(output)) return 'conflict';
        throw error;
      }
    });
  }

  // Only the Orchestrator pushes; Agents just commit in their worktree.
  // Force-pushes `branch` only while the remote branch is still at `expectedHead`,
  // the head the Orchestrator last published (null: the branch must not exist yet),
  // so a commit someone else pushed is never overwritten. Returns the pushed head.
  push(branch: string, expectedHead: string | null): Promise<string> {
    return serially(this.gitDir, async () => {
      const ref = `refs/heads/${branch}`;
      try {
        await git(this.gitDir, 'push', `--force-with-lease=${ref}:${expectedHead ?? ''}`, 'origin', `${ref}:${ref}`);
      } catch (error) {
        if (/stale info|\[rejected\]/.test(String((error as { stderr?: unknown }).stderr ?? error))) {
          throw new BranchMoved(branch);
        }
        throw error;
      }
      await git(this.gitDir, 'update-ref', '-d', rebasedRef(branch)).catch(() => undefined);
      return git(this.gitDir, 'rev-parse', ref);
    });
  }
}

// Git prints worktree paths with forward slashes, and Windows ignores case and accepts
// short (8.3) names: resolve both sides to the same spelling before comparing.
function comparablePath(path: string): string {
  let resolved = resolve(path);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // A worktree whose folder is gone (prunable) can't match an existing folder anyway.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// The remote branch is no longer where the Orchestrator left it: someone else pushed.
export class BranchMoved extends Error {
  readonly branch: string;

  constructor(branch: string) {
    super(`${branch} changed on GitHub since the Orchestrator last pushed it`);
    this.branch = branch;
  }
}
