import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { parseTab, pageLoaded, pageNote, wrapJs, parseResult, truncate, hint } from "../lib.mjs";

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
