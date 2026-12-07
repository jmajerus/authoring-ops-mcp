// Running scripts on the suite's LXCs over SSH, for the deploy tools. Each script goes as base64, so nothing in
// it is parsed by the remote login shell.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const sshOptions = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10"];

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** SSH that answers a password prompt from AUTHORING_DEPLOY_PASSWORD (tools/askpass.mjs) rather than a terminal. */
export function sshEnv() {
  return { ...process.env, SSH_ASKPASS: path.join(root, "tools", "askpass.mjs"), SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY || "ops-deploy" };
}

function run(host, options, command, stdin, env) {
  return new Promise((resolve, reject) => {
    const ssh = spawn("ssh", [...options, host, command], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    ssh.stdout.on("data", (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    ssh.stdin.end(stdin);
    ssh.on("error", reject);
    ssh.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${host}: remote script exited with ${code}`))));
  });
}

const decode = (script) => `"$(printf %s '${Buffer.from(script).toString("base64")}' | base64 -d)"`;

/** Runs a bash script as root through `sudo -S`, the password on stdin; resolves with its stdout (also echoed). */
export function runAsRoot(host, password, script) {
  return run(host, sshOptions, `sudo -S -p '' bash -c ${decode(script)}`, `${password}\n`, sshEnv());
}

/**
 * Runs a bash script as the login itself (no sudo) on a host that must answer with the pinned key (`hostKey`,
 * "ssh-ed25519 AAAA…"): strict checking against a known_hosts file holding only that key. Logs in with this
 * machine's key, or AUTHORING_DEPLOY_PASSWORD through askpass when the login takes a password.
 */
export async function runPinned(login, hostKey, script) {
  const host = login.slice(login.indexOf("@") + 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-pinned-"));
  const knownHosts = path.join(dir, "known_hosts");
  fs.writeFileSync(knownHosts, `${host} ${hostKey}\n`);
  const options = ["-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`, "-o", "GlobalKnownHostsFile=/dev/null", "-o", "ConnectTimeout=10"];
  try {
    return await run(login, options, `bash -c ${decode(script)}`, "", sshEnv());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
