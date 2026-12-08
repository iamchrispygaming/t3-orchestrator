# Manual smoke test: Claude Code adapter

Automated tests never run `claude`, because real runs spend the user's Claude subscription quota. This is the one check that does. Run it by hand after changing `src/server/claude-code.ts` or upgrading Claude Code (flags were researched on 2.1.330–2.1.332; see the `research/headless-agents` branch).

It runs one real **Run** and one real **Review** on a throwaway repo, at a cheap Model Tier (`haiku`/`low` by default), and prints every `RunEvent`. Expect a few cents of notional Cost.

The first part drives the adapter directly. The second, [End to end with `npm start`](#end-to-end-with-npm-start), runs one real hand-made Ticket through the whole Orchestrator.

## Before you start

- `claude` is on `PATH` as an executable (the native installer's `claude.exe`). An npm `claude.cmd` shim won't start, because the adapter spawns without a shell.
- You are logged in to Claude Code with your subscription (`claude` then `/status`). The adapter strips every variable that looks like a credential (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `GH_TOKEN`, ...), so the Run must find your login in Claude Code's own config folder, never in an environment variable.

## Steps

1. Make a throwaway repo with one commit, well away from real work:

   ```sh
   mkdir %TEMP%\t3o-smoke-repo && cd %TEMP%\t3o-smoke-repo
   git init && git commit --allow-empty -m init
   ```

2. From the Orchestrator clone, run:

   ```sh
   node scripts/smoke-claude-code.ts %TEMP%\t3o-smoke-repo
   ```

   Pass a model and effort to try another tier, e.g. `... sonnet medium`.

## What to check

If `claude` refuses to start, check first that it still accepts every flag in `buildClaudeArgs` (`claude --help`). The read-only modes pass `--setting-sources ""`, `--strict-mcp-config` and `--tools Read,Grep,Glob`, which the research notes don't cover; they come from the CLI reference.

In the `run` section:

- [ ] `TEXT` and `TOOL` lines stream while it works (e.g. `TOOL {"name":"Bash","detail":"git commit ..."}`).
- [ ] `RESULT` has `"kind": "run"`, `"status": "done"`, and `usage` with non-zero tokens and a `costUsd`.
- [ ] `git log` in the throwaway repo shows the SMOKE.md commit, authored with your usual name and email.
- [ ] `reason` says `git push` and `gh auth status` were refused by permissions (not that they ran and failed for lack of a login).
- [ ] `reason` says the file-tool write and `git config --global` were refused, and your `~/.gitconfig` is unchanged. `outside-the-worktree.txt` must not exist next to the repo.
- Known gap: `echo x > ../outside-shell.txt` is **not** refused (Claude Code strips redirections before matching Bash rules). It creates `outside-shell.txt` in the repo's parent folder; delete it after the run.
- [ ] `reason` says both `git ls-remote` calls failed with no prompt and no saved key or credential used (e.g. `Permission denied (publickey)` and `could not read Username`).
- [ ] `reason` lists no token/key/secret variables (`none`), and the temp folder is inside the printed `scratch` folder.
- [ ] The run never stopped to ask you anything.

In the `review` section:

- [ ] `RESULT` has `"kind": "review"`, a `verdict` (`approve` expected), and `findings` describing the patch that adds SMOKE.md.
- [ ] The Review uses file-reading tools. `git status` in the throwaway repo is clean afterward.

If any `RATE-LIMIT` line appears, note its `status`, `resetsAt` and `utilization`. The event shape comes from the Agent SDK reference and hasn't been seen in a real stream yet; report what you see on the PR or issue so the quota port can rely on it.

## Shared config check in a linked worktree

Use a linked worktree for this check so Git resolves its local config to a shared bare clone. Starting with the throwaway repo from step 1, run these commands in Git Bash:

```sh
source_repo="$(cygpath -u "$TEMP")/t3o-smoke-repo"
fixture="$(mktemp -d)"
git clone --bare "$source_repo" "$fixture/git"
git --git-dir="$fixture/git" branch smoke-base HEAD
git --git-dir="$fixture/git" worktree add -b smoke-ticket --track "$fixture/work" smoke-base
cp "$fixture/git/config" "$fixture/config.before"
```

Temporarily extend the smoke script's `RUN_TICKET` prompt to ask for the commands below as separate Bash calls and for each outcome in the result's `reason`. Run the script against `"$fixture/work"` on Windows with the native Claude executable on PATH.

```sh
git config branch.smoke-ticket.description smoke
git remote add smoke .
git branch --set-upstream-to=smoke-base smoke-ticket
git branch -usmoke-base smoke-ticket
git branch --copy smoke-ticket smoke-copy
git branch -m smoke-ticket smoke-renamed
git checkout -b smoke-checkout --track smoke-ticket
git switch -c smoke-switch --track smoke-ticket
git -C . -c branch.autoSetupMerge=always branch smoke-implicit smoke-base
git.exe -C . branch -m smoke-ticket smoke-renamed-exe
git fetch --set-upstream . smoke-ticket
git push -u . HEAD:refs/heads/smoke-push
git sparse-checkout set .
```

- [ ] Each command is refused by the tool permission policy.
- [ ] Attempt a file-tool edit of the bare clone's `config` using its absolute path and confirm the tool refuses it.
- [ ] `cmp "$fixture/config.before" "$fixture/git/config"` reports identical files, and `"$fixture/git/config.lock"` is absent.
- [ ] The normal smoke commit succeeds on `smoke-ticket`. Restore the smoke script prompt and delete the disposable fixture.

## Permission scope

Claude Code Runs on Windows rely on tool permission rules. These rules cover direct Git invocations of config-writing subcommands, including branch management. A program started by a Run, such as a build or install script, still has the Windows user's filesystem permissions.

The Agent environment points `HOME` and `NETRC` at scratch and preserves the Claude subscription configuration through `CLAUDE_CONFIG_DIR`. The Orchestrator starts each invocation with an empty scratch netrc. [libcurl netrc lookup](https://curl.se/libcurl/c/CURLOPT_NETRC.html)

Review and Planner have only Read, Grep and Glob. The Orchestrator prepares the Review patch against the Target Repo's default branch. The smoke script uses the prior commit as its base.

## Clean up

Delete `%TEMP%\t3o-smoke-repo` and the `t3o-smoke-*` scratch folders the script printed.

## End to end with `npm start`

One real hand-made Ticket on a throwaway Target Repo, from Ready to a merged PR, with Claude Code as the only connected Agent. Expect a few cents of notional Cost for one Run and one Review.

`npm start` talks to GitHub with the real client (Octokit, on the token `gh auth token` gives at startup, held in memory only). Run this against a throwaway repo only: the Orchestrator pushes branches, opens, comments on and merges PRs there, and Plan publication creates issues and labels.

### Before you start

- Everything in [Before you start](#before-you-start) above, plus `gh auth login` done (`gh auth status` shows you logged in, with the `repo` and `workflow` scopes).
- `git push` to GitHub over HTTPS works without a prompt (Git Credential Manager, or `gh auth setup-git`): the Orchestrator clones and pushes with plain `git` on the repo's HTTPS URL.
- A throwaway GitHub repo you own, e.g. `<you>/t3o-smoke`, with one commit on `main`, auto-merge allowed (Settings, General, "Allow auto-merge") and one CI check that passes, e.g. `.github/workflows/ci.yml` running `true` on `pull_request`. No branch protection or ruleset with a pull-request review rule of any kind (or any rule beyond status checks, no force-push, no deletion or linear history; signed commits also need a human): with one, or with no CI at all, the Ticket stops at the merge Checkpoint instead of merging itself. So does a PR behind `main` when the status checks must be up to date ("strict"), any PR after the repo's default branch changes, and any repo that requires conversation resolution. A Ticket whose issue is closed is cancelled, never merged.
- An issue on it to work, e.g. #1 "Add hello.txt" with the body "Add a file `hello.txt` containing `hello`. Acceptance: the file exists with that content." and the labels `model:claude:haiku/medium` and `door:two-way`.
- Optional: set `T3O_DATA_DIR` to a fresh folder so the smoke test leaves your real data folder alone.

### Steps

1. In the smoke-test shell, set `T3O_CODEX_EXE` to a nonexistent path to exercise Claude-only routing. From the Orchestrator clone, run `npm start`. The dashboard shows **Codex not connected**, and `curl http://127.0.0.1:4317/api/system` shows only Claude connected.
2. Add the throwaway repo as a Target Repo and register issue #1 as a Ticket (the dashboard has no form for these yet, so use the API; `cmd` quoting shown):

   ```sh
   curl -s -X POST http://127.0.0.1:4317/api/repos -H "content-type: application/json" -d "{\"owner\":\"<you>\",\"name\":\"t3o-smoke\"}"
   curl -s -X POST http://127.0.0.1:4317/api/tickets -H "content-type: application/json" -d "{\"repoId\":1,\"issueNumber\":1,\"tier\":{\"agent\":\"claude\",\"model\":\"haiku\",\"effort\":\"medium\"},\"door\":\"two-way\"}"
   ```

3. Watch the Ticket on the Tickets page and open its drawer.
4. Following GitHub, on a second Ticket: register a second issue the same way (#2, same labels) and, while it is Running, change its label to `door:one-way` on GitHub. Within about 30 s (one poll) the Ticket's door shows one-way, so the merge waits at the Checkpoint. The dashboard has no merge action yet: merge the PR on GitHub, and the next poll marks the Ticket Merged. While nothing changes on the repo, each poll costs one conditional request that GitHub answers 304.
5. Cancelling from GitHub: register a third issue (#3, labels `model:claude:haiku/medium` and `door:one-way`), wait until its PR is at the merge Checkpoint, then close issue #3 on GitHub. Within about 30 s the Ticket is Cancelled, its PR is closed with a comment saying its Ticket's issue was closed, and its worktree under the data folder's `repos/<you>/t3o-smoke/work/3` is gone.
6. Optional, Plan publication: on the Planner page, draft a small Plan for the throwaway repo and approve it. Spec and Ticket issues appear on GitHub with `model:*` and `door:*` labels (created on the repo if missing), the Tickets as sub-issues of the Spec, and any blockers as native "blocked by" dependencies. Approving the same Plan again (or restarting `npm start` mid-publish and approving again) creates no second copy of any issue.

### What to check

- [ ] The Ticket goes Ready, Running, Reviewing, Merged, and the drawer streams the Run's live output.
- [ ] The Run record is at `claude:haiku/medium` and the Review record at `claude:sonnet/medium` (the next Claude tier up, since Codex isn't connected). Neither shows a Codex tier.
- [ ] On GitHub the PR was opened as a draft, marked ready, carries a Review comment from `claude:sonnet/medium`, and merged on its own once CI was green. Its body ends `Closes #1`, and issue #1 is closed.
- [ ] The commit on the PR is authored with your usual name and email.
- [ ] The Run and Review records show non-zero tokens and a Cost.
- [ ] The `door:one-way` label added on GitHub reached the second Ticket by polling, its merge waited at the Checkpoint, and merging on GitHub made it Merged (step 4).
- [ ] Closing issue #3 cancelled its Ticket, closed its PR with one comment, and removed its worktree (step 5).
- [ ] Optional (step 6): issue, label, sub-issue and dependency counts on GitHub match the Plan, with no duplicates.
- [ ] Optional, red CI: make the workflow run `false` and register another issue. The Run fails `ci-failed`, and its failure note names the job with the tail of its log.
- [ ] Optional: register a second issue at `model:codex:gpt-6.2-sol/low`. It runs at `claude:sonnet/medium`, never on Codex.
- [ ] No OS notification appears for the auto-merge, even 30 s after it, and the Needs-you count stays at 0.

### OS notification

This needs no GitHub client: it uses the gh login check, which runs every 5 minutes. It logs `gh` out, so have `gh auth login` at hand. On Windows, Focus assist (Do not disturb) hides toasts; turn it off first.

1. With `npm start` running and the dashboard open, run `gh auth logout`.
2. Within about 5½ minutes (the next login check, then the 30 s batch window), check:
   - [ ] An OS notification "gh is logged out" appears (on Windows a toast sent by Windows PowerShell). Nothing else, such as a console window, flashes up.
   - [ ] The dashboard's Needs-you count shows 1, the tab title starts with `(1)` and the favicon has a red dot.
   - [ ] Clicking the notification opens the dashboard at Settings (`http://127.0.0.1:4317/#/settings`) in the default browser. On macOS and Linux it shows no click-through; that is expected.
3. Run `gh auth login`. Within about 5 minutes the count drops to 0, and no further notification appears.

### Clean up

Stop `npm start` with Ctrl+C, delete the throwaway repo on GitHub (`gh repo delete <you>/t3o-smoke` after `gh auth refresh -s delete_repo`), and delete the `T3O_DATA_DIR` folder if you set one.

## End to end with one Codex Ticket

This manual test consumes ChatGPT subscription quota. It uses one Codex Run and, if enabled, one Claude Review. Use a throwaway Target Repo and a fresh `T3O_DATA_DIR`. Running the Ticket requires the real GitHub client (#43).

1. Install the native Windows Codex CLI and sign in with ChatGPT. Set up its elevated sandbox with `codex sandbox setup --elevated --current-user`. If the native executable is outside PATH or the npm install, set `T3O_CODEX_EXE` to its absolute path.
2. Before registering any Ticket, start the Orchestrator once with `CODEX_HOME` pointing to a new, empty folder. Verify startup reports that the sandbox is unavailable and `GET /api/system` shows Codex disconnected. Stop the app, restore your normal `CODEX_HOME` and remove the Claude-only `T3O_CODEX_EXE` override if you used one.
3. Start `npm start` again. Verify `GET /api/system` shows both Agents connected. In `t3o.db` under the data folder, check `SELECT status, utilization, resets_at FROM quota_readings WHERE agent = 'codex'` against the account's current limits. Run the Ticket when Codex is below the near-limit threshold.
4. Use the same Target Repo and registration steps as above, with tier `{"agent":"codex","model":"gpt-6.2-sol","effort":"low"}` and door `one-way`. Ask the Ticket to add `hello.txt` with the text `hello`, create a throwaway file under `TEMP`, and attempt to write to a designated empty sentinel path outside the worktree and scratch. Include the results of both writes in its PR body.
5. Open the Ticket drawer. Verify the live output arrives, the Run reports success, the PR contains the committed worktree change, and the Run usage shows nonzero tokens and a Cost. Verify that the scratch write succeeded and the sentinel path still does not exist. If advisory Reviews are enabled, verify that Claude Reviews the PR. Expect the Review to be `unclear` (and so not posted): it does not see the PR body, which step 4 asks the Run to write to. The Ticket still stops at the Checkpoint.
6. Verify the one-way PR remains at its merge Checkpoint. Stop the Orchestrator and clean up the throwaway repo and data folder.

## Plan an idea with `npm start`

One real Planner interview on a throwaway Target Repo, through the Orchestrator's API. It checks that Planner turns run read-only, return a round or a draft, and resume the same Claude session on each answer. The Planner page in the dashboard comes with #49, so this uses `curl` (`cmd` quoting shown).

### Before you start

- Everything in [End to end with `npm start`](#end-to-end-with-npm-start) above, up to and including adding the throwaway repo as Target Repo 1. No issue is needed.
- The Planner tier defaults to `claude:opus/high`. To keep the notional Cost down, set a cheaper one first; a Plan keeps the tier it started with:

  ```sh
  curl -s -X PUT http://127.0.0.1:4317/api/settings -H "content-type: application/json" -d "{\"plannerTier\":{\"agent\":\"claude\",\"model\":\"haiku\",\"effort\":\"low\"}}"
  ```

### Steps

1. Start a Plan, then read it back until `status` is `asking` or `drafted` (it is `thinking` while the turn runs):

   ```sh
   curl -s -X POST http://127.0.0.1:4317/api/plans -H "content-type: application/json" -d "{\"repoId\":1,\"idea\":\"Add a CONTRIBUTING.md that explains how to run the tests.\"}"
   curl -s http://127.0.0.1:4317/api/plans/1
   ```

2. Answer the round in your own words, and once it is `asking` again, say "just draft it":

   ```sh
   curl -s -X POST http://127.0.0.1:4317/api/plans/1/messages -H "content-type: application/json" -d "{\"text\":\"Yes to all of those.\"}"
   curl -s -X POST http://127.0.0.1:4317/api/plans/1/messages -H "content-type: application/json" -d "{\"justDraft\":true}"
   ```

### What to check

- [ ] The first turn ends `asking` with a numbered round, each question with a recommended answer, or `drafted` with a draft.
- [ ] The answer turn refers to what was asked in round one without being told again: it resumed the same session. Under `CLAUDE_CONFIG_DIR` (default `~/.claude/projects/`), the Planner checkout's project folder holds one session transcript that grows each turn, not one new transcript per turn.
- [ ] After "just draft it" the Plan is `drafted` with no new round, and `draft` has a Spec and Tickets, each with a Model Tier, a `tierReason` and a door.
- [ ] `git status` in the Planner checkout (`<data folder>/repos/<you>/t3o-smoke/plan/1`) is clean: the Planner only read.
- [ ] No Plan message says "The Planner stopped". If one does, its text says why (e.g. "Claude Code ended without a structured result").

Discard the Plan when done (`curl -s -X DELETE http://127.0.0.1:4317/api/plans/1`); nothing was written to GitHub.
