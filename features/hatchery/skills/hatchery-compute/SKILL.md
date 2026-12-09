---
name: hatchery-compute
description: Use the drone's shared work machine (hatchery-compute MCP tools) for everything heavy instead of running it in this drone. Use before any dependency install (pnpm/npm install, cargo fetch), any build (cargo build, tsc of a big project, docker build), test suites, e2e tests, docker compose / Postgres stacks, Android/emulator or other CPU/RAM/disk-heavy jobs; when commands are slow or something got OOM-killed; or when several sub-agents need to test in parallel; and to check a page in real iOS Safari (`ssh ios-dev hatchery-sim`).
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

Tools: `list`, `create`, `exec`, `resize`, `forward`, `host_status`, `offers`, `destroy`. If they
say compute is not enabled for this drone, work locally (keep it light).

## One shared machine per drone

- **Call `list` first.** There is normally exactly one work machine per drone, shared by all its
  agents (`active: true`). `create` returns it if it exists (`reused: true`); only if there is none
  does it create one (default type, normally `cx53`: 16 vCPU / 32 GB — already large). Give a
  concrete `reason`. A machine with `state: "booting"` is coming: call `create` (it waits for it),
  never make a second one.
- **No capacity / project limit?** The host retries other locations (`fsn1`, `hel1`) by itself and,
  if you did not pass `type`, other types with the same 32 GB (`cpx51`, then `ccx33`), never a
  smaller one; `note`/`placementNote` say so ("asked cx53, got cpx51 because …"). If none fits you
  get a 403: stop and ask. `offers` marks types the Hetzner project cannot take right now
  (`overCoreLimit`) — don't pick those.
- **Work only in your own folder.** Every Claude session has its own agent name — `yourAgentName`
  / `yourFolder` in `list` and `create`, e.g. `s-1a2b3c` → `/work/s-1a2b3c` (or
  `HATCHERY_AGENT_NAME` if set). Omit `agent` and you get it. Sub-agents use
  `<your name>-<sub>` (e.g. `/work/s-1a2b3c-tester-1`). Others work next to you on the same
  machine; never touch their folders. Below, `<you>` means your folder name.
- **Don't `destroy` it** unless you are the lead, all work is done and fetched back. The host deletes
  it by itself when it has been idle (20 min) and its current paid hour is about to end — Hetzner
  bills every started hour, so deleting early saves nothing.
- **Expect it to vanish when idle.** Push results and commits back to the drone promptly; anything
  left only on the machine dies with it. (If it is deleted with unsaved work, a git bundle of what
  the drone did not have yet may appear in `/var/run/hatchery-sockets/rescue/` — a safety net,
  not a workflow.) It also has a hard lifetime (`expiresAt`, about 10 h).

## Getting code there and running it

```bash
git fetch origin && git rebase origin/main           # FIRST: your branch on the latest origin state
ssh hc-mydrone-ab12 hatchery-workdir <you>           # once: push-ready git repo + .hatchery-env
git push --no-verify hc-mydrone-ab12:/work/<you> HEAD:refs/heads/main       # updates the checkout in /work/<you>
ssh hc-mydrone-ab12 'cd /work/<you> && . ./.hatchery-env && eval "$(hatchery-node env)" && pnpm install && pnpm test'
```

`--no-verify`: the repo's pre-push hooks would otherwise run their checks **in the drone**,
which is exactly what the machine is for. `HEAD:refs/heads/main`: the full ref works even when
the folder has no `main` yet.

**The machine is yours:** install whatever you need (rustup, uv, apt …); it's gone with the
machine.

**Never push a stale branch.** A local `main` in a drone can be months old: always `git fetch
origin` and work on a branch based on `origin/<default branch>` (check `git log -1 origin/main`)
before pushing to the machine — and before any PR.

**Node:** the machine has no global node. `hatchery-node env` picks the version from the folder's
`.nvmrc` / `.node-version` / `package.json` `engines` (newest LTS if only a `package.json`),
installs it once and enables corepack, so `pnpm`/`yarn` follow `packageManager`. `exec` with
`workdir` does this for you.

**Git LFS:** the machine has git-lfs, but a push from the drone carries only pointer files. If
the build needs the real files, copy them after the push:
`git lfs ls-files -n | tar -cf - -T - | ssh hc-… 'cd /work/<you> && tar -xvf - | xargs -r -d "\n" git add --'`.
(In an environment, a clone on the machine fetches LFS files normally.)

The `sshAlias` (`hc-…`) comes from `list`/`create`; key and ssh config are set up for you. Push
again after new commits (`git push -f …` after a rebase); uncommitted changes are not pushed —
commit first (a WIP commit is fine). The `exec` tool with `workdir: "<you>"` runs a command in
`/work/<you>` (creates it if needed) with `.hatchery-env` already sourced; for long or streaming
output use `ssh` from Bash (then source it yourself, as above).

**Anything that keeps running** (dev server, watcher, `docker compose up` without `-d`, a build
you don't want to wait for): `exec` with `background: true` (and `workdir`, `log_name`). It
returns at once with `pid` and `log` (`/work/<you>/.hatchery-logs/<name>.log`); check with
`exec "tail -n 50 <log>"`, stop with `kill -- -<pid>`. Don't put `cmd &` in a normal exec.

## Ports, Docker names, previews: no collisions

`hatchery-workdir` gives every folder its own share of the machine in `/work/<you>/.hatchery-env`:

- `PORT_BASE`..`PORT_MAX` (100 ports, e.g. 20100..20199). **Use only these, never fixed ports**:
  `PORT=$PORT_BASE pnpm dev`, Postgres on `$((PORT_BASE+1))`, and so on. Another orchestrator's
  `pnpm dev` on 3000 would collide with yours.
- `COMPOSE_PROJECT_NAME=<you>` (lowercased, `.` → `-`): `docker compose` prefixes containers,
  networks and volumes with it. Name everything you create by hand with the same prefix
  (`docker run --name <you>-pg`, `docker network create <you>-net`); never `docker rm -f` or
  `docker system prune` what isn't yours. Publish compose ports from your range
  (`"${PORT_BASE}:5432"`).

**docker compose** with `DOCKER_HOST=ssh://hc-…` runs on the machine, so bind mounts resolve
**there** — run it from your folder: `ssh hc-… 'cd /work/<you> && . ./.hatchery-env && docker compose up -d'`.

**Seeing a service** (dev server, preview, DB UI): the machine is not in the tailnet, this drone is.
`forward {action: "start"}` opens a supervised `ssh -L` from the drone to your first port
(`$PORT_BASE`; or `port`, `remote_port`) and returns `url` (`http://<drone>:<port>`) for the user
and `urlIp` (the same with the drone's tailnet IP). It restarts if it drops and stops by itself
when the machine retires or is gone. `forward {action: "list"}` shows them, `{action: "stop",
port}` ends one. Ports below 1024 and ports already used in the drone are refused. `forward` is the
**only** way in: the machine's firewall lets nothing but ssh from the host through, so a port
on its public IP is never reachable, neither for you nor for the user.

## Getting results back

- Commits made on the machine: `git fetch hc-mydrone-ab12:/work/<you> my-branch`, then merge or
  cherry-pick.
- Files (reports, snapshots, logs): `scp hc-mydrone-ab12:/work/<you>/report.xml .`
- Build artifacts stay on the machine and die with it — only bring back what you need.

## When the machine is too small

`list` and `host_status` show per machine: `load1/5/15`, `loadAvg60m`, `atLimitMinutes`
(how long load5 has been ≥ cores), `memUsedPct`, `idleMinutes`, `agents` using it, `workDirUse`
(per `/work` folder: who used it last, and when), `minutesLeftInPaidHour` and `upgradeSuggested`
(+ `upgradeReason`, `suggestedType`). `sampleAgeSec` says how old these numbers are; `host_status`
measures afresh when they are older than 60 s.

- The default machine is already large. Only if `upgradeSuggested` is true **and** your work is
  CPU/RAM-bound, call `resize` with `suggestedType` (normally `ccx43`, then bigger) and a `reason`.
  Memory pressure counts at once (an OOM kill, or `memUsedPct` ≥ 90 for ~10 min); CPU at its limit
  only after 45 min. Without `upgradeSuggested` the host refuses (403); `override: true` exists for
  the case your lead or the user decided otherwise — it is logged with your reason (`createdBecause`).
- **Broken machine** (disk full, unreachable, Docker wedged): `resize` without `type` gives a fresh
  machine of the same type; say what is broken in `reason`. Not for anything else.
- After `resize` the new machine (new name and alias) is the drone's work machine. Nothing is
  copied: every agent pushes its branch to the new machine's folder and continues there; start
  your forwards again there **right away**: the old one is `retiring` and is deleted as soon as
  nobody has an SSH session on it, at the latest 15 minutes after the resize (unpushed work is
  rescued into a bundle on the drone, but don't rely on it). Any
  `exec`/`list` on it carries a `NOTICE:` naming the new machine — follow it.
- Briefly busy is fine; a machine at its limit for a few minutes is not a reason to resize.

## Mehrere Orchestratoren (several Claude sessions, one machine)

Several independent Claude sessions (orchestrators) can work in this drone at once. They share
**one** work machine — that is the rule, not a fallback:

- **Don't resize without need.** `create` hands you the shared machine; there is no second one.
  `resize` replaces it **for everybody** (all other sessions must move their work), so it needs a
  `reason`, and the host refuses a bigger type unless the machine shows `upgradeSuggested` or you
  pass `override` with a reason your lead or the user agreed to.
- **Coordinate through `list`**: `agents` shows who used the machine in the last 15 min, `workDirs`
  whose folders are on it, `load5`/`atLimitMinutes`/`memUsedPct` how busy it is, `createdBecause`
  why it exists. A loaded machine with several agents on it is normal; wait or run less in
  parallel before you resize.
- **Resize is a shared decision.** State the reason (it is logged and shown). If two sessions
  resize at the same time, only one new machine is created; the other gets it back with
  `reused: true` and a note — don't retry to get "your own".
- **Stay in your lane**: your folder, your port range, your compose project and container names.
  Never stop, prune or reconfigure what another session runs (Docker, processes, `/work/*`).

## macOS-/iOS-Maschine (ios-dev)

If the user enabled it for this drone, `ssh ios-dev` is a full shell on a macOS VM (user `sim`,
passwordless `sudo`, Xcode, iOS simulators); `scp`, `rsync` and `ssh -L` work the same way. It is
for work that **only** runs on macOS: Xcode builds, real iOS Safari, simulators, macOS binaries.

- **It is the user's Mac, not cheap compute:** 6 cores / 16 GB, shared by all drones. Builds,
  installs and tests that run on Linux go to the Hetzner work machine, never here.
- **Work only in `/Users/sim/work/<drone>`** (`mkdir -p` it; `<drone>` = this drone's name,
  `$HATCHERY_DRONE` on the VM). Don't touch other drones' folders or simulators.
- **Clean up after yourself:** delete build products and simulators you created when done; no
  background processes left running.
- `sudo` only for what the task needs; don't change system settings, users, ssh or launchd config.
- "not enabled for this drone" (exit 255 from ssh, the message comes from `hatchery-ios`) means
  this drone has no access: say so and ask the user (`hatchery devices enable <drone> ios` on the
  host). Don't look for another way; there is no VM key here — access is a short-lived certificate
  the host issues per use.

### iOS Safari checks with `hatchery-sim`

The VM has room for **3** running simulators for all drones together, so:

- **Routine checks** (layout, a quick look at mobile width): Playwright with WebKit and an iPhone
  profile (`devices['iPhone 15']`) on the work machine. No VM needed.
- **The VM** only when it must be real iOS Safari (iOS-only bugs, safe areas, input zoom,
  `position: fixed` with the keyboard, PWA behaviour) or the user asks for it.

```bash
# 1. make the dev server reachable from the tailnet (it runs on the work machine):
#    forward {action:"start", port:<your port>}  → urlIp http://100.64.x.y:<port>
# 2. open it in Safari on this drone's own simulator and take a screenshot in one go
#    (it waits until the page stops changing; --wait 5 = exactly 5 s instead):
ssh ios-dev hatchery-sim open http://100.64.x.y:<port>/ --shot - > shot.png
ssh ios-dev hatchery-sim shot - > again.png          # another screenshot of the current state
ssh ios-dev hatchery-sim record start                # ... interact ... then:
ssh ios-dev hatchery-sim record stop - > flow.mov
ssh ios-dev hatchery-sim status                      # your device(s), how many run on the VM
```

- Use `urlIp`, not `url` and not `localhost`: Safari runs on the VM, and iOS cannot resolve
  `*.local` names (`hatchery-sim open` rewrites such a URL to the IP itself if it can).
- `-` writes screenshots and videos to stdout, i.e. straight into a file in the drone.
- Every drone has its own device (named after the drone); `--model "iPhone 17 Pro"` gives another
  one. Parallel agents of this drone queue on it — use `open … --shot -` (atomic) rather than
  separate `open` and `shot` calls, or another agent's page may end up in your screenshot.
- A boot may wait (up to 15 min) when 3 simulators run; devices idle for 30 min shut down by
  themselves, so you don't need `shutdown`. Look at the PNG (Read tool) before you report.

## Limits

A refusal (`HTTP 403`) means a budget or size limit was hit — or the Hetzner project's own limit
("Hetzner project core limit reached": other servers in the project or a low limit; only Levin can
raise it in the Hetzner console). **Stop and ask your lead or the user.** A smaller type without
`overCoreLimit` may still fit. Never work around it: no other cloud accounts, no running it on the
host anyway without asking.

## Lead workflow with sub-agents

1. Sub-agents edit in their own worktrees/branches of this drone's repo and each pushes its branch
   to its own folder on the shared machine (`/work/<you>-<sub>`) for installs, builds and tests.
2. The lead merges the sub-agent branches locally (they are already in the shared repo), pushes
   the result to its own folder and runs the full suite there once.
3. **One** PR to GitHub, pushed from this drone with its normal credentials — rebased on a fresh
   `git fetch origin` first.

## In a hatchery environment (v2): clone and push on the machine

If `HATCHERY_KIND=env` (a project environment, `/workspaces/project/projekt.md` exists), there is
no repo checkout here to push from. Instead every `ssh hc-…` from the environment forwards its
credential socket, and git/gh **on the machine** get a short-lived token through it:

```bash
ssh hc-contro-ab12 hatchery-workdir <you>
ssh hc-contro-ab12 'cd /work/<you> && git clone https://github.com/org/repo && cd repo && eval "$(hatchery-node env)" && pnpm install && pnpm test'
ssh hc-contro-ab12 'cd /work/<you>/repo && git fetch origin && git rebase origin/main && git push origin my-branch'
```

- It works **only while that ssh connection is open**; the token is revoked when it ends. Without
  a session git on the machine says "no SSH session with credential forwarding" — by design.
- Only the project's repos are allowed (403 otherwise: ask the user for
  `hatchery repo connect <project> <org/repo>`).
- To show a dev server to the user use `forward` (above). Only if the host joined machines to the
  tailnet (optional, `list` then shows `tailnetHost`) is it also reachable at
  `http://<tailnetHost>:<port>` directly.

## Never

- Never copy GitHub tokens, Claude credentials, `~/.ssh` keys of this drone or other secrets onto
  the work machine. In a drone it gets code by your `git push` and needs no remote of its own.
- From a drone: never push to GitHub from the work machine, and never clone from GitHub on it
  (environments: see above, only through the forwarded session).
