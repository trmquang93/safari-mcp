import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { askSecret, oneAtATime, secretFilePath, writeSecretFile, runWithSecret } from "../secrets.mjs";
import { DIALOG_SCRIPT, redact } from "../lib.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "smcp-sec-"));
const fakeOsascript = (stdout, code = 0, hang = false) => () => {
  const p = spawn(hang ? "/bin/sleep" : "/bin/sh", hang ? ["30"] : ["-c", "cat >/dev/null; printf %b " + JSON.stringify(stdout) + "; exit " + code], { stdio: ["pipe", "pipe", "ignore"] });
  return p;
};

test("askSecret (real dialog path, osascript faked): ok, cancel, timeout, empty and a crashed helper all resolve a status and nothing else", async () => {
  const ask = (spawnFn) => askSecret({ label: "l", destination: "d", timeoutSeconds: 5, spawnFn });
  assert.deepEqual(await ask(fakeOsascript("OK\nhunter2\n")), { status: "ok", value: "hunter2" });
  assert.deepEqual(await ask(fakeOsascript("CANCEL\n")), { status: "cancelled" });
  assert.deepEqual(await ask(fakeOsascript("TIMEOUT\n")), { status: "timed_out" });
  assert.deepEqual(await ask(fakeOsascript("OK\n\n")), { status: "empty" });
  assert.deepEqual(await ask(fakeOsascript("whatever", 1)), { status: "failed" });
});
test("askSecret: a dialog nobody answers is killed at the hard limit and reported timed_out", async () => {
  const t0 = Date.now();
  const r = await askSecret({ label: "l", destination: "d", timeoutSeconds: 5, hardMs: 300, spawnFn: fakeOsascript("", 0, true) });
  assert.deepEqual(r, { status: "timed_out" });
  assert.ok(Date.now() - t0 < 3000);
});
test("askSecret: the dialog text goes through argv but the answer never does; the script compiles", async () => {
  let argv;
  await askSecret({ label: "GitHub token", destination: "file /x", timeoutSeconds: 5, spawnFn: (cmd, args) => { argv = args; return fakeOsascript("OK\nsecret-answer")(); } });
  assert.match(argv[1], /Destination: file \/x/);
  assert.ok(!argv.join("\n").includes("secret-answer"));
  const d = tmp();
  writeFileSync(join(d, "dialog.applescript"), DIALOG_SCRIPT);
  execFileSync("/usr/bin/osacompile", ["-o", join(d, "dialog.scpt"), join(d, "dialog.applescript")]); // headless: compiles, shows nothing
  rmSync(d, { recursive: true, force: true });
});
test("askSecret test mode: answers come from a file in order (never a dialog)", async () => {
  const d = tmp(), f = join(d, "answers.json");
  writeFileSync(f, JSON.stringify(["first", { cancel: true }, { timeout: true }, "", "last"]));
  const got = [];
  for (let i = 0; i < 6; i++) got.push(await askSecret({ label: "l", destination: "d", testAnswers: f }));
  assert.deepEqual(got, [{ status: "ok", value: "first" }, { status: "cancelled" }, { status: "timed_out" }, { status: "empty" }, { status: "ok", value: "last" }, { status: "failed" }]);
  rmSync(d, { recursive: true, force: true });
});
test("oneAtATime: two requests never show two dialogs at once", async () => {
  let live = 0, max = 0;
  const job = () => oneAtATime(async () => { live++; max = Math.max(max, live); await new Promise((r) => setTimeout(r, 30)); live--; });
  await Promise.all([job(), job(), job()]);
  assert.equal(max, 1);
});

test("secretFilePath / writeSecretFile: mode 600, no overwrite by default, no symlinks, new directories 700", async () => {
  const d = tmp();
  const p = await secretFilePath(join(d, "sub/dir/token.txt"));
  writeSecretFile(p, "tok-123");
  assert.equal(readFileSync(p, "utf8"), "tok-123\n");
  assert.equal((statSync(p).mode & 0o777).toString(8), "600");
  assert.equal((statSync(join(d, "sub")).mode & 0o777).toString(8), "700");
  await assert.rejects(secretFilePath(p), /already exists/);
  assert.equal(await secretFilePath(p, { overwrite: true }), p);
  writeSecretFile(p, "tok-456", { overwrite: true });
  assert.equal(readFileSync(p, "utf8"), "tok-456\n");
  assert.equal((statSync(p).mode & 0o777).toString(8), "600");
  symlinkSync("/etc/hosts", join(d, "link"));
  await assert.rejects(secretFilePath(join(d, "link"), { overwrite: true }), /symlink/);
  await assert.rejects(secretFilePath(d), /directory|already exists/);
  rmSync(d, { recursive: true, force: true });
});
test("secretFilePath inside a git repo: refused unless gitignored and untracked", async () => {
  const d = tmp();
  const git = (...a) => execFileSync("/usr/bin/git", ["-C", d, ...a], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(join(d, ".gitignore"), "secrets/\n*.token\n");
  writeFileSync(join(d, "tracked.txt"), "x"); git("add", "-f", "tracked.txt", ".gitignore");
  await assert.rejects(secretFilePath(join(d, "plain.txt")), /not gitignored/);
  await assert.rejects(secretFilePath(join(d, "src/new.txt")), /not gitignored/);
  await assert.rejects(secretFilePath(join(d, "tracked.txt"), { overwrite: true }), /tracked by git|not gitignored/);
  assert.equal(await secretFilePath(join(d, "secrets/api.txt")), join(await import("node:fs").then((m) => m.realpathSync(d)), "secrets/api.txt"));
  assert.ok((await secretFilePath(join(d, "my.token"))).endsWith("my.token"));
  mkdirSync(join(d, "secrets"));
  const viaLink = join(tmp(), "ln"); symlinkSync(d, viaLink);
  await assert.rejects(secretFilePath(join(viaLink, "plain.txt")), /not gitignored/, "a symlinked parent must not hide the repo");
  rmSync(d, { recursive: true, force: true });
});

test("runWithSecret: the command sees the variable, the returned output never does (raw, base64, hex, URL-encoded)", async () => {
  const secret = "tok_" + randomBytes(9).toString("hex") + "/+=é";
  const run = (command, o) => runWithSecret({ command, envName: "SMOKE_TOKEN", value: secret, ...o });
  const len = await run('printf %s "$SMOKE_TOKEN" | wc -c');
  assert.equal(Number(len.output.trim()), Buffer.byteLength(secret));
  assert.equal(len.code, 0);
  for (const cmd of ['echo "$SMOKE_TOKEN"', 'echo "$SMOKE_TOKEN" 1>&2', 'printf %s "$SMOKE_TOKEN" | base64', 'printf %s "$SMOKE_TOKEN" | xxd -p', 'printf "x=%s;y=%s" "$SMOKE_TOKEN" "$SMOKE_TOKEN"', 'env | grep SMOKE', 'curl --version >/dev/null; echo "$SMOKE_TOKEN"; exit 3']) {
    const r = await run(cmd);
    assert.ok(!r.output.includes(secret) && !/tok_[0-9a-f]{18}/.test(r.output), cmd + " leaked: " + r.output);
    for (const f of [Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("hex")]) assert.ok(!r.output.replace(/\s/g, "").includes(f), cmd + " leaked an encoding");
  }
  assert.equal((await run("exit 3")).code, 3);
});
test("runWithSecret: only PATH, HOME, USER, LANG, TMPDIR and the secret are inherited; a stuck command is killed", async () => {
  process.env.TYPESAFE_API_KEY = "must-not-be-inherited";
  const r = await runWithSecret({ command: "env | sort | cut -d= -f1", envName: "MY_SECRET", value: "v" });
  delete process.env.TYPESAFE_API_KEY;
  const names = r.output.split("\n").filter(Boolean).filter((n) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(n));
  assert.deepEqual(names.sort(), ["HOME", "LANG", "MY_SECRET", "PATH", "TMPDIR", "USER"].sort());
  const t0 = Date.now();
  const k = await runWithSecret({ command: "sleep 30", envName: "MY_SECRET", value: "v", timeoutMs: 300 });
  assert.equal(k.timedOut, true);
  assert.ok(Date.now() - t0 < 5000);
});
