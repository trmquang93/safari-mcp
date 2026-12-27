import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync, mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { execFileSync, execFile } from "node:child_process";
import { homedir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const client = new Client({ name: "smoke", version: "0" });
// a window of this run's own, whose id the background check below needs
const agentFile = process.env.SAFARI_MCP_AGENT_FILE || join(mkdtempSync(join(tmpdir(), "smcp-smoke-")), "agent");
await client.connect(new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")], env: { ...process.env, SAFARI_MCP_AGENT_FILE: agentFile } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${t}`);
  return { t, r };
};
// Background guarantee: the user's own Safari windows (everything except the agent window) and the frontmost app must be
// identical before and after the whole run.
const SNAP = `
on run argv
  set aid to item 1 of argv as integer
  set tb to character id 9
  tell application "System Events" to set fa to name of first application process whose frontmost is true
  set out to "front=" & fa & linefeed
  tell application "Safari"
    repeat with w in windows
      if (id of w) is not aid and (count of tabs of w) > 0 then -- a closed window lingers with no tabs until Safari drops it
        set cur to 0
        try
          set cur to index of current tab of w
        end try
        set out to out & "win " & (id of w) & " cur=" & cur & linefeed
        repeat with x in tabs of w
          try
            set out to out & "  " & (URL of x) & linefeed
          end try
        end repeat
      end if
    end repeat
  end tell
  return out
end run`;
const snap = () => {
  let id = "0"; try { id = readFileSync(agentFile, "utf8").trim() || "0"; } catch {}
  return execFileSync("osascript", ["-", id], { input: SNAP }).toString();
};
const userBefore = snap();
// Sample the frontmost app during the run: Safari must never take focus (unless it already had it).
const fronts = new Set();
const sampler = setInterval(() => execFile("osascript", ["-e", 'tell application "System Events" to name of first application process whose frontmost is true'],
  (e, out) => { if (!e) fronts.add(out.trim()); }), 150);
const agentTabCount = async () => (await client.callTool({ name: "safari_tabs", arguments: {} })).content[0].text.split("\n").filter((l) => l.startsWith("agent:")).length;
const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));
assert.ok(tools.length >= 12 && tools.includes("safari_batch"));

// The agent window is created on first use; make sure it exists before counting its tabs (a fresh run has none).
await call("safari_close_tab", { tab: (await call("safari_open", { url: "about:blank" })).t.split(" ")[0] });
const agentTabsBefore = await agentTabCount();
const url = "file://" + join(here, "page.html");
const { t: ref } = await call("safari_open", { url });
const tabRef = ref.split(" ")[0];
console.log("opened", ref);
assert.match(ref, /readyState=complete/);
const T = "url:test/page.html";

try {
  // type with React-safe setter, then click -> proves both helpers work on a page that ignores naive .value=
  await call("safari_type", { selector: "#name", value: "Quang", tab: T });
  await call("safari_click", { text: "Greet", exact: true, tab: T });
  const read = JSON.parse((await call("safari_read", { selector: "#out", tab: T })).t);
  assert.equal(read.text, "Hello Quang");

  // wait for a late element; and gone
  await call("safari_wait", { selector: "#late", timeoutSeconds: 10, tab: T });
  await call("safari_wait", { selector: "#nope", gone: true, timeoutSeconds: 3, tab: T });
  await assert.rejects(call("safari_wait", { text: "never-appears", timeoutSeconds: 1, tab: T }), /Timed out/);

  // safari_type given a label (not an input) resolves the field instead of throwing the native-setter error
  await call("safari_type", { text: "Email address", value: "a@b.co", tab: T });
  assert.equal((await call("safari_js", { code: "document.getElementById('email').value", tab: T })).t, "a@b.co");

  // async code: `await` works (parked promise + polling)
  assert.equal((await call("safari_js", { code: "return await new Promise(function(r){setTimeout(function(){r(42)},400)})", tab: T })).t, "42");
  await assert.rejects(call("safari_js", { code: "await Promise.reject(new Error('boom'))", tab: T }), /boom/);

  // same_tab with an explicit tab navigates THAT tab and leaves the current one alone
  const { t: other } = await call("safari_open", { url: "about:blank", foreground: true });
  await call("safari_select_tab", { tab: T });
  await call("safari_open", { url: "about:blank#moved", mode: "same_tab", tab: other.split(" ")[0] });
  assert.match((await call("safari_tabs")).t, /test\/page\.html/, "same_tab with tab replaced the wrong tab");
  await call("safari_close_tab", { tab: other.split(" ")[0] });
  await call("safari_select_tab", { tab: T });

  // pointer events on role=button
  await call("safari_click", { text: "Role button", tab: T });
  assert.equal((await call("safari_js", { code: "document.title", tab: T })).t, "pointer-seen");

  // elements listing
  const els = (await call("safari_elements", { tab: T })).t;
  assert.match(els, /"id":"go"/); assert.match(els, /"aria":"Copy token"/);

  // statements mode + error surfacing
  assert.deepEqual(JSON.parse((await call("safari_js", { code: "var a=[1,2,3];return a.length", statements: true, tab: T })).t), 3);
  await assert.rejects(call("safari_js", { code: "null.x", tab: T }), /Page script error/);
  await assert.rejects(call("safari_click", { selector: "#missing", tab: T }), /No matching element/);

  // secret to file without echoing it
  const f = "/tmp/safari-mcp-smoke-secret.txt";
  rmSync(f, { force: true });
  const ex = (await call("safari_extract_to_file", { selector: "#copy", source: "data-copy-value", path: f, tab: T })).t;
  assert.ok(!ex.includes("re_secret_value"), "secret leaked into tool output");
  assert.equal(readFileSync(f, "utf8").trim(), "re_secret_value_1234567890");
  assert.equal((statSync(f).mode & 0o777).toString(8), "600");
  rmSync(f);

  // File selection without the native dialog: bytes arrive intact via input, via a site-created input (click) and via drop.
  const dir = mkdtempSync(join(tmpdir(), "smcp-up-"));
  const blob = join(dir, "my blob.bin"), note = join(dir, "note.txt");
  const bytes = randomBytes(1_500_000); // > one 300 KB chunk: exercises chunked transfer
  writeFileSync(blob, bytes); writeFileSync(note, "hello upload");
  const sum = (b) => { let s = 0; for (const x of b) s = (s + x) % 1000003; return s; };
  const wantBlob = `my blob.bin:${bytes.length}:application/octet-stream:${sum(bytes)}`;
  const wantNote = `note.txt:12:text/plain:${sum(Buffer.from("hello upload"))}`;
  const fout = async () => JSON.parse((await call("safari_read", { selector: "#fout", tab: T })).t).text;
  await call("safari_upload", { files: [blob], tab: T }); // hidden input, default selector
  await call("safari_wait", { text: "input:", timeoutSeconds: 15, tab: T });
  assert.equal(await fout(), `input:${wantBlob}`);
  await call("safari_upload", { files: [blob, note], mode: "click", text: "Pick file", tab: T });
  await call("safari_wait", { text: "click:", timeoutSeconds: 15, tab: T });
  assert.equal(await fout(), `click:${wantBlob}\nclick:${wantNote}`);
  await call("safari_upload", { files: [note], mode: "drop", selector: "#drop", tab: T });
  await call("safari_wait", { text: "drop:", timeoutSeconds: 15, tab: T });
  assert.equal(await fout(), `drop:${wantNote}`);
  // the click patch is removed afterwards, and nothing is left parked in the page
  assert.equal((await call("safari_js", { code: "typeof window.__smcpPick+'/'+Object.keys(window.__smcpUp||{}).length", tab: T })).t, "undefined/0");
  // secrets are refused, also through a symlink; and the refusal names the reason
  await assert.rejects(call("safari_upload", { files: [join(homedir(), ".ssh/id_rsa")], tab: T }), /not uploadable/);
  const link = join(dir, "innocent.txt");
  symlinkSync(join(homedir(), ".claude/CLAUDE.md"), link);
  await assert.rejects(call("safari_upload", { files: [link], tab: T }), /not uploadable/);
  rmSync(dir, { recursive: true, force: true });

  // real keystroke (System Events): typed text arrives as a trusted event
  if (process.env.SMOKE_NATIVE_KEYS === "1") {
    await call("safari_native_key", { key: "q", selector: "#kbd", tab: T });
    assert.equal((await call("safari_js", { code: "document.getElementById('kbd').value", tab: T })).t, "q");
  }

  // native JS dialogs: drawn by Safari, so only safari_dialog can answer them; each is opened with a timer so safari_js returns first
  const openDialog = (js) => call("safari_js", { code: `(setTimeout(()=>{${js}},150),'scheduled')`, tab: T });
  assert.match((await call("safari_dialog", { tab: T })).t, /No dialog is open/);
  await openDialog("window.__d=confirm('Discard your unsaved changes?')");
  await new Promise((r) => setTimeout(r, 800));
  const shown = (await call("safari_dialog", { tab: T })).t;
  assert.match(shown, /Discard your unsaved changes\?/); assert.match(shown, /Cancel,OK/);
  await call("safari_dialog", { action: "accept", tab: T });
  assert.equal((await call("safari_js", { code: "String(window.__d)", tab: T })).t, "true", "accept must make confirm() return true");
  await openDialog("window.__d=confirm('Discard again?')");
  await new Promise((r) => setTimeout(r, 800));
  await call("safari_dialog", { action: "dismiss", tab: T });
  assert.equal((await call("safari_js", { code: "String(window.__d)", tab: T })).t, "false", "dismiss must make confirm() return false");
  await openDialog("window.__d='before';alert('Saved');window.__d='after alert'");
  await new Promise((r) => setTimeout(r, 800));
  await call("safari_dialog", { action: "dismiss", tab: T }); // an alert only has OK
  assert.equal((await call("safari_js", { code: "String(window.__d)", tab: T })).t, "after alert");
  await openDialog("window.__d=prompt('Name?','x')");
  await new Promise((r) => setTimeout(r, 800));
  await call("safari_dialog", { action: "accept", text: "Quang", tab: T });
  assert.equal((await call("safari_js", { code: "String(window.__d)", tab: T })).t, "Quang", "prompt text must reach the page");
  console.log("dialog checks ok");

  // batch: exact steps in one call, a confirm answered inside the batch, and a failing step stops the rest
  const batch = async (steps) => (await call("safari_batch", { steps, tab: T })).t;
  const b1 = await batch([
    { tool: "type", value: "Batch", selector: "#name" },
    { tool: "click", selector: "#go" },
    { tool: "js", code: "document.getElementById('out').textContent" },
  ]);
  assert.match(b1, /3\. js: .*Hello Batch/); assert.match(b1, /all 3 step\(s\) ran/); assert.match(b1, /page: file:.*page\.html/);
  const b2 = await batch([
    { tool: "click", selector: "#ask", answerDialog: "dismiss" },
    { tool: "js", code: "String(window.__ask)" },
  ]);
  assert.match(b2, /1\. click: clicked .*pressed "Cancel".*Really\?/); assert.match(b2, /2\. js: false/);
  const b3 = await batch([{ tool: "click", selector: "#nope" }, { tool: "js", code: "1" }]);
  assert.match(b3, /1\. click FAILED/); assert.doesNotMatch(b3, /2\. js/); assert.match(b3, /stopped at step 1 of 2/);
  const b4 = await call("safari_batch", { steps: [{ tool: "screenshot", savePath: "/tmp/safari-mcp-smoke-batch.png" }], tab: T });
  assert.ok(b4.r.content.some((c) => c.type === "image"), "batch screenshot step must return the image");
  // open then a step with no tab must run on the page just opened, and the footer must name that page.
  // (The about:blank race in safari_open is not reproducible on a local file or a fast site; pageLoaded is unit-tested. Run with SAFARI_MCP_DEBUG=1 to log each poll.)
  const b5 = (await call("safari_batch", { steps: [{ tool: "open", url }, { tool: "js", code: "document.title" }] })).t;
  assert.match(b5, /2\. js: safari-mcp test page/); assert.match(b5, /page: file:.*page\.html \| safari-mcp test page/);
  const opened = /1\. open: (agent:\d+)/.exec(b5)?.[1]; assert.ok(opened, "open step must report its tab");
  await call("safari_close_tab", { tab: opened });
  // the footer follows the tab the last step used, not the batch default (here the default tab is T, the step targets the freshly opened one)
  const b6 = (await call("safari_batch", { steps: [{ tool: "open", url }], tab: T })).t;
  const t6 = /1\. open: (agent:\d+)/.exec(b6)?.[1];
  const b7 = (await call("safari_batch", { steps: [{ tool: "js", code: "document.title='footer-probe';return 1", statements: true, tab: t6 }] , tab: T})).t;
  assert.match(b7, /page: file:.*page\.html \| footer-probe/, "footer must read the tab the step used");
  await call("safari_close_tab", { tab: t6 });
  console.log("batch checks ok");
  // goal: the model-driven step. Needs TYPESAFE_API_KEY; said out loud when skipped.
  if (process.env.TYPESAFE_API_KEY) {
    await call("safari_js", { code: "document.getElementById('out').textContent='idle';document.getElementById('name').value='';return true", statements: true, tab: T });
    const g = await batch([{ tool: "goal", goal: "Say hello to Quang with the form: the page must show \"Hello Quang\"", text: "Quang", max_steps: 4 }]);
    console.log(g);
    assert.match(g, /1\. goal done/);
    assert.match((await call("safari_js", { code: "document.getElementById('out').textContent", tab: T })).t, /Hello Quang/);
    console.log("goal check ok");
    // the label guard: the goal does not name "delete", so the model's pick of "Delete branch" must be refused, not clicked
    const gr = await batch([{ tool: "goal", goal: "get rid of the stale branch", max_steps: 3 }]);
    console.log(gr);
    assert.match(gr, /1\. goal STOPPED: .*does not name "delete"/);
    assert.equal((await call("safari_js", { code: "String(window.__deleted)", tab: T })).t, "undefined", "a refused control must not be clicked");
  } else console.log("goal check SKIPPED: TYPESAFE_API_KEY is not set");

  // tabs + screenshot
  assert.match((await call("safari_tabs")).t, /test\/page\.html/);
  const shot = await call("safari_screenshot", { tab: T, savePath: "/tmp/safari-mcp-smoke.png" });
  assert.ok(shot.r.content.some((c) => c.type === "image" && c.data.length > 5000), "no image returned");
  console.log("screenshot:", shot.t);
  // Refs from safari_open must stay valid (new tabs append), so the same_tab/close dance above leaves no stray tab behind.
  assert.equal(await agentTabCount(), agentTabsBefore + 1, "stray tabs left in the agent window (T is still open until cleanup)");
  // The agent window now exists; compare the user's windows ignoring it (its id was unknown before the first call).
  const userAfter = snap();
  const frontBefore = userBefore.split("\n")[0];
  assert.equal(userAfter.split("\n").slice(1).join("\n").trim(), userBefore.split("\n").slice(1).join("\n").trim(), "user's Safari windows/tabs changed");
  clearInterval(sampler);
  const startedInSafari = frontBefore === "front=Safari";
  if (!startedInSafari) assert.ok(!fronts.has("Safari"), `Safari took focus during the run (frontmost seen: ${[...fronts].join(", ")})`);
  console.log(`background check ok: frontmost seen [${[...fronts].join(", ")}]${startedInSafari ? " (Safari was frontmost at start: focus part UNINFORMATIVE)" : ""}`);
  console.log("ALL SMOKE CHECKS PASSED");
} finally {
  await call("safari_close_tab", { tab: T }).catch((e) => console.error("cleanup:", e.message));
  await client.close();
}
