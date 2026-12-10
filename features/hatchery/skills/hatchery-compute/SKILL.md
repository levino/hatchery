---
name: hatchery-compute
description: Rent your own servers (hatchery-compute MCP tools: create, list, destroy, root over ssh) for everything heavy instead of running it in this drone. Use before any dependency install (pnpm/npm install, cargo fetch), any build (cargo build, tsc of a big project, docker build), test suites, e2e tests, docker compose / Postgres stacks, Android/emulator or other CPU/RAM/disk-heavy jobs; when commands are slow or something got OOM-killed; when work should run in parallel; and to check a page in real iOS Safari (`ssh ios-dev hatchery-sim`).
---

# hatchery-compute: your own servers

This drone is small and shared with other drones on the same host. **Heavy work belongs on servers
you rent:** installs, builds, test suites, docker compose stacks, emulators. Edit code here, run the
heavy part there. How many machines, which size, what runs where: your call.

## The tools

- `create` {type?, name?, purpose?, max_hours?}: a new Hetzner Cloud server, ready in 1-3 min. You
  get `sshAlias` (`ssh <alias>` just works, as **root**), ip, type, cores/RAM and `eurPerHour`.
  Default type cx53 (16 vCPU / 32 GB); `offers` lists the others with prices. Every call is a new
  machine.
- `list`: your machines with cost so far, load, memory, ssh sessions, idle minutes and the paid hour.
  Other sessions of this drone may own some of them; ask before you touch a machine you didn't make.
- `destroy` {machine}: gone at once, with everything on it.
- `forward` {action: start|list|stop, port, machine?}: makes a port on a machine reachable at
  `http://<drone>:<port>` (see Firewall).
- `exec`: convenience for one command (optionally `workdir`, `background`); plain `ssh <alias> '…'`
  from Bash is just as good and streams.
- `host_status`, `offers`: information on load, spend and prices.

Docker on a machine from here: `DOCKER_HOST=ssh://<alias>` (bind mounts resolve on the machine).

## Money

- Hetzner bills **every started hour**. Reuse a machine that's already running rather than
  destroying and creating again; destroying ten minutes into an hour saves nothing.
- But a machine you no longer need should not run on for hours, and never leave machines idle
  overnight. Destroy when you are done with the work for the day.
- Forgotten machines are cleaned up anyway: no ssh session and low load for 20 min → deleted near
  the end of its paid hour; every machine is deleted at `max_hours` (default 10); a machine
  whose drone is gone is deleted.
- Limits: **8 machines** per drone, **50 € per day** for all drones together, 48 cores per machine.
  A `403` names the limit hit. Don't work around it (no other cloud accounts, no heavy work in the
  drone instead); ask the user if you really need more.

## Getting code there

From a drone, push your branch to the machine:

```bash
git fetch origin && git rebase origin/main           # your branch on the latest origin state
ssh <alias> hatchery-workdir <you>                   # once: push-ready git repo in /work/<you>
git push --no-verify <alias>:/work/<you> HEAD:refs/heads/main
ssh <alias> 'cd /work/<you> && eval "$(hatchery-node env)" && pnpm install && pnpm test'
```

- `/work/<you>` and `hatchery-workdir` are a convention, not a rule; useful when several agents
  share a machine (each folder gets its own `PORT_BASE..PORT_MAX` and `COMPOSE_PROJECT_NAME` in
  `.hatchery-env`). `exec` with `workdir` creates and uses such a folder.
- `--no-verify`: pre-push hooks would otherwise run their checks in the drone.
- Commit first; uncommitted changes aren't pushed (a WIP commit is fine).
- Node: the machine has no global node; `hatchery-node env` installs the version the repo asks for
  and enables corepack.
- Git LFS: a push carries only pointers; copy the real files over if the build needs them.
- Results back: `git fetch <alias>:/work/<you> <branch>`, `scp <alias>:/path .`. Everything else
  dies with the machine.
- Long-running things (dev servers, watchers): `exec` with `background: true`, or `nohup`/`tmux`
  over ssh yourself.

## Firewall: only ssh from the host

The machines accept nothing but ssh from the hatchery host; a port on their public IP is never
reachable. To show a dev server to the user (or open it in the iOS simulator), use `forward`: it
gives `url` (`http://<drone>:<port>`) and `urlIp` (the drone's tailnet IP). It restarts if it drops
and ends when the machine is gone.

## macOS-/iOS-Maschine (ios-dev)

If the user enabled it for this drone, `ssh ios-dev` is a full shell on a macOS VM (user `sim`,
passwordless `sudo`, Xcode, iOS simulators); `scp`, `rsync` and `ssh -L` work the same way. It is
for work that **only** runs on macOS: Xcode builds, real iOS Safari, simulators, macOS binaries.

- **It is the user's Mac, not cheap compute:** 6 cores / 16 GB, shared by all drones. Builds,
  installs and tests that run on Linux go to a Hetzner machine, never here.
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
  profile (`devices['iPhone 15']`) on a Hetzner machine. No VM needed.
- **The VM** only when it must be real iOS Safari (iOS-only bugs, safe areas, input zoom,
  `position: fixed` with the keyboard, PWA behaviour) or the user asks for it.

```bash
# 1. make the dev server reachable from the tailnet (it runs on your machine):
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

- Never copy GitHub tokens, Claude credentials, this drone's `~/.ssh` keys or other secrets onto a
  machine. From a drone, code gets there by your `git push`; don't push to GitHub or clone from
  GitHub on the machine (environments: only through the forwarded session, above).
