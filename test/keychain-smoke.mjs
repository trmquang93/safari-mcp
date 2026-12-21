// End-to-end for keychain_fill_login / secret_request / run_with_secret: a real Safari tab (agent window) on a throwaway localhost login page,
// a throwaway keychain file, answers to the secret dialog read from a file (test mode). No real account, site or keychain is touched.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { addLogin } from "../keychain.mjs";
import { secretForms } from "../lib.mjs";
import { throwawayKeychain, psSampler } from "./fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const rnd = (n) => randomBytes(n).toString("hex");
// Awkward on purpose: quote, backslash, dollar, non-ASCII.
const PW_MAIN = "Pw-" + rnd(6) + "\"\\$é日";
const PW_SAVED = "Saved-" + rnd(6) + "'\\x";
const OTP = "otp-" + rnd(5);
const TOKEN_FIELD = "fld-" + rnd(6);
const ENV_TOK = "env-" + rnd(8) + "/+=";
const FILE_TOK = "file-" + rnd(8);
const SAVE_TOK = "save-" + rnd(8);
const SECRETS = [PW_MAIN, PW_SAVED, OTP, TOKEN_FIELD, ENV_TOK, FILE_TOK, SAVE_TOK];
const ACCOUNTS = { "smoke-user": PW_MAIN, "saved-user": PW_SAVED, "dialog-user": SAVE_TOK };

// ---- gate: never run while Safari is the frontmost app (the user may be typing there) ----
const frontApp = () => { try { return execFileSync("lsappinfo", ["info", "-only", "name", execFileSync("lsappinfo", ["front"]).toString().trim()]).toString(); } catch { return ""; } };
for (let i = 0; i < 60 && /Safari/.test(frontApp()); i++) await new Promise((r) => setTimeout(r, 1000));
if (/Safari/.test(frontApp())) { console.log("INCONCLUSIVE: Safari stayed frontmost (the user is in it); not opening tabs"); process.exit(2); }
const loginInetCount = () => (execFileSync("/usr/bin/security", ["dump-keychain", "login.keychain-db"], { maxBuffer: 64e6 }).toString().match(/^class: "inet"/gm) || []).length;
const loginBefore = loginInetCount();
// Background guarantee: Safari must never become the frontmost app during the run (unless it already was).
const fronts = new Set();
let mark = "setup", lastFront = "";
const frontLog = [];
let lastSubmit = 0; // Safari itself shows a "Save Password?" sheet (and comes forward) after a password form is submitted: not ours, so allowed for a while after a submit
const raisedOutsideSubmit = [];
const startedInSafari = /Safari/.test(frontApp());
const frontTimer = setInterval(() => execFile("/bin/sh", ["-c", "lsappinfo info -only name $(lsappinfo front)"], (e, o) => { if (!e) { const n = (/^"([^"]*)"/.exec(o) || [, o.slice(0, 30)])[1]; fronts.add(n); if (n !== lastFront) { lastFront = n; frontLog.push(mark + " -> " + n); if (/Safari/.test(n) && Date.now() - lastSubmit > 20000) raisedOutsideSubmit.push(mark); } } }), 150);

// ---- throwaway login site ----
const received = [];
const form = (body) => body.split("&").reduce((o, kv) => { const [k, v = ""] = kv.split("="); o[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, " ")); return o; }, {});
const page = (title, html) => "<!doctype html><title>" + title + "</title><body>" + html + "</body>";
let PORT = 0;
const site = http.createServer((req, res) => {
  const send = (title, html) => { res.setHeader("content-type", "text/html; charset=utf-8"); res.end(page(title, html)); };
  if (req.method === "POST") {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      const f = form(b); received.push({ path: req.url, ...f });
      if (req.url === "/step1") return send("step2", "<p>step 2 for <b id=who>" + f.username + "</b></p><form id=f method=post action=\"/step2\"><input type=hidden name=username value=\"" + f.username + "\"><input id=p type=password name=password autocomplete=current-password><button type=submit>Sign in</button></form>");
      if (req.url === "/otp") return send(f.code === OTP ? "welcome" : "denied", "<p id=r>" + (f.code === OTP ? "welcome" : "denied") + "</p>");
      const ok = ACCOUNTS[f.username] !== undefined && ACCOUNTS[f.username] === f.password;
      send(ok ? "welcome" : "denied", "<p id=r>" + (ok ? "welcome " + f.username : "denied") + "</p>");
    });
    return;
  }
  const routes = {
    "/single": () => send("single", "<form id=f method=post action=\"/login\"><input id=u name=username autocomplete=username><input id=p type=password name=password autocomplete=current-password><button type=submit>Sign in</button></form>"),
    "/step1": () => send("step1", "<form id=f method=post action=\"/step1\"><input id=u name=username autocomplete=username><button type=submit>Next</button></form>"),
    "/evil": () => send("evil", "<form id=f method=post action=\"http://127.0.0.1:" + PORT + "/login\"><input id=u name=username autocomplete=username><input id=p type=password name=password><button type=submit>Sign in</button></form>"),
    "/signup": () => send("signup", "<form id=f method=post action=\"/signup\"><input id=u name=email><input id=p type=password name=pw autocomplete=new-password><input id=p2 type=password name=pw2><button>Create</button></form>"),
    "/otp": () => send("otp", "<form id=f method=post action=\"/otp\"><input id=c name=code autocomplete=one-time-code><button type=submit>Verify</button></form>"),
    "/tokenform": () => send("token", "<input id=t placeholder=\"API token\"><input id=t2 placeholder=\"other\">"),
  };
  (routes[req.url.split("?")[0]] || (() => { res.statusCode = 404; res.end("no"); }))();
});
await new Promise((r) => site.listen(0, r));
PORT = site.address().port;
const URL_OF = (path, host = "localhost") => "http://" + host + ":" + PORT + path;

// ---- throwaway keychain + MCP servers ----
const kc = await throwawayKeychain();
await addLogin({ server: "localhost", account: "smoke-user", password: PW_MAIN, keychain: kc.path, trustSecurity: true });
const dir = mkdtempSync(join(tmpdir(), "smcp-e2e-"));
const answers = join(dir, "answers.json");
// Stand-in for /usr/bin/security that hangs on password reads while the flag file exists (what an open Keychain approval prompt looks like).
const fakeSecurity = join(dir, "security");
writeFileSync(fakeSecurity, "#!/bin/sh\nif [ \"$1\" = find-internet-password ] && [ -e \"" + join(dir, "hang") + "\" ]; then echo $$ > \"" + join(dir, "sec.pid") + "\"; exec sleep 60; fi\nexec /usr/bin/security \"$@\"\n", { mode: 0o755 });
const setAnswers = (list) => writeFileSync(answers, JSON.stringify(list));
const pending = () => JSON.parse(readFileSync(answers, "utf8")).length;
setAnswers([]);

const ALL = [];
const errLog = { text: "" };
const connect = async (extraEnv) => {
  const transport = new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")], env: { ...process.env, SAFARI_MCP_KEYCHAIN: kc.path, SAFARI_MCP_AGENT_FILE: join(dir, "agent-window"), ...extraEnv }, stderr: "pipe" });
  const c = new Client({ name: "kc-smoke", version: "0" });
  await c.connect(transport);
  transport.stderr?.on("data", (d) => (errLog.text += d));
  return c;
};
const client = await connect({ SAFARI_MCP_TEST_MODE: "1", SAFARI_MCP_TEST_ANSWERS: answers, SAFARI_MCP_TEST_SECURITY: fakeSecurity });
const callOn = (c) => async (name, args = {}) => {
  mark = name + " " + JSON.stringify(args).slice(0, 80);
  if (args.submit || args.target?.submit || args.text === "Sign in") lastSubmit = Date.now();
  const r = await c.callTool({ name, arguments: args });
  const t = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
  ALL.push(name + " " + JSON.stringify(args) + " => " + t); // the arguments too: the model's whole view
  return { t, isError: !!r.isError, r };
};
const call = callOn(client);
if (process.env.SMOKE_TRACE) { const c0 = client.callTool.bind(client); client.callTool = (p, ...r) => { console.log("  >", p.name, JSON.stringify(p.arguments).slice(0, 110)); return c0(p, ...r); }; }
const ok = async (name, args) => { const r = await call(name, args); assert.ok(!r.isError, name + ": " + r.t); return r.t; };
const refused = async (name, args, re) => { const r = await call(name, args); assert.ok(r.isError, name + " should have been refused: " + r.t); assert.match(r.t, re); return r.t; };
const j = (t) => JSON.parse(t);

const ps = psSampler([...SECRETS, ...SECRETS.map((s) => Buffer.from(s).toString("base64"))]);
const opened = [];
const open = async (path, host) => { const t = (await ok("safari_open", { url: URL_OF(path, host), waitSeconds: 15 })).split(" ")[0]; opened.push(t); return t; };
const js = async (tab, code) => (await ok("safari_js", { code, tab }));
const lens = (tab) => js(tab, "(function(){var u=document.getElementById('u'),p=document.getElementById('p');return (u?u.value.length:-1)+','+(p?p.value.length:-1)})()");

try {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["keychain_list_logins", "keychain_fill_login", "keychain_save_login", "secret_request", "run_with_secret"]) assert.ok(tools.includes(n), n + " not registered");

  // list: metadata only
  const listed = await ok("keychain_list_logins", {});
  assert.match(listed, /1 login\(s\)\nlocalhost \| smoke-user/);
  assert.match(await ok("keychain_list_logins", { site: "example.org" }), /^0 login\(s\) for example\.org/);

  // 1. single page, fill without submit: fields filled, screenshot shows only dots, then submit
  let tab = await open("/single");
  const r1 = j(await ok("keychain_fill_login", { tab }));
  assert.deepEqual([r1.ok, r1.step, r1.filled, r1.submitted, r1.account], [true, "both", ["username", "password"], false, "smoke-user"]);
  assert.equal(await lens(tab), "10," + PW_MAIN.length);
  const shot = await call("safari_screenshot", { tab, savePath: "/tmp/smcp-kc-filled.png" });
  assert.ok(shot.r.content.some((c) => c.type === "image"));
  assert.equal(received.length, 0, "nothing is sent until the form is submitted");
  await ok("safari_click", { text: "Sign in", tab });
  await ok("safari_wait", { text: "welcome smoke-user", timeoutSeconds: 10, tab });
  assert.deepEqual(received.at(-1), { path: "/login", username: "smoke-user", password: PW_MAIN });
  console.log("single page: filled, screenshot saved, submitted by the user-visible button, site accepted the exact password");

  // 1b. single page with submit:true
  await ok("safari_open", { url: URL_OF("/single"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#p", timeoutSeconds: 10, tab });
  const r1b = j(await ok("keychain_fill_login", { tab, submit: true }));
  assert.equal(r1b.submitted, "click");
  await ok("safari_wait", { text: "welcome smoke-user", timeoutSeconds: 10, tab });
  assert.equal(received.length, 2);

  // 2. two-step: username page, then password page
  await ok("safari_open", { url: URL_OF("/step1"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#u", timeoutSeconds: 10, tab });
  const s1 = j(await ok("keychain_fill_login", { tab, submit: true }));
  assert.deepEqual([s1.step, s1.filled, s1.submitted], ["username", ["username"], "click"]);
  assert.match(s1.next, /call keychain_fill_login again/);
  await ok("safari_wait", { text: "step 2 for", timeoutSeconds: 10, tab });
  assert.deepEqual(received.at(-1), { path: "/step1", username: "smoke-user" }, "the first step sends no password");
  const s2 = j(await ok("keychain_fill_login", { tab, submit: true }));
  assert.deepEqual([s2.step, s2.filled], ["password", ["password"]]);
  await ok("safari_wait", { text: "welcome smoke-user", timeoutSeconds: 10, tab });
  assert.deepEqual(received.at(-1), { path: "/step2", username: "smoke-user", password: PW_MAIN });
  console.log("two-step: username step sent no password, password step accepted");

  // 3. negatives: wrong host, wrong site argument, cross-site form action, sign-up form
  const bad = await open("/single", "127.0.0.1");
  const m1 = await refused("keychain_fill_login", { tab: bad }, /no saved login in the login keychain for 127\.0\.0\.1.*exist for other sites: localhost/);
  assert.equal(await lens(bad), "0,0", "a refused fill must leave the form empty");
  await refused("keychain_fill_login", { tab: bad, site: "localhost" }, /refused: site localhost is not the page's site 127\.0\.0\.1/);
  const evil = await open("/evil");
  await refused("keychain_fill_login", { tab: evil }, /form posts to 127\.0\.0\.1 but the page is on localhost/);
  assert.equal(await lens(evil), "0,0");
  const signup = await open("/signup");
  await refused("keychain_fill_login", { tab: signup }, /sign-up or change-password/);
  await refused("keychain_fill_login", { tab: signup, site: "example.org" }, /refused/);
  console.log("negatives refused:", m1.slice(0, 120));

  // 3b. real hosts are refused over plain http, and without test mode localhost is refused too
  const plain = await connect({ SAFARI_MCP_TEST_MODE: "" });
  const callPlain = callOn(plain);
  const rp = await callPlain("keychain_fill_login", { tab });
  assert.ok(rp.isError && /localhost is not allowed/.test(rp.t), rp.t);
  await plain.close();

  // 4. several accounts: it asks, never guesses
  await addLogin({ server: "localhost", account: "saved-user", password: PW_SAVED, keychain: kc.path, trustSecurity: true });
  await ok("safari_open", { url: URL_OF("/single"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#p", timeoutSeconds: 10, tab });
  const ch = j(await ok("keychain_fill_login", { tab }));
  assert.deepEqual([ch.ok, ch.status, ch.accounts.sort()], [false, "choose_account", ["saved-user", "smoke-user"]]);
  assert.equal(await lens(tab), "0,0");
  await refused("keychain_fill_login", { tab, account: "nobody" }, /no saved login for that account/);
  assert.equal(await lens(tab), "0,0");
  const sv = j(await ok("keychain_fill_login", { tab, account: "saved-user", submit: true }));
  assert.equal(sv.account, "saved-user");
  await ok("safari_wait", { text: "welcome saved-user", timeoutSeconds: 10, tab });

  // 4b. an open Keychain approval prompt: a clear waiting result at the timeout, nothing filled, the pending read killed; the username step needs no read at all
  writeFileSync(join(dir, "hang"), "");
  await ok("safari_open", { url: URL_OF("/single"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#p", timeoutSeconds: 10, tab });
  const t0w = Date.now();
  const wt = j(await ok("keychain_fill_login", { tab, account: "smoke-user", approvalSeconds: 5 }));
  assert.deepEqual([wt.ok, wt.status, wt.account], [false, "waiting_for_keychain_approval", "smoke-user"]);
  assert.match(wt.message, /Allow \/ Always Allow/);
  assert.ok(Date.now() - t0w >= 4500 && Date.now() - t0w < 20000, "returned after about approvalSeconds, did not hang");
  assert.equal(await lens(tab), "0,0", "nothing is filled while waiting");
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(Number(readFileSync(join(dir, "sec.pid"), "utf8")), 0), "the pending security read must be killed");
  await ok("safari_open", { url: URL_OF("/step1"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#u", timeoutSeconds: 10, tab });
  assert.equal(j(await ok("keychain_fill_login", { tab, account: "smoke-user" })).step, "username", "no password read, so no prompt, on the username step");
  rmSync(join(dir, "hang"));
  await ok("safari_open", { url: URL_OF("/single"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#p", timeoutSeconds: 10, tab });
  assert.equal(j(await ok("keychain_fill_login", { tab, account: "smoke-user" })).ok, true, "after approval the same call works");

  // 5. secret_request -> page (one-time code, submitted)
  const otpTab = await open("/otp");
  setAnswers([OTP]);
  const o1 = j(await ok("secret_request", { label: "Verification code", kind: "otp", target: { type: "page", selector: "#c", submit: true, tab: otpTab } }));
  assert.deepEqual([o1.ok, o1.target, o1.length, o1.submitted], [true, "page", OTP.length, "click"]);
  assert.deepEqual(Object.keys(o1).sort(), ["host", "length", "ok", "submitted", "target"], "only ok/target/length (+host, submitted): nothing derived from the value");
  await ok("safari_wait", { text: "welcome", timeoutSeconds: 10, tab: otpTab });
  assert.equal(received.at(-1).code, OTP);
  // 5b. page target, no submit, a field picked by label
  const tf = await open("/tokenform");
  setAnswers([TOKEN_FIELD]);
  const t1 = j(await ok("secret_request", { label: "API token", kind: "token", target: { type: "page", text: "API token", tab: tf } }));
  assert.equal(t1.length, TOKEN_FIELD.length);
  assert.equal(await js(tf, "document.getElementById('t').value.length+','+document.getElementById('t2').value.length"), TOKEN_FIELD.length + ",0");
  // 5c. a cross-site form is refused BEFORE the user is asked (the answer stays unused)
  setAnswers(["unused"]);
  await refused("secret_request", { label: "x", target: { type: "page", selector: "#p", tab: evil } }, /form posts to 127\.0\.0\.1 but the page is on localhost/);
  assert.equal(pending(), 1, "the dialog must not be shown for a refused destination");

  // 6. secret_request -> keychain, then keychain_fill_login uses it
  setAnswers([SAVE_TOK]);
  const k1 = j(await ok("keychain_save_login", { server: "localhost", account: "dialog-user" }));
  assert.deepEqual([k1.ok, k1.target, k1.account, k1.length], [true, "keychain", "dialog-user", SAVE_TOK.length]);
  assert.match(await ok("keychain_list_logins", { site: "localhost" }), /3 login\(s\)/);
  await ok("safari_open", { url: URL_OF("/single"), mode: "same_tab", tab });
  await ok("safari_wait", { selector: "#p", timeoutSeconds: 10, tab });
  await ok("keychain_fill_login", { tab, account: "dialog-user", submit: true });
  await ok("safari_wait", { text: "welcome dialog-user", timeoutSeconds: 10, tab });
  await refused("secret_request", { label: "x", target: { type: "keychain", server: "https://a.com/x", account: "u" } }, /bare host/);

  // 7. secret_request -> env + run_with_secret
  setAnswers([ENV_TOK]);
  const e1 = j(await ok("secret_request", { label: "Deploy token", kind: "token", target: { type: "env", envName: "SMOKE_TOKEN" } }));
  assert.deepEqual(Object.keys(e1).sort(), ["env_name", "expiresInSeconds", "handle", "length", "ok", "reusable", "target", "use"]);
  assert.ok(!e1.handle.includes(ENV_TOK.slice(0, 8)));
  await refused("run_with_secret", { handle: e1.handle, env_name: "OTHER", command: "echo hi" }, /mismatched/);
  const w1 = j(await ok("run_with_secret", { handle: e1.handle, env_name: "SMOKE_TOKEN", command: 'printf %s "$SMOKE_TOKEN" | wc -c; echo "$SMOKE_TOKEN"; echo "$SMOKE_TOKEN" | base64' }));
  assert.equal(w1.ok, true);
  assert.equal(Number(w1.output.split("\n")[0]), ENV_TOK.length);
  assert.match(w1.output, /\[redacted\]/);
  await refused("run_with_secret", { handle: e1.handle, env_name: "SMOKE_TOKEN", command: "echo again" }, /used-up|unknown/);
  setAnswers([ENV_TOK]);
  const e2 = j(await ok("secret_request", { label: "Reusable", target: { type: "env", envName: "SMOKE_TOKEN" }, remember: true }));
  for (let i = 0; i < 2; i++) assert.equal(j(await ok("run_with_secret", { handle: e2.handle, env_name: "SMOKE_TOKEN", command: "test -n \"$SMOKE_TOKEN\"" })).exitCode, 0);
  await refused("run_with_secret", { handle: "sh_" + "0".repeat(24), env_name: "SMOKE_TOKEN", command: "true" }, /unknown/);
  await refused("secret_request", { label: "x", target: { type: "env", envName: "PATH" } }, /changes how programs start/);

  // 8. secret_request -> file
  const out = join(dir, "tok.txt");
  setAnswers([FILE_TOK]);
  const f1 = j(await ok("secret_request", { label: "File token", target: { type: "file", path: out } }));
  assert.deepEqual([f1.ok, f1.length, f1.mode], [true, FILE_TOK.length, "600"]);
  assert.equal(readFileSync(out, "utf8"), FILE_TOK + "\n");
  assert.equal((statSync(out).mode & 0o777).toString(8), "600");
  setAnswers(["unused"]);
  await refused("secret_request", { label: "x", target: { type: "file", path: out } }, /already exists/);
  await refused("secret_request", { label: "x", target: { type: "file", path: join(here, "../notes-secret.txt") } }, /not gitignored/);
  assert.equal(pending(), 1);
  const ign = join(here, "../shots/kc-e2e-secret.txt");
  setAnswers([FILE_TOK]);
  await ok("secret_request", { label: "gitignored", target: { type: "file", path: ign, overwrite: true } });
  rmSync(ign, { force: true });

  // 9. cancel and timeout: a status, no handle, no error text
  setAnswers([{ cancel: true }, { timeout: true }, ""]);
  assert.deepEqual(j(await ok("secret_request", { label: "c", target: { type: "env", envName: "X_TOK" } })), { ok: false, target: "env", status: "cancelled" });
  assert.deepEqual(j(await ok("secret_request", { label: "t", target: { type: "env", envName: "X_TOK" } })), { ok: false, target: "env", status: "timed_out" });
  assert.deepEqual(j(await ok("secret_request", { label: "e", target: { type: "env", envName: "X_TOK" } })), { ok: false, target: "env", status: "empty" });
  assert.deepEqual(j(await ok("secret_request", { label: "none left", target: { type: "env", envName: "X_TOK" } })), { ok: false, target: "env", status: "failed" });

  // 10. nothing secret anywhere the model, a log or ps could see
  const { samples, hits } = ps.stop();
  const everything = ALL.join("\n") + "\n" + errLog.text;
  const found = [];
  for (const s of SECRETS) for (const f of secretForms(s)) if (f.length >= 4 && everything.includes(f)) found.push(f);
  assert.deepEqual(found, [], "a secret reached tool output or the server log");
  assert.deepEqual(hits, [], "a secret showed up in ps output (" + samples + " samples)");
  assert.ok(samples > 20);
  console.log("grep ok: " + ALL.length + " tool calls, " + everything.length + " chars of output + server log, " + samples + " ps samples: no secret in any of them");
  clearInterval(frontTimer);
  if (!startedInSafari) assert.deepEqual(raisedOutsideSubmit, [], "Safari took the foreground outside a password submit: " + frontLog.join(" | "));
  console.log("foreground check: frontmost seen [" + [...fronts].join(", ") + "]" + (startedInSafari ? " (Safari was already frontmost: UNINFORMATIVE)" : ""));
  assert.equal(loginInetCount(), loginBefore, "the user's login keychain changed");
  console.log("KEYCHAIN SMOKE PASSED");
} catch (e) {
  console.error("--- server stderr ---\n" + errLog.text.slice(-3000));
  throw e;
} finally {
  clearInterval(frontTimer);
  ps.stop();
  for (const t of opened) await client.callTool({ name: "safari_close_tab", arguments: { tab: t } }).catch(() => {});
  await client.close().catch(() => {});
  try { // the test's own Safari window (never the user's agent window)
    const id = readFileSync(join(dir, "agent-window"), "utf8").trim();
    if (/^\d+$/.test(id)) execFileSync("osascript", ["-e", "tell application \"Safari\" to close (first window whose id is " + id + ")"]);
  } catch {}
  site.close();
  await kc.cleanup().catch((e) => console.error("keychain cleanup:", e.message));
  rmSync(dir, { recursive: true, force: true });
}
