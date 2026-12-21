// Keychain access through /usr/bin/security. I/O lives here; parsing and quoting are pure helpers in lib.mjs.
// Passwords are only ever read from the stderr of `security find-internet-password -g` and written through `security -i` (stdin): never in argv.
import { spawn } from "node:child_process";
import { parseKeychainDump, addInternetPasswordLine, parsePasswordLine, redact } from "./lib.mjs";

export const SECURITY = "/usr/bin/security";
// Test mode only: a wrapper script that can hold a read open, to exercise the "waiting for Keychain approval" path without a real prompt.
const securityBin = () => (process.env.SAFARI_MCP_TEST_MODE === "1" && process.env.SAFARI_MCP_TEST_SECURITY) || SECURITY;

/** Runs security; resolves {code, stdout, stderr, timedOut} and never rejects. A hung run (an open Keychain approval prompt) is killed at timeoutMs. */
export function runSecurity(args, { input, timeoutMs = 20000, spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", timedOut = false, done = false, timer;
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); };
    let p;
    try { p = spawnFn(securityBin(), args, { stdio: ["pipe", "pipe", "pipe"] }); } catch (e) { return finish(-1); }
    timer = setTimeout(() => { timedOut = true; try { p.kill("SIGKILL"); } catch {} finish(null); }, timeoutMs);
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", () => finish(-1));
    p.on("close", (code) => finish(code));
    p.stdin.on("error", () => {});
    p.stdin.end(input ?? "");
  });
}
const kc = (keychain) => (keychain ? [keychain] : []);

/** Saved internet passwords: metadata only (server, account), no secrets, no Keychain prompt. */
export async function listLogins({ keychain, run = runSecurity } = {}) {
  const r = await run(["dump-keychain", ...kc(keychain)], { timeoutMs: 30000 });
  if (r.timedOut) throw new Error("the Keychain did not answer in time (is it locked, or waiting on a dialog?)");
  if (r.code !== 0 && !r.stdout) throw new Error("could not read the Keychain: " + firstLine(r.stderr));
  return parseKeychainDump(r.stdout);
}

const firstLine = (s) => String(s).split("\n").map((l) => l.trim()).filter((l) => l && !/^password:/.test(l))[0] || "no details";

/**
 * Reads one password. Statuses: ok{password} | waiting (macOS is asking the user to approve; killed at timeoutMs) | denied | notfound | locked | error{message}.
 * Everything else the tool prints is metadata or an error text without the password line.
 */
export async function readPassword({ server, account, keychain, timeoutMs = 60000, run = runSecurity }) {
  const r = await run(["find-internet-password", "-s", server, "-a", account, "-g", ...kc(keychain)], { timeoutMs });
  if (r.timedOut) return { status: "waiting" };
  const pw = parsePasswordLine(r.stderr);
  if (r.code === 0 && pw !== null) return { status: "ok", password: pw };
  const msg = firstLine(r.stderr + "\n" + r.stdout);
  if (r.code === 44 || /could not be found/i.test(msg)) return { status: "notfound" };
  if (/user canceled|denied|not authorized/i.test(msg)) return { status: "denied" };
  if (/user interaction is not allowed|locked/i.test(msg)) return { status: "locked" };
  return { status: "error", message: redact(msg, pw ? [pw] : []) };
}

/** Adds (or updates) one login. The password goes over stdin to security -i. */
export async function addLogin({ server, account, label, password, keychain, trustSecurity = false, run = runSecurity }) {
  const r = await run(["-i"], { input: addInternetPasswordLine({ server, account, label, password, keychain, trustSecurity }), timeoutMs: 30000 });
  const out = redact(r.stdout + "\n" + r.stderr, [password]);
  if (r.timedOut) throw new Error("the Keychain did not answer in time");
  if (/security: |error/i.test(out) || r.code !== 0) throw new Error("could not save to the Keychain: " + firstLine(out));
}

/** Removes one login (test cleanup and tidy-up); no secret involved. */
export async function deleteLogin({ server, account, keychain, run = runSecurity }) {
  const r = await run(["delete-internet-password", "-s", server, "-a", account, ...kc(keychain)]);
  return r.code === 0;
}
