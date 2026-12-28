import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { parseTab, pageLoaded, pageNote, wrapJs, parseResult, truncate, hint, focusRefusal, USER_AWAY_SECONDS, backgroundPresses, USER_STEP_JS, USER_STEP_NOTE, frameDecision, frameLoginPlan, pickFrameField, pickFrameBoxes, pickFrameButton, pickFrameControl, screenIsLocked, DIALOG_LOCKED, rowsOfPage, frameElements, frameText, approvalCommand, approvedAnswer, UNKNOWN_DOCUMENT, raisedNote } from "../lib.mjs";

test("parseTab: front by default, so a missing tab never targets a random one", () => {
  assert.deepEqual(parseTab(undefined), { mode: "front", needle: "" });
  assert.deepEqual(parseTab("front"), { mode: "front", needle: "" });
});
test("parseTab: url:, title:, window:tab and bare fragment", () => {
  assert.deepEqual(parseTab("url:resend.com"), { mode: "url", needle: "resend.com" });
  assert.deepEqual(parseTab("title:Dashboard"), { mode: "title", needle: "Dashboard" });
  assert.deepEqual(parseTab("2:5"), { mode: "idx", needle: "2:5" });
  assert.deepEqual(parseTab("agent:3"), { mode: "agent", needle: "3" });
  assert.deepEqual(parseTab("play.google.com"), { mode: "url", needle: "play.google.com" });
});
test("parseTab: agent:<n> is never read as a user window:tab or a URL fragment, so agent refs cannot hit the user's tabs", () => {
  assert.equal(parseTab("agent:1").mode, "agent");
  assert.equal(parseTab("agent:x").mode, "url");
  assert.equal(parseTab("1:agent").mode, "url");
});
test("wrapJs: expression result is JSON-wrapped and undefined becomes null", () => {
  const run = (code, o) => parseResult(vm.runInNewContext(wrapJs(code, o), sandbox()));
  assert.equal(run("1+2"), 3);
  assert.equal(run("undefined"), null);
  assert.deepEqual(run("var a=[1,2];return {a:a}", { statements: true }), { a: [1, 2] });
});
test("wrapJs: page exceptions come back as errors, not crashes", () => {
  assert.throws(() => parseResult(vm.runInNewContext(wrapJs("null.x"), sandbox())), /Page script error/);
});
test("parseResult: Safari 'missing value' (page navigated mid-script) is a clear error", () => {
  assert.throws(() => parseResult("missing value"), /Unexpected result/);
});
test("truncate marks cut output so the model knows it is partial", () => {
  assert.match(truncate("x".repeat(30), 10), /truncated 20 chars/);
  assert.equal(truncate("short", 10), "short");
});
test("hint: tells the user how to enable JS from Apple Events", () => {
  assert.match(hint("Allow JavaScript from Apple Events"), /Develop/);
  assert.equal(hint("other"), "");
});
// minimal DOM stand-in: enough for HELPERS to load (it only defines functions)
function sandbox() { return { document: {}, getComputedStyle() {}, PointerEvent: class {}, MouseEvent: class {}, KeyboardEvent: class {}, Event: class {}, HTMLTextAreaElement: {}, HTMLSelectElement: {}, HTMLInputElement: {}, JSON, String }; }

import { wrapJsAsync, pollJs, needsAsync, KEY_CODES, HELPERS } from "../lib.mjs";

test("needsAsync detects await", () => {
  assert.equal(needsAsync("await fetch('/x')"), true);
  assert.equal(needsAsync("return document.title"), false);
});

test("wrapJsAsync parks the promise result on window and returns immediately", () => {
  const code = wrapJsAsync("return 1", "jx");
  assert.match(code, /window\.__smcp\[id\]/);
  assert.match(code, /async function/);
  assert.match(pollJs("jx"), /pending:true/);
});

test("HELPERS can resolve an input from a label or wrapper (fieldFor)", () => {
  assert.match(HELPERS, /fieldFor:function/);
  assert.match(HELPERS, /is not a text field and contains none/);
});

test("native key table covers the keys the tool documents", () => {
  for (const k of ["return", "tab", "space", "escape", "delete", "left", "right", "down", "up"]) assert.equal(typeof KEY_CODES[k], "number", k);
});

test("hint explains the Accessibility permission for native keys", () => {
  assert.match(hint("execution error: System Events got an error: osascript is not allowed to send keystrokes. (1002)"), /Accessibility/);
});

import { chunkString, uploadPathProblem, mimeFor } from "../lib.mjs";

test("uploadPathProblem: credential stores and key files never reach a website, even when the name looks harmless", () => {
  for (const p of ["/Users/q/.ssh/config", "/Users/q/.aws/credentials", "/Users/q/.config/gh/hosts.yml", "/Users/q/.codex/auth.json",
    "/Users/q/app/.env", "/Users/q/app/.env.production", "/Users/q/id_ed25519", "/Users/q/cert.PEM", "/etc/hosts", "/private/etc/passwd"])
    assert.ok(uploadPathProblem(p), p);
});
test("uploadPathProblem: ordinary files and relative paths", () => {
  assert.equal(uploadPathProblem("/Users/q/Desktop/photo.png"), null);
  assert.equal(uploadPathProblem("/Users/q/Projects/env/readme.md"), null);
  assert.match(uploadPathProblem("photo.png"), /absolute/);
});
test("chunkString: pieces rejoin to the original and stay under the argv limit", () => {
  const s = "A".repeat(700001);
  const parts = chunkString(s, 300000);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 300000));
  assert.equal(parts.join(""), s);
  assert.deepEqual(chunkString(""), [""]);
});
test("mimeFor: known extension, case-insensitive, and a safe default", () => {
  assert.equal(mimeFor("a.PNG"), "image/png");
  assert.equal(mimeFor("noext"), "application/octet-stream");
});

import { riskyControl, goalRequest, readGoalAnswer, GOAL_SNAPSHOT_JS } from "../lib.mjs";

test("riskyControl: a model-driven click on delete/merge/pay needs the goal to name it, so a vague goal cannot destroy data", () => {
  assert.equal(riskyControl("Delete repository", "open the settings page"), "delete");
  assert.equal(riskyControl("Merge pull request", "check the CI status"), "merge");
  assert.equal(riskyControl("Merge pull request", "merge the pull request"), null);
  assert.equal(riskyControl("Save changes", "save the form"), null);
});
test("goalRequest: one noul for 'met', one choice whose options are the listed controls plus none", () => {
  const snap = { url: "https://x.test/a", title: "T", text: "hi", items: [{ i: 3, kind: "control", label: "Save" }, { i: 5, kind: "field", label: "Title" }] };
  const req = goalRequest({ goal: "save", text: "abc", snap, history: [] });
  assert.equal(req.questions.met.type, "noul");
  assert.deepEqual(Object.keys(req.questions.next.criteria), ["none", "c3", "c5"]);
  assert.equal(req.state.textToType, "abc");
  assert.equal(goalRequest({ goal: "g", snap, history: [] }).state.textToType, undefined);
});
test("readGoalAnswer: maps the chosen option back to the listed control; none is null", () => {
  const items = [{ i: 3, kind: "control", label: "Save" }];
  const resp = (choice) => ({ answers: { met: { noul: 0.1 }, next: { choice, confidence: 0.9 } } });
  assert.equal(readGoalAnswer(resp("c3"), items).pick.label, "Save");
  assert.equal(readGoalAnswer(resp("none"), items).pick, null);
});
test("GOAL_SNAPSHOT_JS never reads field values: typed secrets must not be sent to the model", () => {
  assert.doesNotMatch(GOAL_SNAPSHOT_JS, /\.value/);
  assert.match(GOAL_SNAPSHOT_JS, /password/);
});
test("pageLoaded: a new tab's initial about:blank is complete but is not the page we opened, so safari_open must keep waiting (batch goal ran on a blank page)", () => {
  assert.equal(pageLoaded("complete", "about:blank", "https://github.com/x"), false);
  assert.equal(pageLoaded("loading", "https://github.com/x", "https://github.com/x"), false);
  assert.equal(pageLoaded("complete", "https://github.com/x", "https://github.com/x"), true);
  assert.equal(pageLoaded("complete", "about:blank", "about:blank"), true);
});
test("pageNote: a stop on about:blank says so, so it is not read as 'the page has no such control'", () => {
  assert.match(pageNote({ url: "about:blank", title: "", items: [] }), /blank page: not loaded yet\?.*0 control\(s\)/);
  assert.match(pageNote({ url: "https://github.com/x", title: "PR", items: [{}, {}] }), /https:\/\/github\.com\/x \| "PR" \| 2 control\(s\)/);
  assert.doesNotMatch(pageNote({ url: "https://github.com/x", title: "PR", items: [] }), /blank page/);
});
test("GOAL_SNAPSHOT_JS reports about:blank as itself, not 'nullblank' (opaque origin)", () => {
  const run = (loc) => vm.runInNewContext(`(function(){${HELPERS};${GOAL_SNAPSHOT_JS}})()`, { location: loc, document: { title: "", body: { innerText: "" }, querySelectorAll: () => [] }, getComputedStyle: () => ({}) });
  assert.equal(run({ origin: "null", protocol: "about:", pathname: "blank" }).url, "about:blank");
  assert.equal(run({ origin: "https://a.test", protocol: "https:", pathname: "/p" }).url, "https://a.test/p");
});

import { isBrowserShortcut, isGoogleEditorUrl, EDITOR_JS } from "../lib.mjs";

test("isBrowserShortcut: Cmd+Home/Up/Left/L/T/W would hit Safari's own chrome (Cmd+Home navigated Safari away from the Doc), so a real keystroke must refuse them", () => {
  for (const k of ["Home", "Up", "Left", "End", "L", "t", "w", "[", "1"]) assert.equal(isBrowserShortcut(k, ["command"]), true, k);
  assert.equal(isBrowserShortcut("a", ["command", "control"]), true);
});

test("isBrowserShortcut: plain keys and non-command combos are not browser shortcuts", () => {
  assert.equal(isBrowserShortcut("Home", []), false);
  assert.equal(isBrowserShortcut("Down", ["shift"]), false);
  assert.equal(isBrowserShortcut("a", ["command"]), false);
});

test("isGoogleEditorUrl: real keystrokes are refused only in Docs/Sheets/Slides editors", () => {
  assert.equal(isGoogleEditorUrl("https://docs.google.com/document/d/abc/edit?tab=t.0"), true);
  assert.equal(isGoogleEditorUrl("https://docs.google.com/spreadsheets/d/abc/edit"), true);
  assert.equal(isGoogleEditorUrl("https://docs.google.com/forms/d/abc"), false);
  assert.equal(isGoogleEditorUrl("https://example.com/document/x"), false);
});

test("HELPERS: editing layer is part of the injected helpers and parses; tap sends real coordinates (a click at 0,0 put Docs' caret on the wrong line)", () => {
  assert.doesNotThrow(() => new Function(HELPERS));
  for (const fn of ["select", "placeCaret", "insertText", "keyDefault", "docsPlace", "docsEdit", "docsLines", "keyDocs", "target"]) assert.match(EDITOR_JS, new RegExp(`H\\.${fn}=`), fn);
  assert.match(HELPERS, /clientX:x,clientY:y/);
});

test("HELPERS: Docs edits verify where the caret landed and refuse to edit the wrong line", () => {
  assert.match(EDITOR_JS, /caret landed on line/);
  assert.match(EDITOR_JS, /nothing was edited/);
});


// ---------- saved logins and secret requests ----------
import { hostOf, siteKey, isLocalHost, loginHostDecision, pageDestinationDecision, actionDecision, asciiJs, toAsciiJs, appleScriptString, secretForms, redact, securityQuote, addInternetPasswordLine, parsePasswordLine, parseKeychainDump, loginFillJs, LOGIN_PROBE_JS } from "../lib.mjs";

test("hostOf: hosts, URLs with path/port/userinfo, and junk", () => {
  assert.equal(hostOf("https://Delta.example.com/settings/user_1"), "delta.example.com");
  assert.equal(hostOf("id1.cloud.huawei.com:8443"), "id1.cloud.huawei.com");
  assert.equal(hostOf("https://user:pw@example.com./x"), "example.com");
  assert.equal(hostOf(""), ""); assert.equal(hostOf("not a host"), ""); assert.equal(hostOf(undefined), "");
});
test("siteKey: eTLD+1 incl. multi-label and private suffixes; IPs and bare suffixes only equal themselves", () => {
  assert.equal(siteKey("id1.cloud.huawei.com"), "huawei.com");
  assert.equal(siteKey("a.b.example.co.uk"), "example.co.uk");
  assert.equal(siteKey("me.github.io"), "me.github.io");
  assert.notEqual(siteKey("me.github.io"), siteKey("evil.github.io"));
  assert.equal(siteKey("127.0.0.1"), "127.0.0.1");
  assert.equal(siteKey("co.uk"), "co.uk");
  assert.equal(siteKey("localhost"), "localhost");
});
test("loginHostDecision: same site fills (subdomain either way), everything else is refused with the hosts named", () => {
  const ok = (page, server) => loginHostDecision({ pageUrl: page, server });
  assert.equal(ok("https://id1.cloud.huawei.com/login", "huawei.com").ok, true);
  assert.equal(ok("https://huawei.com/", "id1.cloud.huawei.com").ok, true);
  assert.equal(ok("https://www.delta.example.com/", "https://delta.example.com/settings/user_x").ok, true);
  for (const page of ["https://huawei.com.evil.com/", "https://evilhuawei.com/", "https://huawei.co/", "https://evil.com/huawei.com", "https://evil.com/?u=huawei.com", "https://huawei.com@evil.com/", "https://xn--huawei-xyz.com/"]) {
    const r = ok(page, "huawei.com");
    assert.equal(r.ok, false, page);
    assert.match(r.reason, /huawei\.com but the page is on /, page);
  }
  assert.equal(ok("https://evil.github.io/", "me.github.io").ok, false, "github.io is a public suffix: users are different sites");
  assert.equal(ok("https://10.0.0.5/", "10.0.0.6").ok, false);
  assert.equal(ok("https://10.0.0.5/", "10.0.0.5").ok, true);
});
test("loginHostDecision: https only; localhost only in test mode, exact host, and never with a reason that carries the account", () => {
  const r = loginHostDecision({ pageUrl: "http://huawei.com/", server: "huawei.com" });
  assert.equal(r.ok, false); assert.match(r.reason, /not https/);
  assert.equal(loginHostDecision({ pageUrl: "ftp://huawei.com/", server: "huawei.com" }).ok, false);
  assert.equal(loginHostDecision({ pageUrl: "http://localhost:8080/", server: "localhost" }).ok, false);
  assert.equal(loginHostDecision({ pageUrl: "https://localhost/", server: "localhost" }).ok, false);
  assert.equal(loginHostDecision({ pageUrl: "http://localhost:8080/", server: "localhost", allowLocalhost: true }).ok, true);
  assert.equal(loginHostDecision({ pageUrl: "http://127.0.0.1:8080/", server: "localhost", allowLocalhost: true }).ok, false, "127.0.0.1 is not localhost");
  assert.equal(loginHostDecision({ pageUrl: "http://evil.com/", server: "localhost", allowLocalhost: true }).ok, false, "plain http stays refused for real hosts");
  assert.equal(loginHostDecision({ pageUrl: "garbage", server: "x.com" }).ok, false);
  assert.equal(isLocalHost("a.localhost"), true); assert.equal(isLocalHost("localhost.evil.com"), false);
});
test("actionDecision: the form must post to the page's own site over https", () => {
  const d = (actionUrl, o) => actionDecision({ pageUrl: "https://id1.cloud.huawei.com/login", actionUrl, ...o });
  assert.equal(d("https://id1.cloud.huawei.com/post").ok, true);
  assert.equal(d("https://login.huawei.com/post").ok, true);
  assert.equal(d(null).ok, true);
  assert.match(d("https://evil.com/steal").reason, /posts to evil\.com but the page is on id1\.cloud\.huawei\.com/);
  assert.match(d("http://id1.cloud.huawei.com/post").reason, /not https/);
  assert.equal(d("javascript:void(0)").ok, false);
  assert.equal(d("invalid:").ok, false);
});
test("pageDestinationDecision: https page only", () => {
  assert.equal(pageDestinationDecision({ pageUrl: "https://example.com/x" }).pageHost, "example.com");
  assert.equal(pageDestinationDecision({ pageUrl: "http://example.com/x" }).ok, false);
  assert.equal(pageDestinationDecision({ pageUrl: "http://localhost:1/" }).ok, false);
  assert.equal(pageDestinationDecision({ pageUrl: "http://localhost:1/", allowLocalhost: true }).ok, true);
});

const TRICKY = ["p\"w\\d $x é", "deadbeef", "a b'c", "日本語パス", "back\\slash\\134", "line\u2028sep", "</script><b>", "emoji-😀-end", "x".repeat(40), "%41&=+/"];
test("redact: every spelling of a secret is removed (raw, JSON, JS, AppleScript, URL, base64, hex)", () => {
  for (const s of TRICKY) {
    const forms = [s, JSON.stringify(s), asciiJs(s), appleScriptString(s), appleScriptString(asciiJs(s)), encodeURIComponent(s), Buffer.from(s).toString("base64"), Buffer.from(s).toString("base64url"), Buffer.from(s).toString("hex"), Buffer.from(s).toString("hex").toUpperCase()];
    for (const f of forms) {
      const out = redact("before " + f + " after", [s]);
      assert.ok(!out.includes(f) || f.length < 3, "form survived: " + JSON.stringify(f) + " of " + JSON.stringify(s));
      assert.match(out, /^before .*after$/);
    }
  }
  assert.equal(redact("nothing here", ["secret1"]), "nothing here");
  assert.equal(redact("abc", [""]), "abc");
  assert.equal(redact("tok123 tok123", ["tok123"]), "[redacted] [redacted]");
});
test("asciiJs / toAsciiJs: pure ASCII that evaluates back to the exact secret", () => {
  for (const s of TRICKY) {
    const lit = asciiJs(s);
    assert.ok(/^[\x20-\x7e]*$/.test(lit), "not ASCII: " + lit);
    assert.equal(vm.runInNewContext(lit), s);
  }
  assert.ok(/^[\x00-\x7f]*$/.test(toAsciiJs("var a='é日😀'")));
  assert.equal(vm.runInNewContext(toAsciiJs("'é日😀'")), "é日😀");
});
test("appleScriptString: escapes quotes, backslashes and line breaks", () => {
  assert.equal(appleScriptString('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
});
test("securityQuote / addInternetPasswordLine: one line for security -i; items prompt the user unless a test keychain says otherwise", () => {
  assert.equal(securityQuote('a"b\\c'), '"a\\"b\\\\c"');
  assert.throws(() => securityQuote("a\nb"), /line break/);
  const line = addInternetPasswordLine({ server: "huawei.com", account: "me@x.com", password: "pw 1", label: "L" });
  assert.match(line, /^add-internet-password -U -s "huawei\.com" -a "me@x\.com" -l "L" -r htps -T "" -w "pw 1"\n$/);
  assert.ok(!/-T/.test(addInternetPasswordLine({ server: "a.com", account: "u", password: "p", trustSecurity: true })));
  assert.match(addInternetPasswordLine({ server: "a.com", account: "u", password: "p", keychain: "/tmp/k db" }), / "\/tmp\/k db"\n$/);
  assert.equal(line.split("\n").length, 2, "exactly one command line");
});
test("parsePasswordLine: hex form (anything not plain), plain form, octal escapes, absent", () => {
  assert.equal(parsePasswordLine('keychain: x\npassword: 0x7022775C6420247820C3A9  "p"w\\134d $x \\303\\251"\n'), "p\"w\\d $x é");
  assert.equal(parsePasswordLine('password: "deadbeef"\n'), "deadbeef");
  assert.equal(parsePasswordLine('password: "a\\134b"\n'), "a\\b");
  assert.equal(parsePasswordLine("password: \n"), "");
  assert.equal(parsePasswordLine("no secret here"), null);
});
const DUMP = [
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"', "version: 512", 'class: "genp"', "attributes:", '    "acct"<blob>="Chrome"', '    "svce"<blob>="Chrome Safe Storage"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"', "version: 512", 'class: "inet"', "attributes:", '    0x00000007 <blob>="design.example.com (me@x.com)"',
  '    "acct"<blob>="me@x.com"', '    "path"<blob>=<NULL>', '    "ptcl"<uint32>="htps"', '    "srvr"<blob>="design.example.com"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"', "version: 512", 'class: "inet"', "attributes:", '    "acct"<blob>=0x68C3A96C6F  "h\\303\\251lo"', '    "ptcl"<uint32>=0x00000000 ', '    "srvr"<blob>="https://delta.example.com/settings/u_1"',
  'keychain: "/Users/x/Library/Keychains/login.keychain-db"', "version: 512", 'class: "inet"', "attributes:", '    "acct"<blob>=<NULL>', '    "srvr"<blob>="nobody.example"',
].join("\n");
test("parseKeychainDump: internet logins only, hex-encoded blobs decoded, items without account dropped, no password field exists", () => {
  const items = parseKeychainDump(DUMP);
  assert.deepEqual(items.map((i) => [i.host, i.account, i.protocol]), [["design.example.com", "me@x.com", "htps"], ["delta.example.com", "hélo", null]]);
  assert.equal(items[1].server, "https://delta.example.com/settings/u_1");
  assert.equal(items[0].label, "design.example.com (me@x.com)");
  assert.ok(!Object.keys(items[0]).some((k) => /pass|secret/i.test(k)));
});
test("page-side scripts: the secret appears only as one ASCII string literal, and the probe carries no value", () => {
  for (const pw of TRICKY) {
    const code = toAsciiJs(wrapJs(loginFillJs({ host: "a.com", protocol: "https:", step: "both", formAction: "https://a.com/x", user: "me", password: pw, submit: true }), { statements: true }));
    assert.ok(/^[\x00-\x7f]*$/.test(code));
    assert.equal(code.split(asciiJs(pw)).length, 2, "the secret literal appears exactly once: " + pw);
  }
  assert.ok(!/\.value/.test(LOGIN_PROBE_JS), "the probe must not read field values");
});

test("focusRefusal: refused while the user is at the Mac or idle time is unknown, naming the background route", () => {
  for (const idle of [0, 3, USER_AWAY_SECONDS - 1, NaN, undefined]) {
    const why = focusRefusal("raising a Safari window", idle, "use the virtual display");
    assert.match(why, /^Refused: raising a Safari window/);
    assert.match(why, /Background route: use the virtual display$/);
  }
  assert.equal(focusRefusal("x", USER_AWAY_SECONDS, "y"), null);
  assert.equal(focusRefusal("x", Infinity, "y"), null);
});
test("backgroundPresses: named keys and letters only, capitals get shift, repeat is capped", () => {
  assert.deepEqual(backgroundPresses("Enter", ["shift"], 1), [{ code: 36, modifiers: ["shift"] }]);
  for (const m of ["command", "control"]) assert.equal(backgroundPresses("a", [m], 1), null);
  assert.deepEqual(backgroundPresses("aB", [], 1), [{ code: 0, modifiers: [], char: "a" }, { code: 11, modifiers: ["shift"], char: "B" }]);
  assert.equal(new Set([..."abcdefghijklmnopqrstuvwxyz0123456789"].map((c) => backgroundPresses(c, [], 1)[0].code)).size, 36);
  assert.equal(backgroundPresses("Down", [], 500).length, 50);
  for (const k of ["a b", "é", "!", ""]) assert.equal(backgroundPresses(k, [], 1), null);
});

test("USER_STEP_JS: true only for a visible, usable sign-in or code field", () => {
  const field = (w, extra = {}) => ({ getBoundingClientRect: () => ({ width: w, height: w }), disabled: false, vis: "visible", ...extra });
  const run = (fields) => vm.runInNewContext("(function(){" + USER_STEP_JS + "})()", { document: { querySelectorAll: () => fields }, getComputedStyle: (e) => ({ visibility: e.vis }) });
  assert.equal(run([]), false);
  assert.equal(run([field(0), field(10, { disabled: true }), field(10, { vis: "hidden" })]), false);
  assert.equal(run([field(0), field(10)]), true);
  assert.match(USER_STEP_NOTE, /safari_window action=show.*action=done/);
});

// ---------- frames, shadow roots, the locked screen ----------
const PAGE = "https://shop.example.com/cart", SAME = "https://login.example.com/f", OTHER = "https://id.vendor.net/f";
let n = 0;
const row = (label, frames, role = "AXTextField", extra = {}) => ({ i: n++, role, subrole: "", label, frames, ...extra });
const user = (f) => row("Email or account", f), pass = (f) => row("Password", f, "AXTextField", { subrole: "AXSecureTextField" });
const btn = (label, f) => row(label, f, "AXButton");

test("frameDecision: https all the way or refused; an unverifiable document is refused", () => {
  const ok = frameDecision({ frames: [PAGE, SAME] });
  assert.deepEqual([ok.ok, ok.thirdParty, ok.origin, ok.host], [true, false, "https://login.example.com", "login.example.com"]);
  for (const frames of [[PAGE, "http://login.example.com/f"], ["http://shop.example.com/", SAME], [PAGE, "about:srcdoc"], [PAGE, "data:text/html,x"], [PAGE, ""], [PAGE, "http://ads.net/", SAME], []])
    assert.equal(frameDecision({ frames }).ok, false, JSON.stringify(frames));
  assert.equal(frameDecision({ frames: [PAGE, "about:blank", SAME] }).ok, true, "an about:blank wrapper takes its parent's origin");
});

test("frameDecision: another site than the page or than expected is thirdParty (shown to the owner), not refused", () => {
  assert.equal(frameDecision({ frames: [PAGE, OTHER] }).thirdParty, true);
  assert.equal(frameDecision({ frames: [PAGE, OTHER], expected: "vendor.net" }).thirdParty, true, "naming the frame does not waive the approval: it is still not the page's site");
  assert.equal(frameDecision({ frames: [PAGE, SAME], expected: "vendor.net" }).thirdParty, true);
  assert.equal(frameDecision({ frames: [PAGE, "https://x.github.io/"], expected: "y.github.io" }).thirdParty, true);
  assert.equal(frameDecision({ frames: [PAGE], expected: "vendor.net" }).ok, false, "the page's own document never takes another site's secret");
});

test("frameLoginPlan: both steps, two-step, third party, sign-up refused, never a guess", () => {
  const u = user([PAGE, SAME]), p = pass([PAGE, SAME]);
  const both = frameLoginPlan([u, p, btn("Continue", [PAGE, SAME])], {});
  assert.deepEqual([both.step, both.user, both.password, both.thirdParty], ["both", u, p, false]);
  assert.equal(frameLoginPlan([user([PAGE, OTHER])], {}).step, "username");
  assert.equal(frameLoginPlan([pass([PAGE, OTHER])], {}).thirdParty, true);
  assert.equal(frameLoginPlan([user([PAGE]), pass([PAGE])], {}).step, "both", "shadow DOM in the page itself");
  assert.match(frameLoginPlan([user([PAGE, SAME]), pass([PAGE, SAME]), pass([PAGE, SAME])], {}).reason, /sign-up/);
  assert.match(frameLoginPlan([user([PAGE, "http://a.net/"])], {}).reason, /cannot be verified/);
  assert.match(frameLoginPlan([pass([PAGE, OTHER]), pass([PAGE, "https://other.org/f"])], {}).reason, /several frames of other sites.*id\.vendor\.net.*other\.org/);
  assert.equal(frameLoginPlan([pass([PAGE, OTHER]), pass([PAGE, "https://other.org/f"])], { expected: "other.org" }).host, "other.org");
  assert.equal(frameLoginPlan([pass([PAGE, OTHER]), pass([PAGE, SAME])], {}).host, "login.example.com", "the page's site is preferred");
  assert.equal(frameLoginPlan([row("Search", [PAGE]), pass([PAGE, OTHER])], {}).host, "id.vendor.net", "a password outweighs a lone text box");
});

test("pickFrameField: by label; a password only into a password field; the expected site first", () => {
  const rows = [user([PAGE, SAME]), pass([PAGE, OTHER]), pass([PAGE, SAME])];
  assert.equal(pickFrameField(rows, { text: "password", secure: true }).row, rows[2]);
  assert.equal(pickFrameField(rows, { expected: "vendor.net", text: "password", secure: true }).row, rows[1]);
  assert.equal(pickFrameField(rows, { expected: "any", text: "account" }).row, rows[0]);
  assert.match(pickFrameField(rows, { text: "account", secure: true }).reason, /no password field/);
  assert.match(pickFrameField([pass([PAGE, "http://a.net/"])], { text: "password" }).reason, /not https|cannot be verified/);
});

test("pickFrameBoxes: N boxes from the named one, or the one document that has exactly N", () => {
  const boxes = [1, 2, 3, 4, 5, 6].map((i) => row("Digit " + i, [PAGE, OTHER]));
  const rows = [row("Search", [PAGE]), ...boxes];
  assert.deepEqual(pickFrameBoxes(rows, { boxes: 6, text: "Digit 1" }).rows, boxes);
  assert.deepEqual(pickFrameBoxes(rows, { boxes: 6 }).rows, boxes);
  assert.equal(pickFrameBoxes(rows, { boxes: 6, text: "Digit 2" }).ok, false);
  assert.equal(pickFrameBoxes(rows, { boxes: 4 }).ok, false);
});

test("buttons and controls: one button or none; a click goes by the named site, in any frame", () => {
  const rows = [btn("Sign in", [PAGE, SAME]), btn("Sign in", [PAGE, OTHER]), btn("Đăng nhập", [PAGE])];
  assert.equal(pickFrameButton(rows, [PAGE, OTHER]), rows[1]);
  assert.equal(pickFrameButton(rows, [PAGE]), rows[2], "Vietnamese sign-in label");
  assert.equal(pickFrameButton([...rows, btn("Continue", [PAGE, OTHER])], [PAGE, OTHER]), null);
  assert.equal(pickFrameControl(rows, { expected: "vendor.net", text: "sign in" }).row, rows[1]);
  assert.equal(pickFrameControl(rows, { expected: "evil.org", text: "sign in" }).ok, false);
});

test("what is read out: only the tab's own tree, no field contents, no query", () => {
  const rows = [row("x", [PAGE]), row("y", ["https://else.org/"]), row("Hello", [PAGE, OTHER + "?token=abc"], "AXStaticText"), user([PAGE, OTHER + "?token=abc"])];
  assert.equal(rowsOfPage(rows, PAGE).length, 3);
  assert.doesNotMatch(JSON.stringify([frameElements(rows), frameText(rows)]), /token=abc/);
  assert.equal(frameText(rows)[0].text, "Hello");
});

test("approvalCommand: the owner reads the frame's origin, and the command stays within the hub's limits", () => {
  const decision = frameDecision({ frames: [PAGE, OTHER + "?t=1"] });
  const c = approvalCommand({ decision, what: "Types it into\nrm -rf /", argv: ["/usr/bin/node", "/a b/it's.mjs", "/tmp/s"] });
  const lines = c.split("\n");
  assert.equal(lines.length, 4);
  assert.ok(lines.slice(0, 3).every((l) => l.startsWith("# ")), c);
  assert.match(lines[0], /from https:\/\/id\.vendor\.net$/);
  assert.match(lines[2], /WARNING/);
  assert.equal(lines[3], "'/usr/bin/node' '/a b/it'\\''s.mjs' '/tmp/s'");
});

test("approvedAnswer: only a yes", () => {
  for (const v of ["ok", " OK ", "yes", "Đồng ý"]) assert.ok(approvedAnswer(v), v);
  for (const v of ["", "no", "okay then", null]) assert.ok(!approvedAnswer(v), String(v));
});

test("main-page fill is pinned to the probed document: another tab or page gets nothing", () => {
  const js = loginFillJs({ host: "a.com", protocol: "https:", step: "both", formAction: null, user: "u", password: "p", pin: "abc" });
  assert.match(js, /^if\(window\.__smcpPin!=="abc"\)throw/);
});

test("screenIsLocked: the ioreg flag only; the locked dialog answer never reads as 'no dialog'", () => {
  assert.equal(screenIsLocked('"IOConsoleUsers" = ({"CGSSessionScreenIsLocked"=Yes})'), true);
  assert.equal(screenIsLocked('"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes})'), false);
  assert.ok(!DIALOG_LOCKED.startsWith("No dialog"));
});

test("a field whose document cannot be established is never filled, and never passes for the page's own", () => {
  const page = "https://account.apple.com/sign-in", frames = [page, UNKNOWN_DOCUMENT];
  const rows = [{ i: 0, role: "AXTextField", subrole: "", label: "Email or Phone Number", frames }];
  for (const expected of [undefined, "apple.com", "account.apple.com", "any"]) {
    assert.match(frameDecision({ frames, expected }).reason, /cannot be established/);
    assert.match(pickFrameField(rows, { expected, text: "Email" }).reason, /cannot be established/);
    assert.match(frameLoginPlan(rows, { expected }).reason, /cannot be established/);
  }
  assert.equal(pickFrameControl(rows, { expected: "apple.com", text: "Email" }).ok, false);
  assert.deepEqual(frameElements(rows).map((e) => [e.frame, e.page]), [["(unknown document)", undefined]]);
});

test("an undone raise is told to the agent, with what was done about it", () => {
  assert.match(raisedNote(["front Google Chrome"]), /raised the agent window on its own.*gave Google Chrome the front again/);
  const behind = raisedNote(["window Finder"]);
  assert.match(behind, /put the window back behind the others/);
  assert.doesNotMatch(behind, /front again/);
  assert.match(raisedNote(["window Code", "front Finder"]), /gave Finder the front again/);
});
