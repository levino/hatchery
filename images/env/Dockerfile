# hatchery v2 environment: one uniform image for every project (docs/hatchery-v2.mdx).
# Claude Code + git/gh/ssh, sshd and Tailscale; no per-repo devcontainer build.
# Nothing heavy is built in here: that happens on the project's work machine.
#
# Build from the repo root (needs features/hatchery): images/env/build.sh
FROM node:24-bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      ca-certificates curl gnupg git openssh-client openssh-server socat jq \
      iproute2 iptables procps less nano locales tini bash-completion \
 && sed -i 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen && locale-gen >/dev/null \
 # GitHub CLI and Tailscale from their apt repos (both multi-arch: amd64 + arm64)
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://pkgs.tailscale.com/stable/debian/bookworm.noarmor.gpg -o /etc/apt/keyrings/tailscale.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/tailscale.gpg] https://pkgs.tailscale.com/stable/debian bookworm main" > /etc/apt/sources.list.d/tailscale.list \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends gh tailscale \
 && rm -rf /var/lib/apt/lists/*

ENV LANG=en_US.UTF-8 \
    CLAUDE_CONFIG_DIR=/workspaces/worktrees/.claude \
    HATCHERY_KIND=env \
    HATCHERY_SSH_SESSION=shared

# Claude Code, globally, linked where every shell finds it (like the feature does).
RUN npm install -g @anthropic-ai/claude-code \
 && B="$(npm prefix -g)/bin/claude" && { [ "$B" = /usr/local/bin/claude ] || ln -sf "$B" /usr/local/bin/claude; } \
 && claude --version \
 && npm cache clean --force

# zellij for Levin's SSH sessions (non-fatal, like the feature).
RUN case "$(uname -m)" in x86_64) A=x86_64 ;; aarch64|arm64) A=aarch64 ;; *) A="" ;; esac; \
    [ -z "$A" ] || { curl -fsSL -o /tmp/zj.tgz "https://github.com/zellij-org/zellij/releases/latest/download/zellij-$A-unknown-linux-musl.tar.gz" \
      && tar -xzf /tmp/zj.tgz -C /usr/local/bin zellij && rm -f /tmp/zj.tgz; } || echo "WARNING: zellij install failed"

# Shared with the devcontainer feature: hatchery-token, git credential helper,
# gh wrapper, Claude auth (connect-claude), hatchery-compute MCP + skill.
COPY features/hatchery/ /tmp/hatchery-feature/
RUN sh /tmp/hatchery-feature/install-common.sh && rm -rf /tmp/hatchery-feature

# Environment-specific: entrypoint, post-start, ssh wrapper + config (credential
# forwarding to work machines), sshd on 2222.
COPY images/env/rootfs/ /
RUN chmod 755 /usr/local/bin/hatchery-env-init /usr/local/bin/hatchery-env-post-start /usr/local/bin/ssh \
 && chmod 644 /etc/ssh/ssh_config.d/hatchery.conf /etc/ssh/sshd_config.d/hatchery.conf \
 && echo 'export CLAUDE_CONFIG_DIR=/workspaces/worktrees/.claude' > /etc/profile.d/claude-config.sh \
 && printf 'CLAUDE_CONFIG_DIR=/workspaces/worktrees/.claude\nHATCHERY_KIND=env\nHATCHERY_SSH_SESSION=shared\nLANG=en_US.UTF-8\n' >> /etc/environment \
 && mkdir -p /workspaces/worktrees /workspaces/project /var/run/hatchery-sockets /run/sshd \
 && chown node:node /workspaces/worktrees \
 && rm -f /etc/ssh/ssh_host_*

# The agent user is node (uid 1000, like in drones). No sudo: nothing gets installed here.
WORKDIR /workspaces/worktrees
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/hatchery-env-init"]
