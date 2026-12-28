// Real Safari: signing in through frames and shadow DOM, on loopback fixtures only. No real site, account, keychain or password:
// /usr/bin/security is a stand-in script, and a stand-in hub answers the approval/secret dialog by running the command it is given,
// as the real hub does. Opens agent windows of its own, never raises Safari.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import net from "node:net";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { secretForms } from "../lib.mjs";
import { screenLocked } from "../agent-window.mjs";
import { frameFixture } from "./frames-server.mjs";
import { psSampler } from "./fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fx = await frameFixture();
const dir = mkdtempSync(join(tmpdir(), "smcp-fr-"));
const hash = (s) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 0);
const PW = "Pw-" + randomBytes(6).toString("hex") + "'\"\\$é";
const TYPED = "Typed-" + randomBytes(6).toString("hex");
const CODE = String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
const SECRETS = [PW, TYPED, CODE];

// ---- stand-in for /usr/bin/security: one saved login per site ----
const LOGINS = { "site.localhost": "site-user", "other.localhost": "other-user" };
const security = join(dir, "security");
writeFileSync(security, `#!/usr/bin/env node
const L = ${JSON.stringify(LOGINS)}, a = process.argv.slice(2);
if (a[0] === "dump-keychain") for (const [s, u] of Object.entries(L)) console.log('keychain: "x"\\nclass: "inet"\\nattributes:\\n    "acct"<blob>="' + u + '"\\n    "srvr"<blob>="' + s + '"');
else if (a[0] === "find-internet-password") process.stderr.write("password: 0x" + Buffer.from(${JSON.stringify(PW)}).toString("hex") + "\\n");
`, { mode: 0o755 });

// ---- stand-in hub ----
const asked = [];
let answer = null; // what the "owner" types next; null = Cancel
const hub = net.createServer((c) => {
  let got = "";
  c.on("data", (d) => {
    got += d;
    if (!got.includes("\n")) return;
    const q = JSON.parse(got.slice(0, got.indexOf("\n")));
    got = "";
    const t = q.target, say = (r) => c.end(JSON.stringify({ t: "secret", ...r }) + "\n");
    asked.push({ kind: q.kind, note: q.note, ...t });
    // the real hub's limits for a command it shows
    if (t.type !== "env" || t.command.length > 800 || t.command.split("\n").length > 12) return say({ ok: false, status: "refused", error: "not a command the hub shows" });
    if (answer === null) return say({ ok: false, status: "cancelled" });
    execFile("/bin/sh", ["-c", t.command], { cwd: t.cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, [t.name]: answer } }, (e) => say({ ok: true, status: "done", exit_code: e ? e.code : 0, timed_out: false }));
  });
});
await new Promise((r) => hub.listen(join(dir, "hub.sock"), r));

const errLog = { text: "" }, ALL = [];
const clients = [];
async function server() {
  const transport = new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")], stderr: "pipe", env: { ...process.env,
    SAFARI_MCP_TEST_MODE: "1", SAFARI_MCP_TEST_SECURITY: security, SAFARI_MCP_AGENTS_DIR: join(dir, "agents"), SAFARI_MCP_AGENT_FILE: "",
    MASTER_AGENT_DIR: dir, SAFARI_MCP_PASSWORD_SUBMIT: "" } });
  const client = new Client({ name: "frames-smoke", version: "0" });
  await client.connect(transport);
  transport.stderr?.on("data", (d) => (errLog.text += d));
  clients.push(client);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const texts = r.content.filter((x) => x.type === "text").map((x) => x.text);
    const t = texts.filter((x) => !x.startsWith("[focus]")).join("\n"); // the focus guard's note is not part of the answer
    ALL.push(name + " " + JSON.stringify(args) + " => " + texts.join("\n"));
    if (process.env.SMOKE_TRACE) console.log("  >", name, JSON.stringify(args).slice(0, 100), "=>", t.slice(0, 200));
    return { t, isError: !!r.isError };
  };
  const ok = async (name, args) => { const r = await call(name, args); assert.ok(!r.isError, name + ": " + r.t); return r.t; };
  const fails = async (name, args, re) => { const r = await call(name, args); assert.ok(r.isError, name + " should have failed: " + r.t); assert.match(r.t, re); return r.t; };
  return { call, ok, fails };
}

const front = () => { try { return execFileSync("sh", ["-c", "lsappinfo info -only name $(lsappinfo front)"]).toString(); } catch { return ""; } };
const startedInSafari = /Safari/.test(front());
const fronts = new Set();
const sampler = setInterval(() => execFile("sh", ["-c", "lsappinfo info -only name $(lsappinfo front)"], (e, o) => { if (!e) fronts.add(o.trim()); }), 200);
const ps = psSampler(SECRETS);
const results = [];
// SMOKE_SAFARI_FRONT=1 is the other case, only for when nobody is at the Mac: it BRINGS SAFARI TO THE FRONT once the agent window exists
// (=agent: with the agent window as Safari's front window) and runs the sign-in checks with it there. A password that needed a key
// would fail them. The app that was in front gets the front back at the end.
const inFront = process.env.SMOKE_SAFARI_FRONT || "";
const appBefore = () => execFileSync("sh", ["-c", "lsappinfo info -only bundleid $(lsappinfo front)"]).toString().match(/="([^"]+)"/)?.[1];
const before = inFront && appBefore();
if (inFront && (await screenLocked())) {
  console.log("INCONCLUSIVE: the screen is locked: nothing can be put in front, and Safari gives no accessibility tree. Unlock the Mac and run again.");
  process.exit(2);
}
// SMOKE_ONLY=<regex> runs the checks it matches; SMOKE_STOP_IF_SAFARI=1 (someone is at the Mac) runs nothing more once Safari is frontmost
const only = new RegExp(process.env.SMOKE_ONLY || (inFront ? "^keychain fill|^secret_request|no secret" : ""));
const check = async (name, fn) => {
  if (!only.test(name)) return;
  if (process.env.SMOKE_STOP_IF_SAFARI === "1" && /Safari/.test(front() + [...fronts].join())) { results.push("FAIL " + name + ": not run, Safari is frontmost"); return console.log(results.at(-1)); }
  try {
    await fn();
    if (inFront && !name.startsWith("no secret")) assert.match(front(), /"Safari"/, "Safari was not in front: the check says nothing about that case");
    results.push("PASS " + name);
  }
  catch (e) { results.push("FAIL " + name + ": " + String(e.message).slice(0, 700)); }
  console.log(results.at(-1));
};

const a = await server();
const { ok, call, fails } = a;
let tab;
const open = async (url) => {
  if (!tab) {
    tab = (await ok("safari_open", { url })).split(" ")[0];
    if (inFront) {
      const wid = /agent window: (\d+)/.exec(await ok("safari_tabs"))[1];
      execFileSync("osascript", ["-e", 'tell application "Safari"', "-e", "activate",
        ...(inFront === "agent" ? ["-e", `set index of (first window whose id is ${wid}) to 1`] : []), "-e", "end tell"]);
    }
  } else {
    await new Promise((r) => setTimeout(r, 2000)); // the fixture forgets a filled password first (no Save Password offer on leaving)
    await ok("safari_open", { url, mode: "same_tab", tab });
  }
  await new Promise((r) => setTimeout(r, 900));
};
/** The top fixture with its iframe carrying role=none: WebKit then leaves the frame's web area out of the accessibility tree. */
const hiddenTop = (frameUrl, host) => fx.top(frameUrl, host) + "&role=none";
const roleOfFrame = async () => ok("safari_js", { code: "document.querySelector('iframe').getAttribute('role')", tab });
const reportedBy = async (host, inFrame) => {
  const elements = await ok("safari_elements", { frames: true, tab });
  assert.match(elements, new RegExp('"label":"Email or account","frame":"http://' + host.replace(/\./g, "\\.") + ':\\d+/frame-login\\.html"'), elements);
  if (!inFrame) return;
  const read = JSON.parse(await ok("safari_read", { frames: true, tab }));
  assert.match(read.frames.find((f) => f.frame.includes("//" + host + ":"))?.text || "", /Email or account/, JSON.stringify(read.frames));
};
/** What the fixture's innermost document says it holds. */
const state = async () => { await new Promise((r) => setTimeout(r, 300)); return JSON.parse(await ok("safari_js", { code: "window.__frame||null", tab })); };
const login = (host, mode) => fx.url(host, "frame-login.html" + (mode ? "?mode=" + mode : ""));
const fill = async (args = {}) => JSON.parse(await ok("keychain_fill_login", { tab, ...args }));
// what every prompt must say for itself (the schema insists)
const SAY = { label: "fixture password", belongs_to: "safari-mcp test fixture", after: "Types it into the fixture page" };
const request = async (target, kind = "password", typed = TYPED) => { answer = typed; return JSON.parse(await ok("secret_request", { ...SAY, kind, target: { type: "page", tab, ...target } })); };

try {
  const layouts = [
    // the shape of account.apple.com: another origin in an iframe with role=none
    ["hidden same-site frame (role=none)", () => hiddenTop(login("login.site.localhost")), false],
    ["hidden different-domain frame (role=none)", () => hiddenTop(login("id.other.localhost")), true],
    ["same-origin frame", () => fx.top(login("www.site.localhost")), false],
    ["same-site subdomain frame", () => fx.top(login("login.site.localhost")), false],
    ["different-domain frame", () => fx.top(login("id.other.localhost")), true],
    ["nested frames", () => fx.top(fx.top(login("id.other.localhost"), "wrap.third.localhost")), true],
    ["nested frames, same site inside another", () => fx.top(fx.top(login("login.site.localhost"), "wrap.third.localhost")), false],
    ["shadow DOM (closed root) in the page", () => login("www.site.localhost", "shadow"), false],
    ["shadow DOM inside a different-domain frame", () => fx.top(login("id.other.localhost", "shadow")), true],
  ];
  // the document that holds the form, by name: what every tool must report
  const holderOf = (name) => (name.includes("different-domain") || name === "nested frames" ? "id.other.localhost"
    : name === "same-origin frame" || name.startsWith("shadow DOM (") ? "www.site.localhost" : "login.site.localhost");
  // Nothing may raise Safari: every window that was above the agent window still is, and the frontmost app is the same one. The agent
  // window is put behind the others first (a window already on top would hide a raise), and leaving the page is part of each case: that is
  // when Safari offers to save a password.
  const onScreen = () => JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e",
    'ObjC.import("CoreGraphics");ObjC.import("Foundation");JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17,0))).filter(w=>w.kCGWindowLayer===0).map(w=>String(w.kCGWindowNumber)))']).toString());
  const quiet = async (what, act) => {
    const seen = ALL.length;
    const wid = /agent window: (\d+)/.exec(await ok("safari_tabs"))[1];
    execFileSync("osascript", ["-e", `tell application "Safari" to set index of (first window whose id is ${wid}) to (count of windows)`]);
    await new Promise((r) => setTimeout(r, 700));
    const stack = onScreen(), app = front(), over = stack.slice(0, stack.indexOf(wid));
    assert.ok(stack.includes(wid) && over.length, "no other window over the agent window: the check would say nothing");
    await act();
    await new Promise((r) => setTimeout(r, 2500));
    const now = onScreen();
    await ok("safari_tabs"); // a raise that came after the act is told with the next result
    for (const line of ALL.slice(seen).join("\n").split("\n").filter((l) => l.startsWith("[focus]"))) console.log("  (" + what + ") " + line);
    assert.equal(front(), app, what + ": the frontmost app changed");
    assert.deepEqual(over.filter((id) => now.includes(id) && now.indexOf(id) > now.indexOf(wid)), [], what + ": the agent window was raised over these windows");
  };
  for (const [name, kind, field, typed] of [["a text field", "text", "Email", "made-up@example.invalid"], ["a password", "password", "Password", TYPED]]) {
    await check("window stays behind: fill " + name + " in a hidden frame, then leave the page", async () => {
      await open(hiddenTop(login("id.other.localhost") + "?keep=1"));
      await quiet("the fill", async () => {
        const r = await request({ frame: "any", text: field }, kind, typed);
        assert.deepEqual([r.ok, r.filled], [true, true], JSON.stringify(r));
      });
      await quiet("leaving the page", () => ok("safari_open", { url: login("www.site.localhost") + "?left=" + kind, mode: "same_tab", tab }));
    });
  }

  for (const [name, url, third] of layouts) {
    const host = holderOf(name);
    await check("keychain fill, " + name, async () => {
      await open(url());
      asked.length = 0;
      answer = "ok";
      const user = third ? "other-user" : "site-user";
      const r = await fill();
      assert.deepEqual([r.ok, r.step, r.filled, r.host], [true, "both", ["username", "password"], host], JSON.stringify(r));
      assert.equal(asked.length, third ? 1 : 0, "the owner is asked exactly for another site's frame");
      if (third) assert.match(asked[0].command, /^# APPROVE\? .*other-user.*\n# on the page http:\/\/www\.site\.localhost|^# APPROVE\?[^\n]*from http:\/\/id\.other\.localhost:\d+\n# on the page http:\/\/www\.site\.localhost:\d+\n# WARNING/);
      const s = await state();
      assert.deepEqual([s.user, s.pass, s.passHash], [user, PW.length, hash(PW)]);
      assert.ok(s.passInputs > 0, "the page must get an input event for the password, or it never learns the value");
    });
    await check("secret_request, " + name, async () => {
      await open(url());
      asked.length = 0;
      const r = await request({ frame: "any", text: "Password" });
      assert.deepEqual([r.ok, r.filled, r.host], [true, true, host], JSON.stringify(r));
      assert.match(asked[0].command, new RegExp("^# Types it into the frame from http://" + r.host.replace(/\./g, "\\.") + ":\\d+\\n# on the page http://"));
      assert.equal(/WARNING/.test(asked[0].command), third);
      const s = await state();
      assert.deepEqual([s.passHash, s.passInputs > 0], [hash(TYPED), true]);
    });
    await check("read and click, " + name, async () => {
      await open(url());
      await reportedBy(host, url().includes("frame-top"));
      await ok("safari_click", { frame: host, text: "Continue", tab });
      assert.equal((await state()).clicks, 1);
    });
  }

  // The shape of account.apple.com: the form in another origin's iframe that has role=none. No password here (mode=two shows the
  // username step alone), so these checks do not depend on which app is frontmost.
  for (const [name, holder, third, mode] of [
    ["hidden same-site frame (role=none)", "login.site.localhost", false, "two"],
    ["hidden different-domain frame (role=none)", "id.other.localhost", true, "two"],
    ["shadow DOM inside a hidden frame", "id.other.localhost", true, "shadow"],
  ]) {
    const url = () => hiddenTop(login(holder, mode));
    await check("reports the frame's own address, " + name, async () => {
      await open(url());
      await reportedBy(holder, true);
      asked.length = 0;
      const r = await request({ frame: "any", text: "Email" }, "text", "made-up@example.invalid");
      assert.deepEqual([r.ok, r.filled, r.host], [true, true, holder], JSON.stringify(r));
      assert.match(asked[0].command, new RegExp("^# Types it into the frame from http://" + holder.replace(/\./g, "\\.") + ":\\d+\\n# on the page http://www\\.site"));
      assert.equal(/WARNING/.test(asked[0].command), third);
      assert.equal((await state()).user, "made-up@example.invalid");
      assert.equal(await roleOfFrame(), "none", "the page gets its attribute back");
    });
    if (mode === "two") await check("keychain fill, username step, " + name, async () => {
      await open(url() + "&n=1");
      asked.length = 0; answer = "ok";
      const r = await fill();
      assert.deepEqual([r.ok, r.filled, r.host], [true, ["username"], holder], JSON.stringify(r));
      assert.equal(asked.length, third ? 1 : 0, "the owner is asked exactly for another site's frame");
      if (third) assert.match(asked[0].command, /^# APPROVE\?[^\n]*from http:\/\/id\.other\.localhost:\d+\n/);
      assert.equal((await state()).user, third ? "other-user" : "site-user");
      await ok("safari_click", { frame: holder, text: "Continue", tab });
      assert.equal((await state()).clicks, 1);
    });
  }

  // a hidden frame inside another origin's frame: the outer page cannot reach it, so its address stays unknown
  for (const [name, mode] of [["hidden frame inside another origin's frame", "two"], ["shadow DOM in a hidden frame inside another origin's frame", "shadow"]]) {
    await check("nothing filled: " + name, async () => {
      await open(fx.top(hiddenTop(login("id.other.localhost", mode), "wrap.third.localhost")));
      asked.length = 0; answer = "ok";
      await fails("keychain_fill_login", { tab }, /cannot be established/);
      await fails("secret_request", { ...SAY, kind: "text", target: { type: "page", tab, frame: "any", text: "Email" } }, /cannot be established/);
      assert.equal(asked.length, 0, "the owner is not asked about an address nobody knows");
      assert.match(await ok("safari_elements", { frames: true, tab }), /"label":"Email or account","frame":"\(unknown document\)"/);
      assert.equal((await state())?.user ?? "", "");
    });
  }

  await check("keychain fill, form in the page itself (page script)", async () => {
    await open(login("www.site.localhost"));
    asked.length = 0;
    const r = await fill();
    assert.deepEqual([r.ok, r.filled, asked.length], [true, ["username", "password"], 0], JSON.stringify(r));
    assert.equal((await state()).passHash, hash(PW));
  });

  await check("not approved: nothing typed into another site's frame", async () => {
    await open(fx.top(login("id.other.localhost")));
    for (const typed of [null, "no"]) {
      answer = typed;
      const r = await fill();
      assert.deepEqual([r.ok, r.status], [false, "not_approved"], JSON.stringify(r));
      assert.equal((await state()).pass, 0);
    }
    answer = null;
    const r = JSON.parse(await ok("secret_request", { ...SAY, target: { type: "page", tab, frame: "any", text: "Password" } }));
    assert.equal(r.status, "cancelled");
    assert.equal((await state()).pass, 0);
  });

  await check("saved login of the page's site into a third-party frame, after approval", async () => {
    // no login saved for third.localhost: the site's own is offered, and the approval names the frame
    await open(fx.top(login("pay.third.localhost")));
    asked.length = 0; answer = "ok";
    const r = await fill();
    assert.equal(r.account, "site-user");
    assert.match(asked[0].command, /pay\.third\.localhost/);
    assert.equal((await state()).passHash, hash(PW));
  });

  await check("two-step: username, then password (frame)", async () => {
    await open(fx.top(login("login.site.localhost", "two")));
    const one = await fill({ submit: true });
    assert.deepEqual([one.step, one.filled, one.submitted], ["username", ["username"], "click"], JSON.stringify(one));
    let s = await state();
    assert.deepEqual([s.step, s.user, s.pass], [2, "site-user", 0]);
    const two = await fill();
    assert.deepEqual([two.step, two.filled], ["password", ["password"]], JSON.stringify(two));
    assert.equal((await state()).passHash, hash(PW));
  });

  for (const [name, url] of [["in a different-domain frame", () => fx.top(login("id.other.localhost", "otp"))], ["in the page", () => login("www.site.localhost", "otp")]]) {
    await check("split one-time-code boxes " + name, async () => {
      for (const target of [{ boxes: 6, text: "Digit 1" }, { boxes: 6 }]) {
        await open(url() + "&n=" + (target.text ? 1 : 2));
        const r = await request({ ...target, frame: "any" }, "otp", CODE);
        assert.equal(r.ok, true, JSON.stringify(r));
        const s = await state();
        assert.deepEqual([s.code, s.codeHash], [6, hash(CODE)]);
      }
      await open(url() + "&n=3");
      const r = await request({ boxes: 6 }, "otp", "12");
      assert.equal(r.status, "refused");
      assert.equal((await state()).code, 0);
    });
  }

  await check("click: a disabled button is an error, a dead one is reported", async () => {
    await open(login("www.site.localhost"));
    await fails("safari_click", { text: "Publish changes", tab }, /is disabled: nothing was clicked/);
    assert.match(await ok("safari_click", { text: "Dead button", tab }), /showed no change/);
    assert.match(await ok("safari_click", { text: "Greyed", tab }), /aria-disabled/);
    assert.doesNotMatch(await ok("safari_click", { selector: "#next", tab }), /warning/);
  });

  await check("native key into a frame: not reported as lost", async () => {
    await open(fx.top(login("login.site.localhost")));
    await ok("safari_click", { frame: "login.site.localhost", text: "Email or account", tab });
    await ok("safari_js", { code: "document.getElementById('login').focus()", tab });
    const r = await call("safari_native_key", { key: "Tab", tab });
    if (r.isError) assert.doesNotMatch(r.t, /did not reach the page/);
    else assert.match(r.t, /inside a frame|in the background/);
  });

  await check("close tab: a native sheet over the window is cancelled, and the tab is really gone", async () => {
    const extra = (await ok("safari_open", { url: fx.url("www.site.localhost", "frame-top.html?file=1&frame=about:blank"), foreground: true })).split(" ")[0];
    await ok("safari_click", { frame: "www.site.localhost", text: "Attach a file", tab: extra });
    await new Promise((r) => setTimeout(r, 1500));
    assert.match(await ok("safari_close_tab", { tab: extra }), /^closed \(a native Safari sheet.*cancelled it\)$/);
    assert.doesNotMatch(await ok("safari_tabs"), /file=1/);
  });

  const b = await server();
  await check("two sessions: own windows, no cross-talk", async () => {
    await open(login("www.site.localhost") + "?mine=a");
    const other = (await b.ok("safari_open", { url: login("www.site.localhost") + "?mine=b" })).split(" ")[0];
    const tabs = await ok("safari_tabs");
    assert.match(tabs, /mine=b.*another session's agent window/);
    await fails("safari_read", { tab: "url:mine=b" }, /No Safari tab matches/);
    const ref = /^(\d+:\d+)\b.*mine=b/m.exec(tabs)[1];
    await fails("keychain_fill_login", { tab: ref }, /another session's agent window/);
    await fails("secret_request", { ...SAY, target: { type: "page", tab: ref, selector: "#pass" } }, /another session's agent window/);
    assert.match(await b.ok("safari_js", { code: "location.search" }), /mine=b/);
    assert.match(await ok("safari_js", { code: "location.search", tab }), /mine=a/);
    await b.ok("safari_window", { action: "close" });
  });

  const { hits, samples } = ps.stop();
  await check("no secret in results, server log or ps", async () => {
    const all = ALL.join("\n") + errLog.text + JSON.stringify(asked);
    assert.deepEqual(SECRETS.flatMap(secretForms).filter((f) => f.length >= 6 && all.includes(f)), []);
    assert.deepEqual(hits, []);
    assert.ok(samples > 20);
  });
  await check("Safari never became frontmost", async () => {
    if (!startedInSafari) assert.ok(![...fronts].some((f) => /"Safari"/.test(f)), [...fronts].join(" "));
  });
} finally {
  clearInterval(sampler);
  ps.stop();
  await new Promise((r) => setTimeout(r, 2000)); // as before leaving a page: nothing left in a password field
  for (const c of clients) {
    await c.callTool({ name: "safari_window", arguments: { action: "close" } }).catch(() => {});
    await c.close().catch(() => {});
  }
  hub.close();
  fx.close();
  rmSync(dir, { recursive: true, force: true });
  if (before && !["com.apple.Safari", "com.apple.loginwindow"].includes(before)) execFileSync("open", ["-b", before]);
}
const failed = results.filter((r) => r.startsWith("FAIL"));
console.log(results.length - failed.length + "/" + results.length + " passed" + (inFront ? " (with Safari frontmost)" : startedInSafari ? " (Safari was frontmost at start: focus check uninformative)" : ""));
process.exit(failed.length ? 1 : 0);
