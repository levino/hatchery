// Prints a sh script that sets up credential forwarding on a test "work
// machine" container exactly as cloud-init does (src/compute/forward.ts),
// minus systemctl (sshd is started by the test afterwards).
import { forwardCommands, forwardFiles } from "../../src/compute/forward.ts";

const out = ["set -e"];
for (const f of forwardFiles()) {
  out.push(`mkdir -p "$(dirname '${f.path}')"`);
  out.push(`printf '%s' '${Buffer.from(f.content).toString("base64")}' | base64 -d > '${f.path}'`);
  out.push(`chmod ${f.permissions} '${f.path}'`);
}
for (const c of forwardCommands()) out.push(c.startsWith("systemctl") ? "true" : c);
console.log(out.join("\n"));
