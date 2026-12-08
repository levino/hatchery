# Worker image (Hetzner snapshot)

Packer template for the machines that hatchery-compute rents for agents
(see `docs/compute.mdx`, issue #10). The snapshot is Ubuntu 24.04 with:

- Docker CE from Docker's apt repo, incl. buildx and the compose plugin
- git, jq, curl, make, build-essential
- Node.js 22 LTS (official tarball, SHA-256 checked) and `@devcontainers/cli`
- pre-pulled base images (`prepull_images`: postgres 16/17, node 22/24,
  python 3.12-slim, redis 7, devcontainers base)
- unattended-upgrades for security updates only, no automatic reboot
- sshd: keys only; no host keys, machine-id or cloud-init state baked in, so
  every worker gets a fresh identity and runs the service's cloud-init

It only exists to make boot fast (~1 min). Per-machine setup (root SSH key,
`/work`, ready marker) always comes from the service's cloud-init user-data.
**Without a snapshot** (`"image": "docker-ce"`, the default) the service uses
Hetzner's `docker-ce` app image and cloud-init installs git; that works, it is
just slower and has no cached images.

## Build

Needs `packer` (>= 1.10) and `jq`, plus a read/write API token of the Hetzner
project the workers run in.

```bash
cd images/worker
HCLOUD_TOKEN=... ./build.sh
# options: -var server_type=cpx22 -var location=fsn1 -var 'prepull_images=["postgres:17"]'
```

The build creates a temporary `cx23` server (label `hatchery.image-build=worker`),
provisions it, snapshots it and deletes it; takes roughly 10 minutes. The
script prints the snapshot id and the line for `config.json`:

```json
"compute": { "image": "<snapshot id>" }
```

Snapshots are labelled `hatchery.image=worker` and `hatchery.built=<date>`.
A snapshot works in every location of the project and on any x86 server type
whose disk is at least as large as the build server's.

## Rotate

Rebuild roughly monthly (security updates, fresh base images):

1. `./build.sh` → new snapshot id
2. set it in `config.json`, `docker compose up -d --build creds`
3. once no live worker uses it, delete the old one:
   `hcloud image list -t snapshot -l hatchery.image=worker` →
   `hcloud image delete <old id>`

## Cost

Snapshot storage is billed per GB per month (Hetzner price list, a few cents
per GB). This image is around 5-8 GB compressed, mostly the pre-pulled images;
trim `prepull_images` to shrink it. Keep only the current snapshot (and maybe
one previous) around.
