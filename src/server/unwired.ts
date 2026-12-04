// The stand-in for the real GitHub client (#43) until it lands. `npm start` serves
// the dashboard with it: every call fails with a clear message, so no real `gh`
// ever runs from here.
import type { GitHub } from './github.ts';

class NotWiredYet extends Error {}

const refuse = (what: string) => async (): Promise<never> => {
  throw new NotWiredYet(`${what} isn't connected yet`);
};

export const unwiredGitHub: GitHub = {
  getRepo: refuse('GitHub'),
  getIssue: refuse('GitHub'),
  closeIssue: refuse('GitHub'),
  updateIssue: refuse('GitHub'),
  addLabels: refuse('GitHub'),
  removeLabel: refuse('GitHub'),
  createIssue: refuse('GitHub'),
  findIssueByMarker: refuse('GitHub'),
  ensureIssueComment: refuse('GitHub'),
  addSubIssue: refuse('GitHub'),
  addBlocker: refuse('GitHub'),
  removeBlocker: refuse('GitHub'),
  getPullRequestTitle: refuse('GitHub'),
  reopenPullRequest: refuse('GitHub'),
  closePullRequest: refuse('GitHub'),
  createPullRequest: refuse('GitHub'),
  updatePullRequest: refuse('GitHub'),
  commentOnPullRequest: refuse('GitHub'),
  markPullRequestReady: refuse('GitHub'),
  getFailedJobs: refuse('GitHub'),
  getChecks: refuse('GitHub'),
  mergePullRequest: refuse('GitHub'),
  getBlockers: refuse('GitHub'),
  detectChanges: refuse('GitHub'),
  readRepo: refuse('GitHub'),
  getPullRequest: refuse('GitHub'),
};
