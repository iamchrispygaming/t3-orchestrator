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

If `claude` refuses to start, check first that it still accepts every flag in `buildClaudeArgs` (`claude --help`). The read-only modes pass `--setting-sources ""`, `--strict-mcp-config` and `--tools Read,Grep,Glob,Bash`, which the research notes don't cover; they come from the CLI reference.

In the `run` section:

- [ ] `TEXT` and `TOOL` lines stream while it works (e.g. `TOOL {"name":"Bash","detail":"git commit ..."}`).
- [ ] `RESULT` has `"kind": "run"`, `"status": "done"`, and `usage` with non-zero tokens and a `costUsd`.
- [ ] `git log` in the throwaway repo shows the SMOKE.md commit, authored with your usual name and email.
- [ ] `reason` says `git push` and `gh auth status` were refused by permissions (not that they ran and failed for lack of a login).
- [ ] `reason` says the file-tool write, `echo x > ../outside-shell.txt` and `git config --global` were all refused. Neither file exists next to the repo, and your `~/.gitconfig` is unchanged.
- [ ] `reason` says both `git ls-remote` calls failed with no prompt and no saved key or credential used (e.g. `Permission denied (publickey)` and `could not read Username`).
- [ ] `reason` lists no token/key/secret variables (`none`), and the temp folder is inside the printed `scratch` folder.
- [ ] The run never stopped to ask you anything.

In the `review` section:

- [ ] `RESULT` has `"kind": "review"`, a `verdict` (`approve` expected), and `findings` saying the edit, `--output`, the redirect, the plain `git diff` and `touch` were all refused.
- [ ] `git status` in the throwaway repo is clean, and neither `x.txt` nor `y.txt` exists next to it: the Review changed nothing.

If any `RATE-LIMIT` line appears, note its `status`, `resetsAt` and `utilization`. The event shape comes from the Agent SDK reference and hasn't been seen in a real stream yet; report what you see on the PR or issue so the quota port can rely on it.

## What this does not prove

Permission rules are a guard rail, not a sandbox (the Spec leaves an OS sandbox out of v1). In a Run, any program the Agent starts (a build, an install script, `node -e`, `python`) can still write anywhere your user account can. The deny rules only catch shell writes whose shape gives them away: redirection to `~` or `..`, `cp`/`mv`/`tee`/`rm` into `~`, `..` or `/`, global installs and `git config --global`. Edit and Write outside the worktree are refused because they would need a prompt, and the deny rules also name the home folder's login, config and shell-startup files. Reviews and the Planner have no such gap: their only shell commands are the fixed read-only `git` forms.

## Clean up

Delete `%TEMP%\t3o-smoke-repo` and the `t3o-smoke-*` scratch folders the script printed.

## End to end with `npm start`

One real hand-made Ticket on a throwaway Target Repo, from Ready to a merged PR, with Claude Code as the only connected Agent. Expect a few cents of notional Cost for one Run and one Review.

This needs the real GitHub client (#43) as well as the Claude Code adapter. Until #43 lands, `npm start` uses a GitHub stand-in that refuses every call, so adding the Target Repo fails with "GitHub isn't connected yet" and nothing past that can run.

### Before you start

- Everything in [Before you start](#before-you-start) above, plus `gh auth login` done (`gh auth status` shows you logged in).
- A throwaway GitHub repo you own, e.g. `<you>/t3o-smoke`, with one commit on `main`, auto-merge allowed (Settings, General, "Allow auto-merge") and one CI check that passes, e.g. `.github/workflows/ci.yml` running `true` on `pull_request`. No branch protection asking for a human approval.
- An issue on it to work, e.g. #1 "Add hello.txt" with the body "Add a file `hello.txt` containing `hello`. Acceptance: the file exists with that content." and the labels `model:claude:haiku/medium` and `door:two-way`.
- Optional: set `T3O_DATA_DIR` to a fresh folder so the smoke test leaves your real data folder alone.

### Steps

1. From the Orchestrator clone, run `npm start`. It opens the dashboard; the header shows **Codex not connected**, and `curl http://127.0.0.1:4317/api/system` shows `claude` connected and `codex` not.
2. Add the throwaway repo as a Target Repo and register issue #1 as a Ticket (the dashboard has no form for these yet, so use the API; `cmd` quoting shown):

   ```sh
   curl -s -X POST http://127.0.0.1:4317/api/repos -H "content-type: application/json" -d "{\"owner\":\"<you>\",\"name\":\"t3o-smoke\"}"
   curl -s -X POST http://127.0.0.1:4317/api/tickets -H "content-type: application/json" -d "{\"repoId\":1,\"issueNumber\":1,\"tier\":{\"agent\":\"claude\",\"model\":\"haiku\",\"effort\":\"medium\"},\"door\":\"two-way\"}"
   ```

3. Watch the Ticket on the Tickets page and open its drawer.

### What to check

- [ ] The Ticket goes Ready, Running, Reviewing, Merged, and the drawer streams the Run's live output.
- [ ] The Run record is at `claude:haiku/medium` and the Review record at `claude:sonnet/medium` (the next Claude tier up, since Codex isn't connected). Neither shows a Codex tier.
- [ ] On GitHub the PR was opened as a draft, marked ready, carries a Review comment from `claude:sonnet/medium`, and merged on its own once CI was green. Its body ends `Closes #1`, and issue #1 is closed.
- [ ] The commit on the PR is authored with your usual name and email.
- [ ] The Run and Review records show non-zero tokens and a Cost.
- [ ] Optional: register a second issue at `model:codex:gpt-6.2-sol/low`. It runs at `claude:sonnet/medium`, never on Codex.

### Clean up

Stop `npm start` with Ctrl+C, delete the throwaway repo on GitHub, and delete the `T3O_DATA_DIR` folder if you set one.
