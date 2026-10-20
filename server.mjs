#!/usr/bin/env node
// safari-mcp: drive the user's real, logged-in Safari from an MCP client.
// Transport: stdio. Backend: osascript (AppleScript + "do JavaScript"). No extension, no WebDriver.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parseTab, wrapJs, wrapJsAsync, pollJs, needsAsync, KEY_CODES, parseResult, truncate, hint } from "./lib.mjs";

const SHOTS = join(homedir(), ".local/share/safari-mcp/shots");

// ---------- osascript plumbing ----------
function osa(script, args = [], timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn("osascript", ["-", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill(); reject(new Error("osascript timed out")); }, timeoutMs);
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

// Shared AppleScript: resolve a tab spec to {window index, tab index}.
const FIND_TAB = `
on findTab(mode, needle)
  tell application "Safari"
    if (count of windows) is 0 then error "Safari has no open windows"
    if mode is "front" then return {1, index of current tab of window 1}
    if mode is "idx" then
      set AppleScript's text item delimiters to ":"
      set parts to text items of needle
      set AppleScript's text item delimiters to ""
      return {(item 1 of parts as integer), (item 2 of parts as integer)}
    end if
    repeat with wi from 1 to count of windows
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

const tabArgs = (tab) => { const { mode, needle } = parseTab(tab); return [mode, needle]; };

async function runJs(tab, code, opts) {
  if (opts && opts.async) return runJsAsync(tab, code, opts.timeoutMs || 20000);
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari" to return do JavaScript (item 3 of argv) in tab (item 2 of loc) of window (item 1 of loc)
end run`;
  const raw = await osa(script, [...tabArgs(tab), wrapJs(code, opts)]);
  return parseResult(raw);
}

const RUN_IN_TAB = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari" to return do JavaScript (item 3 of argv) in tab (item 2 of loc) of window (item 1 of loc)
end run`;

/** Runs code that may `await` (Safari's do JavaScript cannot wait for a promise, so the result is parked on the page and polled). */
async function runJsAsync(tab, code, timeoutMs) {
  const id = "j" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  parseResult(await osa(RUN_IN_TAB, [...tabArgs(tab), wrapJsAsync(code, id)]));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    const out = parseResult(await osa(RUN_IN_TAB, [...tabArgs(tab), pollJs(id)]));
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
  'Which tab: omit/"front" = current tab of front window; "url:<fragment>"; "title:<fragment>"; or "<window>:<tab>" (1-based, from safari_tabs). A bare string is a URL fragment.');

const server = new McpServer({ name: "safari-mcp", version: "0.2.0" });

// ---------- tabs ----------
server.registerTool("safari_tabs", {
  description: "List all Safari windows and tabs: ref (window:tab), whether it is the current tab, URL, title.",
  inputSchema: {},
}, wrap(async () => {
  const script = `
set tb to character id 9
tell application "Safari"
  set out to ""
  repeat with wi from 1 to count of windows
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
      set out to out & wi & ":" & ti & tb & (ti is cur) & tb & u & tb & n & linefeed
    end repeat
  end repeat
  return out
end tell`;
  const raw = await osa(script);
  const rows = raw.split("\n").filter(Boolean).map((l) => {
    const [ref, cur, url, ...t] = l.split("\t");
    return `${ref}${cur === "true" ? " *" : "  "} ${url} | ${t.join("\t")}`;
  });
  return text(rows.join("\n") || "(no tabs)");
}));

server.registerTool("safari_open", {
  description: "Open a URL. Default: new background tab in the front window. Waits for readyState=complete. Returns the tab ref.",
  inputSchema: {
    url: z.string(),
    mode: z.enum(["new_tab", "same_tab"]).default("new_tab"),
    foreground: z.boolean().default(false).describe("Switch to the new tab (default: stay on the current tab)."),
    waitSeconds: z.number().default(20),
    tab: z.string().optional().describe('With mode same_tab: navigate THIS tab ("url:…", "title:…" or "<window>:<tab>") instead of the current tab. Without it, same_tab replaces whatever tab is current, which is easy to get wrong after a screenshot or select_tab.'),
  },
}, wrap(async ({ url, mode, foreground, waitSeconds, tab: target }) => {
  if (mode === "same_tab" && target) {
    const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari" to set URL of tab (item 2 of loc) of window (item 1 of loc) to (item 3 of argv)
  return ((item 1 of loc) as text) & ":" & ((item 2 of loc) as text)
end run`;
    const ref = await osa(script, [...tabArgs(target), url]);
    const deadline = Date.now() + waitSeconds * 1000;
    let state = "";
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      try { state = await runJs(ref, "document.readyState"); } catch { state = ""; }
      if (state === "complete") break;
    }
    return text(`${ref} (readyState=${state || "unknown"})`);
  }
  const script = `
on run argv
  set u to item 1 of argv
  tell application "Safari"
    if (count of windows) is 0 then
      make new document with properties {URL:u}
      return "1:1"
    end if
    tell window 1
      if item 2 of argv is "new_tab" then
        set old to current tab
        set nt to make new tab with properties {URL:u}
        if item 3 of argv is "fg" then
          set current tab to nt
        else
          set current tab to old
        end if
        return "1:" & (index of nt)
      else
        set URL of current tab to u
        return "1:" & (index of current tab)
      end if
    end tell
  end tell
end run`;
  const ref = await osa(script, [url, mode, foreground ? "fg" : "bg"]);
  const deadline = Date.now() + waitSeconds * 1000;
  let state = "";
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400));
    try { state = await runJs(ref, "document.readyState"); } catch { state = ""; }
    if (state === "complete") break;
  }
  return text(`${ref} (readyState=${state || "unknown"})`);
}));

server.registerTool("safari_select_tab", {
  description: "Make a tab the current tab of its window. Needed before a screenshot of a background tab.",
  inputSchema: { tab, raise: z.boolean().default(false).describe("Also raise its window to the front.") },
}, wrap(async ({ tab: t, raise }) => {
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari"
    set current tab of window (item 1 of loc) to tab (item 2 of loc) of window (item 1 of loc)
    if item 3 of argv is "raise" then set index of window (item 1 of loc) to 1
  end tell
  return ((item 1 of loc) as text) & ":" & ((item 2 of loc) as text)
end run`;
  return text(await osa(script, [...tabArgs(t), raise ? "raise" : "keep"]));
}));

server.registerTool("safari_close_tab", {
  description: "Close a tab. Requires an explicit tab (no default) so the wrong tab is never closed by accident.",
  inputSchema: { tab: z.string() },
}, wrap(async ({ tab: t }) => {
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari" to close tab (item 2 of loc) of window (item 1 of loc)
  return "closed"
end run`;
  return text(await osa(script, tabArgs(t)));
}));

// ---------- page access ----------
server.registerTool("safari_js", {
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

server.registerTool("safari_read", {
  description: "Return url, title and visible text (innerText) of the page or of one element.",
  inputSchema: { selector: z.string().optional(), maxChars: z.number().default(6000), tab },
}, wrap(async ({ selector, maxChars, tab: t }) => text(await runJs(t,
  `var r=${J(selector || null)}?document.querySelector(${J(selector || "")}):document.body;if(!r)throw new Error('No element for selector');` +
  `var tx=r.innerText.replace(/\\n{3,}/g,'\\n\\n');return {url:location.href,title:document.title,total:tx.length,text:tx.slice(0,${maxChars | 0})}`,
  { statements: true }))));

server.registerTool("safari_elements", {
  description:
    "List visible interactive elements (buttons, links, inputs, role=button/option/tab/...). Use first to learn what can be clicked. " +
    "Each row: index, tag, role, label, aria-label, id, name, type, placeholder, href, rect, disabled. Filter with text or selector.",
  inputSchema: {
    text: z.string().optional(), selector: z.string().optional(), limit: z.number().default(60),
    anyVisibility: z.boolean().default(false).describe("Include hidden/zero-size elements."), tab,
  },
}, wrap(async ({ text: tx, selector, limit, anyVisibility, tab: t }) => {
  const rows = await runJs(t,
    `var l=H.all({selector:${J(selector || null)},text:${J(tx || null)},anyVisibility:${anyVisibility}});` +
    `return {count:l.length,items:l.slice(0,${limit | 0}).map(function(e,i){var r=e.getBoundingClientRect();return {i:i+1,tag:e.tagName.toLowerCase(),role:e.getAttribute('role'),label:H.label(e),aria:e.getAttribute('aria-label'),id:e.id||undefined,name:e.getAttribute('name')||undefined,type:e.getAttribute('type')||undefined,ph:e.getAttribute('placeholder')||undefined,href:(e.getAttribute('href')||'').slice(0,80)||undefined,x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),disabled:e.disabled||e.getAttribute('aria-disabled')==='true'||undefined}})}`,
    { statements: true });
  const lines = rows.items.map((e) => J(e));
  return text(`${rows.count} match(es)\n${lines.join("\n")}`);
}));

server.registerTool("safari_click", {
  description:
    "Click an element with a full pointer/mouse event sequence (works for React/base-ui/Radix controls). Find it by CSS selector and/or visible label text (contains; exact=true for equality). nth is 1-based among matches.",
  inputSchema: {
    selector: z.string().optional(), text: z.string().optional(), exact: z.boolean().default(false),
    nth: z.number().default(1), anyVisibility: z.boolean().default(false), tab,
  },
}, wrap(async ({ selector, text: tx, exact, nth, anyVisibility, tab: t }) => text(await runJs(t,
  `var e=H.find({selector:${J(selector || null)},text:${J(tx || null)},exact:${exact},nth:${nth | 0},anyVisibility:${anyVisibility}});` +
  `if(!e)throw new Error('No matching element');H.tap(e);return 'clicked '+H.desc(e)`,
  { statements: true }))));

server.registerTool("safari_type", {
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

server.registerTool("safari_press", {
  description: "Dispatch a key (e.g. Enter, Escape, ArrowDown, Tab) to the focused element or to a selector. Synthetic events only: some controls ignore them.",
  inputSchema: { key: z.string(), selector: z.string().optional(), tab },
}, wrap(async ({ key, selector, tab: t }) => text(await runJs(t,
  `var e=${J(selector || null)}?document.querySelector(${J(selector || "")}):(document.activeElement||document.body);if(!e)throw new Error('No element');H.key(e,${J(key)});return 'pressed ${key.replace(/[^\w]/g, "")}'`,
  { statements: true }))));

server.registerTool("safari_native_key", {
  description:
    "Send a REAL keystroke through System Events (isTrusted, unlike safari_press). Use it when a control ignores synthetic events, e.g. Angular Material mat-select / menus on Google consoles: " +
    "focus the control (selector), then Down/Return. It raises Safari and uses the user's keyboard for a moment, and needs Accessibility permission for the calling app. Prefer safari_click/safari_press first.",
  inputSchema: {
    key: z.string().describe("Down, Up, Left, Right, Return, Tab, Space, Escape, Delete, Home, End, PageUp, PageDown; any other value is typed as text."),
    selector: z.string().optional().describe("Focus this element first (CSS selector)."),
    modifiers: z.array(z.enum(["command", "option", "control", "shift"])).default([]),
    repeat: z.number().default(1),
    tab,
  },
}, wrap(async ({ key, selector, modifiers, repeat, tab: t }) => {
  if (selector) await runJs(t, `var e=document.querySelector(${J(selector)});if(!e)throw new Error('No element for selector');e.focus();return document.activeElement===e||e.contains(document.activeElement)`, { statements: true });
  // The keystroke goes to the front window's current tab: make sure it is the requested one.
  const sel = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari"
    set current tab of window (item 1 of loc) to tab (item 2 of loc) of window (item 1 of loc)
    set index of window (item 1 of loc) to 1
    activate
  end tell
end run`;
  await osa(sel, tabArgs(t));
  const code = KEY_CODES[key.toLowerCase()];
  const using = modifiers.length ? ` using {${modifiers.map((m) => m + " down").join(", ")}}` : "";
  const body = code !== undefined ? `key code ${code}${using}` : `keystroke ${J(key)}${using}`;
  const n = Math.max(1, Math.min(50, repeat | 0));
  await osa(`delay 0.3\ntell application "System Events"\n  repeat ${n} times\n    ${body}\n    delay 0.15\n  end repeat\nend tell`);
  return text(`sent ${code !== undefined ? key : J(key)}${modifiers.length ? " + " + modifiers.join("+") : ""}${n > 1 ? " x" + n : ""}`);
}));

server.registerTool("safari_wait", {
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
server.registerTool("safari_screenshot", {
  description:
    "Screenshot a Safari window (CGWindowID capture: works even if covered, but only shows the window's CURRENT tab). Selects the tab first. Returns the image and saves a PNG under ~/.local/share/safari-mcp/shots/.",
  inputSchema: { tab, maxWidth: z.number().default(1600), savePath: z.string().optional() },
}, wrap(async ({ tab: t, maxWidth, savePath }) => {
  const script = FIND_TAB + `
on run argv
  set loc to my findTab(item 1 of argv, item 2 of argv)
  tell application "Safari"
    set current tab of window (item 1 of loc) to tab (item 2 of loc) of window (item 1 of loc)
    return (id of window (item 1 of loc)) as text
  end tell
end run`;
  const wid = await osa(script, tabArgs(t));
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

await server.connect(new StdioServerTransport());
