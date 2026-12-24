import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import vm from "node:vm";
import { addLogin, readPassword, listLogins, runSecurity, deleteLogin } from "../keychain.mjs";
import { asciiJs, appleScriptString, redact } from "../lib.mjs";
import { throwawayKeychain, psSampler } from "./fixture.mjs";

// The tests named real() run /usr/bin/security against a throwaway keychain file, never the user's keychains. They can still put a question of
// macOS on the screen, so they run only when asked for: SAFARI_MCP_REAL_KEYCHAIN=1 npm test
const REAL = process.env.SAFARI_MCP_REAL_KEYCHAIN === "1";
const real = (name, fn) => test(name, { skip: !REAL && "needs SAFARI_MCP_REAL_KEYCHAIN=1" }, fn);
const TRICKY = ["p\"w\\d $x é", "deadbeef", "a b'c", "日本語パス", "back\\slash\\134", "</script><b>", "emoji-😀-end", "%41&=+/", "tab\there", "x".repeat(300)];
let kc;
before(async () => { if (REAL) kc = await throwawayKeychain(); });
after(async () => { await kc?.cleanup(); });

real("add -> list -> read round-trips awkward passwords; the secret is never in any argv", async () => {
  const canary = randomBytes(12).toString("hex") + "Zq9";
  const all = [canary, ...TRICKY];
  const seen = [];
  const run = (args, o) => { seen.push(args.join(" ")); return runSecurity(args, o); };
  const ps = psSampler(all);
  for (const [i, pw] of all.entries()) {
    await addLogin({ server: "localhost", account: "u" + i, password: pw, keychain: kc.path, trustSecurity: true, run });
    const r = await readPassword({ server: "localhost", account: "u" + i, keychain: kc.path, run });
    assert.equal(r.status, "ok");
    assert.equal(r.password, pw, "round trip of " + JSON.stringify(pw.slice(0, 20)));
  }
  const listing = await listLogins({ keychain: kc.path, run });
  const { samples, hits } = ps.stop();
  assert.equal(listing.length, all.length);
  assert.deepEqual(listing.slice(0, 2).map((i) => [i.host, i.account]).sort(), [["localhost", "u0"], ["localhost", "u1"]].sort());
  for (const pw of all) {
    assert.ok(!seen.some((a) => a.includes(pw)), "argv handed to security contained a secret");
    assert.ok(!JSON.stringify(listing).includes(pw), "the listing contained a secret");
  }
  assert.deepEqual(hits, [], "a secret showed up in ps output (" + samples + " samples)");
  assert.ok(samples > 0);
});

real("production items get an empty trusted-app list, so the first read asks the user (Allow / Always Allow)", async () => {
  await addLogin({ server: "acl.example", account: "u", password: "pw-acl", keychain: kc.path }); // trustSecurity false
  const dump = (await runSecurity(["dump-keychain", "-a", kc.path])).stdout;
  const block = dump.split("keychain:").find((b) => b.includes("acl.example")) || "";
  assert.ok(block, "item not found");
  assert.match(block, /authorizations \(6\): decrypt[^\n]*\n[^\n]*\n[^\n]*\n\s+applications \(0\):/, "decrypt must have no trusted application");
  assert.ok(!block.includes("/usr/bin/security"), "security must not be pre-trusted");
  await deleteLogin({ server: "acl.example", account: "u", keychain: kc.path });
});

test("a read waiting on the Keychain question becomes status waiting at the timeout: the child is left alone, and not started twice", async () => {
  const started = [];
  const spawnFn = () => { started.push(spawn("/bin/sleep", ["30"], { stdio: ["pipe", "pipe", "pipe"] })); return started.at(-1); };
  const read = () => readPassword({ server: "x", account: "y", timeoutMs: 300, run: (args, o) => runSecurity(args, { ...o, spawnFn }) });
  const t0 = Date.now();
  assert.equal((await read()).status, "waiting");
  assert.ok(Date.now() - t0 < 3000);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!started[0].killed && started[0].exitCode === null && started[0].signalCode === null, "a security process that may be asking must not be killed");
  assert.equal((await read()).status, "waiting");
  assert.equal(started.length, 1, "a second question must not be put on the screen");
  // once it has ended by itself, the next call reads afresh
  const ended = new Promise((r) => started[0].on("close", r));
  started[0].kill(); // the test's own sleep
  await ended;
  assert.equal((await read()).status, "waiting");
  assert.equal(started.length, 2);
  started[1].kill();
});

real("an item that is not there is notfound", async () => {
  assert.equal((await readPassword({ server: "nothere.example", account: "nobody", keychain: kc.path })).status, "notfound");
});

test("denied / locked are mapped, and an unknown error never carries the password line", async () => {
  const fake = (code, stderr) => async () => ({ code, stdout: "", stderr, timedOut: false });
  assert.equal((await readPassword({ server: "a", account: "b", run: fake(51, "security: SecKeychainItemCopyContent: User canceled the operation.") })).status, "denied");
  assert.equal((await readPassword({ server: "a", account: "b", run: fake(36, "security: User interaction is not allowed.") })).status, "locked");
  const r = await readPassword({ server: "a", account: "b", run: fake(1, 'password: "S3CRET-VALUE"\nsecurity: something odd') });
  assert.equal(r.status, "error");
  assert.ok(!JSON.stringify(r).includes("S3CRET-VALUE"));
});

test("addLogin: failures are redacted, and a line break is refused before anything is sent", async () => {
  const never = () => assert.fail("nothing is to be run");
  await assert.rejects(addLogin({ server: "a.com", account: "u", password: "two\nlines", run: never }), (e) => { assert.ok(!e.message.includes("two")); return /line break/.test(e.message); });
  const echo = async () => ({ code: 1, stdout: "security: failed on command with S3CRET-PW inside", stderr: "", timedOut: false });
  await assert.rejects(addLogin({ server: "a.com", account: "u", password: "S3CRET-PW", run: echo }), (e) => !e.message.includes("S3CRET-PW"));
});

test("AppleScript literal round trip: the page script a secret travels in (stdin of osascript) comes back identical", async () => {
  for (const pw of [...TRICKY, "line\u2028sep"]) {
    const out = await new Promise((res, rej) => {
      const p = spawn("/usr/bin/osascript", ["-"], { stdio: ["pipe", "pipe", "pipe"] });
      let o = "", e = ""; p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (e += d));
      p.on("close", (c) => (c === 0 ? res(o.replace(/\n$/, "")) : rej(new Error(redact(e, [pw])))));
      p.stdin.end("return " + appleScriptString("var V=" + asciiJs(pw) + ";"));
    });
    assert.equal(out, "var V=" + asciiJs(pw) + ";");
    assert.equal(vm.runInNewContext(out + "V"), pw);
  }
});
