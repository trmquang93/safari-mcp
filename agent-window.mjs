// Life of the agent window: a normal Safari window on the user's screen, behind their windows, that they can reach like any other.
// It is opened when needed and closed when the work is over. Safari does not paint a window that is fully covered or minimised, so on
// request (safari_bring_to_new_screen) it moves to a virtual screen of our own (vscreen.m) until it is sent back or left idle.
// Run as "node agent-window.mjs keeper" it is the small detached process that cleans up after the servers.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync, statSync, openSync, closeSync, readdirSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AX_LOCKED, USER_AWAY_SECONDS, screenIsLocked, raisedNote } from "./lib.mjs";

// Each server has an agent window of its own (two sessions typing into one window hit each other's tabs): its state is filed under the
// server's pid. The virtual screen and the lock are shared by the servers. The env overrides let tests keep their state apart.
const BASE = join(homedir(), ".local/share/safari-mcp");
const AGENTS = process.env.SAFARI_MCP_AGENTS_DIR || join(BASE, "agents");
export const AGENT_FILE = process.env.SAFARI_MCP_AGENT_FILE || join(AGENTS, String(process.pid));
const SCREEN = join(dirname(AGENT_FILE), "screen");       // {pid, display_id, x, y, width, height} of our virtual screen
const LEASE = join(dirname(AGENT_FILE), "screen-lease");  // the screen's process exits when the keepers stop touching this
const AWAY = AGENT_FILE + ".away";             // {wid, pid, safari, bounds, miniaturized} while the window is on the virtual screen
const USED = AGENT_FILE + ".used";             // touched by every use of the window; the keeper reads its age
const KEEPER = AGENT_FILE + ".cleaner";        // pid of the keeper
const LOCK = join(dirname(AGENT_FILE), "lock");
const CREATED = AGENT_FILE + ".created";       // {wid, safari} of the window a server opened: only that one is ever closed
const WAITING = AGENT_FILE + ".waiting";       // {wid} while the user has a step to do in the window: it stays where it is
const BUSY = AGENT_FILE + ".busy";             // touched while a tool works on the window; the focus guard lives on its age
const HOLD = AGENT_FILE + ".hold";             // the guard keeps its hands off: the window is raised on purpose, or shown to the user
const RAISED = AGENT_FILE + ".raised";         // one line per raise the guard undid, until a tool result has said so
const userFile = (pid) => AGENT_FILE + ".use-" + pid; // one per server process that uses the window
const WIDTH = 1920, HEIGHT = 1200, MENU_BAR = 30, LEASE_SECONDS = 120;
const GUARD_SECONDS = 30; // how long after the last use a page can still raise the window and be undone
const SCREEN_IDLE_MINUTES = Number(process.env.SAFARI_MCP_SCREEN_IDLE_MINUTES) || 5;
const CLOSE_IDLE_MINUTES = Number(process.env.SAFARI_MCP_CLOSE_IDLE_MINUTES) || 15;
const SOURCE = join(dirname(fileURLToPath(import.meta.url)), "vscreen.m");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function run(cmd, args, input, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out: out.trim(), err: err.trim() }); });
    p.stdin.on("error", () => {});
    p.stdin.end(input || "");
  });
}

/** Seconds since the last keyboard/mouse/trackpad input, or NaN when unknown. */
export async function userIdleSeconds() {
  const m = /"HIDIdleTime" = (\d+)/.exec((await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"])).out);
  return m ? Number(m[1]) / 1e9 : NaN;
}
export async function screenLocked() {
  return screenIsLocked((await run("ioreg", ["-n", "Root", "-d1"])).out);
}
export async function safariIsFrontmost() {
  const asn = (await run("lsappinfo", ["front"])).out;
  const info = await run("lsappinfo", ["info", "-only", "bundleID", asn]);
  return info.code !== 0 || !asn || /"com\.apple\.Safari"/.test(info.out); // unknown counts as Safari: the careful answer
}

/** The native helper, compiled from vscreen.m once per version of the source. */
export async function helper() {
  const source = readFileSync(SOURCE);
  const bin = join(homedir(), ".local/share/safari-mcp/bin", "vscreen-" + createHash("sha1").update(source).digest("hex").slice(0, 10));
  if (existsSync(bin)) return bin;
  // without the tools, calling clang makes macOS put an install dialog on the user's screen
  if ((await run("xcode-select", ["-p"])).code !== 0) throw new Error("the Command Line Tools are needed to build vscreen.m: xcode-select --install");
  mkdirSync(dirname(bin), { recursive: true });
  const tmp = bin + "." + process.pid;
  const r = await run("clang", ["-fobjc-arc", "-O2", "-framework", "AppKit", "-framework", "ApplicationServices", "-F/System/Library/PrivateFrameworks", "-framework", "SkyLight", SOURCE, "-o", tmp], "", 120000);
  if (r.code !== 0) throw new Error("vscreen.m did not compile: " + r.err.slice(0, 500));
  renameSync(tmp, bin);
  return bin;
}

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return {}; } };
const readText = (f) => { try { return readFileSync(f, "utf8").trim(); } catch { return ""; } };
const minutesSince = (f) => { try { return (Date.now() - statSync(f).mtimeMs) / 60000; } catch { return Infinity; } };
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
/** Several servers share the screen and Safari's keyboard focus: only one at a time creates, moves or types. */
async function locked(fn) {
  mkdirSync(dirname(LOCK), { recursive: true });
  for (let i = 0; i < 160; i++) {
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
/** Safari is not painting the window's current tab (fully covered, minimised, another Space). Unknown counts as painted. */
export const isCovered = (wid) => osa('    return do JavaScript "document.visibilityState" in current tab of w', [wid]).then((v) => v === "hidden", () => false);
const userInSafari = async () => (await safariIsFrontmost()) && !((await userIdleSeconds()) >= USER_AWAY_SECONDS);
const isWaiting = (wid) => String(readJson(WAITING).wid) === String(wid);

// ---------- the focus guard (vscreen guard) ----------
let guard = null; // {wid, child, ready}
/** Watches, from before an action until a while after it, that Safari does not raise itself with the agent window. */
export async function guardFocus(wid) {
  if (!wid || wid === "0") return;
  mkdirSync(dirname(BUSY), { recursive: true });
  writeFileSync(BUSY, "");
  if (guard?.wid === String(wid) && guard.child.exitCode === null) return guard.ready;
  guard?.child.kill();
  guard = null;
  try {
    const bin = await helper(), safari = await safariPid();
    if (!safari) return;
    // detached: a raise that follows the server's last call is still undone
    const child = spawn(bin, ["guard", safari, String(wid), BUSY, String(GUARD_SECONDS), HOLD, RAISED], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const ready = new Promise((resolve) => {
      const done = () => { clearTimeout(timer); child.stdout.destroy(); resolve(); };
      const timer = setTimeout(done, 2000);
      child.stdout.once("data", done);
      child.once("error", done);
      child.once("close", done);
    });
    child.unref();
    guard = { wid: String(wid), child, ready };
    await ready;
  } catch {} // no helper (no Command Line Tools): the tools work, unguarded
}
/** A tool is still at work (waiting for the user, a slow page): the guard stays. */
export const keepGuard = () => { if (guard) try { writeFileSync(BUSY, ""); } catch {} };
/** Runs something that raises a window on purpose: the guard does not undo it. */
export async function onPurpose(fn) {
  writeFileSync(HOLD, "");
  try { return await fn(); }
  finally {
    await sleep(300); // the guard looks every 0.1s: it has to see the hold before it goes
    if (!existsSync(WAITING)) rmSync(HOLD, { force: true });
  }
}
/** What to tell the agent about raises undone since the last result, or "". */
export function takeRaised() {
  const lines = readText(RAISED).split("\n").filter(Boolean);
  if (!lines.length) return "";
  rmSync(RAISED, { force: true });
  return raisedNote(lines);
}

// ---------- the virtual screen ----------
/** Our screen, if its process still lives (the command line is checked: a pid can be reused). */
async function liveScreen() {
  const s = readJson(SCREEN);
  if (!s.pid) return null;
  const command = (await run("ps", ["-p", String(s.pid), "-o", "command="])).out;
  return command.includes("vscreen-") && command.includes(LEASE) ? s : null;
}
/** The screen lives as long as its process: detached, so it is shared by the servers and outlives the one that started it. */
async function createScreen() {
  const bin = await helper();
  writeFileSync(LEASE, "");
  const p = spawn(bin, ["screen", String(WIDTH), String(HEIGHT), LEASE, String(LEASE_SECONDS)], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const made = await new Promise((resolve, reject) => {
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("the virtual screen did not come up in 15s")); }, 15000);
    const done = (fn, v) => { clearTimeout(timer); fn(v); };
    p.stdout.on("data", (d) => { out += d; if (out.includes("\n")) done(resolve, JSON.parse(out)); });
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => done(reject, e));
    p.on("close", () => done(reject, new Error(err.trim() || "the virtual screen's process ended")));
  });
  p.stdout.destroy();
  p.stderr.destroy();
  p.unref();
  const screen = { pid: p.pid, ...made };
  writeFileSync(SCREEN, JSON.stringify(screen));
  return screen;
}
/** Another server's window is on the shared screen. */
const otherAway = () => readdirSync(dirname(AGENT_FILE)).some((n) => {
  const f = join(dirname(AGENT_FILE), n);
  return n.endsWith(".away") && f !== AWAY && alive(readJson(f).pid);
});
async function removeScreen() {
  if (otherAway()) return;
  const s = await liveScreen();
  if (s) { try { process.kill(s.pid); } catch {} }
  rmSync(SCREEN, { force: true });
  rmSync(LEASE, { force: true });
}

/** The recorded home of this window, unless Safari restarted since: window ids start over then. */
const homeOf = async (wid) => {
  const away = readJson(AWAY);
  return away.wid && String(away.wid) === String(wid) && away.safari === (await safariPid()) ? away : null;
};
/** Puts the window back exactly where the user had it, then removes the screen. Call with the lock held. */
async function goHome() {
  const { wid } = readJson(AWAY);
  const home = wid ? await homeOf(wid) : null;
  if (home) {
    try {
      if (home.miniaturized) await setMinimized(wid, true);
      await setBounds(wid, home.bounds);
    } catch {} // closed meanwhile
  }
  rmSync(AWAY, { force: true });
  await removeScreen();
  return Boolean(home);
}
/** True when a window was brought back. */
export const returnFromNewScreen = () => locked(goHome);

/** Moves the agent window to the virtual screen and leaves it there. Nothing is raised or focused. */
export async function bringToNewScreen(wid) {
  if (isWaiting(wid)) throw new Error("The window is waiting for the user's step (safari_window action=show): it stays on their screen until action=done.");
  return locked(async () => {
    const before = await windowState(wid);
    const home = await homeOf(wid);
    let screen = await liveScreen();
    const already = Boolean(home && screen);
    if (!already && before.windowIndex === 1 && !before.miniaturized && (await userInSafari()))
      throw new Error("The user is working in the agent window: it stays where it is.");
    screen ||= await createScreen();
    const { bounds, miniaturized } = home || before;
    writeFileSync(AWAY, JSON.stringify({ wid, pid: process.pid, safari: await safariPid(), bounds, miniaturized }));
    startKeeper();
    const { x, y, width, height } = screen;
    try {
      await setBounds(wid, [x, y + MENU_BAR, x + width, y + height]);
      const at = (await windowState(wid)).bounds;
      if (at[0] < x) throw new Error("Safari did not move the window to the new screen (bounds " + at.join(",") + ")");
      if (before.miniaturized) await setMinimized(wid, false);
    } catch (e) {
      await goHome().catch(() => {});
      throw e;
    }
    let covered = await isCovered(wid);
    for (let i = 0; i < 20 && covered; i++) { await sleep(150); covered = await isCovered(wid); }
    return { already, painted: !covered };
  });
}

// ---------- the window's life ----------
function startKeeper() {
  const pid = Number(readJson(KEEPER).pid);
  if (pid && alive(pid)) return;
  const k = spawn(process.execPath, [fileURLToPath(import.meta.url), "keeper"], { detached: true, stdio: "ignore", env: { ...process.env, SAFARI_MCP_AGENT_FILE: AGENT_FILE } });
  writeFileSync(KEEPER, JSON.stringify({ pid: k.pid }));
  k.unref();
}

/** A tool used a tab by url/title/position: that is use of the window too while it is away, so it is not sent back under the agent. */
export function touchUsed() {
  if (existsSync(AWAY)) writeFileSync(USED, "");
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
  for (const f of [WAITING, HOLD, RAISED]) rmSync(f, { force: true });
  rmSync(AWAY, { force: true });
}

/**
 * Leaves the window on the user's screen for them to act in it, without activating Safari or going over the window they are using:
 * it becomes Safari's front window (under that of the frontmost app). Returns "screen", or "dock" when it is minimised: unminimising
 * puts a window over the frontmost app's, so the user does that.
 */
export async function showForUser(wid) {
  writeFileSync(WAITING, JSON.stringify({ wid }));
  writeFileSync(HOLD, ""); // the window is the user's until they are done
  if (readJson(AWAY).wid) await returnFromNewScreen();
  const { miniaturized } = await windowState(wid);
  if (miniaturized) return "dock";
  if (!(await userInSafari())) await osa("    set index of w to 1", [wid]);
  return "screen";
}
export const userDone = () => { for (const f of [WAITING, HOLD]) rmSync(f, { force: true }); };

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
      if (state) {
        const home = await homeOf(wid);
        if (home) await setBounds(wid, home.bounds).catch(() => {}); // Safari remembers where its last window was
        await osa("    close w", [wid]);
      }
    }
    for (const f of [AGENT_FILE, CREATED, WAITING, HOLD, AWAY]) rmSync(f, { force: true });
    await removeScreen();
    return null;
  });
}

/** This server is exiting: give the window back and close it unless someone else needs it. */
export async function release() {
  if (!existsSync(userFile(process.pid))) return; // never used the window: nothing of ours to tidy
  rmSync(userFile(process.pid), { force: true });
  if (readJson(AWAY).pid === process.pid) await returnFromNewScreen();
  await closeAgentWindow();
}

/**
 * Real (trusted) keystrokes posted to the agent window alone (vscreen keys): nothing is activated and the user's keyboard stays
 * where it is. presses = [{code, modifiers, char?}]. {sent:false, why} when nothing was sent: Safari is the frontmost app (the
 * user may be typing in it), or the window could not be given Safari's keyboard focus.
 */
export async function sendKeysInBackground(wid, presses) {
  if (await safariIsFrontmost()) return { sent: false, why: "Safari is the frontmost app" };
  const specs = presses.map(({ code, modifiers, char }) => [code, ...modifiers].join("+") + (char ? "=" + char : ""));
  const bin = await helper(), pid = await safariPid();
  const r = await locked(() => run(bin, ["keys", pid, String(wid), ...specs], "", 25000));
  if (r.code === 2) return { sent: false, why: r.err };
  if (r.code !== 0) throw new Error("Real keystrokes: " + (r.err || "the helper failed part way"));
  return { sent: true };
}

/** Cleans up what a server cannot: it was killed, the window sits idle for long, or the virtual screen is no longer needed. */
async function keeper() {
  const normal = Math.max(2, Math.min(30, Math.min(SCREEN_IDLE_MINUTES, CLOSE_IDLE_MINUTES) * 20));
  for (;;) {
    await sleep((existsSync(SCREEN) ? Math.min(5, normal) : normal) * 1000);
    if (!existsSync(dirname(AGENT_FILE))) return; // its whole folder is gone (a temporary one): nothing left to look after
    try {
      if (existsSync(SCREEN)) writeFileSync(LEASE, "");
      const wid = readText(AGENT_FILE);
      const away = readJson(AWAY);
      if (away.wid && (!alive(away.pid) || String(away.wid) !== wid || minutesSince(USED) >= SCREEN_IDLE_MINUTES || !(await liveScreen())))
        await returnFromNewScreen();
      const ours = wid && String(readJson(CREATED).wid) === wid;
      const orphaned = !otherUsers().length && !readdirSync(dirname(AGENT_FILE)).some((n) => n.startsWith(basename(AGENT_FILE) + ".use-"));
      if (ours && (orphaned || (minutesSince(USED) >= CLOSE_IDLE_MINUTES && !isWaiting(wid)))) await closeAgentWindow();
      await locked(async () => { if (!existsSync(AWAY) && existsSync(SCREEN)) await removeScreen(); });
      if (!existsSync(AWAY) && !(readText(AGENT_FILE) && existsSync(CREATED))) break;
    } catch {} // try again next tick
  }
  rmSync(KEEPER, { force: true });
  // a server that is gone leaves nothing behind
  if (!readdirSync(dirname(AGENT_FILE)).some((n) => n.startsWith(basename(AGENT_FILE) + ".use-"))) forget();
}

const forget = () => { for (const f of [AGENT_FILE, USED, CREATED, WAITING, HOLD, BUSY, RAISED, AWAY, KEEPER]) rmSync(f, { force: true }); };
/** At start: whatever is filed under this pid is a dead server's. */
export function forgetStale() {
  if (!process.env.SAFARI_MCP_AGENT_FILE) forget();
}

/** Window ids of the other running servers' agent windows (and of the single window of an older version). */
export function otherAgentWindows() {
  let names = [];
  try { names = readdirSync(AGENTS); } catch {}
  const ids = names.filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid && alive(n)).map((n) => readText(join(AGENTS, n)));
  ids.push(readText(join(BASE, "agent-window")));
  const own = readText(AGENT_FILE);
  return [...new Set(ids)].filter((id) => /^\d+$/.test(id) && id !== own);
}

/** The native sheet over a window, if any ({sheet, cancelled, title}); press: cancel it, pressing nothing else. */
export async function cancelSheet(wid, { press }) {
  const r = await run(await helper(), [press ? "cancel-sheet" : "sheet", await safariPid(), String(wid)]);
  if (r.code !== 0) throw new Error((await screenLocked()) ? "the screen is locked" : "accessibility helper: " + r.err.trim());
  return JSON.parse(r.out);
}

/**
 * The accessibility tree of a window's current tab, frames of other origins included (vscreen ax): {rows, request, close}.
 * The same process holds the listed elements, so request() acts on exactly the element that was checked. Values go on stdin.
 */
export async function openAx(wid) {
  const p = spawn(await helper(), ["ax", await safariPid(), String(wid)], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "", ended = false, wake = () => {};
  const timer = setTimeout(() => p.kill(), 60000);
  p.stdout.on("data", (d) => { out += d; wake(); });
  p.stderr.on("data", (d) => (err += d));
  p.stdin.on("error", () => {});
  p.on("error", (e) => { err += e.message; ended = true; wake(); });
  p.on("close", () => { ended = true; clearTimeout(timer); wake(); });
  const next = async () => {
    while (!out.includes("\n")) {
      if (ended) throw new Error((await screenLocked()) ? AX_LOCKED : "accessibility helper: " + (err.trim() || "ended without an answer"));
      await new Promise((r) => (wake = r));
    }
    const at = out.indexOf("\n"), line = out.slice(0, at);
    out = out.slice(at + 1);
    return JSON.parse(line);
  };
  const close = () => p.stdin.end();
  const { elements } = await next();
  return { rows: elements, close, request: (q) => { p.stdin.write(JSON.stringify(q) + "\n"); return next(); } };
}

if (process.argv[2] === "keeper" && process.argv[1] === fileURLToPath(import.meta.url)) await keeper();
