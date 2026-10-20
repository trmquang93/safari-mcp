import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")] }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = r.content.find((c) => c.type === "text")?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${t}`);
  return { t, r };
};
const tools = (await client.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));
assert.ok(tools.length >= 11);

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

  // real keystroke (System Events): typed text arrives as a trusted event
  if (process.env.SMOKE_NATIVE_KEYS === "1") {
    await call("safari_native_key", { key: "q", selector: "#kbd", tab: T });
    assert.equal((await call("safari_js", { code: "document.getElementById('kbd').value", tab: T })).t, "q");
  }

  // tabs + screenshot
  assert.match((await call("safari_tabs")).t, /test\/page\.html/);
  const shot = await call("safari_screenshot", { tab: T, savePath: "/tmp/safari-mcp-smoke.png" });
  assert.ok(shot.r.content.some((c) => c.type === "image" && c.data.length > 5000), "no image returned");
  console.log("screenshot:", shot.t);
  console.log("ALL SMOKE CHECKS PASSED");
} finally {
  await call("safari_close_tab", { tab: T }).catch((e) => console.error("cleanup:", e.message));
  await client.close();
}
