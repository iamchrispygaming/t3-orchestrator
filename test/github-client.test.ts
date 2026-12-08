// The real GitHub client, against handwritten GitHub payloads. Nothing here
// reaches the network: the client's HTTP goes through a scripted `fetch`.
import { describe, expect, it } from 'vitest';
import {
  blockersFromGraphQL,
  checksState,
  failedCheckRuns,
  logTail,
  combineChecks,
  requiredChecksState,
  requiredChecks,
  markerMatches,
  mergePolicy,
  OctokitGitHub,
  probeOutcome,
  snapshotFromGraphQL,
  type CheckRun,
} from '../src/server/github-client.ts';
import { PullRequestHeadChanged } from '../src/server/github.ts';

const repo = (owner: string, name: string) => ({ name, owner: { login: owner } });
// Required checks any app may satisfy.
const byName = (...names: string[]) => names.map((context) => ({ context, appId: null }));

describe('the change probe', () => {
  it('counts a repo\'s first probe as a change', () => {
    expect(probeOutcome(null, { status: 200, etag: 'W/"a"' })).toEqual({ changed: true, etag: 'W/"a"' });
  });

  it('is unchanged on a 304 and keeps the ETag it sent', () => {
    expect(probeOutcome('W/"a"', { status: 304, etag: undefined })).toEqual({ changed: false, etag: 'W/"a"' });
  });

  it('is unchanged on a 200 that carries the same ETag', () => {
    expect(probeOutcome('W/"a"', { status: 200, etag: 'W/"a"' })).toEqual({ changed: false, etag: 'W/"a"' });
  });

  it('is a change on a 200 with a new ETag', () => {
    expect(probeOutcome('W/"a"', { status: 200, etag: 'W/"b"' })).toEqual({ changed: true, etag: 'W/"b"' });
  });
});

describe('reading a repo with one GraphQL query', () => {
  it('maps issues and pull requests, keeping cross-repo references', () => {
    const snapshot = snapshotFromGraphQL({
      issues: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            number: 7,
            state: 'OPEN',
            labels: { nodes: [{ name: 'model:claude:haiku/medium' }, { name: 'door:two-way' }] },
            parent: { number: 1, repository: repo('me', 'specs') },
            subIssues: { nodes: [] },
            blockedBy: { nodes: [{ number: 6, repository: repo('me', 'app') }] },
          },
          {
            number: 1,
            state: 'CLOSED',
            labels: { nodes: [] },
            parent: null,
            subIssues: { nodes: [{ number: 7, repository: repo('me', 'app') }] },
            blockedBy: { nodes: [] },
          },
        ],
      },
      pullRequests: {
        nodes: [
          {
            number: 12,
            title: 'Add hello',
            headRefName: 'ticket/7-add-hello',
            headRepository: repo('me', 'app'),
            baseRefName: 'main',
            state: 'MERGED',
            closingIssuesReferences: { nodes: [{ number: 7, repository: repo('me', 'app') }] },
          },
          // A fork's PR from a branch of the same name, and one whose fork is gone.
          { number: 13, title: 'Fork', headRefName: 'ticket/7-add-hello', headRepository: repo('contributor', 'app'), baseRefName: 'main', state: 'MERGED', closingIssuesReferences: { nodes: [] } },
          { number: 14, title: 'Gone fork', headRefName: 'ticket/7-add-hello', headRepository: null, baseRefName: 'main', state: 'CLOSED', closingIssuesReferences: { nodes: [] } },
        ],
      },
    });
    expect(snapshot).toEqual({
      issues: [
        {
          number: 7,
          state: 'open',
          labels: ['model:claude:haiku/medium', 'door:two-way'],
          parent: { owner: 'me', name: 'specs', number: 1 },
          subIssues: [],
          blockedBy: [{ owner: 'me', name: 'app', number: 6 }],
        },
        { number: 1, state: 'closed', labels: [], parent: null, subIssues: [{ owner: 'me', name: 'app', number: 7 }], blockedBy: [] },
      ],
      pullRequests: [
        { number: 12, title: 'Add hello', head: 'ticket/7-add-hello', headRepo: { owner: 'me', name: 'app' }, base: 'main', state: 'merged', closingIssues: [{ owner: 'me', name: 'app', number: 7 }] },
        { number: 13, title: 'Fork', head: 'ticket/7-add-hello', headRepo: { owner: 'contributor', name: 'app' }, base: 'main', state: 'merged', closingIssues: [] },
        { number: 14, title: 'Gone fork', head: 'ticket/7-add-hello', headRepo: null, base: 'main', state: 'closed', closingIssues: [] },
      ],
    });
  });

  it('pages through issues past the first page with the same query', async () => {
    const node = (number: number) => ({
      number,
      state: 'OPEN',
      labels: { nodes: [] },
      parent: null,
      subIssues: { nodes: [] },
      blockedBy: { nodes: [] },
    });
    const pages = [
      { issues: { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [node(2)] }, pullRequests: { nodes: [] } },
      { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(1)] } },
    ];
    const sent: { issuesAfter: string | null; withPullRequests: boolean }[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const { variables } = JSON.parse(request.body!);
      sent.push({ issuesAfter: variables.issuesAfter, withPullRequests: variables.withPullRequests });
      return json(200, { data: { repository: pages.shift() } });
    }));
    const snapshot = await github.readRepo('me', 'app');
    expect(snapshot.issues.map((i) => i.number)).toEqual([2, 1]);
    expect(sent).toEqual([
      { issuesAfter: null, withPullRequests: true },
      { issuesAfter: 'c1', withPullRequests: false },
    ]);
  });

  // Every nested connection is read to its end: a sub-issue, blocker, label or
  // linked issue past the first page still counts.
  it('pages every nested connection (labels, sub-issues, blocked-by, closing issues) until it ends', async () => {
    const ref = (number: number) => ({ number, repository: repo('me', 'app') });
    const more = { hasNextPage: true, endCursor: 'p1' };
    const done = { hasNextPage: false, endCursor: null };
    const follow: Record<string, { node: string; page: unknown }> = {
      labels: { node: 'I1', page: { pageInfo: done, nodes: [{ name: 'door:two-way' }] } },
      subIssues: { node: 'I1', page: { pageInfo: done, nodes: [ref(21)] } },
      blockedBy: { node: 'I1', page: { pageInfo: done, nodes: [ref(31)] } },
      closingIssuesReferences: { node: 'P1', page: { pageInfo: done, nodes: [ref(41)] } },
    };
    const asked: string[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const { query, variables } = JSON.parse(request.body!);
      if (query.includes('query ReadRepo')) {
        return json(200, { data: { repository: {
          issues: { pageInfo: done, nodes: [{
            id: 'I1', number: 1, state: 'OPEN', parent: null,
            labels: { pageInfo: more, nodes: [{ name: 'model:claude:haiku/medium' }] },
            subIssues: { pageInfo: more, nodes: [ref(20)] },
            blockedBy: { pageInfo: more, nodes: [ref(30)] },
          }] },
          pullRequests: { nodes: [{
            id: 'P1', number: 9, headRefName: 't3o/1-x', baseRefName: 'main', state: 'OPEN',
            closingIssuesReferences: { pageInfo: more, nodes: [ref(40)] },
          }] },
        } } });
      }
      const field = Object.keys(follow).find((f) => query.includes(`conn: ${f}(`))!;
      asked.push(`${field} ${variables.id} ${variables.after}`);
      return json(200, { data: { node: { conn: follow[field]!.page } } });
    }));
    const snapshot = await github.readRepo('me', 'app');
    expect(snapshot.issues[0]).toMatchObject({
      labels: ['model:claude:haiku/medium', 'door:two-way'],
      subIssues: [{ number: 20 }, { number: 21 }],
      blockedBy: [{ number: 30 }, { number: 31 }],
    });
    expect(snapshot.pullRequests[0]!.closingIssues.map((i) => i.number)).toEqual([40, 41]);
    expect(asked.sort()).toEqual(['blockedBy I1 p1', 'closingIssuesReferences P1 p1', 'labels I1 p1', 'subIssues I1 p1']);
  });
});

describe('blockers', () => {
  it('reads every page of blockers: an open one after 50 merged ones still blocks', async () => {
    const merged = (number: number) => ({
      number, state: 'CLOSED', repository: repo('me', 'app'),
      timelineItems: { nodes: [{ closer: { __typename: 'PullRequest', merged: true } }] },
    });
    const pages: Record<string, unknown> = {
      first: { pageInfo: { hasNextPage: true, endCursor: 'b1' }, nodes: Array.from({ length: 50 }, (_, i) => merged(i + 1)) },
      b1: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ number: 99, state: 'OPEN', repository: repo('me', 'app'), timelineItems: { nodes: [] } }] },
    };
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const { variables } = JSON.parse(request.body!);
      return json(200, { data: { repository: { issue: { blockedBy: pages[variables.after ?? 'first'] } } } });
    }));
    const blockers = await github.getBlockers('me', 'app', 7);
    expect(blockers).toHaveLength(51);
    expect(blockers.filter((b) => !b.merged)).toEqual([{ owner: 'me', name: 'app', number: 99, merged: false }]);
  });

  it('count as merged only when a merged pull request closed them', () => {
    type Closer = { __typename: string; merged?: boolean } | null | undefined;
    const closedBy = (closer: Closer) => ({ nodes: closer === undefined ? [] : [{ closer }] });
    const blockers = blockersFromGraphQL({
      blockedBy: {
        nodes: [
          { number: 1, state: 'CLOSED', repository: repo('me', 'app'), timelineItems: closedBy({ __typename: 'PullRequest', merged: true }) },
          { number: 2, state: 'CLOSED', repository: repo('me', 'app'), timelineItems: closedBy(null) },
          { number: 3, state: 'OPEN', repository: repo('you', 'lib'), timelineItems: closedBy(undefined) },
          { number: 4, state: 'CLOSED', repository: repo('me', 'app'), timelineItems: closedBy({ __typename: 'Commit' }) },
        ],
      },
    });
    expect(blockers).toEqual([
      { owner: 'me', name: 'app', number: 1, merged: true },
      { owner: 'me', name: 'app', number: 2, merged: false },
      { owner: 'you', name: 'lib', number: 3, merged: false },
      { owner: 'me', name: 'app', number: 4, merged: false },
    ]);
  });
});

describe('CI status', () => {
  const run = (over: Partial<CheckRun>): CheckRun => ({
    id: 1,
    name: 'test',
    status: 'completed',
    conclusion: 'success',
    app: { slug: 'github-actions' },
    output: { title: null, summary: null },
    ...over,
  });
  const noStatuses = { state: 'pending', total_count: 0 };

  it('is a success when every check passed or was skipped', () => {
    expect(checksState([run({}), run({ conclusion: 'skipped' }), run({ conclusion: 'neutral' })], noStatuses)).toBe('success');
  });

  it('is pending while any check is still running', () => {
    expect(checksState([run({}), run({ status: 'in_progress', conclusion: null })], noStatuses)).toBe('pending');
  });

  it('is a failure as soon as any check failed, even with others running', () => {
    expect(checksState([run({ status: 'queued', conclusion: null }), run({ conclusion: 'timed_out' })], noStatuses)).toBe('failure');
  });

  it('includes commit statuses', () => {
    expect(checksState([run({})], { state: 'failure', total_count: 1 })).toBe('failure');
    expect(checksState([run({})], { state: 'error', total_count: 1 })).toBe('failure');
    expect(checksState([], { state: 'pending', total_count: 1 })).toBe('pending');
    expect(checksState([], { state: 'success', total_count: 1 })).toBe('success');
  });

  // The combined state covers every status, not just the page of them returned.
  it('goes by the combined status state, past the first page of statuses', () => {
    const page = { state: 'failure', total_count: 101, statuses: Array.from({ length: 100 }, () => ({ state: 'success' })) };
    expect(checksState([run({})], page)).toBe('failure');
  });

  it('reads every page of check runs', async () => {
    const green = (id: number) => ({ id, name: `ci ${id}`, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, output: { title: null, summary: null } });
    const pages: Record<string, unknown[]> = {
      '1': Array.from({ length: 100 }, (_, i) => green(i)),
      '2': [{ ...green(100), conclusion: 'failure' }],
    };
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/logs')) return new Response('2026-11-29T10:00:00.0000000Z boom', { status: 200 });
      return url.pathname.endsWith('/check-runs')
        ? json(200, { total_count: 101, check_runs: pages[url.searchParams.get('page')!] })
        : json(200, { state: 'pending', total_count: 0, statuses: [] });
    }));
    expect(await github.getChecks('me', 'app', 'abc123')).toBe('failure');
    expect(await github.getFailedJobs('me', 'app', 'abc123')).toEqual([{ name: 'ci 100', logTail: 'boom' }]);
  });

  it('reports a head with no checks, no statuses and no active workflow as none', async () => {
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith('/check-runs')) return json(200, { total_count: 0, check_runs: [] });
      if (path.endsWith('/status')) return json(200, { state: 'pending', total_count: 0, statuses: [] });
      return json(200, { total_count: 1, workflows: [{ id: 1, state: 'disabled_manually' }] });
    }));
    expect(await github.getChecks('me', 'app', 'abc123')).toBe('none');
  });

  it('reports no CI at all as none, for the caller to decide', () => {
    expect(checksState([], noStatuses)).toBe('none');
  });

  it('combines parts: any failure fails, any pending waits, all absent is none', () => {
    expect(combineChecks(['success', 'none'], 'SUCCESS')).toBe('success');
    expect(combineChecks(['success', 'failure'], 'SUCCESS')).toBe('failure');
    expect(combineChecks(['success', 'none'], 'ERROR')).toBe('failure');
    expect(combineChecks(['success', 'pending'], 'SUCCESS')).toBe('pending');
    expect(combineChecks(['success', 'none'], 'EXPECTED')).toBe('pending');
    expect(combineChecks(['none', 'none'], null)).toBe('none');
    expect(combineChecks(['none', 'none'], 'SUCCESS')).toBe('success');
  });

  it('reads required checks, with the app each must come from, from classic protection and from rulesets', () => {
    const found = requiredChecks(
      { required_status_checks: { contexts: ['build', 'scan'], checks: [{ context: 'build', app_id: null }, { context: 'scan', app_id: 42 }, { context: 'test', app_id: -1 }] } },
      [
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'security', integration_id: 7 }, { context: 'lint' }] } },
        { type: 'deletion' },
      ],
    );
    expect(found.sort((a, b) => a.context.localeCompare(b.context))).toEqual([
      { context: 'build', appId: null },
      { context: 'lint', appId: null },
      { context: 'scan', appId: 42 },
      { context: 'security', appId: 7 },
      { context: 'test', appId: null },
    ]);
    expect(requiredChecks('unprotected', [])).toEqual([]);
  });

  it('needs every required check reported and green, by check-run name or status context', () => {
    const green = run({ name: 'build' });
    const commit = (runs: CheckRun[], statuses: { context: string; state: string }[] = []) => ({ runs, statuses });
    expect(requiredChecksState([], [commit([green])])).toBe('none');
    expect(requiredChecksState(byName('build'), [commit([green]), commit([])])).toBe('success');
    expect(requiredChecksState(byName('build', 'scan'), [commit([green]), commit([])])).toBe('pending'); // scan never reported
    expect(requiredChecksState(byName('scan'), [commit([]), commit([], [{ context: 'scan', state: 'success' }])])).toBe('success');
    expect(requiredChecksState(byName('scan'), [commit([], [{ context: 'scan', state: 'pending' }])])).toBe('pending');
    expect(requiredChecksState(byName('build'), [commit([green]), commit([run({ name: 'build', conclusion: 'failure' })])])).toBe('failure');
    expect(requiredChecksState(byName('scan'), [commit([], [{ context: 'scan', state: 'error' }])])).toBe('failure');
  });

  // GitHub counts a required check from the wrong app as missing.
  it('counts a required check pinned to an app only when that app reported it', () => {
    const scanBy = (id: number, conclusion = 'success') => run({ name: 'scan', conclusion, app: { slug: `app-${id}`, id } });
    const commit = (runs: CheckRun[], statuses: { context: string; state: string }[] = []) => ({ runs, statuses });
    const pinned = [{ context: 'scan', appId: 42 }];
    expect(requiredChecksState(pinned, [commit([scanBy(99)])])).toBe('pending');
    expect(requiredChecksState(pinned, [commit([scanBy(42)])])).toBe('success');
    expect(requiredChecksState(pinned, [commit([scanBy(42), scanBy(99, 'failure')])])).toBe('success'); // another app's result doesn't count either way
    // A commit status can't show which app sent it: no evidence for a pinned check.
    expect(requiredChecksState(pinned, [commit([], [{ context: 'scan', state: 'success' }])])).toBe('pending');
  });

  it('lists the failed checks', () => {
    const failed = failedCheckRuns([run({ id: 1 }), run({ id: 2, name: 'lint', conclusion: 'failure' }), run({ id: 3, conclusion: 'cancelled' })]);
    expect(failed.map((r) => r.id)).toEqual([2, 3]);
  });

  it('keeps the end of a job log without timestamps or colour codes', () => {
    const log = [
      '2026-11-29T10:00:00.0000000Z ##[group]Run npm test',
      '2026-11-29T10:00:01.1234567Z \u001b[31mFAIL\u001b[0m test/a.test.ts',
      '2026-11-29T10:00:02.0000000Z expected 1 to be 2',
      '',
    ].join('\r\n');
    expect(logTail(log, 2)).toBe('FAIL test/a.test.ts\nexpected 1 to be 2');
  });
});

describe('the merge policy', () => {
  const repoAllows = (squash: boolean, rebase: boolean, merge: boolean) =>
    ({ allow_squash_merge: squash, allow_rebase_merge: rebase, allow_merge_commit: merge });
  const noRules: { type: string }[] = [];

  it('prefers squash, then rebase, then a merge commit', () => {
    expect(mergePolicy(repoAllows(true, true, true), 'unprotected', noRules).method).toBe('squash');
    expect(mergePolicy(repoAllows(false, true, true), 'unprotected', noRules).method).toBe('rebase');
    expect(mergePolicy(repoAllows(false, false, true), 'unprotected', noRules).method).toBe('merge');
    // Without push access GitHub leaves the allow_* fields out.
    expect(mergePolicy({}, 'unprotected', noRules).method).toBeNull();
  });

  // Conservative: any review rule at all, whatever its count or flags, needs a human.
  it('requires a human for any pull-request review rule in classic protection or a ruleset', () => {
    const allows = repoAllows(true, false, false);
    expect(mergePolicy(allows, 'unprotected', noRules).requiresApproval).toBe(false);
    expect(mergePolicy(allows, { required_pull_request_reviews: { required_approving_review_count: 1 } }, noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, { required_pull_request_reviews: { required_approving_review_count: 0, require_code_owner_reviews: true } }, noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, { required_pull_request_reviews: { required_approving_review_count: 0, require_last_push_approval: true } }, noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'pull_request', parameters: { required_approving_review_count: 0, require_last_push_approval: true } }]).requiresApproval).toBe(true);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }]).requiresApproval).toBe(true);
  });

  it('lets rules it knows need no human through, and needs a human for any rule it does not recognise', () => {
    const allows = repoAllows(true, false, false);
    expect(mergePolicy(allows, { required_status_checks: { strict: true }, enforce_admins: { enabled: false } }, noRules).requiresApproval).toBe(false);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'required_status_checks' }, { type: 'non_fast_forward' }, { type: 'deletion' }]).requiresApproval).toBe(false);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'merge_queue' }]).requiresApproval).toBe(true);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'some_future_rule' }]).requiresApproval).toBe(true);
    expect(mergePolicy(allows, { lock_branch: { enabled: true } }, noRules).requiresApproval).toBe(true);
    // Signed commits: GitHub's rebase merge doesn't sign, and a bypass-capable token
    // could put unsigned commits on the base, so a human merges.
    expect(mergePolicy(allows, { required_signatures: { enabled: true } }, noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, { required_signatures: { enabled: false } }, noRules).requiresApproval).toBe(false);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'required_signatures' }]).requiresApproval).toBe(true);
    // Resolving review conversations is a human's job.
    expect(mergePolicy(allows, { required_conversation_resolution: { enabled: true } }, noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, { required_conversation_resolution: { enabled: false } }, noRules).requiresApproval).toBe(false);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'pull_request', parameters: { required_approving_review_count: 0, required_review_thread_resolution: true } }]).requiresApproval).toBe(true);
  });

  it('picks the method from what the repo and every rule allow', () => {
    const all = repoAllows(true, true, true);
    // A rebase-only ruleset on a repo allowing squash and rebase: rebase.
    const rebaseOnly = [{ type: 'pull_request', parameters: { allowed_merge_methods: ['rebase'] } }];
    expect(mergePolicy(repoAllows(true, true, false), 'unprotected', rebaseOnly).method).toBe('rebase');
    expect(mergePolicy(repoAllows(true, false, false), 'unprotected', rebaseOnly).method).toBeNull();
    // Linear history rules out merge commits.
    expect(mergePolicy(repoAllows(false, false, true), { required_linear_history: { enabled: true } }, noRules).method).toBeNull();
    expect(mergePolicy(repoAllows(false, true, true), 'unprotected', [{ type: 'required_linear_history' }]).method).toBe('rebase');
    expect(mergePolicy(all, 'unprotected', noRules).method).toBe('squash');
  });

  it('reports strict (up-to-date) required checks from classic protection or a ruleset', () => {
    const allows = repoAllows(true, false, false);
    expect(mergePolicy(allows, 'unprotected', noRules).strict).toBe(false);
    expect(mergePolicy(allows, { required_status_checks: { strict: true, contexts: [] } }, noRules).strict).toBe(true);
    expect(mergePolicy(allows, { required_status_checks: { strict: false, contexts: [] } }, noRules).strict).toBe(false);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [] } }]).strict).toBe(true);
    expect(mergePolicy(allows, 'unprotected', [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: false, required_status_checks: [] } }]).strict).toBe(false);
  });

  it("requires approval when protection or rules can't be read", () => {
    const allows = repoAllows(true, false, false);
    expect(mergePolicy(allows, 'unreadable', noRules).requiresApproval).toBe(true);
    expect(mergePolicy(allows, 'unprotected', 'unreadable').requiresApproval).toBe(true);
  });

  it('reads branch protection over HTTP: "not protected" is no requirement, a 403 or other 404 is unreadable', async () => {
    const answer = (protection: Response) => new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/repos/me/app') return json(200, repoAllows(true, false, false));
      if (path.endsWith('/protection')) return protection;
      return json(200, []);
    }));
    expect(await answer(json(404, { message: 'Branch not protected' })).getMergePolicy('me', 'app', 'main'))
      .toEqual({ method: 'squash', requiresApproval: false, strict: false, requiredChecks: [] });
    expect((await answer(json(403, { message: 'Resource not accessible by integration' })).getMergePolicy('me', 'app', 'main')).requiresApproval).toBe(true);
    expect((await answer(json(404, { message: 'Not Found' })).getMergePolicy('me', 'app', 'main')).requiresApproval).toBe(true);
  });
});

describe('finding a Plan issue by its hidden marker', () => {
  const marker = '<!-- t3o:plan=3@2026-11-29T10:00:00.000Z spec -->';
  const cutoff = Date.parse('2026-11-29T10:00:00.000Z');
  const item = (number: number, created: string, body: string | null, pull = false) => ({
    number,
    created_at: created,
    body,
    ...(pull ? { pull_request: {} } : {}),
  });

  it('matches issues, not pull requests, and notices when it reached older issues', () => {
    expect(markerMatches([
      item(9, '2026-11-29T10:05:00Z', `x\n\n${marker}`, true),
      item(8, '2026-11-29T10:04:00Z', `x\n\n${marker}`),
      item(7, '2026-11-29T10:03:00Z', null),
    ], marker, cutoff)).toEqual({ matches: [8], reachedCutoff: false });
    expect(markerMatches([item(6, '2026-11-29T09:00:00Z', marker)], marker, cutoff)).toEqual({ matches: [], reachedCutoff: true });
  });

  it('pages newest first, stops at issues older than the Plan, and returns the oldest match', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [item(12, '2026-11-29T10:09:00Z', marker), ...Array.from({ length: 99 }, (_, i) => item(111 - i, '2026-11-29T10:08:00Z', 'x'))],
      '2': [item(11, '2026-11-29T10:07:00Z', marker), item(5, '2026-11-29T09:00:00Z', 'x'), ...Array.from({ length: 98 }, () => item(4, '2026-11-29T08:00:00Z', 'x'))],
      '3': [item(1, '2026-11-28T00:00:00Z', marker)],
    };
    const asked: string[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const url = new URL(request.url);
      asked.push(`${url.searchParams.get('state')} ${url.searchParams.get('sort')} ${url.searchParams.get('direction')} p${url.searchParams.get('page')}`);
      return json(200, pages[url.searchParams.get('page')!]);
    }));
    // The Plan was created at 10:00; GitHub's clock may run a little behind ours.
    expect(await github.findIssueByMarker({ owner: 'me', name: 'app' }, marker, '2026-11-29T10:00:00.000Z'))
      .toEqual({ owner: 'me', name: 'app', number: 11 });
    expect(asked).toEqual(['all created desc p1', 'all created desc p2']);
  });
});

describe('the client over HTTP', () => {
  it('probes with If-None-Match, and a 304 means unchanged', async () => {
    const headers: (string | null)[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      headers.push(request.headers.get('if-none-match'));
      return headers.length === 1 ? json(200, [{ number: 1 }], { etag: 'W/"v1"' }) : new Response(null, { status: 304 });
    }));
    expect(await github.detectChanges('me', 'app', null)).toEqual({ changed: true, etag: 'W/"v1"' });
    expect(await github.detectChanges('me', 'app', 'W/"v1"')).toEqual({ changed: false, etag: 'W/"v1"' });
    expect(headers).toEqual([null, 'W/"v1"']);
  });

  it('sends the token only in the Authorization header, and never puts it in an error', async () => {
    let auth: string | null = null;
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      auth = request.headers.get('authorization');
      return json(502, { message: 'Bad Gateway' });
    }));
    const error = await github.getRepo('me', 'app').catch((e: unknown) => e);
    expect(auth).toBe('token t0ken');
    expect(String(error)).toContain('Bad Gateway');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('t0ken');
  });

  it('merges only at the expected head with the squash method', async () => {
    let sent: unknown;
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      sent = { method: request.method, path: new URL(request.url).pathname, body: JSON.parse(request.body!) };
      return json(200, { merged: true });
    }));
    await github.mergePullRequest('me', 'app', 12, 'squash', 'abc123');
    expect(sent).toEqual({ method: 'PUT', path: '/repos/me/app/pulls/12/merge', body: { merge_method: 'squash', sha: 'abc123' } });
  });

  it('edits an issue for a Plan amendment: only the given fields, one label at a time, a blocker by id', async () => {
    const sent: { method: string; path: string; body: unknown }[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = decodeURIComponent(new URL(request.url).pathname);
      sent.push({ method: request.method, path, body: request.body ? JSON.parse(request.body) : null });
      if (request.method === 'GET' && path === '/repos/me/app/issues/9') return json(200, { id: 9009, number: 9 });
      // Already gone: removing it again (a retry) is done, not an error.
      if (request.method === 'DELETE' && path.endsWith('/labels/model:claude-haiku')) return json(404, { message: 'Label does not exist' });
      // The repo has never had this label: it is created before it is attached.
      if (request.method === 'GET' && path === '/repos/me/app/labels/door:one-way') return json(404, { message: 'Not Found' });
      if (request.method === 'DELETE' && path.endsWith('/blocked_by/9009') && sent.filter((r) => r.path === path).length > 1) {
        return json(404, { message: 'Not Found' }); // the retry after a lost answer
      }
      return json(200, {});
    }));
    const issue = { owner: 'me', name: 'app', number: 7 };
    await github.updateIssue(issue, { title: 'New title' });
    await github.addLabels(issue, ['door:one-way']);
    await github.removeLabel(issue, 'door:two-way');
    await github.removeLabel(issue, 'model:claude-haiku');
    await github.removeBlocker(issue, { owner: 'me', name: 'app', number: 9 });
    await github.removeBlocker(issue, { owner: 'me', name: 'app', number: 9 });
    expect(sent).toEqual([
      { method: 'PATCH', path: '/repos/me/app/issues/7', body: { title: 'New title' } },
      { method: 'GET', path: '/repos/me/app/labels/door:one-way', body: null },
      { method: 'POST', path: '/repos/me/app/labels', body: { name: 'door:one-way', color: 'fbca04' } },
      { method: 'POST', path: '/repos/me/app/issues/7/labels', body: { labels: ['door:one-way'] } },
      { method: 'DELETE', path: '/repos/me/app/issues/7/labels/door:two-way', body: null },
      { method: 'DELETE', path: '/repos/me/app/issues/7/labels/model:claude-haiku', body: null },
      { method: 'GET', path: '/repos/me/app/issues/9', body: null },
      { method: 'DELETE', path: '/repos/me/app/issues/7/dependencies/blocked_by/9009', body: null },
      { method: 'GET', path: '/repos/me/app/issues/9', body: null },
      { method: 'DELETE', path: '/repos/me/app/issues/7/dependencies/blocked_by/9009', body: null },
    ]);
  });

  it("reads a PR's state, base, head, test merge commit, the repo's default branch and whether the head has the base tip", async () => {
    const answer = (compare: Response) => new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/repos/me/app') return json(200, { default_branch: 'main' });
      if (path === '/repos/me/app/compare/release...abc123') return compare;
      return json(200, { state: 'open', merged: false, base: { ref: 'release' }, head: { sha: 'abc123' }, merge_commit_sha: 'merge1', mergeable: null });
    }));
    expect(await answer(json(200, { status: 'ahead', behind_by: 0 })).getPullRequest('me', 'app', 12)).toEqual({
      state: 'open', base: 'release', head: 'abc123', mergeCommit: 'merge1', mergeable: null, defaultBranch: 'main', upToDate: true,
    });
    expect((await answer(json(200, { status: 'identical', behind_by: 0 })).getPullRequest('me', 'app', 12)).upToDate).toBe(true);
    expect((await answer(json(200, { status: 'diverged', behind_by: 2 })).getPullRequest('me', 'app', 12)).upToDate).toBe(false);
    expect((await answer(json(200, { status: 'behind', behind_by: 1 })).getPullRequest('me', 'app', 12)).upToDate).toBe(false);
    // Unknown is not up to date.
    expect((await answer(json(404, { message: 'Not Found' })).getPullRequest('me', 'app', 12)).upToDate).toBeNull();
  });

  it('posts an issue comment only when no comment on any page has that exact body, reading fresh each time', async () => {
    const seen: { method: string; page: string | null; ifNoneMatch: string | null; cacheControl: string | null; body?: string }[] = [];
    const answer = (existing: string) => new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const url = new URL(request.url);
      seen.push({
        method: request.method,
        page: url.searchParams.get('page'),
        ifNoneMatch: request.headers.get('if-none-match'),
        cacheControl: request.headers.get('cache-control'),
        ...(request.body ? { body: JSON.parse(request.body).body } : {}),
      });
      if (request.method === 'POST') return json(201, { id: 9 });
      return url.searchParams.get('page') === '1'
        ? json(200, Array.from({ length: 100 }, (_, i) => ({ id: i, body: `other ${i}` })))
        : json(200, [{ id: 100, body: existing }]);
    }));
    await answer('Spec: #5').ensureIssueComment({ owner: 'me', name: 'app', number: 3 }, 'Spec: #5');
    expect(seen.map((s) => `${s.method} ${s.page}`)).toEqual(['GET 1', 'GET 2']);
    seen.length = 0;
    await answer('something else').ensureIssueComment({ owner: 'me', name: 'app', number: 3 }, 'Spec: #5');
    expect(seen.map((s) => `${s.method} ${s.page}`)).toEqual(['GET 1', 'GET 2', 'POST null']);
    expect(seen.at(-1)?.body).toBe('Spec: #5');
    expect(seen.filter((s) => s.method === 'GET').every((s) => s.ifNoneMatch === null && s.cacheControl === 'no-cache')).toBe(true);
  });

  it('reads every page of ruleset rules on the base', async () => {
    const pages: Record<string, unknown[]> = {
      '1': Array.from({ length: 100 }, () => ({ type: 'required_status_checks' })),
      '2': [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }],
    };
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const url = new URL(request.url);
      if (url.pathname === '/repos/me/app') return json(200, { allow_squash_merge: true });
      if (url.pathname.endsWith('/protection')) return json(404, { message: 'Branch not protected' });
      return json(200, pages[url.searchParams.get('page')!]);
    }));
    expect((await github.getMergePolicy('me', 'app', 'main')).requiresApproval).toBe(true);
  });

  it("combines the PR's status-check rollup, its head's CI and its test merge commit's", async () => {
    const answer = (rollup: string | null, mergeCommitStatus: string) => new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/graphql') {
        return json(200, { data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: rollup === null ? null : { state: rollup } } }] } } } } });
      }
      if (path === '/repos/me/app/pulls/12') return json(200, { head: { sha: 'head1' }, base: { ref: 'main' }, merge_commit_sha: 'merge1' });
      if (path.endsWith('/protection')) return json(404, { message: 'Branch not protected' });
      if (path.includes('/rules/branches/')) return json(200, []);
      if (path.endsWith('/check-runs')) return json(200, { total_count: 0, check_runs: [] });
      if (path === '/repos/me/app/commits/head1/status') return json(200, { state: 'success', total_count: 1 });
      if (path === '/repos/me/app/commits/merge1/status') {
        return json(200, { state: mergeCommitStatus, total_count: mergeCommitStatus === 'none' ? 0 : 1 });
      }
      return json(200, { total_count: 0, workflows: [] });
    }));
    // The answer names what it was read for: the head and the test merge commit.
    expect(await answer('SUCCESS', 'none').getPullRequestChecks('me', 'app', 12, [])).toEqual({ state: 'success', head: 'head1', mergeCommit: 'merge1' });
    // Green head, failing test merge commit.
    expect((await answer('SUCCESS', 'failure').getPullRequestChecks('me', 'app', 12, [])).state).toBe('failure');
    expect((await answer('FAILURE', 'none').getPullRequestChecks('me', 'app', 12, [])).state).toBe('failure');
    expect((await answer('PENDING', 'none').getPullRequestChecks('me', 'app', 12, [])).state).toBe('pending');
  });

  // A token that can bypass protection could merge without it: a required check that
  // never reported is no evidence, so CI is pending, not green.
  it('is pending while a required check has not reported, though every reported check is green', async () => {
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/graphql') return json(200, { data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } } } } });
      if (path === '/repos/me/app/pulls/12') return json(200, { head: { sha: 'head1' }, base: { ref: 'main' }, merge_commit_sha: 'merge1' });
      if (path.endsWith('/protection') || path.includes('/rules/branches/')) throw new Error('CI must not read branch policy itself');
      if (path === '/repos/me/app/commits/head1/check-runs') {
        return json(200, { total_count: 1, check_runs: [{ id: 1, name: 'lint', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, output: { title: null, summary: null } }] });
      }
      if (path.endsWith('/check-runs')) return json(200, { total_count: 0, check_runs: [] });
      return json(200, { state: 'pending', total_count: 0, statuses: [] });
    }));
    // The required checks come from the merge policy the merge decision uses.
    expect((await github.getPullRequestChecks('me', 'app', 12, byName('security-scan'))).state).toBe('pending');
    expect((await github.getPullRequestChecks('me', 'app', 12, byName('lint'))).state).toBe('success');
  });

  it('returns the required checks with the merge policy', async () => {
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/repos/me/app') return json(200, { allow_squash_merge: true });
      if (path.endsWith('/protection')) return json(200, { required_status_checks: { contexts: ['scan'], checks: [{ context: 'scan', app_id: 42 }] } });
      return json(200, [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'lint' }] } }]);
    }));
    expect(await github.getMergePolicy('me', 'app', 'main')).toEqual({
      method: 'squash',
      requiresApproval: false,
      strict: false,
      requiredChecks: [{ context: 'scan', appId: 42 }, { context: 'lint', appId: null }],
    });
  });

  it('reports a head that moved before the merge as PullRequestHeadChanged', async () => {
    const github = new OctokitGitHub('t0ken', scriptedFetch(() => json(409, { message: 'Head branch was modified. Review and try the merge again.' })));
    await expect(github.mergePullRequest('me', 'app', 12, 'squash', 'abc123')).rejects.toBeInstanceOf(PullRequestHeadChanged);
  });

  it('reads CI for a commit SHA', async () => {
    const paths: string[] = [];
    const github = new OctokitGitHub('t0ken', scriptedFetch((request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return path.endsWith('/check-runs')
        ? json(200, { total_count: 1, check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, output: { title: null, summary: null } }] })
        : json(200, { state: 'pending', total_count: 0, statuses: [] });
    }));
    expect(await github.getChecks('me', 'app', '0123456789abcdef0123456789abcdef01234567')).toBe('success');
    expect(paths.sort()).toEqual([
      '/repos/me/app/commits/0123456789abcdef0123456789abcdef01234567/check-runs',
      '/repos/me/app/commits/0123456789abcdef0123456789abcdef01234567/status',
    ]);
  });
});

type SeenRequest = { url: string; method: string; headers: Headers; body: string | undefined };

function scriptedFetch(answer: (request: SeenRequest) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return answer({
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
  }) as typeof fetch;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
