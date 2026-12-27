# AI Agent Rules

This file is read by AI agents working in this repository. It defines how plans and work must be structured so that any agent can execute them without asking for clarification.

## Plans in `_*.md` must be AI Executable

Any plan document whose filename matches `_*.md` (for example `_ARCH_PLAN.md`) is an AI-executable plan, not a prose note. It must contain everything needed to execute the work end-to-end.

Every `_*.md` plan must define:

1. **Branch** — the git branch to create and do the work on.
2. **Checkpoint commits** — where commits are made (at minimum one per work packet, and whenever a packet's success criteria pass). Commits are never squashed; history is kept as a logical chain of small commits.
3. **Work packets** — the plan is split into self-contained packets. Each packet must:
   - be startable, completable and verifiable independently of other packets;
   - include **machine-verifiable success criteria** (commands that pass or fail, tests that must pass, files that must exist or not exist, build/lint checks);
   - list its individual tasks as a checklist.

## Checklist format

Individual tasks use a checklist with the mark on the **left** of the textual description:

```
[_] task not started      (todo)
[~] task in progress      (in progress)
[x] task done             (done)
```

- `[_]` = todo / not started
- `[~]` = in progress
- `[x]` = done

The mark must be the leftmost token on the line, directly before the description. Do not reorder or nest the mark to the right of the text.

## Machine-verifiable success criteria

Every work packet must end with success criteria that can be verified by running commands, for example:

```
Success criteria (machine-verifiable):
- `go test ./...` passes
- `npm run test` passes in frontend/
- `./run.sh check:generated` reports no diff
- `mailer/cmd/frontend/foo.go` exists and compiles
- `git diff --stat` shows only the intended files
```

A packet is not done until every criterion passes and every task is marked `[x]`.

## How to execute a `_*.md` plan

1. Create the branch named in the plan from `main`.
2. Work through the packets in order.
3. Mark each task `[~]` while in progress, `[x]` when done.
4. Commit at each checkpoint named in the plan; do not squash or amend earlier commits.
5. The plan is complete when every packet's success criteria pass and every task is `[x]`.
