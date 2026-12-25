// Life of the agent window: a normal Safari window on the user's screen, behind their windows, that they can reach like any other.
// It is opened when needed and closed when the work is over. Safari does not paint a window that is fully covered or minimised, so for
// a step that needs a painted page it is lent to a virtual display (cua-driver's agent_display) and brought straight back.
// Run as "node agent-window.mjs keeper" it is the small detached process that cleans up after the servers.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync, statSync, openSync, closeSync, readdirSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { USER_AWAY_SECONDS } from "./lib.mjs";

export const AGENT_FILE = process.env.SAFARI_MCP_AGENT_FILE || join(homedir(), ".local/share/safari-mcp/agent-window"); // the env override lets tests use a window of their own
const STATE = AGENT_FILE + ".display"; // {display_id}
const USED = AGENT_FILE + ".used";     // touched by every use of the window; the keeper reads its age
const KEEPER = AGENT_FILE + ".keeper"; // pid of the keeper
const LOCK = AGENT_FILE + ".lock";
const CREATED = AGENT_FILE + ".created"; // {wid, safari} of the window a server opened: only that one is ever closed
const HOME = AGENT_FILE + ".home";     // {wid, pid, bounds, miniaturized} while the window is lent to the virtual display
const WAITING = AGENT_FILE + ".waiting"; // {wid} while the user has a step to do in the window: it stays where it is
const userFile = (pid) => AGENT_FILE + ".use-" + pid; // one per server process that uses the window
// one cua-driver session per agent file: ending it removes only that file's display
const DEFAULT_FILE = join(homedir(), ".local/share/safari-mcp/agent-window");
const SESSION = AGENT_FILE === DEFAULT_FILE ? "safari-mcp" : "safari-mcp-" + createHash("sha1").update(AGENT_FILE).digest("hex").slice(0, 8);
const WIDTH = 1920, HEIGHT = 1200, MENU_BAR = 30;
const DISPLAY_IDLE_MINUTES = Number(process.env.SAFARI_MCP_DISPLAY_IDLE_MINUTES) || 5;
const CLOSE_IDLE_MINUTES = Number(process.env.SAFARI_MCP_CLOSE_IDLE_MINUTES) || 15;
const CUA = process.env.SAFARI_MCP_VIRTUAL_DISPLAY === "0" ? undefined :
  [process.env.CUA_DRIVER, join(homedir(), ".local/bin/cua-driver"), "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"].find((p) => p && existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function run(cmd, args, input) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => p.kill(), 15000);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.resume();
    p.on("error", () => { clearTimeout(timer); resolve({ code: -1, out }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
    p.stdin.on("error", () => {});
    p.stdin.end(input || "");
  });
}

/** Seconds since the last keyboard/mouse/trackpad input, or NaN when unknown. */
export async function userIdleSeconds() {
  const m = /"HIDIdleTime" = (\d+)/.exec((await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"])).out);
  return m ? Number(m[1]) / 1e9 : NaN;
}
export async function safariIsFrontmost() {
  const asn = (await run("lsappinfo", ["front"])).out;
  const info = await run("lsappinfo", ["info", "-only", "bundleID", asn]);
  return info.code !== 0 || !asn || /"com\.apple\.Safari"/.test(info.out); // unknown counts as Safari: the careful answer
}

async function cua(tool, args) {
  const r = await run(CUA, ["call", tool, JSON.stringify({ ...args, session: SESSION })]);
  try { return JSON.parse(r.out); } catch { throw new Error(`cua-driver ${tool} failed: ${r.out.slice(0, 200)}`); }
}
// Without its daemon a "cua-driver call" makes a display that dies with the call and drops the window on the user's screen.
const daemonUp = async () => /daemon is running/i.test((await run(CUA, ["status"])).out);

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } };
const readText = (f) => { try { return readFileSync(f, "utf8").trim(); } catch { return ""; } };
const minutesSince = (f) => { try { return (Date.now() - statSync(f).mtimeMs) / 60000; } catch { return Infinity; } };
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const ourDisplay = async () => {
  const id = readJson(STATE).display_id;
  return ((await cua("agent_display", { action: "list" })).displays || []).find((d) => d.display_id === id);
};

/** Several servers share one agent window: only one of them may create the display or move the window at a time. */
async function locked(fn) {
  for (let i = 0; i < 40; i++) {
    let fd;
    try { fd = openSync(LOCK, "wx"); } catch {
      try { if (Date.now() - statSync(LOCK).mtimeMs > 30000) rmSync(LOCK, { force: true }); } catch {}
      await sleep(250);
      continue;
    }
    try { return await fn(); } finally { closeSync(fd); rmSync(LOCK, { force: true }); }
  }
  throw new Error("another safari-mcp server holds " + LOCK);
}

const script = (body) => `on run argv
  tell application "Safari"
    set w to first window whose id is (item 1 of argv as integer)
${body}
  end tell
end run`;
const osa = async (body, args) => {
  const r = await run("osascript", ["-", ...args.map(String)], script(body));
  if (r.code !== 0) throw new Error("osascript failed on the agent window");
  return r.out;
};
const safariPid = async () => (await run("pgrep", ["-x", "Safari"])).out; // "" when it is closed: asking it anything would start it
const windowState = async (wid) => {
  const [l, t, r, b, mini, index, tabs] = (await osa(`    set {l, t, r, b} to bounds of w
    return (l as text) & " " & t & " " & r & " " & b & " " & (miniaturized of w) & " " & (index of w) & " " & (count of tabs of w)`, [wid])).split(" ");
  if (tabs === "0") throw new Error("the agent window is closed"); // a closed window can linger with no tabs
  return { bounds: [l, t, r, b].map(Number), miniaturized: mini === "true", windowIndex: Number(index) };
};
const setBounds = (wid, rect) => osa("    set bounds of w to {item 2 of argv as integer, item 3 of argv as integer, item 4 of argv as integer, item 5 of argv as integer}", [wid, ...rect]);
const setMinimized = (wid, on) => osa(`    set miniaturized of w to ${on ? "true" : "false"}`, [wid]);
/** Safari is not painting the window's current tab (fully covered, minimised, another Space). Unknown counts as painted: nothing moves. */
export const isCovered = (wid) => osa('    return do JavaScript "document.visibilityState" in current tab of w', [wid]).then((v) => v === "hidden", () => false);
const userInSafari = async () => (await safariIsFrontmost()) && !((await userIdleSeconds()) >= USER_AWAY_SECONDS);
const isWaiting = (wid) => String(readJson(WAITING).wid) === String(wid);

function startKeeper() {
  const pid = Number(readJson(KEEPER).pid);
  if (pid && alive(pid)) return;
  const k = spawn(process.execPath, [fileURLToPath(import.meta.url), "keeper"], { detached: true, stdio: "ignore" });
  writeFileSync(KEEPER, JSON.stringify({ pid: k.pid }));
  k.unref();
}

/** Every use of the agent window by this server: it is not closed while a server that uses it is busy. */
export function markUsed(wid) {
  mkdirSync(dirname(AGENT_FILE), { recursive: true });
  writeFileSync(USED, "");
  writeFileSync(userFile(process.pid), "");
  if (String(readJson(CREATED).wid) === String(wid)) startKeeper();
}
/** A window this server has just opened: it is ours to close. */
export async function markCreated(wid) {
  writeFileSync(CREATED, JSON.stringify({ wid, safari: await safariPid() }));
  rmSync(WAITING, { force: true });
  rmSync(HOME, { force: true });
}

/** Lends the window to the virtual display if it is covered. True when it is there for the caller to use. */
let held = 0;
async function lend(wid) {
  if (!CUA || isWaiting(wid) || !(await daemonUp())) return false;
  return locked(async () => {
    const lent = readJson(HOME);
    if (String(lent.wid) === String(wid)) return lent.pid === process.pid; // a step inside a step
    if (!(await isCovered(wid))) return false;
    let display = await ourDisplay();
    if (!display) {
      const made = await cua("agent_display", { action: "create", width: WIDTH, height: HEIGHT, name: "safari-mcp" });
      if (!made.display_id) return false;
      writeFileSync(STATE, JSON.stringify({ display_id: made.display_id }));
      display = made;
      await sleep(1000);
    }
    startKeeper();
    const { bounds, miniaturized } = await windowState(wid);
    writeFileSync(HOME, JSON.stringify({ wid, pid: process.pid, bounds, miniaturized }));
    const { x, y, width, height } = display;
    await setBounds(wid, [x, y + MENU_BAR, x + width, y + height]);
    if ((await windowState(wid)).bounds[0] >= x + width) return true; // did not move: bringHome tidies up
    if (miniaturized) await setMinimized(wid, false);
    for (let i = 0; i < 10 && (await isCovered(wid)); i++) await sleep(150);
    return true;
  });
}

/** Puts a lent window back exactly where the user had it. */
async function bringHome() {
  await locked(async () => {
    const { wid, bounds, miniaturized } = readJson(HOME);
    if (!wid) return;
    if (await safariPid()) {
      try {
        if (miniaturized) await setMinimized(wid, true);
        await setBounds(wid, bounds);
      } catch {} // closed meanwhile
    }
    rmSync(HOME, { force: true });
  });
}

/** Runs one step with the window painted. Never fails because of the lending: without it the step runs where the window is. */
export async function withRendering(wid, step) {
  let lent = false;
  try { lent = await lend(wid); } catch { await bringHome().catch(() => {}); }
  if (!lent) return step();
  held++;
  try { return await step(); } finally {
    await sleep(500); // what the step set off gets painted before the window leaves
    if (--held === 0) await bringHome().catch(() => {});
  }
}

/**
 * Leaves the window on the user's screen for them to act in it, without activating Safari or going over the window they are using:
 * it becomes Safari's front window (under that of the frontmost app). Returns "screen", or "dock" when it is minimised: unminimising
 * puts a window over the frontmost app's, so the user does that.
 */
export async function showForUser(wid) {
  writeFileSync(WAITING, JSON.stringify({ wid }));
  if (readJson(HOME).wid) await bringHome();
  const { miniaturized } = await windowState(wid);
  if (miniaturized) return "dock";
  if (!(await userInSafari())) await osa("    set index of w to 1", [wid]);
  return "screen";
}
export const userDone = () => rmSync(WAITING, { force: true });

/** Servers, other than this process, that are alive and have used the window lately. */
const otherUsers = () => {
  const prefix = basename(AGENT_FILE) + ".use-";
  return readdirSync(dirname(AGENT_FILE)).filter((n) => n.startsWith(prefix)).filter((n) => {
    const pid = Number(n.slice(prefix.length));
    if (!alive(pid)) { rmSync(join(dirname(AGENT_FILE), n), { force: true }); return false; }
    return pid !== process.pid && minutesSince(join(dirname(AGENT_FILE), n)) < CLOSE_IDLE_MINUTES;
  });
};

/** Closes the window a server opened. Returns null when it is gone, or why it was left open. */
export async function closeAgentWindow() {
  const wid = readText(AGENT_FILE);
  if (!wid || String(readJson(CREATED).wid) !== wid) return wid ? "no server of this version opened it, so it is the user's to close" : null;
  if (otherUsers().length) return "another agent session is using it";
  return locked(async () => {
    // window ids start over after a restart: one recorded under another Safari process may now be a window of the user's
    const pid = await safariPid();
    if (pid && pid === readJson(CREATED).safari) {
      let state = null;
      try { state = await windowState(wid); } catch {}
      if (state && state.windowIndex === 1 && !state.miniaturized && (await userInSafari())) return "the user is working in it";
      if (state) await osa("    close w", [wid]);
    }
    for (const f of [AGENT_FILE, CREATED, WAITING, HOME]) rmSync(f, { force: true });
    return null;
  });
}

/** This server is exiting: give the window back and close it unless someone else needs it. */
export async function release() {
  if (!existsSync(userFile(process.pid))) return; // never used the window: nothing of ours to tidy
  rmSync(userFile(process.pid), { force: true });
  if (readJson(HOME).pid === process.pid) await bringHome();
  await closeAgentWindow();
}

/**
 * Real (trusted) keystrokes posted to the agent window alone (cua-driver, SLEventPostToPid): nothing is activated and the user's
 * keyboard stays where it is. presses = [{key, modifiers}]. Returns false, having sent nothing, when that route is not open: no
 * cua-driver, or Safari is the frontmost app (the user may be typing in it).
 */
export async function sendKeysInBackground(wid, presses) {
  if (!CUA || !(await daemonUp()) || (await safariIsFrontmost())) return false;
  const win = ((await cua("list_windows", { app: "com.apple.Safari" })).windows || []).find((w) => w.window_id === Number(wid));
  if (!win) return false;
  const at = { pid: win.pid, window_id: win.window_id };
  await cua("get_window_state", { ...at, include_screenshot: false, max_elements: 20 });
  for (const { key, modifiers } of presses) {
    const r = await cua("press_key", { ...at, key, ...(modifiers.length ? { modifiers } : {}), delivery_mode: "background" });
    if (r.delivery?.mode !== "background") throw new Error("cua-driver did not send the key in the background: " + JSON.stringify(r).slice(0, 200));
    await sleep(150);
  }
  return true;
}

/** Cleans up what a server cannot: it was killed, it sits idle for long, or the virtual display is no longer needed. */
async function keeper() {
  const tick = Math.max(2, Math.min(30, Math.min(DISPLAY_IDLE_MINUTES, CLOSE_IDLE_MINUTES) * 20)) * 1000;
  for (;;) {
    await sleep(tick);
    try {
      const lent = readJson(HOME);
      if (lent.wid && !alive(lent.pid)) await bringHome();
      const wid = readText(AGENT_FILE);
      const ours = wid && String(readJson(CREATED).wid) === wid;
      const orphaned = !otherUsers().length && !readdirSync(dirname(AGENT_FILE)).some((n) => n.startsWith(basename(AGENT_FILE) + ".use-"));
      if (ours && (orphaned || (minutesSince(USED) >= CLOSE_IDLE_MINUTES && !isWaiting(wid)))) await closeAgentWindow();
      let display = readJson(STATE).display_id && CUA ? await locked(ourDisplay) : null; // listing also keeps the session alive
      if (display && !readJson(HOME).wid && (minutesSince(USED) >= DISPLAY_IDLE_MINUTES || !readText(AGENT_FILE))) {
        await locked(() => cua("agent_display", { action: "remove", display_id: display.display_id }));
        display = null;
      }
      if (!display) rmSync(STATE, { force: true });
      if (!display && !(readText(AGENT_FILE) && existsSync(CREATED))) break;
    } catch {} // try again next tick
  }
  rmSync(KEEPER, { force: true });
}

if (process.argv[2] === "keeper" && process.argv[1] === fileURLToPath(import.meta.url)) await keeper();
