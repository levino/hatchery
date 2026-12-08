# hatchery environment image

One image for every project's environment (hatchery v2, see
[docs/hatchery-v2.mdx](../../docs/hatchery-v2.mdx)). No per-repo devcontainer
build on the host: `hatchery env create` starts a container from this image in
seconds.

```sh
images/env/build.sh                 # -> hatchery-env:latest (native arch)
images/env/build.sh hatchery-env:dev --platform linux/amd64   # other arch (buildx/qemu)
```

Builds on amd64 (the server) and arm64. Rebuild after changing
`features/hatchery/` or `images/env/rootfs/`; running environments pick up a
new image only when recreated (`hatchery env rm <p> && hatchery env create <p>`;
`~/.claude`, the project description and the repo list survive that).

## What is inside

- Debian bookworm + Node 24, git, gh, openssh client/server, socat, curl, jq,
  Tailscale, Claude Code (`/usr/local/bin/claude`), zellij.
- From `features/hatchery/install-common.sh` (shared with the devcontainer
  feature): `hatchery-token`, the git credential helper for
  `https://github.com`, the `gh` wrapper, `connect-claude` + the
  inference-only token setup, the `hatchery-compute` MCP server and skill.
- `rootfs/`:
  - `hatchery-env-init` (entrypoint under tini): host key, `tailscaled` with
    state in the socket dir, `sshd -D` on port 2222.
  - `hatchery-env-post-start`: run by the CLI as root with the secrets it
    needs (GitHub user for `authorized_keys`, pre-auth key); joins the tailnet
    if not yet joined, registers the MCP server, installs the skill.
  - `/usr/local/bin/ssh` wrapper + `/etc/ssh/ssh_config.d/hatchery.conf`:
    credential forwarding to work machines, one forwarded socket per SSH
    connection, tokens revoked when the connection ends.
- User `node` (uid 1000), no sudo. Nothing is supposed to be installed or
  built here; that happens on the work machine.

## Mounts (set by `hatchery env create`)

| Host | Container | |
|---|---|---|
| `~/.hatchery/sockets/hatchery-env-<p>/` | `/var/run/hatchery-sockets` | `creds.sock`, `creds-forward.sock`, `compute.sock`, Tailscale state |
| `~/.hatchery/repos/hatchery-env-<p>/worktrees/` | `/workspaces/worktrees` | `~/.claude` (`CLAUDE_CONFIG_DIR`), optional source checkout |
| `~/.hatchery/projects/<p>/` | `/workspaces/project` (read-only) | `projekt.md` |
| `~/.hatchery/drone_ssh_host_key` | `/var/run/hatchery-host-key` (ro) | shared SSH host key |
