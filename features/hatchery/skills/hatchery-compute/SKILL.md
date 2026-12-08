---
name: hatchery-compute
description: Use the drone's shared work machine (hatchery-compute MCP tools) for everything heavy instead of running it in this drone. Use before any dependency install (pnpm/npm install, cargo fetch), any build (cargo build, tsc of a big project, docker build), test suites, e2e tests, docker compose / Postgres stacks, Android/emulator or other CPU/RAM/disk-heavy jobs; when commands are slow or something got OOM-killed; or when several sub-agents need to test in parallel.
---

# hatchery-compute: the drone's shared work machine

**Main rule: edit code in your worktree here; install dependencies, build and test on the work
machine.** Push your branch to `/work/<your-agent-name>` on it and run `pnpm install`,
`cargo build`, the test suite there. Don't run `pnpm install`, `cargo build` or heavy test suites in
this drone when a work machine is available, and don't create `target/` or `node_modules` in new
worktrees here unless editor tooling really needs them.

**Why:** this drone runs on a small orchestration host shared with other drones. Its disk filled up
with worktrees full of `target/`, `node_modules` and test-runner temp (one drone: 170 GB), and its
CPU is for thinking, not compiling. The work machine is a cloud server rented per hour; it has the
disk and the cores.

Tools: `list`, `create`, `exec`, `resize`, `host_status`, `offers`, `destroy`. If they say compute
is not enabled for this drone, work locally (keep it light).

## One shared machine per drone

- **Call `list` first.** There is normally exactly one work machine per drone, shared by all its
  agents. `create` returns it if it exists (`reused: true`); only if there is none does it create
  one (default type, normally `cx43`: 8 vCPU / 16 GB, about €0.03/h). Give a concrete `reason`
  and your `agent` name.
- **Work only in your own folder `/work/<agent>`** (e.g. `/work/lead`, `/work/tester-1`). Other
  agents work next to you on the same machine; never touch their folders.
- **Don't `destroy` it** unless you are the lead, all work is done and fetched back. The host deletes
  it by itself when it has been idle (20 min) and its current paid hour is about to end — Hetzner
  bills every started hour, so deleting early saves nothing.
- **Expect it to vanish when idle.** Push results and commits back to the drone promptly; anything
  left only on the machine dies with it. (If it is deleted with unsaved work, a git bundle of what
  the drone did not have yet may appear in `/var/run/hatchery-sockets/rescue/` — a safety net,
  not a workflow.) It also has a hard lifetime (`expiresAt`, about 10 h).

## Getting code there and running it

```bash
ssh hc-mydrone-ab12 hatchery-workdir lead          # once: /work/lead as a push-ready git repo
git push hc-mydrone-ab12:/work/lead HEAD:main      # updates the checkout in /work/lead
ssh hc-mydrone-ab12 'cd /work/lead && pnpm install && pnpm test'
```

The `sshAlias` (`hc-…`) comes from `list`/`create`; key and ssh config are set up for you. Push
again after new commits (`git push -f …` after a rebase); uncommitted changes are not pushed —
commit first (a WIP commit is fine). The `exec` tool with `workdir: "lead"` runs a command in
`/work/lead` (and creates it if needed); for long or streaming output use `ssh` from Bash.

**docker compose** with `DOCKER_HOST=ssh://hc-…` runs on the machine, so bind mounts resolve
**there** — run it from your folder: `ssh hc-… 'cd /work/lead && docker compose up -d'`.

## Getting results back

- Commits made on the machine: `git fetch hc-mydrone-ab12:/work/lead my-branch`, then merge or
  cherry-pick.
- Files (reports, snapshots, logs): `scp hc-mydrone-ab12:/work/lead/report.xml .`
- Build artifacts stay on the machine and die with it — only bring back what you need.

## When the machine is too small

`list` and `host_status` show per machine: `load1/5/15`, `loadAvg60m`, `atLimitMinutes`
(how long load5 has been ≥ cores), `memUsedPct`, `idleMinutes`, `agents` using it,
`minutesLeftInPaidHour` and `upgradeSuggested` (+ `upgradeReason`, `suggestedType`).

- Start small. Only if `upgradeSuggested` is true **and** your work is CPU/RAM-bound, call
  `resize` with the next bigger type: `cx53` (16 shared vCPU / 32 GB, about €0.056/h), then
  `ccx33`/`ccx43` (dedicated vCPU) only if shared CPU is too slow.
- After `resize` the new machine (new name and alias) is the drone's work machine. Nothing is
  copied: every agent pushes its branch to the new machine's `/work/<agent>` and continues there.
  The old one is `retiring` and goes away by itself once idle.
- Briefly busy is fine; a machine at its limit for a few minutes is not a reason to resize.

## Limits

A refusal (`HTTP 403`) means a budget or size limit was hit. **Stop and ask your lead or the
user.** Never work around it: no other cloud accounts, no running it on the host anyway without
asking.

## Lead workflow with sub-agents

1. Sub-agents edit in their own worktrees/branches of this drone's repo and each pushes its branch
   to the shared machine's `/work/<agent>` for installs, builds and tests.
2. The lead merges the sub-agent branches locally (they are already in the shared repo), pushes
   the result to `/work/lead` and runs the full suite there once.
3. **One** PR to GitHub, pushed from this drone with its normal credentials.

## In a hatchery environment (v2): clone and push on the machine

If `HATCHERY_KIND=env` (a project environment, `/workspaces/project/projekt.md` exists), there is
no repo checkout here to push from. Instead every `ssh hc-…` from the environment forwards its
credential socket, and git/gh **on the machine** get a short-lived token through it:

```bash
ssh hc-contro-ab12 hatchery-workdir lead
ssh hc-contro-ab12 'cd /work/lead && git clone https://github.com/org/repo && cd repo && pnpm install && pnpm test'
ssh hc-contro-ab12 'cd /work/lead/repo && git push origin my-branch'
```

- It works **only while that ssh connection is open**; the token is revoked when it ends. Without
  a session git on the machine says "no SSH session with credential forwarding" — by design.
- Only the project's repos are allowed (403 otherwise: ask the user for
  `hatchery repo connect <project> <org/repo>`).
- If `list` shows a `tailnetHost`, a dev server on the machine is reachable for the user at
  `http://<tailnetHost>:<port>`.

## Never

- Never copy GitHub tokens, Claude credentials, `~/.ssh` keys of this drone or other secrets onto
  the work machine. In a drone it gets code by your `git push` and needs no remote of its own.
- From a drone: never push to GitHub from the work machine, and never clone from GitHub on it
  (environments: see above, only through the forwarded session).
