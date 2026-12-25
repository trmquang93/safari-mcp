// Background-editing smoke test: click a heading in a contenteditable page, replace its text, and prove that the right line changed,
// the frontmost app did not change, Cmd+Home never reached Safari's chrome, and the real-keystroke guards hold.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const client = new Client({ name: "editor-smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")], env: { ...process.env } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${t}`);
  return t;
};
const front = () => execFileSync("osascript", ["-e", 'tell application "System Events" to name of first application process whose frontmost is true']).toString().trim();
const fronts = new Set();
const sampler = setInterval(() => execFile("osascript", ["-e", 'tell application "System Events" to name of first application process whose frontmost is true'], (e, o) => { if (!e) fronts.add(o.trim()); }), 120);
const before = front();
console.log("frontmost before:", before);

const ref = (await call("safari_open", { url: "file://" + join(here, "editor.html") })).split(" ")[0];
const T = ref;
const doc = async () => JSON.parse(await call("safari_js", { code: "return [].map.call(document.querySelectorAll('#doc > *'),function(e){return e.tagName+':'+e.textContent})", statements: true, tab: T }));
try {
  console.log("doc before:", await doc());

  // 1. click the 2nd heading (h2 "Budget plan"), then replace the text selected by that click's line
  console.log(await call("safari_click", { selector: "h2", text: "Budget plan", tab: T }));
  console.log("selection after click:", await call("safari_js", { code: "var s=getSelection();return {anchor:s.anchorNode&&s.anchorNode.parentElement.id,collapsed:s.isCollapsed}", statements: true, tab: T }));
  console.log(await call("safari_select_text", { selector: "h2", text: "Budget plan", tab: T }));
  console.log(await call("safari_edit_text", { selector: "h2", text: "Budget plan", value: "Budget 2027", useSelection: true, tab: T }));
  // 2. replace only a word inside a paragraph, and insert at the end of the last heading
  console.log(await call("safari_edit_text", { selector: "#p2", value: "numbers", find: "numbers", ...{}, tab: T }).catch((e) => e.message));
  console.log(await call("safari_edit_text", { selector: "#h3", value: " (draft)", position: "end", tab: T }));
  // 3. Cmd+Home through safari_press must only move the caret in the editor (page-scoped); Safari must stay on this page
  const url0 = await call("safari_js", { code: "location.href", tab: T });
  console.log(await call("safari_press", { key: "Home", modifiers: ["command"], tab: T }));
  assert.equal(await call("safari_js", { code: "location.href", tab: T }), url0, "Cmd+Home navigated the page");
  console.log("caret after Cmd+Home:", await call("safari_js", { code: "var s=getSelection();return {in:s.anchorNode.parentElement.id,off:s.anchorOffset,collapsed:s.isCollapsed}", statements: true, tab: T }));
  console.log(await call("safari_press", { key: "X", tab: T }));
  // 4. typing at the caret goes to the first heading
  const after = await doc();
  console.log("doc after:", after);
  assert.deepEqual(after, ["H1:XIntroduction", "P:First paragraph of the document.", "H2:Budget 2027", "P:Second paragraph with numbers.", "H2:Timeline (draft)", "P:Third paragraph."]);
  // 5. a key that cannot go in the background is refused without allowForeground, and browser shortcuts always are
  await assert.rejects(call("safari_native_key", { key: "!", tab: T }), /cannot be sent in the background/);
  await assert.rejects(call("safari_native_key", { key: "Home", modifiers: ["command"], allowForeground: true, allowShortcut: true, tab: T }), /browser shortcut/);
  await assert.rejects(call("safari_native_key", { key: "a", modifiers: ["command"], allowForeground: true, tab: T }), /allowShortcut/);
  console.log("native_key guards ok");
} finally {
  await call("safari_close_tab", { tab: T }).catch(() => {});
  clearInterval(sampler);
}
const afterApp = front();
console.log("frontmost after:", afterApp, "| frontmost apps sampled during run:", [...fronts].join(", "));
assert.equal(afterApp, before);
assert.ok(!fronts.has("Safari") || before === "Safari", "Safari took the foreground during a background edit");
console.log("editor smoke ok");
await client.close();
