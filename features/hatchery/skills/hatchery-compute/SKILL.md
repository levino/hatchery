---
name: hatchery-compute
description: Rent disposable worker machines (hatchery-compute MCP tools) for heavy work instead of running it in this drone. Use when about to run a build, a test suite, e2e tests, docker compose / docker build, a Postgres or other service stack, Android/emulator or other CPU/RAM-heavy jobs; when the host is overloaded, commands are very slow, or something got OOM-killed; or when several sub-agents need to test in parallel.
---

# hatchery-compute: disposable worker machines

This drone shares one host with other drones. The `hatchery-compute` MCP tools let you rent a
throwaway cloud machine (root SSH, Docker, git) for the heavy part of a task and delete it
afterwards. Your thinking stays here; only the heavy lifting moves, over SSH.

Tools: `host_status`, `offers`, `create`, `list`, `exec`, `destroy`, `resize`. If they say
compute is not enabled for this drone, work locally.

## When to rent a machine (rules of thumb, not mandates)

- Check `host_status` before heavy work. High load (load1 near or above `cores`), little free
  RAM, or many running drones: rent a machine.
- A build or test suite that takes more than a few minutes, `docker compose` stacks, databases,
  anything that needs lots of RAM: rent a machine. Quick unit tests and linters: run locally.
- Pick the **smallest** offer from `offers` that fits. Use `resize` if the job gets OOM-killed or
  is far too slow — don't start big "just in case".
- `reason` must be concrete ("run e2e suite of branch feat/login with postgres"), not "testing".
  It is logged and shown to the user.
- Set a short `max_hours`.

## Always clean up

- `destroy` the machine **as soon as you are done** — right after you have fetched results.
  Don't rely on the automatic expiry (the reaper): you pay every started hour until then.
- Check `list` now and then; it shows each machine's cost so far. Destroy anything forgotten.

## Limits

A refusal (`HTTP 403`) means a budget or size limit was hit. **Stop and ask your lead or the
user.** Never work around it: no smaller-machine loops to dodge the budget, no other cloud
accounts, no running it on the host anyway without asking.

## Connecting

After `create`, the tool result gives an `sshAlias` (e.g. `hc-mydrone-ab12`):

```bash
ssh hc-mydrone-ab12 'nproc && free -g'
DOCKER_HOST=ssh://hc-mydrone-ab12 docker ps
```

The key and ssh config live in `~/.ssh/hatchery-compute/`; you don't need to touch them.
`exec` runs short commands through the host; for long output or streaming use `ssh` from Bash.

## Getting code onto the machine

Code moves **only over SSH**, straight from this drone. `/work` on the machine is a git repo
whose checked-out branch is `main` and which accepts pushes into it
(`receive.denyCurrentBranch=updateInstead`), so a push updates the files in `/work` directly:

```bash
git push hc-mydrone-ab12:/work HEAD:main
ssh hc-mydrone-ab12 'cd /work && npm ci && npm test'
```

Pushing again later (`git push -f hc-mydrone-ab12:/work HEAD:main` after a rebase) updates
`/work` the same way. Uncommitted changes are not pushed — commit first (a WIP commit is fine).
There is no intermediate repo: sub-agents' worktrees already share this drone's repo, so every
branch is available here to push.

**docker compose** with `DOCKER_HOST=ssh://hc-…` runs on the machine, so bind mounts
(`./src:/app/src`) resolve **on the machine**. The code must be in `/work` there and you run
compose from there:

```bash
ssh hc-mydrone-ab12 'cd /work && docker compose up -d && docker compose run --rm test'
```

## Getting results back

- Commits made on the machine: `git fetch hc-mydrone-ab12:/work my-branch` then merge or
  cherry-pick.
- Files (reports, snapshots, logs): `scp hc-mydrone-ab12:/work/report.xml .`
- Do this **before** `destroy`. (If a machine is reaped with unsaved work, a git bundle may
  appear in `/var/run/hatchery-sockets/rescue/` — a safety net, not a workflow.)

## Lead workflow with sub-agents

1. Sub-agents work in their own worktrees/branches of this drone's repo; each may push its
   branch to a small machine of its own for its tests and destroys it afterwards.
2. The lead merges the sub-agent branches locally (they are already in the shared repo).
3. Then **one** full test run on one bigger machine (`git push <alias>:/work HEAD:main`).
4. Then **one** PR to GitHub, pushed from this drone with its normal credentials.
5. `destroy` the machine.

## Never

- Never copy GitHub tokens, Claude credentials, `~/.ssh` keys of this drone or other secrets onto
  a worker machine. It gets code by your `git push` and needs no remote of its own.
- Never push to GitHub from a worker machine, and never clone from GitHub on it.
