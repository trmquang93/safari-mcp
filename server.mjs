#!/usr/bin/env node
// safari-mcp: drive the user's real, logged-in Safari from an MCP client.
// Transport: stdio. Backend: osascript (AppleScript + "do JavaScript"). No extension, no WebDriver.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, chmodSync, realpathSync, statSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parseTab, pageLoaded, wrapJs, wrapJsAsync, pollJs, needsAsync, KEY_CODES, parseResult, truncate, hint, chunkString, uploadPathProblem, mimeFor, isBrowserShortcut, isGoogleEditorUrl, GOAL_SNAPSHOT_JS, GOAL_MET_MIN, GOAL_PICK_MIN, goalRequest, readGoalAnswer, riskyControl, pageNote, DIALOG_LOCKED } from "./lib.mjs";
import { hostOf, siteKey, loginHostDecision, pageDestinationDecision, actionDecision, redact, toAsciiJs, appleScriptString, LOGIN_PROBE_JS, loginFillJs } from "./lib.mjs";
import { focusRefusal, backgroundPresses, USER_STEP_JS, USER_STEP_NOTE } from "./lib.mjs";
import { SHOW_FRAMES_JS, HIDE_FRAMES_JS, UNKNOWN_DOCUMENT, rowsOfPage, inFrame, frameLoginPlan, pickFrameField, pickFrameBoxes, pickFrameButton, pickFrameControl, frameElements, frameText, approvalCommand, approvedAnswer, REACTED_JS, NO_REACTION_NOTE } from "./lib.mjs";
import { AGENT_FILE, markUsed, markCreated, touchUsed, bringToNewScreen, returnFromNewScreen, isCovered, showForUser, userDone, closeAgentWindow, release, sendKeysInBackground, userIdleSeconds, safariIsFrontmost, openAx, cancelSheet, otherAgentWindows, forgetStale, screenLocked, guardFocus, keepGuard, onPurpose, takeRaised } from "./agent-window.mjs";
import { listLogins, readPassword } from "./keychain.mjs";
import { askHub } from "./secrets.mjs";

const SHOTS = join(homedir(), ".local/share/safari-mcp/shots");

/** Every step that would raise Safari, take the keyboard or change what the user sees goes through here first. */
async function assertUserAway(what, route) {
  const why = focusRefusal(what, await userIdleSeconds(), route);
  if (why) throw new Error(why);
}

// ---------- osascript plumbing ----------
function osa(script, args = [], timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn("osascript", ["-", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("osascript timed out. If a JavaScript dialog (alert/confirm/prompt/beforeunload) is open it blocks the page and Safari: use safari_dialog.")); }, timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(err.trim() + hint(err)));
      else resolve(out.replace(/\n$/, ""));
    });
    p.stdin.end(script);
  });
}

forgetStale();

// The MCP works in its own Safari window ("agent window", one per server) so it never switches the tab or window the user is looking at.
// Windows are found by id (stable), never by index (shifts whenever the user reorders windows).
const storedAgentId = () => { try { return readFileSync(AGENT_FILE, "utf8").trim(); } catch { return ""; } };
const ENSURE_AGENT = `
on run argv
  set wantId to item 1 of argv
  tell application "Safari"
    if wantId is not "" then
      try
        set w to first window whose id is (wantId as integer)
        if (count of tabs of w) > 0 then return wantId -- a closed window can linger with no tabs
      end try
    end if
    if item 2 of argv is not "create" then return ""
    set prevId to 0
    if (count of windows) > 0 then set prevId to id of window 1
    make new document with properties {URL:"data:text/html,<title>safari-mcp agent window</title>"}
    set newId to id of window 1
    if prevId is not 0 then set index of (first window whose id is newId) to (count of windows)
    return newId as text
  end tell
end run`;
/** Returns the agent window id. Only with create (safari_open) is a missing window opened, behind the user's windows. */
async function ensureAgent({ create = false } = {}) {
  let id = await osa(ENSURE_AGENT, [storedAgentId(), "find"]);
  if (!id) {
    if (!create) throw new Error("No agent window is open (it is closed when work is finished): open the page with safari_open.");
    // A new window becomes Safari's key window for a moment: not while the user is working in Safari.
    if (await safariIsFrontmost()) await assertUserAway("creating the agent window while the user is in Safari", "retry once the user has switched to another app");
    id = await osa(ENSURE_AGENT, ["", "create"]);
    mkdirSync(dirname(AGENT_FILE), { recursive: true });
    writeFileSync(AGENT_FILE, id + "\n");
    await markCreated(id);
  }
  markUsed(id);
  await guardFocus(id);
  return id;
}

// Shared AppleScript: resolve a tab spec to {window index, tab index}.
// front/agent resolve inside the agent window; url/title search it first, then the user's windows; "w:t" is explicit.
const FIND_TAB = `
on findTab(mode, needle, agentId)
  tell application "Safari"
    if mode is "front" or mode is "agent" then
      set w to first window whose id is (agentId as integer)
      if mode is "front" then return {index of w, index of current tab of w}
      return {index of w, needle as integer}
    end if
    if (count of windows) is 0 then error "Safari has no open windows"
    if mode is "idx" then
      set AppleScript's text item delimiters to ":"
      set parts to text items of needle
      set AppleScript's text item delimiters to ""
      return {(item 1 of parts as integer), (item 2 of parts as integer)}
    end if
    -- agentId: own window id, then the other servers' agent windows, which url/title never match
    set ids to words of agentId
    set aw to 0
    try
      set aw to index of (first window whose id is ((item 1 of ids) as integer))
    end try
    set wis to {}
    if aw is not 0 then set end of wis to aw
    repeat with i from 1 to count of windows
      if i is not aw and ((id of window i) as text) is not in ids then set end of wis to i
    end repeat
    repeat with k from 1 to count of wis
      set wi to item k of wis
      repeat with ti from 1 to count of tabs of window wi
        set x to tab ti of window wi
        try
          if mode is "url" and (URL of x) contains needle then return {wi, ti}
          if mode is "title" and (name of x) contains needle then return {wi, ti}
        end try
      end repeat
    end repeat
  end tell
  error "No Safari tab matches " & mode & ":" & needle
end findTab
`;

/** argv prefix for FIND_TAB: mode, needle, agent window id (created only when the spec needs it). */
const tabArgs = async (tab) => {
  const { mode, needle } = parseTab(tab);
  const own = mode === "front" || mode === "agent";
  const id = own ? await ensureAgent() : storedAgentId() || "0";
  if (!own) {
    touchUsed();
    await guardFocus(id); // a url/title spec may well be a tab of the agent window
  }
  return [mode, needle, mode === "url" || mode === "title" ? [id, ...otherAgentWindows()].join(" ") : id];
};

async function runJs(tab, code, opts) {
  if (opts && opts.async) return runJsAsync(tab, code, opts.timeoutMs || 20000);
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari" to return do JavaScript (item 4 of argv) in tab (item 2 of loc) of window (item 1 of loc)
end run`;
  const raw = await osa(script, [...(await tabArgs(tab)), wrapJs(code, opts)], opts && opts.osaTimeoutMs);
  return parseResult(raw);
}

const RUN_IN_TAB = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari" to return do JavaScript (item 4 of argv) in tab (item 2 of loc) of window (item 1 of loc)
end run`;

/** Runs code that may `await` (Safari's do JavaScript cannot wait for a promise, so the result is parked on the page and polled). */
async function runJsAsync(tab, code, timeoutMs) {
  const id = "j" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  parseResult(await osa(RUN_IN_TAB, [...(await tabArgs(tab)), wrapJsAsync(code, id)]));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const out = parseResult(await osa(RUN_IN_TAB, [...(await tabArgs(tab)), pollJs(id)]));
    if (out && out.done) {
      if (!out.r.ok) throw new Error(`Page script error: ${out.r.e}`);
      return out.r.v;
    }
  }
  throw new Error(`Async script did not finish within ${timeoutMs / 1000}s (the page may have navigated away)`);
}

const J = JSON.stringify;
const text = (t) => ({ content: [{ type: "text", text: truncate(t) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: String(e.message || e) }] });
const wrap = (fn) => async (a) => { try { return await fn(a); } catch (e) { return fail(e); } };

const tab = z.string().optional().describe(
  'Which tab: omit/"front" = current tab of the MCP\'s own agent window (never your tab); "agent:<n>" = tab n of the agent window; "url:<fragment>" / "title:<fragment>" (agent window first, then yours; never another session\'s); or "<window>:<tab>" (1-based, from safari_tabs). A bare string is a URL fragment.');

const USE_FOR = "Prefer this server for any real-world website or service (GitHub, dashboards, admin consoles, docs, web apps the user signs in to): it drives the user's real Safari, so existing logins, cookies and extensions work and no sign-in has to be redone. An IDE or agent app's built-in preview browser is isolated from those logins and should be used only for localhost or dev servers (http://localhost, 127.0.0.1) that the agent itself started. This holds even when the host app names its own browser as the default for the session: pick by the site (real-world, signed in: this server; local dev server: the built-in one), not by which browser is listed first.";
const CREDENTIALS = " When a site needs a sign-in, use keychain_fill_login (saved logins, filled inside the server); when you need a password, token or code from the user, use secret_request, never ask them to paste it into the chat. These tools never return the secret.";
const BACKGROUND = " Never bring Safari or any window to the front (no osascript activate, open -a Safari, bring_to_front or foreground delivery). The agent window is a normal window on the user's screen, opened by safari_open behind their windows, and you work in it without focus. When a step only the user can do comes up (sign-in, password, 2FA, captcha, consent), do not give up or work around it: call safari_window action=show, tell them what to do in that window (they click Safari in the Dock), and action=done once they are done. Safari does not paint a covered or minimised window: when a screenshot is blank or a menu/dialog does not open, call safari_bring_to_new_screen, and safari_return_from_new_screen afterwards. When your browser work is finished, call safari_window action=close.";
const server = new McpServer({ name: "safari-mcp", version: "0.3.0" }, { instructions: USE_FOR + CREDENTIALS + BACKGROUND });

// Every tool keeps the focus guard alive while it works, and says when the guard had to undo a raise.
const registerTool = server.registerTool.bind(server);
server.registerTool = (name, spec, handler) => registerTool(name, spec, async (...a) => {
  const beat = setInterval(keepGuard, 5000);
  try {
    const r = await handler(...a);
    const note = takeRaised();
    return note ? { ...r, content: [...r.content, { type: "text", text: note }] } : r;
  } finally {
    clearInterval(beat);
    keepGuard();
  }
});

// Tools that safari_batch can run as steps (step name = tool name without "safari_"): registered normally, and kept here with their input shape.
const BATCHABLE = new Set(["open", "js", "read", "elements", "click", "type", "upload", "press", "dialog", "wait", "screenshot", "set_caret", "select_text", "edit_text", "bring_to_new_screen", "return_from_new_screen"]);
const STEPS = {};
// Steps that need a painted page. Safari does not paint a covered window: their result says so and names the tool that helps.
const RENDERS = new Set(["safari_click", "safari_type", "safari_upload", "safari_press", "safari_wait", "safari_screenshot", "safari_set_caret", "safari_select_text", "safari_edit_text"]);
const COVERED_HINT = "The agent window is covered or minimised, so Safari is not painting it (blank or out-of-date screenshots, menus and dialogs that do not open): " +
  "call safari_bring_to_new_screen, repeat the step, and call safari_return_from_new_screen when done.";
const hinted = (handler, needs = () => true) => async (a) => {
  const r = await handler(a);
  const wid = storedAgentId();
  if (wid && needs(a) && (await inAgentWindow(a.tab, wid)) && (await isCovered(wid))) {
    const at = r.content.findIndex((c) => c.type === "text");
    if (at >= 0) r.content[at] = { type: "text", text: r.content[at].text + "\n" + COVERED_HINT };
  }
  return r;
};
async function inAgentWindow(t, wid) {
  const { mode } = parseTab(t);
  if (mode === "front" || mode === "agent") return true;
  try { return String((await tabAddress(t)).window) === wid; } catch { return false; }
}
function reg(name, spec, handler) {
  const step = name.replace(/^safari_/, "");
  if (BATCHABLE.has(step)) STEPS[step] = { shape: spec.inputSchema, handler }; // a batch hints once, about the whole run
  if (RENDERS.has(name)) handler = hinted(handler);
  if (name === "safari_open") handler = hinted(handler, (a) => a.foreground || a.mode === "same_tab"); // a new background tab is not painted anywhere
  server.registerTool(name, spec, handler);
}

// ---------- tabs ----------
server.registerTool("safari_tabs", {
  description: "List all Safari windows and tabs: ref, whether it is the current tab (*), URL, title. This server is the preferred browser for real-world sites (logged-in sessions); built-in preview browsers are for localhost only. Tabs in the MCP's own agent window have refs like agent:2; yours are window:tab. Every session has its own agent window.",
  inputSchema: {},
}, wrap(async () => {
  const script = `
on run argv
set aid to item 1 of argv as integer
set tb to character id 9
tell application "Safari"
  set out to ""
  repeat with wi from 1 to count of windows
    set isAgent to ((id of window wi) is aid)
    set cur to 0
    try
      set cur to index of current tab of window wi
    end try
    repeat with ti from 1 to count of tabs of window wi
      set x to tab ti of window wi
      set u to ""
      set n to ""
      try
        set u to URL of x
      end try
      try
        set n to name of x
      end try
      if isAgent then
        set rf to "agent:" & ti
      else
        set rf to wi & ":" & ti
      end if
      set out to out & rf & tb & (ti is cur) & tb & u & tb & (id of window wi) & tb & n & linefeed
    end repeat
  end repeat
  return out
end tell
end run`;
  const raw = await osa(script, [storedAgentId() || "0"]);
  const others = otherAgentWindows();
  const rows = raw.split("\n").filter(Boolean).map((l) => {
    const [ref, cur, url, wid, ...t] = l.split("\t");
    return `${ref}${cur === "true" ? " *" : "  "} ${url} | ${t.join("\t")}${others.includes(wid) ? " (another session's agent window: leave it)" : ""}`;
  });
  return text((rows.join("\n") || "(no tabs)") + `\nagent window: ${storedAgentId() || "none open"}`);
}));

reg("safari_open", {
  description: "Open a URL in the MCP's own agent window (created on first use, behind your windows; your windows and tabs are never touched). Use this, not a built-in preview browser, for real-world sites and anything needing the user's logged-in session; keep built-in browsers for localhost only. Default: new background tab in that window (the first page is shown in it). Waits for readyState=complete. Returns the tab ref (agent:<n>).",
  inputSchema: {
    url: z.string(),
    mode: z.enum(["new_tab", "same_tab"]).default("new_tab"),
    foreground: z.boolean().default(false).describe("Make the new tab the agent window's current tab (default: stay on its current tab). Screenshots show the current tab."),
    waitSeconds: z.number().default(20),
    tab: z.string().optional().describe('With mode same_tab: navigate THIS tab ("agent:<n>", "url:…", "title:…" or "<window>:<tab>") instead of the agent window\'s current tab.'),
  },
}, wrap(async ({ url, mode, foreground, waitSeconds, tab: target }) => {
  let ref;
  if (mode === "same_tab" && target) {
    const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari"
    set URL of tab (item 2 of loc) of window (item 1 of loc) to (item 4 of argv)
    return ((id of window (item 1 of loc)) as text) & ":" & ((item 1 of loc) as text) & ":" & ((item 2 of loc) as text)
  end tell
end run`;
    const [wid, wi, ti] = (await osa(script, [...(await tabArgs(target)), url])).split(":");
    ref = wid === storedAgentId() ? `agent:${ti}` : `${wi}:${ti}`;
  } else {
    const script = `
on run argv
  set u to item 1 of argv
  tell application "Safari"
    set w to first window whose id is (item 4 of argv as integer)
    tell w
      if item 2 of argv is "new_tab" then
        set old to current tab
        set nt to make new tab at end of tabs with properties {URL:u}
        set showIt to item 3 of argv is "fg"
        try
          -- a window that only shows its placeholder shows the page instead, so whoever looks at it sees the work
          if (URL of old) starts with "data:text/html,<title>safari-mcp agent window" then set showIt to true
        end try
        if showIt then
          set current tab to nt
        else
          set current tab to old
        end if
        return "agent:" & (index of nt)
      else
        set URL of current tab to u
        return "agent:" & (index of current tab)
      end if
    end tell
  end tell
end run`;
    ref = await osa(script, [url, mode, foreground ? "fg" : "bg", await ensureAgent({ create: true })]);
  }
  const deadline = Date.now() + waitSeconds * 1000;
  let state = "", href = "", loaded = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    try { ({ state, href } = await runJs(ref, "return {state:document.readyState,href:location.href}", { statements: true })); } catch { state = ""; }
    if (process.env.SAFARI_MCP_DEBUG) console.error(`[safari_open] ${ref} t+${Date.now() - (deadline - waitSeconds * 1000)}ms readyState=${state || "?"} href=${href || "?"}`);
    if ((loaded = pageLoaded(state, href, url))) break;
  }
  const asks = loaded && (await runJs(ref, USER_STEP_JS, { statements: true }).catch(() => false));
  return text(`${ref} (readyState=${state || "unknown"}${loaded ? "" : `, not loaded yet: page is ${href || "unreadable"}`})${asks ? "\nThis page asks for a sign-in or a code. Try keychain_fill_login first. " + USER_STEP_NOTE : ""}`);
}));

/**
 * Makes a tab the current tab of its window. That takes the user's keyboard only when it is the window they are typing in (Safari
 * frontmost, its first window): refused then. Returns the window id and the tab's position.
 */
async function selectTab(t) {
  const args = await tabArgs(t);
  const [wid, wi, ti, isCurrent] = (await osa(FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari"
    set w to window (item 1 of loc)
    return ((id of w) as text) & ":" & ((item 1 of loc) as text) & ":" & ((item 2 of loc) as text) & ":" & ((index of current tab of w) is (item 2 of loc))
  end tell
end run`, args)).split(":");
  if (isCurrent !== "true") {
    if (wi === "1" && (await safariIsFrontmost()))
      await assertUserAway("switching the tab of the Safari window the user is in", "safari_js, safari_read, safari_click and safari_edit_text work on that tab without selecting it; for a screenshot open the page with safari_open (agent window)");
    await osa(`on run argv
  tell application "Safari"
    set w to first window whose id is (item 1 of argv as integer)
    set current tab of w to tab (item 2 of argv as integer) of w
  end tell
end run`, [wid, ti]);
  }
  return { wid, wi, ti };
}

server.registerTool("safari_select_tab", {
  description: "Make a tab the current tab of its window. Needed before a screenshot of a background tab. On one of YOUR tabs this changes what you see: prefer agent:<n> tabs.",
  inputSchema: { tab, raise: z.boolean().default(false).describe("Also raise its window to the front. Not done while the user is at the Mac (the tab is still selected); not needed for the agent window (safari_bring_to_new_screen paints a covered one).") },
}, wrap(async ({ tab: t, raise }) => {
  const { wid, wi, ti } = await selectTab(t);
  if (!raise) return text(`${wi}:${ti}`);
  if (focusRefusal("raise", await userIdleSeconds(), ""))
    return text(`${wi}:${ti} (selected, not raised: the user is at the Mac. For a covered agent window use safari_bring_to_new_screen; if the user must act there use safari_window show)`);
  await onPurpose(() => osa(`on run argv
  tell application "Safari" to set index of (first window whose id is (item 1 of argv as integer)) to 1
end run`, [wid]));
  return text(`1:${ti}`);
}));

server.registerTool("safari_window", {
  description:
    "The agent window is a normal window on the user's screen, behind theirs. show: a step only THEY can do is up (sign in, password, 2FA, captcha, consent): " +
    "leaves it there for them, without taking focus or raising it over the window they use, so tell them to click Safari in the Dock. " +
    "done: they have finished. close: your browser work is finished (the window also closes by itself when this server exits or has been idle).",
  inputSchema: {
    action: z.enum(["show", "done", "close"]),
    tab: z.string().optional().describe('show: make this agent-window tab ("agent:<n>") the visible one first.'),
  },
}, wrap(async ({ action, tab: t }) => {
  if (t && !/^(front$|agent:)/.test(t)) throw new Error("safari_window only shows the agent window: give an agent:<n> tab");
  if (action === "close") {
    const why = await closeAgentWindow();
    return text(why ? `left open: ${why}` : "the agent window is closed");
  }
  if (action === "done") { userDone(); return text("noted: the window is yours again"); }
  const wid = await ensureAgent();
  if (t) await selectTab(t);
  const where = await showForUser(wid);
  const title = await osa(`on run argv
  tell application "Safari" to return name of (first window whose id is (item 1 of argv as integer))
end run`, [wid]);
  return text(`${where === "dock" ? "The window is minimised: it is in the Dock, the user clicks it there" : "The window is on the user's screen, without focus; it may be behind the window they are using: they click Safari in the Dock"}. Its title: ${J(title)}. Tell the user what to do there, then call safari_window action=done.`);
}));

server.registerTool("safari_close_tab", {
  description: "Close a tab. Requires an explicit tab (no default) so the wrong tab is never closed by accident.",
  inputSchema: { tab: z.string() },
}, wrap(async ({ tab: t }) => {
  const [wid, ti, before] = (await osa(FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari"
    set w to window (item 1 of loc)
    return ((id of w) as text) & ":" & ((item 2 of loc) as text) & ":" & ((count of tabs of w) as text)
  end tell
end run`, await tabArgs(t))).split(":");
  const close = () => osa(`on run argv
  tell application "Safari" to close tab (item 2 of argv as integer) of (first window whose id is (item 1 of argv as integer))
end run`, [wid, ti]);
  // Safari answers a close it holds back (a sheet is over the window) like one it did: only the tab count tells
  const gone = async () => {
    for (let i = 0; i < 10; i++) {
      const n = await osa(`on run argv
  tell application "Safari"
    if not (exists (first window whose id is (item 1 of argv as integer))) then return "0"
    return (count of tabs of (first window whose id is (item 1 of argv as integer))) as text
  end tell
end run`, [wid]);
      if (Number(n) < Number(before)) return true;
      await sleep(200);
    }
    return false;
  };
  await close();
  if (await gone()) return text("closed");
  // a sheet is only ever cancelled in our own window: in the user's it is theirs to answer
  const own = wid === storedAgentId();
  const sheet = await cancelSheet(wid, { press: own }).catch((e) => ({ error: e.message }));
  const what = sheet.sheet ? "a native Safari sheet is over that window" + (sheet.title ? " (" + J(sheet.title) + ")" : "") : "";
  if (sheet.cancelled) {
    // Safari goes through with the close it was holding once the sheet is gone; ask again only if it did not
    if (await gone()) return text("closed (" + what + ": cancelled it)");
    await close();
    if (await gone()) return text("closed (" + what + ": cancelled it)");
  }
  throw new Error("the tab is still open: Safari did not close it" + (what ? "; " + what + (own ? ", and it could not be cancelled" : ", in a window of the user's: theirs to answer, after which Safari may close the tab") : "") +
    (sheet.error ? "; the window could not be looked at: " + sheet.error : "") + (own ? ". safari_window action=close removes the whole agent window." : ""));
}));

// ---------- the virtual screen ----------
reg("safari_bring_to_new_screen", {
  description:
    "Move the MCP's own agent window to a virtual screen (created by this server, invisible to the user) so Safari paints it. " +
    "WHEN: the agent window is covered by other windows or minimised and you see it: a blank, black or out-of-date screenshot; a menu, dropdown, popover or dialog that does not open or stays empty after a click; a page that never finishes rendering or waits that time out (typical of Google Play Console and Firebase console). " +
    "Also when a click/type/wait/screenshot result says the window is covered. Then repeat the step. Not needed otherwise. " +
    "The window stays there until safari_return_from_new_screen: call that as soon as the steps that need painting are done (it also returns by itself after 5 minutes without use). " +
    "Never raises or focuses Safari and never touches the user's windows. While it exists macOS sees a second screen off the bottom-right corner of the main one.",
  inputSchema: {},
}, wrap(async () => {
  const wid = await ensureAgent();
  const { already, painted } = await bringToNewScreen(wid);
  return text((already ? "the agent window is already on the new screen" : "the agent window is on the new screen") +
    (painted ? " and Safari is painting it." : ", but its current page still reports hidden: check with safari_screenshot.") +
    " Call safari_return_from_new_screen when done.");
}));

reg("safari_return_from_new_screen", {
  description: "Send the agent window back to exactly where it was (position, size, minimised) and remove the virtual screen. Call it once the steps that needed safari_bring_to_new_screen are done.",
  inputSchema: {},
}, wrap(async () => text((await returnFromNewScreen()) ? "the agent window is back where it was; the new screen is removed" : "the agent window was not on a new screen")));

// ---------- page access ----------
reg("safari_js", {
  description:
    "Run JavaScript in a tab and return its JSON result. Default: `code` is one expression. With statements=true it is a function body that must `return`. " +
    "Page helpers available as H (H.find/all/tap/setValue/label). Runs in the page, not via eval, so CSP does not block it. Main frame only (no iframes/shadow DOM).",
  inputSchema: {
    code: z.string(), statements: z.boolean().default(false), tab,
    async: z.boolean().optional().describe("Allow `await` in the code (implies statements; must `return`). Detected automatically when the code contains await."),
    timeoutSeconds: z.number().default(20).describe("Async only: how long to wait for the promise."),
  },
}, wrap(async ({ code, statements, tab: t, async: asyncMode, timeoutSeconds }) => {
  if (asyncMode ?? needsAsync(code)) return text(await runJs(t, code, { async: true, timeoutMs: timeoutSeconds * 1000 }));
  return text(await runJs(t, code, { statements }));
}));

/**
 * A tab read through accessibility, other origins' frames and shadow DOM included (page script cannot see into them): {rows, request, close, wid, href}.
 * Only rows of the tab's own page count. The tab is made its window's current one (that is all Safari exposes).
 * Frames with a role are shown to accessibility for as long as the result is open: close() puts them back.
 */
async function openFrames(t) {
  const { wid } = await selectTab(t);
  const shown = await runJs(t, SHOW_FRAMES_JS, { statements: true });
  const restore = () => (shown ? runJs(t, HIDE_FRAMES_JS, { statements: true }).catch(() => {}) : null);
  try {
    for (let i = 0; ; i++) {
      const { href, iframes } = await runJs(t, "return {href:location.href,iframes:document.querySelectorAll('iframe,frame').length}", { statements: true });
      const ax = await openAx(wid);
      const rows = rowsOfPage(ax.rows, href);
      // WebKit builds a frame's tree, and takes a removed role into account, only after a moment
      const settled = !(shown && rows.some((e) => e.frames.at(-1) === UNKNOWN_DOCUMENT));
      if (((iframes ? rows.some(inFrame) : rows.length) && settled) || i >= 5) return { ...ax, rows, wid, href, close: async () => { ax.close(); await restore(); } };
      ax.close();
      await new Promise((r) => setTimeout(r, 700));
    }
  } catch (e) {
    await restore();
    throw e;
  }
}
const withFrames = async (t, fn) => { const s = await openFrames(t); try { return await fn(s); } finally { await s.close(); } };

reg("safari_read", {
  description: "Return url, title and visible text (innerText) of the page or of one element. frames=true also returns the visible text inside iframes, cross-origin and nested ones included (field contents are never returned).",
  inputSchema: { selector: z.string().optional(), maxChars: z.number().default(6000), frames: z.boolean().default(false), tab },
}, wrap(async ({ selector, maxChars, frames, tab: t }) => {
  const main = await runJs(t,
  `var r=${J(selector || null)}?document.querySelector(${J(selector || "")}):document.body;if(!r)throw new Error('No element for selector');` +
  `var tx=r.innerText.replace(/\\n{3,}/g,'\\n\\n');return {url:location.href,title:document.title,total:tx.length,text:tx.slice(0,${maxChars | 0})}`,
  { statements: true });
  if (!frames) return text(main);
  return text({ ...main, frames: await withFrames(t, ({ rows }) => frameText(rows).map((f) => ({ ...f, text: f.text.slice(0, maxChars) }))) });
}));

reg("safari_elements", {
  description:
    "List visible interactive elements (buttons, links, inputs, role=button/option/tab/...). Use first to learn what can be clicked. " +
    "Each row: index, tag, role, label, aria-label, id, name, type, placeholder, href, rect, disabled. Filter with text or selector. " +
    "frames=true instead lists the controls read through accessibility: those inside iframes (cross-origin, nested) first, then the page's own, shadow DOM included (role, label, the holding document's address; act on them with safari_click frame:, secret_request frame:, keychain_fill_login).",
  inputSchema: {
    frames: z.boolean().default(false),
    text: z.string().optional(), selector: z.string().optional(), limit: z.number().default(60),
    anyVisibility: z.boolean().default(false).describe("Include hidden/zero-size elements."), tab,
  },
}, wrap(async ({ text: tx, selector, limit, anyVisibility, frames, tab: t }) => {
  if (frames) {
    if (selector) throw new Error("selector does not reach into a frame or shadow root: filter with text");
    const found = await withFrames(t, ({ rows }) => frameElements(rows).filter((e) => !tx || e.label.toLowerCase().includes(tx.toLowerCase())));
    return text(`${found.length} control(s), frames first\n${found.slice(0, limit).map((e) => J(e)).join("\n")}`);
  }
  const rows = await runJs(t,
    `var l=H.all({selector:${J(selector || null)},text:${J(tx || null)},anyVisibility:${anyVisibility}});` +
    `return {count:l.length,items:l.slice(0,${limit | 0}).map(function(e,i){var r=e.getBoundingClientRect();return {i:i+1,tag:e.tagName.toLowerCase(),role:e.getAttribute('role'),label:H.label(e),aria:e.getAttribute('aria-label'),id:e.id||undefined,name:e.getAttribute('name')||undefined,type:e.getAttribute('type')||undefined,ph:e.getAttribute('placeholder')||undefined,href:(e.getAttribute('href')||'').slice(0,80)||undefined,x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),disabled:e.disabled||e.getAttribute('aria-disabled')==='true'||undefined}})}`,
    { statements: true });
  const lines = rows.items.map((e) => J(e));
  return text(`${rows.count} match(es)\n${lines.join("\n")}`);
}));

reg("safari_click", {
  description:
    "Click an element with a full pointer/mouse event sequence at the element's real coordinates (works for React/base-ui/Radix controls). Find it by CSS selector and/or visible label text (contains; exact=true for equality). nth is 1-based among matches. " +
    "In editors (contenteditable, input, textarea) it also puts the REAL caret where the click landed, so a later safari_edit_text / safari_press types there (caret: start|end to force an end, none to leave the selection alone). " +
    "x/y click at viewport coordinates instead of the element centre. A natively disabled element is an error; the result says when the element is covered or aria-disabled, or when the page showed no change. " +
    "frame:<site> presses a control of a document of that site, found by text: inside an iframe (cross-origin, nested) or a shadow root. Google Docs (canvas text): line:<n> clicks the nth visible text line and reports the line the caret really landed on. Never moves the user's focus or windows.",
  inputSchema: {
    selector: z.string().optional(), text: z.string().optional(), exact: z.boolean().default(false),
    nth: z.number().default(1), anyVisibility: z.boolean().default(false),
    caret: z.enum(["auto", "start", "end", "none"]).default("auto").describe("Where the caret goes in an editor: auto = at the click point."),
    x: z.number().optional().describe("Viewport x of the click (with y)."), y: z.number().optional(),
    line: z.number().int().optional().describe("Google Docs only: click the nth visible non-empty text line."),
    frame: z.string().optional().describe("Host or URL of the site of the iframe (or, for a shadow root, of the page): click (by text) inside it."), tab,
  },
}, wrap(async ({ selector, text: tx, exact, nth, anyVisibility, caret, x, y, line, frame, tab: t }) => {
  if (frame) {
    if (!tx || selector) throw new Error("in a frame a control is found by text (its label), not by selector");
    return text(await withFrames(t, async ({ rows, request }) => {
      const pick = pickFrameControl(rows, { expected: frame, text: tx, nth, exact });
      if (!pick.ok) throw new Error(pick.reason);
      const r = await request({ op: "press", i: pick.row.i, frames: pick.row.frames });
      if (!r.ok) throw new Error(r.error);
      return "pressed " + J(pick.row.label) + " in the document of " + hostOf(pick.row.frames.at(-1));
    }));
  }
  if (line) return text(await runJs(t, `if(!H.isDocs())throw new Error('line is for Google Docs only');var p=await H.docsPlace({line:${line | 0}});return 'clicked Google Docs line '+${line | 0}+', caret now on line '+p.line`, ASYNC_EDIT));
  const at = x !== undefined && y !== undefined ? `,x:${x},y:${y}` : "";
  const r = await runJs(t,
    `var e=H.find({selector:${J(selector || null)},text:${J(tx || null)},exact:${exact},nth:${nth | 0},anyVisibility:${anyVisibility}});` +
    `if(!e)throw new Error('No matching element');if(H.disabled(e))throw new Error(H.desc(e)+' is disabled: nothing was clicked');` +
    (at ? "var d=[];" : "e.scrollIntoView({block:'center',inline:'center'});var d=H.doubts(e);") +
    // a form control can change without any DOM change: no verdict for those
    `var quiet=/^(INPUT|TEXTAREA|SELECT|LABEL)$/.test(e.tagName)||e.isContentEditable;if(!quiet)H.watch();` +
    `H.tap(e,{caret:${J(caret)}${at}});return {desc:H.desc(e),doubts:d,watched:!quiet}`,
    { statements: true });
  if (r.watched) {
    await new Promise((res) => setTimeout(res, 500));
    // a dialog or a navigation makes this unreadable: that is a reaction
    if (!(await runJs(t, REACTED_JS, { statements: true, osaTimeoutMs: 4000 }).catch(() => true))) r.doubts.push(NO_REACTION_NOTE);
  }
  return text("clicked " + r.desc + r.doubts.map((d) => "\nwarning: " + d).join(""));
}));

// ---------- editors: caret, selection, text (all inside the page; no real keyboard, no foreground) ----------
const EDIT_TARGET = {
  selector: z.string().optional(), text: z.string().optional().describe("Match the element by its visible text (contains). On Google Docs: the text of a heading (found through the document outline)."),
  nth: z.number().default(1),
  line: z.number().int().optional().describe("Google Docs only: the nth visible non-empty text line from the top of the page (1-based). The page text is canvas, so lines are found from pixels and the caret position is checked afterwards."),
  tab,
};
/** Page-side prologue for editing tools: resolves {e, docs} (Docs line/heading or a DOM element). */
const target = (selector, tx, nth, line) => `var T=H.target(${J(selector || null)},${J(tx || null)},${nth | 0},${J(line || 0)});var e=T.e;var DO=T.docs||{};`;
const ASYNC_EDIT = { async: true, timeoutMs: 25000 };

reg("safari_set_caret", {
  description:
    "Put the real caret (collapsed selection) in an editor element, entirely inside the page: no focus change, no real keystrokes. position: start | end | point (centre of the element, or x/y viewport coordinates). " +
    "Afterwards safari_edit_text with useSelection=true, or safari_press, acts at that caret. Works for contenteditable, input, textarea and Google Docs (line:<n> or a heading's text; the result reports the line the caret really landed on).",
  inputSchema: { ...EDIT_TARGET, position: z.enum(["start", "end", "point"]).default("point"), x: z.number().optional(), y: z.number().optional() },
}, wrap(async ({ selector, text: tx, nth, line, position, x, y, tab: t }) => text(await runJs(t,
  target(selector, tx, nth, line) + `var r=await H.select(e,${J(position)},Object.assign({${x !== undefined ? `x:${x},` : ""}${y !== undefined ? `y:${y},` : ""}},DO));return {target:T.docs?'Google Docs':H.desc(e),caret:r}`,
  ASYNC_EDIT))));

reg("safari_select_text", {
  description:
    "Select text inside an editor element, inside the page (real Selection, no focus change, no keystrokes): the whole element (find omitted) or the first/nth occurrence of `find` within it. " +
    "Then safari_edit_text useSelection=true replaces exactly that selection. Works for contenteditable, input, textarea and Google Docs (line:<n> or heading text selects that visual line).",
  inputSchema: { ...EDIT_TARGET, find: z.string().optional().describe("Substring to select inside the element; omit to select all of it. Not available on Google Docs."), occurrence: z.number().default(1) },
}, wrap(async ({ selector, text: tx, nth, line, find, occurrence, tab: t }) => text(await runJs(t,
  target(selector, tx, nth, line) + `var r=await H.select(e,${find ? "'match'" : "'all'"},Object.assign({find:${J(find ?? null)},nth:${occurrence | 0}},DO));return {target:T.docs?'Google Docs':H.desc(e),selection:r}`,
  ASYNC_EDIT))));

reg("safari_edit_text", {
  description:
    "Replace or insert text in an editor WITHOUT focus stealing or real keystrokes: selects the target inside the page, then inserts through the editing pipeline (undo, input events, React/Docs listeners fire). " +
    "Target: an element (selector/text) and what to replace: the whole element (default), `find` (a substring inside it), or useSelection=true (the selection left by safari_click / safari_set_caret / safari_select_text). " +
    "position start|end inserts at that end instead of replacing. Returns the element's text afterwards so the change can be checked. Works for contenteditable, input, textarea and Google Docs " +
    "(line:<n> = nth visible text line, or text = a heading's text from the outline; 'replace' replaces that visual line; the result lists the headings and the line the caret ended on).",
  inputSchema: {
    ...EDIT_TARGET, value: z.string().describe("New text. Empty string deletes the target."),
    find: z.string().optional(), occurrence: z.number().default(1),
    useSelection: z.boolean().default(false).describe("Replace the current selection as it is; selector/text then only name the editor to check."),
    position: z.enum(["start", "end"]).optional().describe("Insert at the start/end of the element instead of replacing."),
  },
}, wrap(async ({ selector, text: tx, nth, line, value, find, occurrence, useSelection, position, tab: t }) => text(await runJs(t,
  (useSelection && !selector && !tx && !line ? `var T={e:document.body,docs:{}};var e=T.e;var DO={};if(!H.isDocs()){e=document.activeElement}` : target(selector, tx, nth, line)) +
  `var where=${J(position || (find ? "match" : "all"))};var sel=${useSelection};` +
  `if(T.docs&&H.isDocs())return await H.docsEdit(e,${J(value)},sel?null:where,Object.assign({find:${J(find ?? null)},nth:${occurrence | 0}},DO));` +
  `if(!sel)await H.select(e,where,{find:${J(find ?? null)},nth:${occurrence | 0}});` +
  `var ok=H.insertText(${J(value)});if(!ok)throw new Error('the editor refused the edit');` +
  `return {target:H.desc(e),after:(H.isField(e)?e.value:e.innerText||e.textContent).slice(0,500)}`,
  ASYNC_EDIT))));

reg("safari_type", {
  description:
    "Set the value of an input/textarea/select/contenteditable using the native setter plus input/change events (React-safe). Optionally press Enter afterwards.",
  inputSchema: {
    value: z.string(), selector: z.string().optional(), text: z.string().optional().describe("Match by label/placeholder/aria-label text."),
    nth: z.number().default(1), submit: z.boolean().default(false), tab,
  },
}, wrap(async ({ value, selector, text: tx, nth, submit, tab: t }) => text(await runJs(t,
  `var e=H.find({selector:${J(selector || null)},text:${J(tx || null)},nth:${nth | 0},anyVisibility:true});if(!e)throw new Error('No matching field');` +
  `e=H.fieldFor(e);H.setValue(e,${J(value)});${submit ? "H.key(e,'Enter');" : ""}return 'typed into '+H.desc(e)`,
  { statements: true }))));

const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
reg("safari_upload", {
  description:
    "Attach local files to a page's file input WITHOUT opening the native file dialog (so it never takes over the keyboard or screen): the bytes are turned into File objects in the page and set through DataTransfer, then input/change events fire. " +
    'mode "input" (default): fill an <input type=file> directly (hidden inputs are fine; default selector input[type=file], or pass selector/text, a label also works). ' +
    'mode "click": click the site\'s own "Upload"/"Choose file" control (selector/text) with the file dialog suppressed, and fill the input it asked for (also detached inputs created by script). ' +
    'mode "drop": dispatch dragenter/dragover/drop with the files on a drop zone (selector/text). ' +
    "Absolute paths only, max 25 MB each; credential/key files (.ssh, .aws, .env, *.pem, ...) are refused. Contents are never returned.",
  inputSchema: {
    files: z.array(z.string()).min(1).describe("Absolute paths (~ is expanded)."),
    mode: z.enum(["input", "click", "drop"]).default("input"),
    selector: z.string().optional(), text: z.string().optional().describe("Match by visible label text."),
    nth: z.number().default(1), tab,
  },
}, wrap(async ({ files, mode, selector, text: tx, nth, tab: t }) => {
  if (mode !== "input" && !selector && !tx) throw new Error(`mode ${mode} needs selector or text (the control to click / the drop zone)`);
  const specs = files.map((f) => {
    const abs = resolve(f.replace(/^~(?=$|\/)/, homedir()));
    let bad = uploadPathProblem(abs);
    if (bad) throw new Error(`${abs}: ${bad}`);
    const real = realpathSync(abs); // follows symlinks: a link into ~/.ssh must not get through
    bad = uploadPathProblem(real);
    if (bad) throw new Error(`${abs} -> ${real}: ${bad}`);
    const st = statSync(real);
    if (!st.isFile()) throw new Error(`${abs} is not a regular file`);
    if (st.size > UPLOAD_MAX_BYTES) throw new Error(`${abs} is ${st.size} bytes; the limit is ${UPLOAD_MAX_BYTES}`);
    return { real, name: basename(real), size: st.size, mtime: Math.round(st.mtimeMs), type: mimeFor(real) };
  });
  const uid = "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const meta = specs.map((sp, i) => ({ id: `${uid}-${i}`, name: sp.name, type: sp.type, mtime: sp.mtime }));
  try {
    for (const [i, sp] of specs.entries()) {
      for (const chunk of chunkString(readFileSync(sp.real).toString("base64"))) {
        await runJs(t, `var s=(window.__smcpUp=window.__smcpUp||{});var f=s[${J(meta[i].id)}]=s[${J(meta[i].id)}]||{parts:[]};f.parts.push(${J(chunk)});return f.parts.length`, { statements: true });
      }
    }
    const out = await runJs(t, `
var M=${J(meta)},mode=${J(mode)},sel=${J(selector || null)},tx=${J(tx || null)},nth=${nth | 0};
var dt=new DataTransfer();
M.forEach(function(m){var f=window.__smcpUp[m.id];if(!f)throw new Error('upload chunks missing (page navigated?)');
  var bytes=f.parts.map(function(p){var b=atob(p),u=new Uint8Array(b.length);for(var i=0;i<b.length;i++)u[i]=b.charCodeAt(i);return u});
  dt.items.add(new File(bytes,m.name,{type:m.type,lastModified:m.mtime}))});
function fileInput(e){
  if(e.tagName==='INPUT'&&e.type==='file')return e;
  if(e.tagName==='LABEL'){var c=e.control||(e.htmlFor&&document.getElementById(e.htmlFor));if(c&&c.type==='file')return c}
  var i=e.querySelector&&e.querySelector('input[type=file]');if(i)return i;
  var l=e.closest&&e.closest('label');if(l&&l.control&&l.control.type==='file')return l.control;
  return null}
function fill(inp){
  if(dt.files.length>1&&!inp.multiple)throw new Error('that input does not accept multiple files');
  inp.files=dt.files;
  inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}));
  return 'set '+M.map(function(m){return m.name}).join(', ')+' on '+H.desc(inp)}
try{
  if(mode==='input'){
    var e=H.find({selector:sel||'input[type=file]',text:tx,nth:nth,anyVisibility:true});if(!e)throw new Error('No matching element');
    var inp=fileInput(e);if(!inp)throw new Error(H.desc(e)+' is not a file input and contains none');
    return fill(inp)}
  if(mode==='drop'){
    var z=H.find({selector:sel,text:tx,nth:nth});if(!z)throw new Error('No matching drop zone');
    ['dragenter','dragover','drop'].forEach(function(n){var ev=new DragEvent(n,{bubbles:true,cancelable:true,dataTransfer:dt});
      if(!ev.dataTransfer)Object.defineProperty(ev,'dataTransfer',{value:dt});z.dispatchEvent(ev)});
    return 'dropped '+M.map(function(m){return m.name}).join(', ')+' on '+H.desc(z)}
  var P=window.__smcpPick;
  if(!P){P=window.__smcpPick={input:null,click:HTMLInputElement.prototype.click,show:HTMLInputElement.prototype.showPicker};
    HTMLInputElement.prototype.click=function(){if(this.type==='file'){P.input=this;return}return P.click.apply(this,arguments)};
    if(P.show)HTMLInputElement.prototype.showPicker=function(){if(this.type==='file'){P.input=this;return}return P.show.apply(this,arguments)}}
  P.input=null;
  var b=H.find({selector:sel,text:tx,nth:nth});if(!b)throw new Error('No matching element to click');
  var direct=fileInput(b);H.tap(b);
  for(var k=0;k<20&&!P.input;k++)await new Promise(function(r){setTimeout(r,100)});
  var got=P.input||direct;if(!got)throw new Error('The click did not ask for a file picker');
  return fill(got)
}finally{
  var Q=window.__smcpPick;if(Q){HTMLInputElement.prototype.click=Q.click;if(Q.show)HTMLInputElement.prototype.showPicker=Q.show;delete window.__smcpPick}
  M.forEach(function(m){delete window.__smcpUp[m.id]})}
`, { async: true, timeoutMs: 15000 });
    return text(out);
  } catch (e) {
    // Do not leave megabytes of base64 parked in the page after a failed upload.
    await runJs(t, `var s=window.__smcpUp||{};${J(meta.map((m) => m.id))}.forEach(function(i){delete s[i]});return true`, { statements: true }).catch(() => {});
    throw e;
  }
}));

reg("safari_press", {
  description: "Dispatch a key (e.g. Enter, Escape, ArrowDown, Tab, Home, a letter) to the focused element or to a selector, INSIDE the page: it can never reach Safari's own chrome or shortcuts (so Cmd+Home / Cmd+Up only move the caret in the editor, they do not navigate the browser). " +
    "modifiers (command, option, control, shift) are sent with the event. In plain DOM editors the key's default action is performed (caret moves, extend selection, Backspace, Enter, typing); on Google Docs the event goes to Docs' own input target. Some controls still ignore synthetic events.",
  inputSchema: { key: z.string(), selector: z.string().optional(), modifiers: z.array(z.enum(["command", "option", "control", "shift"])).default([]), tab },
}, wrap(async ({ key, selector, modifiers, tab: t }) => text(await runJs(t,
  `var m={meta:${modifiers.includes("command")},alt:${modifiers.includes("option")},ctrl:${modifiers.includes("control")},shift:${modifiers.includes("shift")}};` +
  `var k=${J(key)};var e=${J(selector || null)}?document.querySelector(${J(selector || "")}):(document.activeElement||document.body);if(!e)throw new Error('No element');` +
  `if(H.isDocs()&&!${J(selector || null)}){var sk=H.sink();if(sk){H.keyDocs(sk,k,m);return 'pressed '+k+' in Docs'}}` +
  `var go=['keydown','keypress','keyup'].map(function(n){return e.dispatchEvent(new KeyboardEvent(n,{key:k,code:k,bubbles:true,cancelable:true,metaKey:m.meta,ctrlKey:m.ctrl,altKey:m.alt,shiftKey:m.shift}))});` +
  `var did=go[0]&&(e.isContentEditable||H.isField(e)||H.host(e))&&!H.isField(e)?H.keyDefault(k,m):false;return 'pressed '+k+(did?' (default action applied)':'')`,
  { statements: true }))));

server.registerTool("safari_native_key", {
  description:
    "Sends a REAL (isTrusted) keystroke. On an agent-window tab it goes to that window alone, in the background: no focus change, the user keeps typing elsewhere (needs Accessibility permission for the calling app, and Safari not being the frontmost app). " +
    "Otherwise it is a LAST RESORT through System Events that raises Safari. Page-scoped tools are still the first choice: " +
    "safari_click (puts the real caret), safari_set_caret / safari_select_text / safari_edit_text (text in contenteditable, input, Google Docs), safari_press (keys, incl. Cmd/Option/Shift combos, scoped to the page). Use this only for controls that ignore all synthetic input (e.g. Angular Material mat-select). " +
    "Guards: the foreground route needs allowForeground=true and is refused while the user is at the Mac (keyboard/mouse input in the last 5 minutes); refused on Google Docs/Sheets/Slides editors; shortcuts with command/control need allowShortcut=true and are never sent to the browser's own chrome keys (Cmd+Home/Up/Left/Right/[/]/L/T/W/N/Q...). " +
    "It checks that the target window is frontmost and focused before typing and always restores the previously frontmost app and the user's own window/tab afterwards. Needs Accessibility permission for the calling app.",
  inputSchema: {
    key: z.string().describe("Down, Up, Left, Right, Return, Tab, Space, Escape, Delete, Home, End, PageUp, PageDown; any other value is typed as text."),
    allowForeground: z.boolean().default(false).describe("Only for the foreground route: acknowledges that Safari is raised and the keyboard is used briefly."),
    allowShortcut: z.boolean().default(false).describe("Needed to send command/control combinations (never the browser-chrome ones)."),
    selector: z.string().optional().describe("Focus this element first (CSS selector)."),
    modifiers: z.array(z.enum(["command", "option", "control", "shift"])).default([]),
    repeat: z.number().default(1),
    tab,
  },
}, hinted(wrap(async ({ key, allowForeground, allowShortcut, selector, modifiers, repeat, tab: t }) => {
  if ((modifiers.includes("command") || modifiers.includes("control")) && !allowShortcut) throw new Error("command/control shortcuts need allowShortcut=true. They would hit Safari's own shortcuts if the page does not take them: use safari_press (page-scoped) instead.");
  if (isBrowserShortcut(key, modifiers)) throw new Error(`${modifiers.join("+")}+${key} is a Safari browser shortcut (navigation/tabs/windows): refused. Use safari_press (scoped to the page, moves the caret only).`);
  const info = await runJs(t, "return {url:location.href}", { statements: true });
  if (isGoogleEditorUrl(info.url)) throw new Error("Real keystrokes are refused on Google Docs/Sheets/Slides (the caret there is not the DOM caret, so keys land in the wrong place). Use safari_click + safari_edit_text / safari_select_text / safari_press, which work in the page.");
  if (selector) await runJs(t, `var e=document.querySelector(${J(selector)});if(!e)throw new Error('No element for selector');e.focus();return document.activeElement===e||e.contains(document.activeElement)`, { statements: true });
  const sent = () => `sent ${KEY_CODES[key.toLowerCase()] !== undefined ? key : J(key)}${modifiers.length ? " + " + modifiers.join("+") : ""}${repeat > 1 ? " x" + Math.min(50, repeat | 0) : ""}`;
  const presses = backgroundPresses(key, modifiers, repeat);
  const { window: keyWindow } = await tabAddress(t);
  let why = "that needs an agent-window tab and a named key, letters or digits";
  if (presses && String(keyWindow) === storedAgentId()) {
    await selectTab(t);
    // keys that go into a frame never reach the page's listener: then nothing can be said about delivery
    const before = await runJs(t, "window.__smcpKeys=0;addEventListener('keydown',function(){window.__smcpKeys++},{capture:true,once:true});var a=document.activeElement;return {inFrame:!!a&&/^I?FRAME$/.test(a.tagName),href:location.href}", { statements: true });
    const r = await sendKeysInBackground(storedAgentId(), presses).catch((e) => { if (allowForeground) return { sent: false, why: e.message }; throw e; });
    if (r.sent) {
      await new Promise((r) => setTimeout(r, 300));
      // a key that loads another page takes the counter with it: only a page that is still there and saw nothing is a failure
      const after = await runJs(t, "return {keys:window.__smcpKeys,href:location.href}", { statements: true }).catch(() => ({}));
      if (after.keys === 0 && before.inFrame)
        return text(sent() + " in the background to a page whose focus is inside a frame: delivery cannot be observed there, so check the result (it may well have submitted)");
      if (after.keys === 0 && after.href === before.href)
        throw new Error("The key was posted to the agent window but did not reach the page (Safari's toolbar may hold the focus there): click into the page with safari_click and retry.");
      return text(sent() + " in the background (no focus change)");
    }
    why = r.why;
  }
  if (!allowForeground) throw new Error("This keystroke cannot be sent in the background (" + why + "). Prefer safari_click / safari_set_caret / safari_edit_text / safari_press. allowForeground=true raises Safari and uses the keyboard, once the user is away.");
  await assertUserAway("a real keystroke", "safari_click / safari_set_caret / safari_edit_text / safari_press work inside the page");
  // Safari is raised on purpose here: the focus guard keeps out of it.
  return onPurpose(async () => {
    // Remember what the user had in front so it can be put back afterwards.
    const [prevApp, prevWin, prevTab] = (await osa(`
set tb to character id 9
tell application "System Events" to set fa to name of first application process whose frontmost is true
tell application "Safari"
  set wid to 0
  set cti to 0
  if (count of windows) > 0 then
    set wid to id of window 1
    set cti to index of current tab of window 1
  end if
end tell
return fa & tb & wid & tb & cti`)).split("\t");
    let targetWin = "";
    try {
      // The keystroke goes to the front window's current tab: make sure it is the requested one.
      const sel = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari"
    set current tab of window (item 1 of loc) to tab (item 2 of loc) of window (item 1 of loc)
    set index of window (item 1 of loc) to 1
    activate
    return id of window (item 1 of loc)
  end tell
end run`;
      targetWin = await osa(sel, await tabArgs(t));
      // Never type into whatever else is in front: Safari must be frontmost and the page must have focus.
      await new Promise((r) => setTimeout(r, 250));
      const front = await osa('tell application "System Events" to name of first application process whose frontmost is true');
      if (front !== "Safari") throw new Error(`Safari did not come to the front (frontmost is ${front}); no keystroke sent.`);
      if (!(await runJs(t, "return document.hasFocus()", { statements: true }))) throw new Error("The page does not have keyboard focus; no keystroke sent.");
      const code = KEY_CODES[key.toLowerCase()];
      const using = modifiers.length ? ` using {${modifiers.map((m) => m + " down").join(", ")}}` : "";
      const body = code !== undefined ? `key code ${code}${using}` : `keystroke ${J(key)}${using}`;
      const n = Math.max(1, Math.min(50, repeat | 0));
      await osa(`delay 0.3\ntell application "System Events"\n  repeat ${n} times\n    ${body}\n    delay 0.15\n  end repeat\nend tell`);
      return text(sent());
    } finally {
      await osa(`
on run argv
  tell application "Safari"
    try
      set w to first window whose id is (item 2 of argv as integer)
      if (item 3 of argv as integer) > 0 then set current tab of w to tab (item 3 of argv as integer) of w
      set index of w to 1
    end try
    try
      -- the agent window goes back behind the user's windows
      if (item 4 of argv) is not "" and (item 4 of argv) is not (item 2 of argv) then set index of (first window whose id is (item 4 of argv as integer)) to (count of windows)
    end try
  end tell
  if item 1 of argv is not "Safari" then tell application (item 1 of argv) to activate
end run`, [prevApp, prevWin, prevTab, targetWin]).catch(() => {});
    }
  });
})));

// A JavaScript alert/confirm/prompt/beforeunload dialog is drawn by Safari itself (not by the page), so no page script can
// click it, and while it is open every do-JavaScript call blocks. It is a group of the window's tab group in the
// accessibility tree, so System Events can read it and press its buttons (AXPress: no focus change, no keyboard).
const DIALOG = `
on run argv
  set act to item 1 of argv
  set wantTitle to item 2 of argv
  set promptText to item 3 of argv
  set tb to character id 9
  tell application "System Events" to tell process "Safari"
    set found to {}
    repeat with w in windows
      if (name of w) is wantTitle then
        repeat with sg in (UI elements of w whose role is "AXSplitGroup")
          repeat with tg in (UI elements of sg whose role is "AXTabGroup")
            repeat with g in (UI elements of tg whose role is "AXGroup")
              if (count of (UI elements of g whose role is "AXButton")) > 0 then set end of found to contents of g
            end repeat
          end repeat
        end repeat
      end if
    end repeat
    if (count of found) is 0 then return "none"
    if (count of found) > 1 then error "Several Safari windows titled " & wantTitle & " show a dialog; refusing to guess which to press."
    set g to item 1 of found
    set btns to (UI elements of g whose role is "AXButton")
    set bnames to {}
    repeat with b in btns
      set end of bnames to (name of b as text)
    end repeat
    set dlgTitle to ""
    try
      set dlgTitle to value of (first UI element of g whose role is "AXStaticText")
    on error
      try
        set dlgTitle to name of (first UI element of g whose role is "AXStaticText")
      end try
    end try
    set dlgMsg to ""
    try
      set dlgMsg to value of (first UI element of (first UI element of g whose role is "AXScrollArea") whose role is "AXTextArea")
    end try
    set AppleScript's text item delimiters to ","
    set joined to bnames as text
    set AppleScript's text item delimiters to ""
    if act is "read" then return "found" & tb & dlgTitle & tb & dlgMsg & tb & joined
    set yesNames to {"OK", "Leave", "Reload", "Allow", "Yes", "Continue"}
    set noNames to {"Cancel", "Stay", "Don't Allow", "No"}
    set chosen to missing value
    repeat with b in btns
      if act is "accept" and (name of b as text) is in yesNames then set chosen to contents of b
      if act is "dismiss" and (name of b as text) is in noNames then set chosen to contents of b
    end repeat
    if chosen is missing value then
      if act is "accept" then set chosen to last item of btns
      if act is "dismiss" then set chosen to first item of btns
    end if
    if promptText is not "" and act is "accept" then
      set tf to missing value
      try
        set tf to first UI element of g whose role is "AXTextField"
      end try
      if tf is missing value then
        try
          set tf to first UI element of (first UI element of g whose role is "AXScrollArea") whose role is "AXTextField"
        end try
      end if
      if tf is missing value then error "This dialog has no text field; it is not a prompt()."
      set value of tf to promptText
    end if
    set chosenName to name of chosen as text
    perform action "AXPress" of chosen
    return "pressed" & tb & dlgTitle & tb & dlgMsg & tb & chosenName
  end tell
end run`;

/** Reads or answers the native dialog over a tab's window. Dialogs belong to a window; windows are matched by title, and the match is refused when it is ambiguous. */
async function dialogOp(t, action, answer) {
  const title = await osa(FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari" to return name of window (item 1 of loc)
end run`, await tabArgs(t));
  const out = await osa(DIALOG, [action, title, answer || ""]);
  // behind the lock screen System Events sees no window content, which would read as "no dialog"
  if (out === "none" && (await screenLocked())) throw new Error(DIALOG_LOCKED);
  if (out === "none") return "No dialog is open in that window.";
  const [state, dlgTitle, message, buttons] = out.split("\t");
  return state === "pressed"
    ? `pressed "${buttons}" on ${J(dlgTitle)} dialog: ${J(message)}`
    : `${J(dlgTitle)} dialog: ${J(message)} (buttons: ${buttons})`;
}

reg("safari_dialog", {
  description:
    "Read or answer a native JavaScript dialog (alert / confirm / prompt / 'discard unsaved changes' beforeunload) that Safari shows over a tab. " +
    "Such a dialog blocks the page, so safari_click / safari_js time out until it is answered (timeouts say so). It works in the background: no focus change, no keystrokes. " +
    "action read (default) returns the message and buttons, or 'none' if no dialog is open; accept presses OK/Leave (for prompt() pass text to fill the field first); dismiss presses Cancel/Stay (an alert has only OK, which dismiss presses). " +
    "Needs Accessibility permission for the app that runs the server. While the Mac's screen is locked no dialog can be seen: it says so.",
  inputSchema: {
    action: z.enum(["read", "accept", "dismiss"]).default("read"),
    text: z.string().optional().describe("Answer for prompt(); only with action accept."),
    tab,
  },
}, wrap(async ({ action, text: answer, tab: t }) => text(await dialogOp(t, action, answer))));

reg("safari_wait", {
  description: "Poll until a condition holds: element visible (selector), page text contains `text`, URL contains `urlContains`. gone=true waits for the condition to become false. Returns on success; errors on timeout.",
  inputSchema: {
    selector: z.string().optional(), text: z.string().optional(), urlContains: z.string().optional(),
    gone: z.boolean().default(false), timeoutSeconds: z.number().default(15), tab,
  },
}, wrap(async ({ selector, text: tx, urlContains, gone, timeoutSeconds, tab: t }) => {
  if (!selector && !tx && !urlContains) throw new Error("Give selector, text, or urlContains");
  const cond =
    `var ok=true;` +
    (selector ? `ok=ok&&!!H.find({selector:${J(selector)}});` : "") +
    (tx ? `ok=ok&&document.body.innerText.indexOf(${J(tx)})>-1;` : "") +
    (urlContains ? `ok=ok&&location.href.indexOf(${J(urlContains)})>-1;` : "") +
    `return ${gone ? "!ok" : "ok"}`;
  const deadline = Date.now() + timeoutSeconds * 1000;
  let n = 0;
  while (Date.now() < deadline) {
    n++;
    try { if (await runJs(t, cond, { statements: true })) return text(`condition met after ${n} check(s)`); } catch { /* page navigating */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out after ${timeoutSeconds}s waiting for condition`);
}));

// Secrets (API keys etc.) can be moved from a page to a file without passing through the model.
server.registerTool("safari_extract_to_file", {
  description:
    "Read one value from the page (an attribute, an input's value, or text) and write it to a file with mode 600. The value is NOT returned (only its length and last 2 chars), so secrets never enter the conversation.",
  inputSchema: {
    path: z.string().describe("Destination file; ~ is expanded."),
    selector: z.string().optional(), text: z.string().optional(),
    source: z.string().default("value").describe('"value", "text", or an attribute name such as data-copy-value or aria-label.'),
    stripPrefix: z.string().optional().describe('Remove this leading text, e.g. "Copy " from an aria-label.'),
    nth: z.number().default(1), tab,
  },
}, wrap(async ({ path, selector, text: tx, source, stripPrefix, nth, tab: t }) => {
  let v = await runJs(t,
    `var e=H.find({selector:${J(selector || null)},text:${J(tx || null)},nth:${nth | 0},anyVisibility:true});if(!e)throw new Error('No matching element');` +
    `var s=${J(source)};return s==='value'?e.value:s==='text'?e.innerText:e.getAttribute(s)`,
    { statements: true });
  if (typeof v !== "string" || !v) throw new Error("Element has no such value");
  if (stripPrefix && v.startsWith(stripPrefix)) v = v.slice(stripPrefix.length);
  const dest = path.replace(/^~(?=$|\/)/, homedir());
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, v + "\n", { mode: 0o600 });
  chmodSync(dest, 0o600);
  return text(`wrote ${v.length} chars to ${dest} (mode 600), ends with …${v.slice(-2)}`);
}));

// ---------- screenshot ----------
reg("safari_screenshot", {
  description:
    "Screenshot a Safari window (CGWindowID capture, of the window's CURRENT tab only). A covered or minimised agent window is not painted: see safari_bring_to_new_screen. Selects the tab first. Returns the image and saves a PNG under ~/.local/share/safari-mcp/shots/.",
  inputSchema: { tab, maxWidth: z.number().default(1600), savePath: z.string().optional() },
}, wrap(async ({ tab: t, maxWidth, savePath }) => {
  const { wid } = await selectTab(t);
  await new Promise((r) => setTimeout(r, 500)); // let the tab render
  mkdirSync(SHOTS, { recursive: true });
  const out = savePath ? savePath.replace(/^~(?=$|\/)/, homedir()) : join(SHOTS, `shot-${Date.now()}.png`);
  const run = (cmd, args) => new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let e = ""; p.stderr.on("data", (d) => (e += d));
    p.on("close", (c) => (c === 0 ? res() : rej(new Error(`${cmd} failed: ${e.trim()}`))));
  });
  await run("screencapture", ["-x", "-o", "-l", wid, out]);
  await run("sips", ["-Z", String(maxWidth), out]);
  const b64 = readFileSync(out).toString("base64");
  return { content: [{ type: "text", text: out }, { type: "image", data: b64, mimeType: "image/png" }] };
}));

// ---------- saved logins and secret requests ----------
// The secret is read or typed inside this process and handed to its destination; it never goes into a tool result, log, error or argv.
// Test mode (SAFARI_MCP_TEST_MODE=1, set only by test/keychain-smoke.mjs): http://localhost is accepted and the fake security of the smoke test is used.
const TEST_MODE = process.env.SAFARI_MCP_TEST_MODE === "1";
const KEYCHAIN = process.env.SAFARI_MCP_KEYCHAIN || ""; // empty = the user's default keychains; set by tests to a throwaway keychain file
const json = (o) => text(JSON.stringify(o));

/** Wraps a secret tool: fn(args, S) pushes every secret it handles onto S, and everything returned or thrown is redacted of S. */
const secretTool = (fn) => async (a) => {
  const S = [];
  try {
    const r = await fn(a, S);
    return { content: r.content.map((c) => (c.type === "text" ? { ...c, text: redact(c.text, S) } : c)) };
  } catch (e) { return fail(new Error(redact(String((e && e.message) || e), S))); }
};

/**
 * Like runJs (statements), but the script travels inside the AppleScript text on osascript's STDIN instead of argv, so a secret in the code never shows up in ps.
 * The script is ASCII-only (non-ASCII as \u escapes), whatever encoding osascript assumes for stdin.
 */
async function runJsSecret(tab, code, S) {
  const js = toAsciiJs(wrapJs(code, { statements: true }));
  const script = FIND_TAB + "\non run argv\n  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)\n  tell application \"Safari\" to return do JavaScript " + appleScriptString(js) + " in tab (item 2 of loc) of window (item 1 of loc)\nend run";
  try { return parseResult(await osa(script, await tabArgs(tab))); }
  catch (e) { throw new Error(redact(String((e && e.message) || e), S)); }
}

// After a password is submitted Safari asks to save it and comes forward on its own. SAFARI_MCP_PASSWORD_SUBMIT=allow is for a Mac where
// Safari's AutoFill of user names and passwords is off, so that no sheet appears.
const assertMaySubmitPassword = () => process.env.SAFARI_MCP_PASSWORD_SUBMIT === "allow" ? undefined :
  assertUserAway("submitting a password (Safari comes forward with its Save Password sheet)", "fill without submitting, then safari_window action=show and ask the user to press Sign in; do not click it yourself");
const SAVE_PROMPT = "Safari may now show its own \"Save Password?\" sheet and bring its window forward; only the user can answer it (Not Now). The server never presses it.";
const APPROVAL_HELP = "macOS is asking the user to let this tool read the saved password (a Keychain dialog: Allow / Always Allow). Only the user can answer it. Nothing was filled; call again after they have.";

server.registerTool("keychain_list_logins", {
  description:
    "List saved web logins in the macOS login keychain: host, account (username) and server only, never passwords, and no Keychain prompt. Optional site (host or URL) keeps logins of that site (same registrable domain). " +
    "Logins saved in iCloud Keychain / the Passwords app are NOT visible here (macOS gives them to no command-line tool); add the ones you need with keychain_save_login.",
  inputSchema: { site: z.string().optional().describe("Host or URL; matches the same site (eTLD+1), e.g. huawei.com matches id1.cloud.huawei.com.") },
}, secretTool(async ({ site }) => {
  const want = site ? hostOf(site) : "";
  if (site && !want) throw new Error("site is not a host or URL");
  const rows = (await listLogins({ keychain: KEYCHAIN })).filter((i) => !want || siteKey(i.host) === siteKey(want));
  const body = rows.map((i) => i.host + " | " + i.account + (i.server !== i.host ? " | " + i.server : "")).join("\n");
  return text(rows.length + " login(s)" + (want ? " for " + want : "") + (rows.length ? "\n" + body : ". iCloud Keychain / Passwords-app logins are not readable from here; keychain_save_login adds one to the login keychain."));
}));

server.registerTool("keychain_fill_login", {
  description:
    "Fill the saved login for the page open in the tab into its login form, using the macOS login keychain. The password is read inside the server and injected into the page: it is never returned or logged. " +
    "Handles two-step logins: fills whichever step the page shows (step: username | password | both) and says which; call again after the next page loads. submit=true then clicks the form's sign-in button (Safari may then show its own Save Password sheet, which only the user can answer). " +
    "Refuses unless the page is https (localhost only in tests) and the Keychain item's server is the same site (eTLD+1) as the page's real host, the form posts to that site, and it is not a sign-up form. With several saved accounts for the site it asks for account instead of guessing. " +
    "A sign-in form inside an iframe (cross-origin, nested) or a shadow root works too (looked for when the page's own document has no login field, or with frame=true); the holding document's real address must be https. " +
    "When the frame is another site than the page or than site (a third-party sign-in), the owner is first asked on the Mac/iPhone to approve that origin (they type ok); two-step sign-ins take one call per step. " +
    "If macOS shows its one-time Keychain approval dialog the result is status waiting_for_keychain_approval: only the user can answer it (Always Allow), then call again. Only the login keychain is read (see keychain_list_logins).",
  inputSchema: {
    site: z.string().optional().describe("Expected site (host or URL) of the document that holds the form: the page, or the iframe. Default: the page's host."),
    frame: z.boolean().default(false).describe("The login form is inside an iframe or shadow root: look there even though the page has other fields."),
    account: z.string().optional().describe("Username of the saved login (from keychain_list_logins). Needed when the site has several."),
    submit: z.boolean().default(false), tab,
    approvalSeconds: z.number().int().min(5).max(300).default(60).describe("How long to wait for the user's Keychain approval."),
  },
}, secretTool(async ({ site, account, submit, frame, tab: t, approvalSeconds }, S) => {
  await ownTarget(t);
  const probe = await runJs(t, LOGIN_PROBE_JS, { statements: true });
  const page = pageDestinationDecision({ pageUrl: probe.href, allowLocalhost: TEST_MODE });
  if (!page.ok) throw new Error("refused: " + page.reason);
  const nothing = "no login field is visible on " + page.pageHost + " (open the sign-in page first)";
  if (site && !hostOf(site)) throw new Error("refused: site is not a host or URL");

  // The form is in the page's own document, or (no field there) in a frame or shadow root.
  const framed = frame || probe.step === "none";
  const lookInFrames = async (s) => {
    const plan = frameLoginPlan(s.rows, { expected: site, allowLocalhost: TEST_MODE });
    if (!plan.ok) throw new Error("refused: " + nothing + "; " + plan.reason);
    return plan;
  };
  let at;
  if (framed) at = await withFrames(t, lookInFrames).catch((e) => { throw new Error(String(e.message).startsWith("refused") ? e.message : "refused: " + nothing + "; frames could not be read: " + e.message); });
  else {
    if (probe.step === "none") throw new Error(nothing);
    if (probe.passwordFields > 1 || probe.newPassword) throw new Error("refused: " + page.pageHost + " shows a sign-up or change-password form, not a sign-in form");
    const act = actionDecision({ pageUrl: probe.href, actionUrl: probe.formAction, allowLocalhost: TEST_MODE });
    if (!act.ok) throw new Error("refused: " + act.reason);
    if (site && siteKey(hostOf(site)) !== siteKey(page.pageHost)) throw new Error("refused: site " + hostOf(site) + " is not the page's site " + page.pageHost);
    at = { step: probe.step };
  }
  const url = framed ? at.frameUrl : probe.href, host = framed ? at.host : page.pageHost;

  const all = await listLogins({ keychain: KEYCHAIN });
  let here = all.filter((i) => loginHostDecision({ pageUrl: url, server: i.server, allowLocalhost: TEST_MODE }).ok);
  // a third-party sign-in frame: the login may be saved for the site the user is signing in to (the owner approves the frame's origin below)
  if (!here.length && at.thirdParty) here = all.filter((i) => siteKey(i.host) === siteKey(hostOf(site) || page.pageHost));
  if (!here.length) throw new Error("refused: no saved login in the login keychain for " + host + (all.length ? " (" + all.length + " saved login(s) exist for other sites: " + [...new Set(all.map((i) => i.host))].slice(0, 5).join(", ") + "; they are never offered to this page)" : "") + ". Logins in iCloud Keychain / the Passwords app are not readable here; keychain_save_login adds one. " + USER_STEP_NOTE);
  const accounts = [...new Set(here.map((i) => i.account))];
  if (account && !accounts.includes(account)) throw new Error("no saved login for that account on " + host + "; saved accounts: " + accounts.join(", "));
  if (!account && accounts.length > 1) return json({ ok: false, status: "choose_account", host, accounts, message: "several saved accounts; call again with account" });
  const item = here.find((i) => i.account === (account || accounts[0]));
  let password = null;
  if (submit && at.step !== "username") await assertMaySubmitPassword();
  if (at.thirdParty) {
    const answer = await askHere({ decision: at, what: "APPROVE? Type ok to fill the saved login " + item.account + " (saved for " + item.host + ") into", kind: "text", timeoutSeconds: approvalSeconds,
      note: "Type ok (not a password) to approve a sign-in frame from " + at.host,
      belongs_to: "Your saved login " + item.account + " (saved for " + item.host + ")",
      after: "With ok, its password is filled into that frame on " + page.pageHost + "; with anything else, nothing is" });
    if (answer.r || !approvedAnswer(answer.value)) return json({ ok: false, status: "not_approved", origin: at.origin, page: page.pageHost, message: "the sign-in frame is another site than the page or the expected one and the owner did not approve it" + (answer.r ? " (" + answer.r.status + (answer.r.error ? ": " + answer.r.error : "") + ")" : "") + "; nothing was filled" });
  }
  if (at.step !== "username") { // the username step needs no secret, so no Keychain prompt
    const r = await readPassword({ server: item.server, account: item.account, keychain: KEYCHAIN, timeoutMs: approvalSeconds * 1000 });
    if (r.status === "waiting") return json({ ok: false, status: "waiting_for_keychain_approval", host, account: item.account, message: APPROVAL_HELP });
    if (r.status === "denied") return json({ ok: false, status: "denied_by_user", host, account: item.account, message: "the user declined the Keychain request" });
    if (r.status === "notfound") throw new Error("the Keychain item for that account is gone");
    if (r.status === "locked") throw new Error("the login keychain is locked; the user must unlock it");
    if (r.status !== "ok") throw new Error("could not read the Keychain item: " + r.message);
    password = r.password; S.push(password);
  }
  let out;
  if (framed) {
    await ownTarget(t);
    out = await withFrames(t, async (s) => {
      // looked at again, after however long the Keychain took: the same frame, showing the same step
      const now = await lookInFrames(s);
      if (now.origin !== at.origin || now.step !== at.step || s.href !== probe.href) throw new Error("refused: the page or frame changed; nothing was filled");
      const filled = [];
      const put = async (row, value, what) => {
        const r = await s.request({ op: "fill", i: row.i, frames: row.frames, value });
        if (!r.ok) throw new Error(what + ": " + r.error);
        filled.push(what);
      };
      if (now.user) await put(now.user, item.account, "username");
      if (now.password) await put(now.password, password, "password");
      if (!submit) return { filled };
      const button = pickFrameButton(s.rows, now.frames);
      const pressed = button && (await s.request({ op: "press", i: button.i, frames: button.frames }));
      return { filled, submitted: pressed?.ok ? "click" : false };
    });
  } else {
    const u = new URL(probe.href);
    out = await runJsSecret(t, loginFillJs({ host: u.hostname.toLowerCase(), protocol: u.protocol, step: probe.step, formAction: probe.formAction, user: probe.step === "password" ? null : item.account, password, submit, pin: probe.pin }), S);
  }
  password = null;
  return json({ ok: true, host, ...(framed ? { frame: true, page: page.pageHost } : {}), account: item.account, step: at.step, filled: out.filled, submitted: out.submitted || false,
    ...(out.submitted && at.step !== "username" ? { note: SAVE_PROMPT } : {}),
    ...(at.step === "username" ? { next: "username step filled; when the password page has loaded, call keychain_fill_login again" } : {}) });
}));

const TARGET = z.object({
  type: z.enum(["page", "keychain", "file"]).describe("Where the secret goes: page (a field in a tab) | keychain (login keychain item) | file (mode 600). For a command use run_with_secret."),
  selector: z.string().optional().describe("page: CSS selector of the field."), text: z.string().optional().describe("page: the field's label/placeholder text."),
  nth: z.number().int().min(1).default(1), tab: z.string().optional().describe("page: tab spec (default: the agent window's current tab)."),
  submit: z.boolean().optional().describe("page: after filling, press the field's own form button. Declared up front: the user sees it before typing."),
  frame: z.string().optional().describe("page: the field is inside an iframe or shadow root, where page script cannot reach: the site of the document that holds it (host or URL; \"any\" if unknown). Name the field with text (its label); click names a button next to it. selector and submit do not work there."),
  boxes: z.number().int().min(2).max(12).optional().describe("page: a one-time code split over this many one-character boxes. text names the first box (omit it when they are the only fields of their document)."),
  click: z.string().optional().describe("page: after filling, press the button with this text (e.g. \"Sign in\"). Not with submit."), click_selector: z.string().optional().describe("page: the same, the button named by a CSS selector."),
  server: z.string().optional().describe("keychain: host of the site, e.g. id1.cloud.huawei.com."), account: z.string().optional().describe("keychain: username."),
  path: z.string().optional().describe("file: destination path (~ ok). Inside a git repo it must be gitignored."), overwrite: z.boolean().optional().describe("file: replace an existing file."),
});

/** Window id and tab number of a tab spec: what the hub needs to find the tab itself. */
async function tabAddress(tab) {
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv, item 3 of argv)
  tell application "Safari" to return ((id of window (item 1 of loc)) as text) & ":" & ((item 2 of loc) as text)
end run`;
  const [window, n] = (await osa(script, await tabArgs(tab))).split(":").map(Number);
  return { window, tab: n };
}

/** A secret never goes into another session's window, whatever tab spec led there. */
async function ownTarget(t) {
  const at = await tabAddress(t);
  if (otherAgentWindows().includes(String(at.window))) throw new Error("refused: that tab is in another session's agent window");
  return at;
}

const FRAME_PUT = fileURLToPath(new URL("./frame-put.mjs", import.meta.url));
/**
 * Asks the owner through the hub and gets what they typed back here. The hub types into pages with page script, which cannot enter a
 * frame, so it is asked to run a command instead: the comment lines of that command are what the owner sees and approves, and
 * frame-put.mjs hands the value over a private socket. Nothing is used unless the hub itself says it ran the command.
 */
async function askHere({ decision, what, note, belongs_to, after, kind, timeoutSeconds }) {
  let value = null;
  const dir = mkdtempSync(join(tmpdir(), "smcp-")), sock = join(dir, "s");
  const server = net.createServer((c) => {
    let got = "";
    c.on("error", () => {});
    c.on("data", (d) => {
      got += d;
      if (value !== null || !got.includes("\n")) return;
      try { value = String(JSON.parse(got.slice(0, got.indexOf("\n"))).value); } catch { return c.end(); }
      c.end("ok\n");
    });
  });
  try {
    await new Promise((res, rej) => { server.once("error", rej); server.listen(sock, res); });
    chmodSync(sock, 0o600);
    const command = approvalCommand({ decision, what, argv: [process.execPath, FRAME_PUT, sock] });
    const r = await askHub({ target: { type: "env", name: "FRAME_SECRET", command, cwd: homedir(), timeout: 30 }, kind, timeoutSeconds, note: note.slice(0, 120), belongs_to, after });
    if (r.ok && r.exit_code === 0 && value !== null) return { value };
    return { r: r.ok ? { ok: false, status: "failed", error: "the hub ran the command but the value did not arrive" } : r };
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** secret_request into a frame or shadow root (or split boxes): the document's real address is shown, then checked again before typing. */
async function frameSecret({ note, belongs_to, after, kind, target: T, timeoutSeconds }, S) {
  if ((!T.text && !T.boxes) || T.selector || T.submit || T.click_selector) throw new Error("a field in a frame or shadow root is named by text (its label) only; to sign in after filling, name the button with click (no selector, submit or click_selector)");
  if (kind === "password" && T.boxes) throw new Error("boxes is for one-time codes (kind otp or text)");
  if (kind === "password" && T.click) await assertMaySubmitPassword();
  await ownTarget(T.tab);
  const want = { expected: T.frame, text: T.text, nth: T.nth, boxes: T.boxes, secure: kind === "password", allowLocalhost: TEST_MODE };
  const pickIn = (rows) => (T.boxes ? pickFrameBoxes(rows, want) : pickFrameField(rows, want));
  const seen = await withFrames(T.tab, ({ rows, href }) => ({ ...pickIn(rows), href }));
  if (!seen.ok) throw new Error("refused: " + seen.reason);

  const answer = await askHere({ decision: seen, what: T.boxes ? "Types a " + T.boxes + "-box code into" : "Types it into", kind, timeoutSeconds, note, belongs_to, after });
  if (answer.r) return json(answer.r);
  const value = answer.value;
  S.push(value);
  if (T.boxes && [...value].length !== T.boxes) return json({ ok: false, status: "refused", error: "nothing was filled: the code typed does not have " + T.boxes + " characters" });
  await ownTarget(T.tab);
  return json(await withFrames(T.tab, async ({ rows, request, href }) => {
    const pick = pickIn(rows);
    if (!pick.ok) return { ok: false, status: "refused", error: "nothing was filled: " + pick.reason };
    if (href !== seen.href || pick.origin !== seen.origin) return { ok: false, status: "refused", error: "nothing was filled: the page or frame changed while the user was typing" };
    const fields = T.boxes ? pick.rows : [pick.row], values = T.boxes ? [...value] : [value];
    for (const [i, row] of fields.entries()) {
      const r = await request({ op: "fill", i: row.i, frames: row.frames, value: values[i] });
      // a code page often moves on by itself at the last box, before it can be read back
      if (!r.ok) return { ok: false, status: "failed", error: (T.boxes ? "box " + (i + 1) + " of " + T.boxes + ": " : "") + r.error };
    }
    const out = { ok: true, status: "done", host: pick.host, page: pick.pageHost, filled: true };
    if (!T.click) return out;
    const button = pickFrameButton(rows, pick.row.frames, T.click);
    const pressed = button && (await request({ op: "press", i: button.i, frames: button.frames }));
    return pressed?.ok ? { ...out, action: "pressed " + J(button.label) } : { ...out, error: "filled, but no single button next to the field matches " + J(T.click) + " (or it could not be pressed)" };
  }));
}

/** The hub asks the iPhone and delivers the answer; this server only names the destination and passes on what happened. */
async function secretRequest({ note, belongs_to, after, kind, target: T, timeoutSeconds }, S) {
  if (T.type === "page" && (T.frame || T.boxes)) return frameSecret({ note, belongs_to, after, kind, target: T, timeoutSeconds }, S);
  let target;
  if (T.type === "page") {
    if (!T.selector && !T.text) throw new Error("a page target needs selector or text (the field to fill)");
    if (kind === "password" && (T.submit || T.click || T.click_selector)) await assertMaySubmitPassword();
    target = { type: "page", ...(await ownTarget(T.tab)), selector: T.selector, text: T.text, nth: T.nth, submit: !!T.submit, click: T.click, click_selector: T.click_selector };
  } else if (T.type === "keychain") {
    const h = hostOf(T.server);
    if (!h || /[\/\s]/.test(String(T.server))) throw new Error("keychain target needs server as a bare host like id1.cloud.huawei.com");
    if (!T.account) throw new Error("keychain target needs account (the username)");
    target = { type: "keychain", server: h, account: T.account };
  } else {
    if (!T.path) throw new Error("a file target needs path");
    target = { type: "file", path: resolve(T.path.replace(/^~(?=$|\/)/, homedir())), overwrite: !!T.overwrite };
  }
  const r = await askHub({ target, kind, note, belongs_to, after, timeoutSeconds });
  return json(r.page?.asks_for ? { ...r, next: USER_STEP_NOTE } : r);
}

const WAIT_NOTE = "A dialog on the Mac and the paired iPhone (Master Agent app) ask at the same time; the first answer wins. No answer gives status timed_out. ";

// What the user reads at the top of the prompt, to know WHICH secret to type and why. Shown as this server's words, in quotes.
const EXPLAIN_NOTE = "The user reads your explanation to decide WHICH secret to type, often on a phone, away from the screen and knowing nothing of your task: name the exact secret, what it belongs to and what happens after, with real names, versions and accounts, in the language the user speaks. ";
const said = (what) => z.string().trim().min(10).max(120).describe(what);
const BELONGS_TO = said("The account, key, device or project it belongs to, named exactly, e.g. \"Signing key of the master-agent Mac releases (~/.minisign/ma.key)\" or \"GitHub account octocat, repository octocat/site\". Not \"the project\".");
const AFTER = said("Why it is needed: what happens once they send it, e.g. \"Signs release v0.14.0 and uploads it to GitHub\". Not \"continues the task\".");
const which = said("WHICH secret, by the name the user knows it by, e.g. \"Password of the minisign release key\" or \"GitHub personal access token (repo scope)\". Not just \"password\" or a variable name.");

server.registerTool("secret_request", {
  description:
    "Ask the USER to type a secret (password, token, one-time code, any value) and have it put somewhere without it being returned to you: the result says only what happened, never the value or anything made from it (a page field it was filled into can be read by page script: do not read it back). " + WAIT_NOTE +
    "Both show your label, belongs_to and after first, marked as your words, then the destination and the next step (built by the Mac, not by you) and which pane asks. " + EXPLAIN_NOTE + "Targets: " +
    "page = fill a field of a tab (selector or text; https and same-site form only; a field inside an iframe or shadow root needs frame:<site or \"any\">, and split one-time-code boxes need boxes:<n>; the dialog then shows the holding document's real origin and a small command that carries the value back to this server, which checks the address again before filling). Say what happens next with submit or click: it is done for you right after filling, and the result says what became of the page " +
    "({filled, action, page: {moved, errors_shown, asks_for: one_time_code | password | null}}), never its text: read the tab for more; " +
    "keychain = store in the login keychain (server host + account) for keychain_fill_login; " +
    "file = write to path with mode 600 (refused inside a git repo unless gitignored). To give a secret to a command use run_with_secret. " +
    "Status: done | cancelled | timed_out | refused | busy (one request at a time) | failed. Use this instead of asking the user to paste a secret into the chat.",
  inputSchema: {
    label: which,
    belongs_to: BELONGS_TO,
    after: AFTER,
    kind: z.enum(["password", "token", "otp", "text"]).default("password"),
    target: TARGET,
    timeoutSeconds: z.number().int().min(10).max(600).default(120).describe("How long to wait for the user."),
  },
}, secretTool(({ label, belongs_to, after, kind, target, timeoutSeconds }, S) => secretRequest({ note: label, belongs_to, after, kind, target, timeoutSeconds }, S)));

server.registerTool("keychain_save_login", {
  description:
    "Add a web login to the macOS login keychain so keychain_fill_login can use it (e.g. for accounts that live only in iCloud Keychain / the Passwords app). " + WAIT_NOTE +
    "The item is created so that the first read asks the user once on the Mac (Allow / Always Allow). " + EXPLAIN_NOTE,
  inputSchema: {
    belongs_to: BELONGS_TO,
    after: AFTER,
    server: z.string().describe("Host of the site, e.g. id1.cloud.huawei.com (registrable domain also fine: huawei.com)."),
    account: z.string().describe("Username / email."),
    timeoutSeconds: z.number().int().min(10).max(600).default(120),
  },
}, secretTool((a) => secretRequest({ note: "Password for " + a.account, belongs_to: a.belongs_to, after: a.after, kind: "password", target: { type: "keychain", server: a.server, account: a.account }, timeoutSeconds: a.timeoutSeconds })));

server.registerTool("run_with_secret", {
  description:
    "Ask the USER for a secret and run ONE shell command that gets it as an environment variable. " + WAIT_NOTE +
    "The dialog and the phone show the whole command (at most 800 characters, 12 lines) and the folder; the user sends the secret only if they accept that exact command, and the hub on the Mac runs it, once, with only PATH, HOME, USER, LANG, TMPDIR and the variable. " +
    "Its output is thrown away (it could hold the secret): you get the exit code. Write the command so that the exit code says what you need. " +
    "The prompt shows your label, belongs_to and after first, marked as your words. " + EXPLAIN_NOTE,
  inputSchema: {
    label: which,
    belongs_to: BELONGS_TO,
    after: AFTER,
    env_name: z.string().describe("Variable the command reads, e.g. GITHUB_TOKEN."),
    command: z.string().min(1).max(800).describe("Shell command (/bin/sh -c)."),
    cwd: z.string().optional().describe("Folder to run in (default: home)."),
    kind: z.enum(["password", "token", "otp", "text"]).default("token"),
    timeoutSeconds: z.number().int().min(1).max(600).default(60).describe("How long the command may run."),
    waitSeconds: z.number().int().min(10).max(600).default(120).describe("How long to wait for the user."),
  },
}, secretTool(async ({ label, belongs_to, after, env_name, command, cwd, kind, timeoutSeconds, waitSeconds }) => {
  const target = { type: "env", name: env_name, command, cwd: resolve((cwd || homedir()).replace(/^~(?=$|\/)/, homedir())), timeout: timeoutSeconds };
  return json(await askHub({ target, kind, note: label, belongs_to, after, timeoutSeconds: waitSeconds }));
}));

// ---------- batch and goal ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BATCH = 30;

/** One POST /v1/systemone round. TYPESAFE_API_KEY must be in this server's env (the MCP client passes its own env on). */
async function typesafe(body) {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error("goal needs TYPESAFE_API_KEY in the safari-mcp server's env. Every other step runs without it.");
  const r = await fetch("https://api.typesafe.ai/v1/systemone", {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: J(body), signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`TypeSafe ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

/** Clicks from a timer so the call returns even when the click raises a native confirm/alert, then answers (or reports) that dialog. */
async function clickThenDialog(t, find, answer, polls = 20) {
  // a dialog raised now could be neither seen nor answered: it would be reported as missing and left blocking the page
  if (answer && (await screenLocked())) throw new Error(DIALOG_LOCKED + " Nothing was clicked.");
  const desc = await runJs(t, `var e=${find};if(!e)throw new Error('No matching element');setTimeout(function(){H.tap(e)},150);return H.desc(e)`, { statements: true });
  for (let i = 0; i < polls; i++) {
    await sleep(250);
    const d = await dialogOp(t, "read").catch(() => "No dialog is open in that window.");
    if (!d.startsWith("No dialog")) return { desc, dialog: answer ? await dialogOp(t, answer) : d };
  }
  return { desc, dialog: null };
}

/**
 * The model-driven step: each round lists the visible controls, asks TypeSafe whether the goal is met and which control is next,
 * and code clicks or fills it. It never invents text (fields are filled only with `typed`), stops below GOAL_PICK_MIN, refuses risky
 * labels the goal does not name, and stops (does not answer) when a native dialog opens.
 */
async function runGoal({ goal, text: typed, maxSteps, tab: t }) {
  const history = [], log = [];
  const finish = (ok, summary) => ({ ok, summary: `${summary}\n${log.join("\n")}`.trim() });
  for (let round = 1; round <= maxSteps + 1; round++) {
    const snap = await runJs(t, GOAL_SNAPSHOT_JS, { statements: true });
    const { met, pick, confidence } = readGoalAnswer(await typesafe(goalRequest({ goal, text: typed, snap, history })), snap.items);
    if (met >= GOAL_MET_MIN) return finish(true, `goal met (${met.toFixed(2)}) after ${history.length} action(s)`);
    if (round > maxSteps) return finish(false, `stopped: goal not met after ${maxSteps} action(s) (met ${met.toFixed(2)})${pageNote(snap)}`);
    if (!pick) return finish(false, `stopped: no listed control moves toward the goal (met ${met.toFixed(2)})${pageNote(snap)}`);
    if (confidence < GOAL_PICK_MIN) return finish(false, `stopped: not sure which control is next (best ${pick.kind} "${pick.label}" at ${confidence.toFixed(2)})${pageNote(snap)}`);
    const risky = riskyControl(pick.label, goal);
    if (risky) return finish(false, `stopped: next control is ${pick.kind} "${pick.label}" and the goal does not name "${risky}"; click it with a click step if you mean it`);
    const what = `${pick.kind} "${pick.label}" (${confidence.toFixed(2)})`;
    if (pick.kind === "field") {
      if (typed === undefined) return finish(false, `stopped: next is ${what} but the step has no text to type`);
      await runJs(t, `var e=H.all({})[${pick.i}];if(!e)throw new Error('control is gone');e=H.fieldFor(e);H.setValue(e,${J(typed)});return true`, { statements: true });
      history.push(`typed into field "${pick.label}"`);
      log.push(`${history.length}. typed into ${what}`);
    } else {
      const { dialog } = await clickThenDialog(t, `(function(){var e=H.all({})[${pick.i}];return e&&H.label(e)===${J(pick.label)}?e:null})()`, undefined, 4);
      history.push(`clicked ${pick.kind} "${pick.label}"`);
      log.push(`${history.length}. clicked ${what}`);
      if (dialog) return finish(false, `stopped: the click opened a native dialog: ${dialog}. Answer it with a dialog step`);
    }
    await sleep(500);
    for (let i = 0; i < 12; i++) { if (await runJs(t, "document.readyState").catch(() => "") === "complete") break; await sleep(400); }
  }
}

server.registerTool("safari_batch", {
  description:
    `Run up to ${MAX_BATCH} steps in order in ONE call and get one text report; it stops at the first step that fails. Use it for a whole flow instead of one tool call per action. ` +
    "Steps: open, click, type, press, wait, js, read, elements, upload, dialog, screenshot, bring_to_new_screen, return_from_new_screen (each takes the same arguments as its safari_<name> tool, plus tool:\"<name>\"), and goal. " +
    "`goal` is the one model-driven step (TypeSafe, needs TYPESAFE_API_KEY): give the end state of a stretch you cannot spell out as exact steps (\"open the Settings tab\") and max_steps; each round it reads the page's controls, picks one, and clicks it or fills a field with `text`. " +
    "Everything else is plain code with no model. Prefer exact steps when you know the selector or label. A goal sends the page URL (no query), title, ~600 chars of visible text and the control labels to api.typesafe.ai; it never reads field values or password fields. " +
    "A click that raises a native confirm/alert would block the page: give that click answerDialog accept|dismiss (it clicks from a timer, then presses the button). An `open` step makes later steps without their own tab use the tab it opened.",
  inputSchema: {
    steps: z.array(z.discriminatedUnion("tool", [
      ...Object.entries(STEPS).map(([name, { shape }]) => z.object({
        tool: z.literal(name), ...shape,
        ...(name === "click" ? { answerDialog: z.enum(["accept", "dismiss"]).optional().describe("The click is expected to raise a native dialog: press OK (accept) or Cancel (dismiss) on it.") } : {}),
      })),
      z.object({
        tool: z.literal("goal"), goal: z.string().describe("The end state of this stretch, in plain words."),
        text: z.string().optional().describe("The only text a goal may type into a field."),
        max_steps: z.number().int().min(1).max(15).default(6), tab,
      }),
    ])).min(1).max(MAX_BATCH),
    tab,
  },
}, hinted(wrap(async ({ steps, tab: batchTab }) => {
  const lines = [], images = [];
  let cur = batchTab, last = batchTab; // cur: default for steps without a tab; last: the tab the latest step used (the footer reads it)
  for (const [n, step] of steps.entries()) {
    const { tool, ...args } = step;
    const head = `${n + 1}. ${tool}`;
    if (tool !== "open") last = args.tab ?? cur;
    try {
      if (tool === "goal") {
        const r = await runGoal({ goal: args.goal, text: args.text, maxSteps: args.max_steps, tab: args.tab ?? cur });
        lines.push(`${head} ${r.ok ? "done" : "STOPPED"}: ${r.summary}`);
        if (!r.ok) break;
      } else if (tool === "click" && args.answerDialog) {
        const t = args.tab ?? cur;
        const { desc, dialog } = await clickThenDialog(t, `H.find({selector:${J(args.selector || null)},text:${J(args.text || null)},exact:${args.exact},nth:${args.nth | 0},anyVisibility:${args.anyVisibility}})`, args.answerDialog);
        if (!dialog) throw new Error(`clicked ${desc} but no native dialog appeared within 5s`);
        lines.push(`${head}: clicked ${desc}; ${dialog}`);
      } else {
        const r = await STEPS[tool].handler(tool === "open" ? args : { ...args, tab: args.tab ?? cur });
        const out = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
        images.push(...r.content.filter((c) => c.type === "image"));
        if (r.isError) { lines.push(`${head} FAILED: ${out}`); break; }
        lines.push(`${head}: ${out}`);
        const opened = tool === "open" && /^agent:\d+/.exec(out);
        if (opened) cur = last = opened[0];
      }
    } catch (e) {
      lines.push(`${head} FAILED: ${e.message || e}`);
      break;
    }
  }
  const done = lines.length === steps.length && !/^\d+\. \w+ (FAILED|STOPPED)/.test(lines[lines.length - 1]);
  let page;
  try { const p = await runJs(last, "return {url:location.href,title:document.title}", { statements: true, osaTimeoutMs: 4000 }); page = `${p.url} | ${p.title}`; }
  catch { page = "unreadable (a native dialog may be open: use a dialog step)"; }
  return { content: [{ type: "text", text: truncate(`${lines.join("\n")}\n${done ? `all ${steps.length} step(s) ran` : `stopped at step ${lines.length} of ${steps.length}`}\npage: ${page}`) }, ...images] };
}), ({ steps }) => !steps.some((s) => s.tool === "bring_to_new_screen") && steps.some((s) => s.tool === "goal" || RENDERS.has("safari_" + s.tool))));

// The agent window goes with the server. A server that is killed outright leaves that to the keeper process.
let leaving = false;
const bye = async () => {
  if (leaving) return;
  leaving = true;
  await release().catch(() => {});
  process.exit(0);
};
process.stdin.on("end", bye);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, bye);

await server.connect(new StdioServerTransport());
