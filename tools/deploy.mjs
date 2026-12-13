#!/usr/bin/env node
// Deploys authoring-ops-mcp to its LXC (authoring-ops-mcp.localdomain), on holdings-mcp's pattern: SSH as the
// shared `authoring` login, one `sudo -S` call per step with the password piped on stdin, a release directory
// per deploy, a health check, and rollback to the previous release on failure. There is no store to migrate:
// the state file is a few "since" times, and any release reads it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAsRoot as runAs, runPinned, shellQuote, sshEnv, sshOptions } from "./remote.mjs";
import { vendorSkills } from "./vendor-skills.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAME = "authoring-ops-mcp";
const HOST = process.env.OPS_DEPLOY_HOST ?? `authoring@${NAME}.localdomain`;
const ENV_NAMES = ["ACCESS_TEAM_DOMAIN", "OPS_POLL_SECONDS", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_PORTALS_TOKEN"];

const USAGE = `Usage: npm run deploy -- [--provision | --env | --authorize <service>] [--skip-tests] [--skip-portals]

  (no flag)        build, test, install this checkout as a new release, restart, health-check, roll
                   back on failure, and record the branch and commit in /var/lib/${NAME}/deployed.json
                   (the server's /health reports it). The release carries the skills at the ref the suite
                   config pins, from the checkout beside this one (see npm run skills -- --help).
                   Then, if the portal lists (or which Cloudflare server is which service) changed since
                   the commit the server ran, runs npm run portals -- apply: syncs the servers in
                   Cloudflare, sets each portal to its list, and has the server poll. Needs
                   CLOUDFLARE_PORTALS_WRITE_TOKEN in .env; without it, says to run that by hand
  --provision      one-time setup of the LXC (Node 22, ops user, directories)
  --env            copy the server's settings from .env into its /etc/${NAME}/env (mode 0640) and
                   restart: ${ENV_NAMES.join(", ")}.
                   Only those set in .env are replaced; the server's others are left as they are
  --authorize <service>
                   let this server read which commit a fork's server runs: put the ops user's key (made by
                   --provision, run first if there's none) on the login the suite config's fork.installed
                   names, restricted to the one command that prints the commit, then read it once from
                   the deployed release as ops. Running it again changes nothing
  --skip-tests     deploy without running the test suite first
  --skip-portals   deploy without setting the portals, even if their lists changed

Needs AUTHORING_DEPLOY_PASSWORD in .env.`;

const password = process.env.AUTHORING_DEPLOY_PASSWORD;

/** Runs a bash script as root on this server's LXC; resolves with its stdout (also echoed). */
const runAsRoot = (script) => runAs(HOST, password, script);

const WAIT_FOR_HEALTH = `
set -a; . /etc/${NAME}/env; set +a
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:$OPS_PORT/health"; then echo; break; fi
  sleep 1
done
curl -sf -o /dev/null "http://127.0.0.1:$OPS_PORT/health"`;

async function provision() {
  await runAsRoot(fs.readFileSync(path.join(root, "deploy", "provision.sh"), "utf8"));
  console.log("\nProvisioned. Next: npm run deploy -- --env, then npm run deploy");
}

const OPS_KEY = `/var/lib/${NAME}/.ssh/id_ed25519.pub`;

/**
 * Authorizes the ops user's key on a fork's server for the one command that prints the installed commit
 * (src/installed.ts), replacing any line that already holds that key, then reads the commit as ops to show it works.
 */
async function authorize(name) {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  const { loadConfig } = await import(path.join(root, "dist", "config.js"));
  const { installedCommand } = await import(path.join(root, "dist", "installed.js"));
  const service = loadConfig({ OPS_SUITE: process.env.OPS_SUITE ?? path.join(root, "suites", "authoring.json") }).services.find((s) => s.name === name);
  const source = service?.fork?.installed;
  if (!source) throw new Error(`${name} has no fork.installed in the suite config: there is nothing to authorize.`);

  const keyOf = (out) => out.split("\n").map((l) => l.trim()).find((l) => /^ssh-ed25519 [A-Za-z0-9+/]+=* /.test(l));
  let key = keyOf(await runAsRoot(`cat ${OPS_KEY} 2>/dev/null || true`));
  if (!key) {
    console.log("The ops user has no key yet: provisioning first.");
    await provision();
    key = keyOf(await runAsRoot(`cat ${OPS_KEY}`));
  }
  if (!key) throw new Error(`No ops key at ${OPS_KEY} on ${HOST}.`);

  const line = `restrict,command="${installedCommand(source).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" ${key}`;
  const body = key.split(" ")[1];
  console.log(`Authorizing ops's key on ${source.ssh}.`);
  await runPinned(source.ssh, source.host_key, `
set -euo pipefail
umask 077
mkdir -p ~/.ssh
f=~/.ssh/authorized_keys
touch "$f"
line=$(printf %s ${shellQuote(Buffer.from(line).toString("base64"))} | base64 -d)
if grep -qxF "$line" "$f"; then echo "already authorized"; exit 0; fi
grep -vF ${shellQuote(body)} "$f" > "$f.new" || true
printf '%s\n' "$line" >> "$f.new"
chmod 0600 "$f.new" && mv "$f.new" "$f"
echo "authorized"`);

  // The real path: ops, its key, the pinned host key, the deployed release's code.
  const json = Buffer.from(JSON.stringify(source)).toString("base64");
  const out = await runAsRoot(`cd /tmp && runuser -u ops -- node -e 'import("/opt/${NAME}/current/dist/installed.js").then((m) => m.sshInstalled(JSON.parse(Buffer.from(process.argv[1], "base64")))).then((r) => console.log("ops reads " + r.commit + (r.installed_at ? ", installed " + r.installed_at : ""))), (e) => { console.log("ops cannot read it: " + e.message); process.exit(1); })' ${json}`)
    .catch(() => { throw new Error(`The key is on ${source.ssh}, but ops can't read the commit yet. Is this checkout deployed (npm run deploy)?`); });
  if (!/ops reads [0-9a-f]{40}/.test(out)) throw new Error("ops didn't read a commit.");
  console.log(`Done: the server reads ${name}'s commit at its next read (within ten minutes), or now with POST /api/poll.`);
}

/** Sets the server's settings from this machine's .env, so nothing passes through a chat or a command line. */
async function pushEnv() {
  const names = ENV_NAMES.filter((n) => process.env[n]?.trim());
  if (!names.length) throw new Error(`None of ${ENV_NAMES.join(", ")} is set in .env.`);
  console.log(`Setting ${names.join(", ")} on the server; leaving ${ENV_NAMES.filter((n) => !names.includes(n)).join(", ") || "nothing else"} as it is.`);
  const encoded = Buffer.from(`${names.map((n) => `${n}=${process.env[n].trim()}`).join("\n")}\n`).toString("base64");
  await runAsRoot(`
set -euo pipefail
f=/etc/${NAME}/env
grep -v ${names.map((n) => `-e '^${n}='`).join(" ")} "$f" > "$f.new" || true
printf %s ${shellQuote(encoded)} | base64 -d >> "$f.new"
chown root:ops "$f.new" && chmod 0640 "$f.new" && mv "$f.new" "$f"
cut -d= -f1 "$f" | tr '\\n' ' '; echo
systemctl is-active --quiet ${NAME}.service || exit 0
systemctl restart ${NAME}.service
${WAIT_FOR_HEALTH}`);
}

async function deploy({ skipTests, skipPortals }) {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  const before = await readDeployed();
  // The skills at the ref the suite config pins, never the checkout's working files. Copied in before the tests,
  // so they check the skills this deploy ships (tools-used.json against the portal lists).
  const skills = vendorSkills();
  console.log(skills ? `skills: ${skills.skills.length} from ${skills.repo} at ${skills.ref} (${skills.commit.slice(0, 7)})` : "The suite config pins no skills.");
  if (!skipTests) execFileSync("npm", ["test"], { cwd: root, stdio: "inherit" });

  const id = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const tarball = path.join(os.tmpdir(), `${NAME}-${id}.tgz`);
  execFileSync("tar", ["czf", tarball, "-C", root, "dist", "deploy", "suites", ...(skills ? ["skills"] : []), "package.json", "package-lock.json"]);
  execFileSync("scp", [...sshOptions, tarball, `${HOST}:/tmp/`], { env: sshEnv(), stdio: "inherit" });
  fs.rmSync(tarball);

  await runAsRoot(`
set -euo pipefail
release=/opt/${NAME}/releases/${id}
mkdir -p "$release"
tar xzf /tmp/${NAME}-${id}.tgz -C "$release"
rm -f /tmp/${NAME}-${id}.tgz
cd "$release"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
previous=$(readlink /opt/${NAME}/current || true)
echo "previous=$previous"
install_unit() {
  install -m 0644 "$1/deploy/${NAME}.service" /etc/systemd/system/ && systemctl daemon-reload
}
# From the switch on, any failure puts the previous release (and its unit) back.
rollback() {
  status=$?
  [ "$status" -eq 0 ] && return
  journalctl -u ${NAME}.service -n 20 --no-pager || true
  if [ -n "$previous" ]; then
    ln -sfn "$previous" /opt/${NAME}/current
    if install_unit "$previous"; then
      systemctl restart ${NAME}.service || echo "${NAME} didn't restart on $previous"
      echo "rolled_back=$previous"
    else
      echo "rollback_incomplete=$previous: its unit couldn't be put back"
    fi
  fi
  exit "$status"
}
trap rollback EXIT
ln -sfn "$release" /opt/${NAME}/current.new && mv -T /opt/${NAME}/current.new /opt/${NAME}/current
install_unit "$release"
systemctl enable --quiet ${NAME}.service
systemctl restart ${NAME}.service
${WAIT_FOR_HEALTH}
trap - EXIT
echo "installed=${id}"
ls -1dt /opt/${NAME}/releases/* | tail -n +4 | xargs -r rm -rf
`);
  await writeDeployed({ branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), commit: git(["rev-parse", "HEAD"]), local: true, dirty: git(["status", "--porcelain"]) !== "" });
  if (!skipPortals) setPortals(before?.commit);
}

const SUITE = process.env.OPS_SUITE ?? path.join("suites", "authoring.json");

/** What decides each portal: its lists, and which Cloudflare server is which service. */
function portalSettings(text) {
  const config = JSON.parse(text);
  return JSON.stringify({
    portals: config.portals ?? null,
    servers: [...(config.services ?? []).map((s) => [s.name, s.portal_server ?? null]), ["self", config.self?.portal_server ?? null]],
  });
}

/**
 * Sets the portals (npm run portals -- apply) when what decides them differs from the commit the server ran, or
 * when that commit can't be read. The deploy has succeeded by then: a failure here says so and exits 1.
 */
function setPortals(previous) {
  let changed = true;
  try {
    const was = previous && execFileSync("git", ["show", `${previous}:${path.relative(root, path.resolve(root, SUITE))}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (was) changed = portalSettings(was) !== portalSettings(fs.readFileSync(path.resolve(root, SUITE), "utf8"));
  } catch { /* the previous commit or its config isn't here: set them to be sure */ }
  if (!changed) return console.log("\nThe portal lists haven't changed since the last deploy: the portals are left as they are.");
  if (!process.env.CLOUDFLARE_PORTALS_WRITE_TOKEN?.trim()) {
    return console.log("\nThe portal lists changed, but CLOUDFLARE_PORTALS_WRITE_TOKEN isn't set: run npm run portals -- apply where it is.");
  }
  console.log("\nThe portal lists changed since the last deploy: setting the portals.\n");
  try {
    execFileSync("npm", ["run", "-s", "portals", "--", "apply"], { cwd: root, stdio: "inherit" });
  } catch {
    console.error("\nDeployed, but setting the portals didn't finish cleanly (above). npm run portals -- apply tries again.");
    process.exitCode = 1;
  }
}

/** What the server ran before this deploy ({ commit, ... }), or undefined if it recorded nothing. */
async function readDeployed() {
  try { return JSON.parse((await runAsRoot(`cat ${DEPLOYED} 2>/dev/null || true`)).trim() || "null") ?? undefined; } catch { return undefined; }
}

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

const DEPLOYED = `/var/lib/${NAME}/deployed.json`;

/** Records what the server now runs ({ branch, commit, local, dirty, at }), for /health. */
async function writeDeployed(record) {
  const encoded = Buffer.from(JSON.stringify({ ...record, at: new Date().toISOString() })).toString("base64");
  await runAsRoot(`printf %s ${shellQuote(encoded)} | base64 -d > ${DEPLOYED}.new && chmod 0644 ${DEPLOYED}.new && mv ${DEPLOYED}.new ${DEPLOYED} && echo`);
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const known = new Set(["--provision", "--env", "--skip-tests", "--skip-portals", "--authorize"]);
  const at = argv.indexOf("--authorize");
  const target = at >= 0 ? argv[at + 1] : undefined;
  if (at >= 0 && (!target || target.startsWith("-"))) throw new Error(`--authorize needs a service name.\n\n${USAGE}`);
  const unknown = argv.find((a, i) => !known.has(a) && !(at >= 0 && i === at + 1));
  if (unknown) throw new Error(`Unknown argument ${unknown}.\n\n${USAGE}`);
  if (!password) throw new Error(`AUTHORING_DEPLOY_PASSWORD is not set.\n\n${USAGE}`);
  if (argv.includes("--provision")) return provision();
  if (argv.includes("--env")) return pushEnv();
  if (target) return authorize(target);
  return deploy({ skipTests: argv.includes("--skip-tests"), skipPortals: argv.includes("--skip-portals") });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
