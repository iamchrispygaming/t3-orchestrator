// Follows every Target Repo on GitHub by polling: no webhooks, since a local app
// has no public endpoint. Each poll sends one cheap change probe per repo, and
// only a repo that changed gets the one structured read the engine reconciles.
import type { SystemStatus } from '../shared/api.ts';
import type { Clock } from './clock.ts';
import type { Engine } from './engine.ts';
import type { GitHub } from './github.ts';
import type { Store } from './store.ts';

export const GITHUB_POLL_INTERVAL_MS = 30_000;

export class GitHubPoller {
  // Per Target Repo id. Kept in memory: after a restart the first poll reads every repo.
  private etags = new Map<number, string>();
  private cancelTimer: (() => void) | null = null;
  private current: Promise<void> | null = null;
  private stopped = false;
  private health: Pick<SystemStatus, 'github' | 'lastPollAt'> = {
    github: 'not-polled',
    lastPollAt: null,
  };
  private deps: {
    store: Store;
    github: GitHub;
    engine: Engine;
    clock: Clock;
    log: (message: string, error?: unknown) => void;
    // After each poll: whether every Target Repo was read (true with none to read).
    polled?: (ok: boolean) => void;
  };

  constructor(deps: GitHubPoller['deps']) {
    this.deps = deps;
  }

  // Polls now, then once every interval.
  start(): void {
    this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelTimer?.();
    await this.current;
  }

  status(): typeof this.health {
    return { ...this.health };
  }

  private tick(): void {
    if (this.stopped) return;
    this.cancelTimer = this.deps.clock.setTimer(GITHUB_POLL_INTERVAL_MS, () => this.tick());
    // A poll still running when the next is due is not doubled up.
    this.current ??= this.pollAll().finally(() => (this.current = null));
  }

  private async pollAll(): Promise<void> {
    const { store, github, engine, clock, log } = this.deps;
    const repos = store.listTargetRepos();
    if (!repos.length) {
      this.deps.polled?.(true); // nothing to reach
      return;
    }
    let failed = false;
    for (const repo of repos) {
      try {
        const probe = await github.detectChanges(repo.owner, repo.name, this.etags.get(repo.id) ?? null);
        if (probe.changed || engine.needsReconciliation(repo.id)) {
          const read = engine.beginLabelRead();
          const snapshot = await github.readRepo(repo.owner, repo.name);
          // Retry when any labels were skipped because a newer issue read overtook the poll.
          if (await engine.reconcile(repo.id, snapshot, read)) this.etags.set(repo.id, probe.etag);
        }
        // A push to the default branch changes no issue or PR: checked every tick.
        await engine.followDefaultBranch(repo.id);
      } catch (error) {
        failed = true;
        log(`Polling ${repo.owner}/${repo.name} failed`, error);
      }
    }
    this.health = { github: failed ? 'poll-failed' : 'reachable', lastPollAt: clock.now().toISOString() };
    if (!this.stopped) this.deps.polled?.(!failed);
  }
}
