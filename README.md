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
git clone git@github.com:trmquang93/safari-mcp.git ~/Projects/safari-mcp
cd ~/Projects/safari-mcp && npm install
claude mcp add --scope user safari -- node ~/Projects/safari-mcp/server.mjs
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

## Tips

**Tabs**
- `safari_open mode=same_tab` navigates the *current* tab unless you pass `tab:` (`url:example.com`, `title:…`, or `1:3`). `safari_screenshot` and `safari_select_tab` make a tab current, so pass `tab:` to avoid overwriting an unrelated tab.
- Tab refs (`1:3`) shift when tabs open or close; prefer `url:` / `title:` specs, and re-run `safari_tabs` after opening or closing tabs.
- `safari_open` default (`new_tab`) opens in the background and does not change what screenshots show; use `foreground: true` to look at it.

**Clicks and typing**
- A click can "succeed" and still do nothing: some SPA controls (custom selects, menus, expansion panels) ignore events with `isTrusted=false`. Confirm with `safari_read` / `safari_screenshot` / `safari_elements`. If a dropdown does not open, focus it and use `safari_native_key` (`selector` + `Down`, `Return`).
- `safari_native_key` raises Safari and uses the real keyboard for a moment (do not run it while you are typing). Error `(1002) not allowed to send keystrokes` means Accessibility is not granted to the calling app.
- `safari_type` with `text:` resolves a label or wrapper to its input. If that fails, pass `selector:` (list inputs with `safari_elements selector:"input"`). Generated ids are only stable within one page view, so look them up each time.
- `safari_click text:"Save" exact:true`: without `exact`, "Save" also matches "Save as draft" and similar. Several dialogs can stack, so list candidates with `safari_elements` first.
- Overlays (select options, dialogs) render in separate containers: query them after opening, e.g. `safari_elements selector:"[role=option]"`.

**Scripts**
- `safari_js` supports `await` (set `timeoutSeconds`). Main frame only: iframes and shadow DOM are invisible.
- A page that navigates mid-script returns "Unexpected result from Safari". Re-run after the page settles (`safari_wait`).

**Secrets**
- Use `safari_extract_to_file` for values shown on a page, so they never enter the conversation. Keep any file you write out of git.
