// Secret requests: a native hidden-input dialog shown by this server, and delivery of the answer to a destination without it ever
// being returned to the caller. Pure helpers (quoting, redaction, dialog text, handle store) are in lib.mjs.
import { spawn, execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DIALOG_SCRIPT, dialogText, parseDialogOutput, redact } from "./lib.mjs";

let lock = Promise.resolve();
/** One dialog at a time: a second request waits instead of stacking prompts on the user's screen. */
export const oneAtATime = (fn) => { const run = lock.then(fn, fn); lock = run.catch(() => {}); return run; };

/**
 * Asks the user for a secret in a macOS dialog with a hidden field. Resolves {status:"ok",value} | cancelled | timed_out | empty | failed.
 * The value travels osascript stdout -> this process only. The dialog text goes through argv (it holds no secret: label and destination only).
 * testAnswers (test mode only): path of a JSON array whose first entry is consumed instead of showing a dialog: "text" | {cancel:true} | {timeout:true}.
 */
export function askSecret({ label, prompt, destination, kind = "password", timeoutSeconds = 120, testAnswers, spawnFn = spawn, hardMs }) {
  if (testAnswers) {
    const list = JSON.parse(readFileSync(testAnswers, "utf8"));
    const a = list.shift();
    writeFileSync(testAnswers, JSON.stringify(list));
    if (a === undefined) return Promise.resolve({ status: "failed" });
    if (a && a.cancel) return Promise.resolve({ status: "cancelled" });
    if (a && a.timeout) return Promise.resolve({ status: "timed_out" });
    return Promise.resolve(a === "" ? { status: "empty" } : { status: "ok", value: String(a) });
  }
  return new Promise((res) => {
    const secs = Math.max(5, Math.min(600, timeoutSeconds | 0));
    const title = "safari-mcp: " + ({ otp: "one-time code", token: "token", text: "value", password: "password" }[kind] || "secret") + " requested";
    const p = spawnFn("/usr/bin/osascript", ["-", dialogText({ label, prompt, destination }), title, String(secs)], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "", done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); out = ""; res(r); } };
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} finish({ status: "timed_out" }); }, hardMs ?? (secs + 10) * 1000);
    p.stdout.on("data", (d) => (out += d));
    p.on("error", () => finish({ status: "failed" }));
    p.on("close", (code) => finish(code === 0 ? parseDialogOutput(out) : { status: "failed" }));
    p.stdin.on("error", () => {});
    p.stdin.end(DIALOG_SCRIPT);
  });
}

const git = (args) => new Promise((res) => execFile("/usr/bin/git", args, { timeout: 10000 }, (err, stdout) => res({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, stdout: String(stdout || "").trim() })));

/** Validates a destination file for a secret and returns its real absolute path; throws a reason otherwise. Inside a git repo it must be ignored and untracked. */
export async function secretFilePath(rawPath, { overwrite = false } = {}) {
  const p = resolve(String(rawPath).replace(/^~(?=$|\/)/, homedir()));
  let anc = dirname(p);
  while (!existsSync(anc) && anc !== "/") anc = dirname(anc);
  const real = join(realpathSync(anc), relative(anc, p)); // symlinked parent directories resolved
  let st = null;
  try { st = lstatSync(real); } catch {}
  if (st && st.isSymbolicLink()) throw new Error(p + " is a symlink; refusing to write through it");
  if (st && st.isDirectory()) throw new Error(p + " is a directory");
  if (st && !overwrite) throw new Error(p + " already exists (pass overwrite: true to replace it)");
  const top = await git(["-C", realpathSync(anc), "rev-parse", "--show-toplevel"]);
  if (top.code === 0 && top.stdout) {
    if ((await git(["-C", top.stdout, "ls-files", "--error-unmatch", "--", real])).code === 0) throw new Error(p + " is tracked by git in " + top.stdout);
    if ((await git(["-C", top.stdout, "check-ignore", "-q", "--", real])).code !== 0) throw new Error(p + " is inside the git repository " + top.stdout + " and is not gitignored; choose a path outside it or add it to .gitignore first");
  }
  return real;
}
/** Writes the value to a mode 600 file (created exclusively unless overwrite). Path must have passed secretFilePath. */
export function writeSecretFile(real, value, { overwrite = false } = {}) {
  mkdirSync(dirname(real), { recursive: true, mode: 0o700 });
  writeFileSync(real, value + "\n", { mode: 0o600, flag: overwrite && existsSync(real) ? "w" : "wx" });
  chmodSync(real, 0o600);
}

const OUT_CAP = 200000;
/**
 * Runs a shell command with the secret as one environment variable (the only inherited variables are PATH, HOME, USER, LANG, TMPDIR).
 * Output is redacted of every spelling of the secret before it is returned. Redaction is a safety net, not a sandbox: the command itself decides what it prints.
 */
export function runWithSecret({ command, envName, value, cwd, timeoutMs = 60000, spawnFn = spawn }) {
  return new Promise((res) => {
    const env = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: homedir(), USER: process.env.USER || "", LANG: process.env.LANG || "en_US.UTF-8", TMPDIR: process.env.TMPDIR || "/tmp", [envName]: value };
    const p = spawnFn("/bin/sh", ["-c", command], { cwd: cwd || homedir(), env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", timedOut = false, done = false;
    const add = (d) => { if (out.length < OUT_CAP) out += d; };
    const finish = (code, signal) => { if (done) return; done = true; clearTimeout(timer); res({ code, signal, timedOut, output: redact(out, [value]) }); };
    const timer = setTimeout(() => { timedOut = true; try { p.kill("SIGKILL"); } catch {} }, timeoutMs);
    p.stdout.on("data", add); p.stderr.on("data", add);
    p.on("error", (e) => { add(String(e.message)); finish(-1, null); });
    p.on("close", (code, signal) => finish(code, signal));
  });
}
