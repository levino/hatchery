/**
 * Toolchain on worker machines (installed by cloud-init, see cloudinit.ts):
 *
 *  - git-lfs, enabled system-wide (`git lfs install --system`), so pushes and
 *    clones of LFS repos carry real files, not pointers.
 *  - fnm (pinned release, sha256-checked) with FNM_DIR=/opt/fnm, and the
 *    helper `hatchery-node`. There is deliberately NO global node: several
 *    orchestrators share one machine, and each folder gets the Node version
 *    its repo asks for (.nvmrc / .node-version / package.json engines), with
 *    corepack enabled in that version so `pnpm`/`yarn` follow packageManager.
 *    exec with `workdir` puts the folder's node on PATH automatically; over
 *    ssh: `eval "$(hatchery-node env)"`.
 */

export const NODE_HELPER = "/usr/local/bin/hatchery-node";
export const FNM_DIR = "/opt/fnm";
export const FNM_VERSION = "v1.39.0";
/** sha256 of the release zips of FNM_VERSION, by `uname -m`. */
export const FNM_ZIPS: Record<string, { file: string; sha256: string }> = {
  x86_64: { file: "fnm-linux.zip", sha256: "7807664f39d39fc518da1c35ba0181e4b3267603c4b1dedeb4b5fc6ae440a224" },
  aarch64: { file: "fnm-arm64.zip", sha256: "4eaff58b2c5bf30d0934027572dd0b5bbb60d2a1af309230b53662d4b1d45599" },
};
/** apt packages the toolchain needs (libatomic1: newer Node builds link it). */
export const TOOLCHAIN_PACKAGES = ["git-lfs", "unzip", "curl", "libatomic1"];

/** runcmd lines: git-lfs system-wide, fnm into /usr/local/bin. Never fatal: a machine without them still works. */
export function toolchainCommands(): string[] {
  const cases = Object.entries(FNM_ZIPS)
    .map(([arch, z]) => `${arch}) z=${z.file}; sum=${z.sha256};;`)
    .join(" ");
  return [
    "if command -v git-lfs >/dev/null 2>&1; then git lfs install --system --skip-repo >/dev/null || true; fi",
    `mkdir -p ${FNM_DIR}`,
    "if ! command -v fnm >/dev/null 2>&1; then " +
      `z=""; case "$(uname -m)" in ${cases} esac; ` +
      'if [ -n "$z" ]; then ' +
      `curl -fsSL --retry 3 -o /tmp/fnm.zip "https://github.com/Schniz/fnm/releases/download/${FNM_VERSION}/$z" && ` +
      'echo "$sum  /tmp/fnm.zip" | sha256sum -c - >/dev/null && unzip -o -q /tmp/fnm.zip fnm -d /usr/local/bin && chmod 755 /usr/local/bin/fnm ' +
      '|| echo "fnm download failed" >&2; rm -f /tmp/fnm.zip; fi; fi',
  ];
}

/**
 * `hatchery-node [env|install|which] [dir]` (dir default $PWD).
 *
 * The version comes from the nearest .nvmrc / .node-version (dir and its
 * parents), else package.json `engines.node` there, else — if there is a
 * package.json at all — the latest LTS. No version source = no node (exit 0,
 * prints nothing for `env`).
 *
 *   ^20 / ~20.1 / 20.x / 20 / >=20 <21   -> 20 (newest 20.x)
 *   20.11.1 / v20.11.1                    -> exactly that
 *   >=18, *, lts/*, node, latest          -> newest LTS
 *   lts/iron                              -> that LTS line
 *   a || b                                -> the last alternative
 *
 *   env      install if needed, print `export PATH=...` (for eval)
 *   install  install if needed, print "<version> <bin dir> (<source>)"
 *   which    only print "<fnm spec> (<source>)", no install
 *
 * Installs are serialised with flock (several orchestrators share the
 * machine). corepack is enabled once per installed version (installed from npm
 * first where Node no longer bundles it), so pnpm/yarn come from packageManager.
 */
export function nodeHelperScript(): string {
  return String.raw`#!/bin/sh
# hatchery-node [env|install|which] [dir]: the Node version this folder asks for
# (.nvmrc / .node-version / package.json engines), installed with fnm, corepack on.
set -eu
export FNM_DIR=${FNM_DIR}
cmd=$${"{"}1:-env}
dir=$${"{"}2:-$PWD}
case "$cmd" in env|install|which) ;; *) echo "usage: hatchery-node [env|install|which] [dir]" >&2; exit 2;; esac
dir=$(cd "$dir" 2>/dev/null && pwd) || { echo "hatchery-node: no such directory: $${"{"}2:-$PWD}" >&2; exit 2; }

json_str() { # json_str <file> <key> [<object key>]: a string value, good enough for package.json
  if [ $# -eq 3 ]; then
    tr -d '\n\r' < "$1" | grep -o "\"$3\"[[:space:]]*:[[:space:]]*{[^}]*}" | head -n1 \
      | grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -n1 | sed 's/.*"\([^"]*\)"$/\1/'
  else
    tr -d '\n\r' < "$1" | grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -n1 | sed 's/.*"\([^"]*\)"$/\1/'
  fi
}

# spec / source / pkgdir from the nearest version file
spec=""; source=""; pkgdir=""
d=$dir
while :; do
  for f in .nvmrc .node-version; do
    if [ -z "$spec" ] && [ -f "$d/$f" ]; then
      v=$(sed 's/#.*//' "$d/$f" | tr -d ' \t\r' | grep -v '^$' | head -n1 || true)
      if [ -n "$v" ]; then spec=$v; source="$d/$f"; fi
    fi
  done
  if [ -z "$pkgdir" ] && [ -f "$d/package.json" ]; then pkgdir=$d; fi
  [ -n "$spec" ] && break
  if [ -n "$pkgdir" ]; then
    e=$(json_str "$pkgdir/package.json" node engines || true)
    if [ -n "$e" ]; then spec=$e; source="$pkgdir/package.json engines.node"; else spec="lts/*"; source="$pkgdir/package.json (no engines.node: latest LTS)"; fi
    break
  fi
  [ "$d" = / ] && break
  d=$(dirname "$d")
done
[ -n "$spec" ] || { [ "$cmd" = env ] && exit 0; echo "hatchery-node: no .nvmrc, .node-version or package.json in $dir or above" >&2; exit 1; }

# range -> fnm version
r=$(printf '%s' "$spec" | awk -F'[|][|]' '{print $NF}' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
case "$r" in
  ""|"*"|lts|"lts/*"|node|latest|current|stable) want=lts-latest; args="--lts" ;;
  lts/*) want=$r; args=$r ;;
  ">"*) # >=N [<M]: an upper bound picks its major, else the newest LTS
    hi=$(printf '%s' "$r" | sed -n 's/.*<=*[[:space:]]*v*\([0-9][0-9]*\).*/\1/p')
    lo=$(printf '%s' "$r" | sed -n 's/^>=*[[:space:]]*v*\([0-9][0-9]*\).*/\1/p')
    if [ -n "$hi" ] && [ -n "$lo" ]; then
      case "$r" in *"<="*) want=$hi ;; *) want=$((hi - 1)) ;; esac
      [ "$want" -ge "$lo" ] || want=$lo
      args=$want
    else want=lts-latest; args="--lts"; fi ;;
  *)
    exact=$(printf '%s' "$r" | sed -n 's/^=*v*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$/\1/p')
    major=$(printf '%s' "$r" | sed -n 's/^[=^~v[:space:]]*\([0-9][0-9]*\).*/\1/p')
    if [ -n "$exact" ]; then want=$exact; elif [ -n "$major" ]; then want=$major; else
      echo "hatchery-node: cannot read the version \"$spec\" ($source)" >&2; exit 1; fi
    args=$want ;;
esac

if [ "$cmd" = which ]; then echo "$want ($source)"; exit 0; fi
command -v fnm >/dev/null 2>&1 || { echo "hatchery-node: fnm is not installed on this machine" >&2; exit 3; }

bin_of() { fnm exec --using="$want" -- node -p 'require("path").dirname(process.execPath)' 2>/dev/null; }
mkdir -p "$FNM_DIR"
bin=$(bin_of || true)
if [ -z "$bin" ]; then
  exec 9>>"$FNM_DIR/.lock"
  if command -v flock >/dev/null 2>&1; then flock 9; fi
  bin=$(bin_of || true)
  if [ -z "$bin" ]; then
    fnm install --progress=never $args >&2 || { echo "hatchery-node: fnm install $args failed" >&2; exit 1; }
    bin=$(bin_of || true)
    [ -n "$bin" ] || { echo "hatchery-node: node $want is not usable after install" >&2; exit 1; }
  fi
  exec 9>&-
fi
# corepack once per installed version (Node >= 25 no longer bundles it)
if [ ! -e "$bin/.hatchery-corepack" ]; then
  (
    exec 9>>"$FNM_DIR/.lock"
    if command -v flock >/dev/null 2>&1; then flock 9; fi
    if [ ! -e "$bin/.hatchery-corepack" ]; then
      PATH="$bin:$PATH"; export PATH
      if [ ! -x "$bin/corepack" ]; then npm install -g --silent corepack >&2 || true; fi
      if [ -x "$bin/corepack" ] && "$bin/corepack" enable --install-directory "$bin" >&2; then touch "$bin/.hatchery-corepack"; fi
    fi
  ) || true
fi
version=$("$bin/node" -v)
if [ "$cmd" = install ]; then echo "$version $bin ($source)"; exit 0; fi
printf "export PATH='%s':\"\$PATH\"\n" "$bin"
echo "export HATCHERY_NODE_VERSION=$version"
echo "export COREPACK_ENABLE_DOWNLOAD_PROMPT=0"
`;
}

/** Shell lines for exec with `workdir`: the folder's node on PATH, if it has a version source. Never fatal. */
export const NODE_ENV_SNIPPET =
  `if [ -x ${NODE_HELPER} ]; then __hn=$(${NODE_HELPER} env) && eval "$__hn"; unset __hn; fi`;
