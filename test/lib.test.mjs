import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { parseTab, wrapJs, parseResult, truncate, hint } from "../lib.mjs";

test("parseTab: front by default, so a missing tab never targets a random one", () => {
  assert.deepEqual(parseTab(undefined), { mode: "front", needle: "" });
  assert.deepEqual(parseTab("front"), { mode: "front", needle: "" });
});
test("parseTab: url:, title:, window:tab and bare fragment", () => {
  assert.deepEqual(parseTab("url:resend.com"), { mode: "url", needle: "resend.com" });
  assert.deepEqual(parseTab("title:Dashboard"), { mode: "title", needle: "Dashboard" });
  assert.deepEqual(parseTab("2:5"), { mode: "idx", needle: "2:5" });
  assert.deepEqual(parseTab("play.google.com"), { mode: "url", needle: "play.google.com" });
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
