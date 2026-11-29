# GitHub conventions

How the Orchestrator marks work on a Target Repo, and what it reads back. The Spec is the parent issue and its Tickets are sub-issues with native dependencies. Each Ticket works on branch `t3o/<issue#>-<slug>` and has one PR.

## Labels on a Ticket's issue

| Label | Meaning |
|---|---|
| `model:<agent>:<model>/<effort>` | The Model Tier that should work the Ticket. Examples: `model:claude:haiku/medium`, `model:codex:gpt-6.2-sol/low`. `<agent>` is `claude` or `codex`. `<effort>` is everything after the last `/`. |
| `door:one-way` / `door:two-way` | The planned door. |

The Orchestrator writes these labels only when it publishes a Plan. It never writes status labels: a Ticket's state lives in the Orchestrator, not on GitHub.

The user can edit either label on GitHub. The next poll picks the edit up. The Orchestrator also reads the issue's labels fresh at the two moments they decide something: just before the first Run starts (its tier) and just before an auto-merge (the door). An edit made after the last poll still counts. Label reads are ordered by when they start, so an older snapshot cannot overwrite a newer observation. A Ticket auto-merges when both the stored door and a fresh issue read allow Two-way and both Agents agree. A confirmed One-way door sends the Ticket to the merge Checkpoint. Conflicting observations defer the decision until a newer changed snapshot can be checked against a fresh issue read.

- **`model:*`**: if the Ticket's first Run has not started, the Ticket is re-routed to the named Model Tier. Once the first Run has started, the edit is ignored, because Escalation owns the tier from then on. An issue with no `model:*` label, an unreadable one, or two naming different tiers keeps its current tier.
- **`door:*`**: before merge, the label replaces the planned door, so it can tighten or loosen it. Door resolution still takes the most cautious of the planned door, the Agent's call and the reviewer's call. That means an Agent or reviewer can still bump a loosened Ticket back to one-way. An issue with both door labels reads as one-way. An issue with neither keeps its current door.

## Polling

Every 30 seconds the Orchestrator sends each Target Repo one change probe: a REST conditional request carrying the last ETag. An unchanged repo answers `304` and costs nothing more. Only a repo that changed gets the one structured read (GraphQL). That read returns each issue's state, labels, parent, sub-issues and blocked-by issues, and each PR's state and the issues it closes. Every issue is named by repository plus number, since Target Repos share issue numbers and these links can cross repositories. A PR merged on GitHub marks its Ticket Merged within one poll. The Orchestrator records the PR number returned when it opens the Ticket's draft PR. It then reads that exact PR once to catch a merge made while the draft was opening. Polling uses the recorded PR number. The first poll after a start reads every repo.
