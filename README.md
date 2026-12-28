# safari-mcp

MCP server (stdio) that drives your real, logged-in Safari through `osascript`. No extension, no WebDriver.

**When to use it.** Prefer it for any real-world website or service (GitHub, dashboards, admin consoles, web apps you are signed in to): it is your real Safari, so logins and cookies already work. An agent app's built-in preview browser is isolated from those logins; keep it for localhost and dev servers only, even when the host app calls that browser its default. The server says this in its MCP `instructions` and in the `safari_open` and `safari_tabs` descriptions.

**Background by default.** It works in its own Safari window (the "agent window", created on first use and sent behind your windows). **Every server (session) has its own**, so two agents never type into each other's tabs: ids are kept in `~/.local/share/safari-mcp/agents/<pid>`, `url:` / `title:` never match another session's window, and the secret tools refuse it even by `window:tab`. `safari_open`, `safari_screenshot`, `safari_select_tab` and every default tab (`front`) act only inside that window, so your windows and current tabs are never switched. Same Safari profile, so your logins apply. Nothing may take the screen while you are at the Mac (see below).

## Focus: only what takes your screen or keyboard waits
Everything else runs while you work. "At the Mac" = keyboard/mouse input in the last 5 minutes (unknown counts as at the Mac). While you are, these are refused, with another route in the error:

| Refused | Why it takes focus | Route meanwhile |
|---|---|---|
| `safari_native_key` through System Events (`allowForeground`): punctuation, command/control shortcuts, your own windows, or no Accessibility permission | raises Safari, types with your keyboard | on agent-window tabs, named keys, letters and digits go **in the background** (no focus change, no flag needed) |
| password submit (`keychain_fill_login submit`, `secret_request` with `submit`/`click`) | Safari comes forward with its Save Password sheet | fill without submitting, then `safari_window show`. With Safari's AutoFill of user names and passwords off, set `SAFARI_MCP_PASSWORD_SUBMIT=allow` |
| switching the tab of the Safari window you are in (Safari frontmost) | your typing would go to another page | `safari_js` / `safari_read` / `safari_click` work without selecting it |
| creating the agent window while Safari is frontmost | a new window becomes Safari's key window | retry from another app |

`safari_select_tab raise:true` is not refused: the tab is selected and nothing is raised.

**Focus guard.** Safari can raise itself: a passkey sign-in offer, its "Save Password?" sheet when a page with a filled password is left, a page asking for focus. While the agent window is in use, and for 30 seconds after, a small process (`vscreen guard`) watches for that window getting over a window it was under, or Safari taking the front with it, without your click or Command key. It then puts the window back behind, gives your app the front again, and the next tool result says so. It cannot prevent the raise, so the window may flash for a moment; a sheet it came with stays in the window.

## The agent window
A normal Safari window on your screen. `safari_open` opens it behind your windows when it is needed, without taking focus, and you can reach it like any other window (click Safari in the Dock, or use Mission Control) to watch or to sign in.

It is **closed when the work is over**: `safari_window action:close` (agents are told to call it), when the server exits, or after 15 minutes without use (`SAFARI_MCP_CLOSE_IDLE_MINUTES`). It stays open while it waits for you (below), and while you are working in it. Anything you open in that window closes with it. A window the server did not open itself (for example one recorded by an older version) is never closed.

**A step only you can do** (sign-in, password, 2FA, captcha): the agent calls `safari_window action:show` and tells you. The window stays on your screen, under the window you are using, until the agent calls `action:done`. A minimised window stays in the Dock for you to open.

**Covered windows: the new screen.** Safari does not paint a window that is fully covered or minimised: screenshots come out blank or out of date, and menus or dialogs do not open (Play Console, Firebase console). Results of click, type, wait, screenshot and the like then say so, and the agent calls:

| Tool | Does |
|---|---|
| `safari_bring_to_new_screen` | moves the agent window, and only it, to a virtual screen that safari-mcp creates, and leaves it there |
| `safari_return_from_new_screen` | puts it back exactly where it was (position, size, minimised) and removes the screen |

Nothing moves by itself. The window also comes back, and the screen is removed, after 5 minutes without use (`SAFARI_MCP_SCREEN_IDLE_MINUTES`), on `safari_window` `show` / `close`, and when the server exits or is killed (a small detached process does the cleaning up). While the screen exists macOS treats it as a second screen off the bottom-right corner of yours; it may flicker once when it appears or goes. On a Mac with no monitor attached, macOS drops its own placeholder screen as soon as another appears, so a second virtual screen of the same size takes its place as the main one first. It is made by `vscreen.m`, compiled on first use (needs the Command Line Tools) on a **private macOS API** (`CGVirtualDisplay`), so a macOS update can break it.

## Saved logins and secrets (Keychain)
Goal: sign in, or hand a token to a site, a file or a command, without the secret ever entering the conversation.

| Tool | Args | Result |
|---|---|---|
| `keychain_list_logins` | `site?` (host or URL) | `host \| account \| server` per saved login. Never passwords, no macOS prompt. |
| `keychain_fill_login` | `site?`, `account?`, `submit?` (false), `frame?`, `tab?`, `approvalSeconds?` (60) | `{ok, host, account, step: username\|password\|both, filled[], submitted}`. Two-step logins: fills the step the page shows, call again for the next. Several accounts: `{status:"choose_account", accounts[]}`. |
| `keychain_save_login` | `server`, `account`, `belongs_to`, `after` | The USER types the password (dialog on the Mac or paired iPhone); the master-agent hub stores it in the login keychain. |
| `secret_request` | `label`, `belongs_to`, `after`, `kind?` (password\|token\|otp\|text), `target`, `timeoutSeconds?` | Asks the user (Mac dialog and iPhone at once); the hub puts the answer at `target` and does the declared step. Result `{ok, status, …}` (done\|cancelled\|timed_out\|refused\|busy\|failed), never the value or its length. |
| `run_with_secret` | `label`, `belongs_to`, `after`, `env_name`, `command`, `cwd?`, `timeoutSeconds?`, `waitSeconds?` | The user sees the whole command; if they send the secret, the hub runs it once with `$env_name`. Output is thrown away: `{ok, status, exit_code, timed_out}`. |

`secret_request` targets (`target.type`): `page` (`selector` or `text`, `tab?`, `submit?` / `click?` / `click_selector?`: https only, the form must post to the same site), `keychain` (`server`, `account`), `file` (`path`, `overwrite?`: mode 600, refused inside a git repo unless gitignored and untracked, never through a symlink). For a command there is `run_with_secret`.

### Frames, shadow DOM, split code boxes
Page script cannot enter another origin's iframe or a closed shadow root, so these are read and filled through Safari's accessibility tree (`vscreen ax`; needs Accessibility permission for the app that runs the server). The address of the document that holds a field is WebKit's own, so a page cannot fake it. WebKit leaves the frame itself out of that tree for an `<iframe role=…>` (e.g. `role=none` on account.apple.com): the server takes the role off the page's own frames while it reads or fills, and puts it back. Each field is also matched against the document WebKit says it belongs to; if the two disagree (such a frame inside another origin's frame) the address is shown as `(unknown document)` and nothing is filled or clicked there. Nothing is specific to any site.

| What | How |
|---|---|
| saved login | `keychain_fill_login`: used when the page's own document has no login field (or `frame:true`); one call per step of a two-step sign-in |
| typed secret | `secret_request` target `frame: "<site>"` (or `"any"`) + `text`; `click` names a button next to the field |
| one-time code in N boxes | `secret_request` target `boxes: N` (+ `text` of the first box when there are other fields) |
| read / click | `safari_elements frames:true`, `safari_read frames:true`, `safari_click frame:"<site>" text:"…"` |

- A **password** field is put in as an editing command (the page gets `beforeinput` and `input`; no key is pressed), so it fills whatever app is in front, Safari included. While you are typing in that very window a fill waits for a pause (up to 10 s), else nothing is filled. On a WebKit that does not take the command it falls back to one Backspace to the agent window, which needs Safari not to be the frontmost app.
- The holding document and the page must be **https** (localhost in tests); `about:` / `data:` documents are refused.
- **Third-party frame** (another site than the page or than the expected one): not refused, but the owner approves its origin first. `secret_request`: the dialog on the Mac/iPhone shows the origin. `keychain_fill_login`: the owner is asked to type `ok` there; anything else fills nothing.
- The hub types into pages with page script, which cannot enter a frame, so it is asked to run `frame-put.mjs`: the owner sees a short command whose comment lines name the frame's and the page's origin, and the value comes back to this server over a private socket. The server then holds it in memory until it has filled the field.

**Where the user types:** the [master-agent](https://github.com/trmquang93/master-agent-app) hub shows a hidden-input dialog on the Mac and, at the same time, a sheet on the paired iPhone; the first answer wins and closes the other. No answer is `timed_out`; without a running hub these tools cannot ask.

**The prompt says what it is for**, in your words and marked as yours: `label` (which secret), `belongs_to` (what account, key or project) and `after` (what happens once they send it), each 10 to 120 characters and required.

**The next step is declared with the request** (`submit` = the field's own form button; `click` / `click_selector` = a named button) and shown before anything is typed. The hub checks the page and the button again, does it, and reports `{filled, action, page: {moved, errors_shown, asks_for}}`: no text or address of the page, which could spell the value; look at the tab for more.

### Which saved logins are reachable (checked on macOS 27.2)
| Route | Works? | Why |
|---|---|---|
| Login keychain through `/usr/bin/security` | **Yes**: listing is metadata only; reading a password needs the user's one-time approval | File-based keychain. |
| iCloud Keychain / Passwords app | **No** | Lives in the data-protection keychain. `security` only reads file-based keychains, and a `SecItemCopyMatching` query from an unsigned process (Swift probe, internet passwords, synchronizable any) sees 0 items there. |
| Safari AutoFill triggered on the page | **No** (headless) | Needs a trusted user gesture plus Touch ID / password UI; synthetic events do not start it. |
| `ASAuthorizationPasswordProvider` / shared web credentials | **No** | Needs a signed app with the Associated Domains entitlement *and* each site's `apple-app-site-association` naming that app. HUAWEI, Google and Apple do not (per Apple's docs; not testable without such an app). |
| Passwords-app CSV export, driving the Passwords app, reading keychain files, loosening ACLs | Not used | Excluded on purpose. |

So the accounts that exist only in iCloud Keychain must be added to the login keychain once: `keychain_save_login` (user types the password). Use the registrable domain as `server` (`huawei.com` covers id1.cloud.huawei.com and developer.huawei.com; `google.com` covers accounts.google.com; `apple.com` covers idmsa.apple.com).

### What the user does once
1. For each account that lives only in iCloud Keychain (HUAWEI ID, AppGallery, Petal Ads, App Store Connect, Google Play): the model calls `keychain_save_login`; the user types the password (on the Mac or the iPhone).
2. First read of each item: macOS shows a Keychain dialog ("security wants to use your confidential information"). Only the user can answer it: **Always Allow** (asks for the login password) or Allow. Until then `keychain_fill_login` returns `{status:"waiting_for_keychain_approval"}` after `approvalSeconds` instead of hanging, nothing is filled, and the pending read is left running (never killed: cutting it off takes down securityd and locks the Keychain) and is not started a second time while the dialog is open; call it again once approved. Items saved by `keychain_save_login` have an empty trusted-app list so this prompt always happens; "Always Allow" adds `/usr/bin/security`, after which any program of yours can read that item without a prompt (your choice).

### Security model
- The password exists only inside the server process: keychain -> memory -> the AppleScript text sent to `osascript` on **stdin** -> a JS string literal in the page. Never in argv (`ps`), a file, a log, an error, or a tool result. Page scripts and AppleScript are ASCII-escaped end to end. `security` is fed through `security -i` (stdin) when saving and read from its `-g` stderr line when reading.
- Every secret tool runs behind one wrapper that redacts every spelling (raw, JSON/JS/AppleScript-escaped, URL-encoded, base64, hex) from results and errors, including failure paths. Results never contain a prefix, suffix or hash (unlike `safari_extract_to_file`, which shows the last 2 characters).
- Anti-phishing: fill only on **https** (http://localhost only with `SAFARI_MCP_TEST_MODE=1`); the item's server must be the same **registrable domain (eTLD+1, public suffix list incl. private suffixes like github.io)** as the page's real host; IPs and bare suffixes must match exactly; the form must post to the same site over https; sign-up / change-password forms (two password fields, `autocomplete=new-password`) are refused. The host and form are checked again inside the page at fill time, so a navigation in between fills nothing. Refusals name hosts, never accounts or secrets. There is no "fill anywhere" mode.
- The dialog and the phone show the destination built by the hub (host + field, keychain item, file path, or the whole command) and which pane asks; the model's label is shown apart, capped. Destinations are checked **before** anybody is asked. A value typed on the phone is sealed to a one-time key of that request.
- Safari's own prompt: after a submitted login Safari may show its "Save Password?" sheet and bring its window forward (seen on a throwaway localhost page; it is Safari's behaviour for any password form submit, also with `safari_click`). A submit never presses it, only you can ("Not Now", or turn it off in Safari > Settings > AutoFill). The tool result carries a note when this can happen, and the focus guard puts the window back if it comes forward.
- Honest limits: once a secret is in the page, any tool that can read the page can read it (`safari_js` can read a password input's value). `run_with_secret` redaction is a safety net, not a sandbox: the model chooses the command, and a command that transforms the value (`rev`, split) can get it back out; the variable is also visible to `ps eww` of your own user while the command runs. The command only inherits PATH, HOME, USER, LANG, TMPDIR and the secret. A sign-in form's posting address cannot be read through a frame: the frame's own site is what is trusted. Only the login keychain is read.
- Environment (set by you, not the model): `SAFARI_MCP_KEYCHAIN` = a keychain file to use instead of your default keychains; `SAFARI_MCP_AGENT_FILE` = where the agent window id is kept; `SAFARI_MCP_TEST_MODE=1` is for `npm run smoke:keychain` only (it allows http://localhost): never set it in a real client config.

## Editing without the keyboard (what changed)
Real keystrokes (`safari_native_key`) raise Safari and use the user's keyboard, and on Google Docs they landed on the wrong line (the caret a synthetic click saw was not the real caret; Cmd+Home even reached Safari's own shortcuts). Everything now has a background route that runs inside the page:
- `safari_click` sends events with the element's real coordinates and puts the **real caret/selection** where the click landed in contenteditable, input and textarea (`caret: start|end|none` to override; `x`/`y` for a point). On Google Docs `line: n` clicks the nth visible text line and **verifies Docs' own caret** landed on that line (it refuses otherwise).
- New `safari_set_caret`, `safari_select_text`, `safari_edit_text`: place the caret / select (`find` substring, or the whole element) / replace or insert text through the editing pipeline (`execCommand`, or Docs' hidden input iframe). No focus change, no System Events. `useSelection: true` replaces what a previous click/select left. On Docs the target is `line: n` or the text of a heading (found through the document outline); text is canvas, so lines are located from pixels and the result reports the line the caret ended on and the outline.
- `safari_press` is page-scoped (accepts `modifiers`): it can never reach Safari's chrome. In plain DOM editors it performs the key's default action (arrows, Home/End, Cmd+Up/Down, Shift-extend, Backspace, Enter, typing); on Docs it goes to Docs' input target (Cmd+Home/End are mapped to Docs' Cmd+Up/Down).
- `safari_native_key` on an agent-window tab posts named keys, letters and digits to that window alone, in the background (Safari not frontmost; needs Accessibility permission). It makes that window Safari's key window for the moment and hands the key window back; nothing is typed unless Safari confirms the focus moved (private macOS API, in `vscreen.m`). The System Events route is guarded: needs `allowForeground: true` every call; refused within 5 minutes of the user's last keyboard/mouse activity; refused on Google Docs/Sheets/Slides; command/control combos need `allowShortcut: true` and Safari browser shortcuts (Cmd+Home/Up/Left/L/T/W...) are always refused; it checks Safari is frontmost and the page has focus before typing, and restores the previous app, the user's window/tab and window order afterwards.
- `safari_click` default coordinates changed from 0,0 to the element centre; `safari_type` on a contenteditable now replaces only that element's content (it used to select the whole editor). `safari_batch` accepts `set_caret`, `select_text` and `edit_text` steps.
- Docs limits: one visual line per `line`; `find` is unavailable (page text is not readable); clicking an outline heading adds `#heading=…` to the URL (same document).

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
`npm run smoke:screen` (real Safari: minimised and covered window to the new screen and back; screens and other windows unchanged, cleanup on kill, close and idle), `npm test` (pure helpers, real `/usr/bin/security` on a throwaway keychain file, the hub client against a socket of the test, and the native fill against an off-screen WebKit view, which is skipped without Accessibility permission or with the screen locked: no Safari), `npm run smoke:keychain` (real Safari agent-window tabs on throwaway localhost login pages, a throwaway keychain; greps every tool output, the server log and `ps` for the secrets; own Safari window, closed afterwards), `npm run smoke:editor` (local contenteditable page: click a heading, replace it, Cmd+Home stays in the page, real keys refused, frontmost app unchanged) `npm run smoke:frames` (two agent windows on loopback `*.localhost` fixtures: same-origin, same-site, other-site, nested and shadow-DOM sign-in forms, two-step, split code boxes; stand-ins for `security` and the hub, so no real login, password or dialog; `SMOKE_SAFARI_FRONT=1 npm run smoke:frames`, or `=agent`, **brings Safari to the front** and checks the sign-ins with it there: only when nobody is at the Mac) and `npm run smoke` (spawns the server, drives a real Safari tab on `test/page.html` in the agent window, closes it, and checks that your own windows and tabs are unchanged and Safari never became the frontmost app).

## Limits
- Page tools (`safari_js`, `safari_type`, `safari_edit_text`, …) see the main frame only: no iframes, no shadow DOM (see *Frames* above for what does). Synthetic events only (`isTrusted=false`); a few sites ignore them.
- `safari_click` refuses a natively disabled element, and warns when the target is covered, `aria-disabled`, or the page showed no change within 0.5 s (a heuristic: a slow reaction also warns).
- No real mouse. Real keystrokes only through `safari_native_key` (needs Accessibility permission for the app that runs the server; everything else works without it).
- Screenshot shows the window's *current* tab, so it switches to the requested tab first (harmless in the agent window; on one of your own tabs it changes what you see).
- Your own tabs are reachable only by an explicit spec (`url:`, `title:`, `1:3`); `url:`/`title:` search the agent window first. JS, click and type on your tab do not change focus.
- It acts as you in every site you are logged in to. Use `url:` / `title:` tab specs; `safari_close_tab` requires an explicit tab, and answers `closed` only when the tab is gone (a native sheet over the agent window, e.g. a file panel or a sign-in offer, holds a close back: it is cancelled first; one over your own window is left to you).
- Secrets: use `safari_extract_to_file` so values go page -> file (mode 600) and never into the conversation.

## Tips

**Tabs**
- Agent-window tabs have refs `agent:<n>` (returned by `safari_open`, listed by `safari_tabs`). New tabs append at the end, so a ref stays valid until a tab before it is closed. Your own windows are listed as `window:tab`, which shift whenever you reorder windows; prefer `url:` / `title:` for them.
- `safari_open mode=same_tab` navigates the agent window's current tab unless you pass `tab:`. `safari_screenshot` and `safari_select_tab` make a tab current, so pass `tab:` to avoid overwriting an unrelated tab.
- `safari_open` default (`new_tab`) does not change what screenshots show; use `foreground: true` to look at it.

**Clicks and typing**
- `safari_native_key` cannot see delivery when the focus is in a frame: it says so instead of failing.
- A click can "succeed" and still do nothing: some SPA controls (custom selects, menus, expansion panels) ignore events with `isTrusted=false`. Confirm with `safari_read` / `safari_screenshot` / `safari_elements`. If a dropdown does not open, focus it and try `safari_press` (`Down`, `Enter`); `safari_native_key` is the last resort.
- `safari_native_key` first tries the background route (see *Focus*). Its other route (`allowForeground: true`) raises Safari and uses the real keyboard for a moment, then restores the previous app and Safari window; that one is refused while you are at the Mac. Error `(1002) not allowed to send keystrokes` means Accessibility is not granted to the calling app.
- `safari_type` with `text:` resolves a label or wrapper to its input. If that fails, pass `selector:` (list inputs with `safari_elements selector:"input"`). Generated ids are only stable within one page view, so look them up each time.
- `safari_click text:"Save" exact:true`: without `exact`, "Save" also matches "Save as draft" and similar. Several dialogs can stack, so list candidates with `safari_elements` first.
- Overlays (select options, dialogs) render in separate containers: query them after opening, e.g. `safari_elements selector:"[role=option]"`.

**Native dialogs (alert / confirm / prompt / "discard unsaved changes")**
- While the Mac's screen is locked, Safari gives out no accessibility tree: dialogs cannot be seen (`safari_dialog` says so instead of "no dialog"), and nothing in frames or shadow roots can be read, clicked or filled. Forms in the page itself still work.
- After a password was filled in a frame, Safari may ask "Save Password?" in a sheet on the agent window; the next secret fill (or native key) answers "Not Now".
- Safari draws these itself and the page is blocked while one is open, so `safari_click` / `safari_js` time out (the error says so). Use `safari_dialog`: `action: read` shows the message and buttons (`No dialog is open` otherwise), `accept` presses OK/Leave (`text:` fills a `prompt()` first), `dismiss` presses Cancel/Stay.
- It reads Safari's accessibility tree and presses the button (AXPress): no focus change, no keystrokes, works in the background window. Needs Accessibility permission for the app that runs the server. The window is matched by title and the call refuses when two windows with that title both show a dialog.

**Batch and goal (`safari_batch`)**
- One call runs up to 30 steps in order (`open`, `click`, `type`, `press`, `wait`, `js`, `read`, `elements`, `upload`, `dialog`, `screenshot`, `bring_to_new_screen`, `return_from_new_screen`, `goal`; each takes the arguments of its `safari_<name>` tool plus `tool:"<name>"`), stops at the first failing step, and returns one text report with the page URL and title at the end. An `open` step sets the tab for the steps after it, and the last line names the tab the final step used. A stopped `goal` ends with `[page: <url> | "<title>" | N control(s) listed]` (and says so when the page is `about:blank`). All steps except `goal` are plain code, no model.
- A `click` step with `answerDialog: accept|dismiss` clicks from a timer and presses the button on the native dialog it raises, so a confirm does not block the batch (it fails if no dialog appears within 5 s).
- `goal` (`goal`, optional `text`, `max_steps` default 6, max 15) is the one model-driven step: each round it lists the visible controls, asks TypeSafe (`jev-latest`, `POST https://api.typesafe.ai/v1/systemone`) whether the goal is met (>= 0.7) and which control is next (>= 0.6), then clicks it or fills a field with `text`. It never invents text, refuses to click delete / remove / merge / pay / purchase / buy / transfer / revoke / deactivate / unsubscribe / publish / send unless the goal names that word, and stops (does not answer) if the click opens a native dialog.
- `goal` needs `TYPESAFE_API_KEY` in the server's environment (Claude Code passes its own env on). It sends the page URL without query, the title, about 600 characters of visible text and the control labels to TypeSafe, never field values and never password inputs. Do not use it on pages whose visible text is secret.

**Debugging `open`**
- `safari_open` waits until the new tab is past its initial `about:blank` and `readyState` is `complete`. Start the server with `SAFARI_MCP_DEBUG=1` to log every poll (ref, elapsed ms, readyState, href) to stderr.

**File uploads**
- Never click a file input or "Upload" button with `safari_click`: that is where a native file dialog would take over. Use `safari_upload files:["/abs/path"]` (mode `input` for an `<input type=file>`, even hidden; `click` with `text:"Upload"` for sites that create the input on click; `drop` with a selector for drop zones). No dialog opens, so it works in the background.
- Files are sent as bytes in 300 KB chunks (max 25 MB each) and become `File` objects set through `DataTransfer`. `~/.ssh`, `~/.aws`, `~/.config`, `.env*`, `*.pem` and similar, also via symlinks, are refused. Sites that check `isTrusted` or read the file through a real picker (File System Access API, which Safari lacks anyway) are not covered.

**Scripts**
- `safari_js` supports `await` (set `timeoutSeconds`). Main frame only: iframes and shadow DOM are invisible.
- A page that navigates mid-script returns "Unexpected result from Safari". Re-run after the page settles (`safari_wait`).

**Secrets**
- Use `safari_extract_to_file` for values shown on a page, so they never enter the conversation. Keep any file you write out of git.
- Need a token or password from the user? `secret_request`, never the chat. Need to sign in? `keychain_fill_login`.

## License

MIT, see [LICENSE](LICENSE).
