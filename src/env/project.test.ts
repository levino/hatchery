import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureProject, envClaudeMd, envName, listProjects, parseRepoList, projectOfEnv, projektMdPath, validateProject } from "./project.ts";
import { envContainerSpec, shellCommand } from "./env.ts";
import { claudeAuthSection } from "../claude-auth.ts";
import { droneSlug } from "../compute/service.ts";
import { projectOf } from "../compute/tailnet.ts";
import { tailscaleHostname } from "../spawn.ts";

test("names: project ↔ env name, same project for compute tags, readable machine slug", () => {
  assert.equal(envName("contro"), "hatchery-env-contro");
  assert.equal(projectOfEnv("hatchery-env-contro"), "contro");
  assert.equal(projectOfEnv("hatchery-org-repo"), null);
  assert.equal(projectOf(envName("contro")), "contro");
  assert.equal(droneSlug(envName("contro")), "contro");
  for (const bad of ["", "Contro", "-x", "a/b", "a_b", "x".repeat(41)]) assert.throws(() => validateProject(bad), /Invalid project/);
  // fits the tailnet's 63-byte hostname limit unchanged
  const longest = envName("x".repeat(40));
  assert.equal(tailscaleHostname(longest), longest);
});

test("repo list parsing", () => {
  assert.deepEqual(parseRepoList(" a/b, c/d.e ,a/b"), ["a/b", "c/d.e"]);
  assert.deepEqual(parseRepoList(undefined), []);
  assert.throws(() => parseRepoList("host/org/repo"), /not a GitHub repo/);
  assert.throws(() => parseRepoList("justname"), /not a GitHub repo/);
});

test("projekt.md: template once, kept afterwards, replaced by --description", () => {
  const home = mkdtempSync(join(tmpdir(), "proj-"));
  try {
    assert.equal(ensureProject("demo", ["o/a", "o/b"], { home }), true);
    const p = projektMdPath("demo", home);
    const md = readFileSync(p, "utf8");
    assert.match(md, /^---\nprojekt: demo\nrepos:/);
    assert.match(md, /  - o\/a\n  - o\/b/);
    assert.match(md, /typ: cx53/);
    writeFileSync(p, "mine\n");
    assert.equal(ensureProject("demo", ["o/a"], { home }), false);
    assert.equal(readFileSync(p, "utf8"), "mine\n");
    assert.equal(ensureProject("demo", ["o/a"], { home, description: "# from file" }), true);
    assert.equal(readFileSync(p, "utf8"), "# from file\n");
    assert.deepEqual(listProjects(home), ["demo"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("container spec: labels like a drone + kind=env, mounts, no secrets in the config", () => {
  const spec = envContainerSpec({
    project: "demo",
    repos: ["o/a", "o/b"],
    image: "hatchery-env:latest",
    paths: { socketDir: "/h/.hatchery/sockets", reposDir: "/h/.hatchery/repos", home: "/h", hostKey: "/h/.hatchery/drone_ssh_host_key" },
    tun: true,
  });
  assert.equal(spec.name, "hatchery-env-demo");
  assert.deepEqual(spec.Labels, {
    "hatchery.managed": "true",
    "hatchery.drone": "hatchery-env-demo",
    "hatchery.repo": "o/a,o/b",
    "hatchery.kind": "env",
    "hatchery.project": "demo",
  });
  assert.deepEqual(spec.HostConfig!.Binds, [
    "/h/.hatchery/sockets/hatchery-env-demo:/var/run/hatchery-sockets",
    "/h/.hatchery/repos/hatchery-env-demo/worktrees:/workspaces/worktrees",
    "/h/.hatchery/projects/demo:/workspaces/project:ro",
    "/h/.hatchery/drone_ssh_host_key:/var/run/hatchery-host-key:ro",
  ]);
  assert.equal(spec.HostConfig!.RestartPolicy!.Name, "unless-stopped");
  assert.equal(spec.HostConfig!.Devices!.length, 1);
  assert.ok(!JSON.stringify(spec).match(/KEY=|TOKEN|authkey/i), "no keys in the container config");
  assert.deepEqual(shellCommand("abc"), ["docker", "exec", "-it", "-u", "node", "-w", "/workspaces/worktrees", "abc", "bash", "-l"]);
});

test("env CLAUDE.md: projekt.md first, no local builds, forwarding explained, auth section", () => {
  const md = envClaudeMd("demo", ["o/a"], claudeAuthSection("token"));
  assert.match(md, /\/workspaces\/project\/projekt\.md/);
  assert.match(md, /Do not install dependencies or build here/);
  assert.match(md, /no SSH session with credential forwarding/);
  assert.match(md, /hatchery repo connect demo <org\/repo>/);
  assert.match(md, /## Claude auth\n/);
});
