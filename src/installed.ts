import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Which commit a service run from a fork has installed, read from the server itself: pip records it in the
 * package's direct_url.json, whoever deployed it. The fork's own deploy (zotero-mcp's lan/deploy.mjs) reads the
 * same record, so this server and that deploy can't disagree about what runs.
 */

/** Where to read it: an SSH login on the service's LXC, that host's public key (pinned: a host that answers with any
 *  other key isn't asked), the virtualenv, and the pip package. */
export interface InstalledSource { ssh: string; host_key: string; venv: string; package: string }

/** Prints the installed commit, or nothing when pip recorded none. Kept to double quotes inside, so it can also
 *  be the forced command on the key's authorized_keys line (with each " written \"). */
export const installedCommand = (s: InstalledSource) =>
  `${s.venv}/bin/python -c 'import json, importlib.metadata as m; d = m.distribution("${s.package}").read_text("direct_url.json"); `
  + `print(json.loads(d).get("vcs_info", {}).get("commit_id", "") if d else "")'`;

/** Resolves with the commit; rejects when it can't be read or pip recorded none. */
export type ReadInstalled = (source: InstalledSource) => Promise<string>;

/**
 * Over SSH with the key of the user this server runs as (ops, its key in ~/.ssh, made by deploy/provision.sh).
 * BatchMode: a missing key fails at once instead of prompting. The host must answer with the pinned key: it is the
 * only one in the known_hosts file this uses, and strict checking refuses any other.
 */
export const sshInstalled: ReadInstalled = (s) => new Promise((resolve, reject) => {
  const host = s.ssh.slice(s.ssh.indexOf("@") + 1);
  const knownHosts = path.join(os.tmpdir(), `ops-known-hosts-${createHash("sha256").update(`${host} ${s.host_key}`).digest("hex").slice(0, 16)}`);
  fs.writeFileSync(knownHosts, `${host} ${s.host_key}\n`);
  const options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${knownHosts}`, "-o", "GlobalKnownHostsFile=/dev/null"];
  execFile("ssh", [...options, s.ssh, installedCommand(s)], { timeout: 15_000 }, (error, stdout, stderr) => {
    if (error) return reject(new Error(`ssh ${s.ssh}: ${(stderr.trim().split("\n").pop() || error.message).slice(0, 300)}`));
    const commit = stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(commit)) return reject(new Error(commit ? `${s.ssh} answered ${JSON.stringify(commit.slice(0, 80))}, not a commit` : `pip records no commit for ${s.package} on ${s.ssh}`));
    resolve(commit);
  });
});
