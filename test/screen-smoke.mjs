// Real Safari: the agent window is minimised (and, when other windows happen to cover it, covered) and moved to the new screen and back.
// Uses an agent window of its own. Screens, other apps' windows and the frontmost app must come out as they went in.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "smcp-screen-"));
const shots = process.env.SHOTS_DIR || join(dir, "shots");
mkdirSync(shots, { recursive: true });
const url = "file://" + join(here, "covered.html");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function server(agentFile, env = {}) {
  const client = new Client({ name: "screen-smoke", version: "0" });
  const transport = new StdioClientTransport({ command: "node", args: [join(here, "../server.mjs")], env: { ...process.env, SAFARI_MCP_AGENT_FILE: agentFile, ...env } });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const t = r.content.find((c) => c.type === "text")?.text ?? "";
    if (r.isError) throw new Error(`${name}: ${t}`);
    return t;
  };
  return { client, transport, call, js: async (code) => { const t = await call("safari_js", { code }); try { return JSON.parse(t); } catch { return t; } } };
}

const jxa = (code) => JSON.parse(execFileSync("osascript", ["-l", "JavaScript", "-e", code]).toString());
const screens = () => jxa('ObjC.import("AppKit");JSON.stringify(ObjC.unwrap($.NSScreen.screens).map(s=>{const f=s.frame;return [f.origin.x,f.origin.y,f.size.width,f.size.height]}))');
/** Every ordinary window on screen, front first, except the given one: "id owner x,y,w,h". */
const windows = (except) => jxa('ObjC.import("CoreGraphics");ObjC.import("Foundation");JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17,0))).filter(w=>w.kCGWindowLayer===0).map(w=>({id:w.kCGWindowNumber,s:w.kCGWindowOwnerName+" "+Object.values(w.kCGWindowBounds).join(",")})))')
  .filter((w) => String(w.id) !== String(except)).map((w) => w.id + " " + w.s);
const win = (wid) => execFileSync("osascript", ["-e", `tell application "Safari"
  set w to first window whose id is ${Number(wid)}
  return ((bounds of w) as text) & " " & (miniaturized of w)
end tell`]).toString().trim();
const minimise = (wid) => execFileSync("osascript", ["-e", `tell application "Safari" to set miniaturized of (first window whose id is ${Number(wid)}) to true`]);
const FRONT = "lsappinfo info -only bundleID $(lsappinfo front) | grep -o 'bundleID=.*'";
const front = () => execFileSync("sh", ["-c", FRONT]).toString().trim();
const until = async (what, seconds, ok) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) if (ok()) return;
  assert.fail("timed out: " + what);
};

const startFront = front();
const fronts = new Set();
// each change of the frontmost app with the seconds since the last input: a change right after input is the user's own switch
const changes = [];
const sampler = setInterval(() => execFile("sh", ["-c", FRONT + "; ioreg -c IOHIDSystem -d 4 | grep -o 'HIDIdleTime\" = [0-9]*'"], (e, out) => {
  if (e) return;
  const [app, idle] = out.trim().split("\n");
  if (!fronts.has(app) || !changes.at(-1)?.startsWith(app)) changes.push(`${app} at ${new Date().toISOString().slice(11, 19)}, input ${(Number(idle?.split("= ")[1]) / 1e9).toFixed(1)}s before`);
  fronts.add(app);
}), 250);
const screensBefore = screens();
const agent = join(dir, "agent");
const a = await server(agent);
let b, c;
const frames = (s) => s.js("Number(document.getElementById('count').textContent)");
const menu = () => a.js("getComputedStyle(document.getElementById('menu')).display");
try {
  await a.call("safari_open", { url });
  const wid = readFileSync(agent, "utf8").trim();
  const others = windows(wid);
  await sleep(1000);

  /** From a window Safari does not paint: click opens no menu; on the new screen it does; back again nothing has changed. */
  const roundTrip = async (label) => {
    const home = win(wid);
    const stack = windows(); // every window, this one included: nothing may end up raised
    await a.js("(document.getElementById('menu').style.display='none', true)");
    assert.equal(await a.js("document.visibilityState"), "hidden");
    const f0 = await frames(a);
    assert.match(await a.call("safari_click", { selector: "#open" }), /safari_bring_to_new_screen/, "a click on a covered window must point to the tool");
    await sleep(1500);
    assert.equal(await menu(), "none", "the menu opened although the window was not painted");
    assert.ok((await frames(a)) - f0 < 5);
    await a.call("safari_screenshot", { savePath: join(shots, label + "-1-covered.png") }).catch((e) => console.log(label, "covered screenshot:", e.message.split("\n")[0]));

    console.log(label, await a.call("safari_bring_to_new_screen"));
    assert.equal(screens().length, screensBefore.length + 1);
    assert.deepEqual(screens().slice(0, screensBefore.length), screensBefore, "the user's screens moved");
    assert.equal(await a.js("document.visibilityState"), "visible");
    const f1 = await frames(a);
    await sleep(1000);
    assert.ok((await frames(a)) - f1 > 20, "no animation frames on the new screen");
    assert.doesNotMatch(await a.call("safari_click", { selector: "#open" }), /bring_to_new_screen/);
    await sleep(500);
    assert.equal(await menu(), "block");
    await a.call("safari_screenshot", { savePath: join(shots, label + "-2-new-screen.png") });

    await a.js("(document.getElementById('trusted').textContent='', document.getElementById('kbd').value='', true)");
    console.log(label, await a.call("safari_native_key", { key: "aB1", selector: "#kbd" }));
    assert.equal(await a.js("document.getElementById('kbd').value"), "aB1");
    assert.match(await a.js("document.getElementById('trusted').textContent"), /^a \(trusted\)/);
    assert.deepEqual(windows(wid), others, "other windows moved or changed order");

    console.log(label, await a.call("safari_return_from_new_screen"));
    assert.equal(win(wid), home, "the window is not where it was");
    await until("the screen to be removed", 10, () => screens().length === screensBefore.length);
    assert.deepEqual(screens(), screensBefore);
    assert.deepEqual(windows(), stack);
  };

  if ((await a.js("document.visibilityState")) === "hidden") await roundTrip("covered");
  else console.log("covered case SKIPPED: nothing covers the agent window right now");
  minimise(wid);
  await sleep(1500);
  await roundTrip("minimised");

  // as batch steps: the run paints although the window starts covered, and ends where it began
  const b0 = win(wid);
  const batch = await a.call("safari_batch", { steps: [{ tool: "bring_to_new_screen" }, { tool: "screenshot", savePath: join(shots, "batch.png") }, { tool: "return_from_new_screen" }] });
  assert.match(batch, /all 3 step\(s\) ran/);
  assert.doesNotMatch(batch, /is covered or minimised/);
  assert.equal(win(wid), b0);

  // a second session uses the window; the one that moved it is killed outright: the keeper sends it back
  b = await server(agent);
  await b.js("1");
  const home = win(wid);
  await a.call("safari_bring_to_new_screen");
  process.kill(a.transport.pid, "SIGKILL");
  await until("the screen to go after the server was killed", 60, () => screens().length === screensBefore.length);
  assert.equal(win(wid), home);
  console.log("killed server: window back, screen removed");

  // close while on the new screen
  await b.call("safari_bring_to_new_screen");
  console.log(await b.call("safari_window", { action: "close" }));
  await until("the screen to go on close", 10, () => screens().length === screensBefore.length);

  // idle: a window left on the new screen comes back by itself
  c = await server(join(dir, "idle"), { SAFARI_MCP_SCREEN_IDLE_MINUTES: "0.2" });
  await c.call("safari_open", { url });
  await c.call("safari_bring_to_new_screen");
  assert.equal(screens().length, screensBefore.length + 1);
  await until("the screen to go when idle", 60, () => screens().length === screensBefore.length);
  console.log("idle: screen removed");
  await c.call("safari_window", { action: "close" });

  assert.deepEqual(screens(), screensBefore);
  if (!/com\.apple\.Safari/.test(startFront)) assert.ok(![...fronts].some((f) => /com\.apple\.Safari/.test(f)), "Safari took focus:\n" + changes.join("\n"));
  console.log("frontmost seen:", [...fronts].join(" | "));
  console.log("screenshots:", shots);
  console.log("ALL SCREEN CHECKS PASSED");
} finally {
  clearInterval(sampler);
  for (const s of [b, c, a]) await s?.client.close().catch(() => {});
}
