# safari-mcp

MCP server (stdio) that drives your real, logged-in Safari through `osascript`. No extension, no WebDriver.

Tools: `safari_tabs`, `safari_open`, `safari_select_tab`, `safari_close_tab`, `safari_js`, `safari_read`,
`safari_elements`, `safari_click`, `safari_type`, `safari_press`, `safari_native_key`, `safari_wait`, `safari_extract_to_file`, `safari_screenshot`.

## One-time Safari setup
Safari > Settings > Advanced > "Show features for web developers", then Develop > Developer Settings >
**Allow JavaScript from Apple Events**. First use also asks macOS Automation permission for the calling app.
Screenshots need Screen Recording permission for the calling app.

## Install
```
git clone git@github.com:trmquang93/safari-mcp.git ~/.local/share/safari-mcp
cd ~/.local/share/safari-mcp && npm install
claude mcp add --scope user safari -- node ~/.local/share/safari-mcp/server.mjs
```
macOS only (uses `osascript`). Node 18+.

## Test
`npm test` (pure helpers) and `npm run smoke` (spawns the server, drives a real Safari tab on `test/page.html`, closes it).

## Limits
- Main frame only: no iframes, no shadow DOM. Synthetic events only (`isTrusted=false`); a few sites ignore them.
- No real mouse. Real keystrokes only through `safari_native_key` (needs Accessibility permission for the app that runs the server; everything else works without it).
- Screenshot shows the window's *current* tab, so it switches to the requested tab first.
- It acts as you in every site you are logged in to. Use `url:` / `title:` tab specs; `safari_close_tab` requires an explicit tab.
- Secrets: use `safari_extract_to_file` so values go page -> file (mode 600) and never into the conversation.

## Gotchas learned on real consoles (Firebase, Play Console, Route 53, Resend, Vultr)

**Tabs**
- `safari_open mode=same_tab` used to replace whatever tab was *current*, and `safari_screenshot` / `safari_select_tab` make a tab current. That overwrote an unrelated console tab twice. Pass `tab:` with `same_tab` to name the tab to navigate (`url:console.firebase`, `title:…`, or `1:3`). Without `tab` it still means "current tab".
- Tab refs (`1:3`) shift when tabs open or close; prefer `url:` / `title:` specs once more than one tab is involved, and re-run `safari_tabs` after opening or closing tabs.
- `safari_open` default (`new_tab`) opens in the background and does not change what screenshots show; use `foreground: true` to look at it.

**Clicks and typing**
- A click that "succeeds" can still do nothing: SPA controls (Angular Material `mat-select`, some menus, expansion panels) ignore events with `isTrusted=false`. Always confirm with `safari_read` / `safari_screenshot` / `safari_elements` after a click. If a dropdown does not open, focus it and use `safari_native_key` (`selector` + `Down`, `Return`); in the Firebase console that selected the support-email option.
- `safari_native_key` raises Safari and uses the real keyboard for a moment (do not run it while the user is typing). Error `(1002) not allowed to send keystrokes` means Accessibility is not granted to the calling app.
- `safari_type` with `text:` now resolves a label or wrapper to its input. If it still fails, pass `selector:` (list inputs with `safari_elements selector:"input"`). Angular inputs often have generated ids (`fbc_1p`), which are only stable within one page view, so look them up each time.
- `safari_click text:"Save" exact:true`: without `exact`, "Save" also matches "Save as draft" and similar. Several dialogs can stack (a download prompt behind a provider dialog), so list candidates with `safari_elements` first.
- Overlays (select options, dialogs) render in separate containers: query them with `safari_elements selector:"[role=option], mat-option"` after opening, or read `.cdk-overlay-container`.

**Scripts**
- `safari_js` can use `await` now (parked promise, polled; set `timeoutSeconds`). Before, any async code failed with "Unexpected result from Safari". Main frame only: iframes and shadow DOM are invisible.
- Pages that navigate mid-script return "missing value" -> "Unexpected result from Safari". Re-run after the page settles (`safari_wait`).

**Downloads and secrets**
- Files the page downloads land in `~/Downloads` (config JSON, keys). Move them straight to their final location, `chmod 600` secrets, and keep them out of git. Use `safari_extract_to_file` for values shown on a page, so they never enter the conversation.

**Console-specific**
- Google/Firebase consoles show toasts ("Success: … updated") that `safari_read` of `body` captures; wait for them before navigating away.
- Firebase phone auth needs an SMS region allowed (Authentication > Settings > SMS region policy) even for test numbers; the Spark plan limits real SMS to 10 per day.
