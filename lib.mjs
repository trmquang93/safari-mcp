// Pure helpers (no I/O) so they can be unit-tested without Safari.

/** "front" | "agent:2" (tab 2 of the agent window) | "url:foo" | "title:foo" | "2:3" (window:tab, 1-based) -> {mode, needle} */
export function parseTab(spec) {
  if (spec === undefined || spec === null || spec === "" || spec === "front") return { mode: "front", needle: "" };
  const s = String(spec);
  if (s.startsWith("url:")) return { mode: "url", needle: s.slice(4) };
  if (s.startsWith("title:")) return { mode: "title", needle: s.slice(6) };
  if (/^agent:\d+$/.test(s)) return { mode: "agent", needle: s.slice(6) };
  if (/^\d+:\d+$/.test(s)) return { mode: "idx", needle: s };
  // bare text is treated as a URL fragment: the common case
  return { mode: "url", needle: s };
}

/** A freshly made tab reports readyState "complete" on its initial about:blank before navigation starts: that is not the page we asked for. */
export const pageLoaded = (state, href, wantedUrl) => state === "complete" && (href !== "about:blank" || String(wantedUrl).startsWith("about:"));

/** Page-side helper library, injected into every script. Kept as one string. */
export const HELPERS = `
var H={
 vis:function(e){var r=e.getBoundingClientRect();var s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none'},
 label:function(e){return (e.getAttribute('aria-label')||e.innerText||e.value||e.placeholder||e.title||'').trim().replace(/\\s+/g,' ').slice(0,80)},
 INTERACTIVE:'a,button,input,select,textarea,summary,label,[role=button],[role=link],[role=option],[role=menuitem],[role=tab],[role=checkbox],[role=switch],[role=radio],[role=combobox],[role=listbox],[tabindex]',
 all:function(o){
  var list=[].slice.call(document.querySelectorAll(o.selector||H.INTERACTIVE));
  if(!o.anyVisibility)list=list.filter(H.vis);
  if(o.text){var t=String(o.text).toLowerCase();list=list.filter(function(e){var l=H.label(e).toLowerCase();return o.exact?l===t:l.indexOf(t)>-1})}
  return list},
 find:function(o){return H.all(o)[(o.nth||1)-1]||null},
 desc:function(e){return e?(e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+' "'+H.label(e)+'"'):null},
 tap:function(e){e.scrollIntoView({block:'center',inline:'center'});e.focus&&e.focus();
  ['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(n){var C=n.indexOf('pointer')===0?PointerEvent:MouseEvent;
   e.dispatchEvent(new C(n,{bubbles:true,cancelable:true,pointerType:'mouse',isPrimary:true,button:0,view:window}))})},
 setValue:function(e,v){e.focus&&e.focus();
  if(e.isContentEditable){document.execCommand('selectAll',false,null);document.execCommand('insertText',false,v);return}
  var proto=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(e,v);
  e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}))},
 fieldFor:function(e){
  var T=/^(INPUT|TEXTAREA|SELECT)$/;
  if(e.isContentEditable||T.test(e.tagName))return e;
  if(e.tagName==='LABEL'){var f=e.control||(e.htmlFor&&document.getElementById(e.htmlFor));if(f)return f}
  var inner=e.querySelector&&e.querySelector('input:not([type=hidden]),textarea,select,[contenteditable=true]');if(inner)return inner;
  var up=e.closest&&e.closest('label');if(up&&up.control)return up.control;
  throw new Error('"'+H.desc(e)+'" is not a text field and contains none; use selector: with the input id or name (safari_elements lists inputs)')},
 key:function(e,k){['keydown','keypress','keyup'].forEach(function(n){e.dispatchEvent(new KeyboardEvent(n,{key:k,code:k,bubbles:true,cancelable:true}))})}
};`;

/**
 * Build the script handed to Safari's "do JavaScript".
 * - statements=false: code is one expression (value returned).
 * - statements=true:  code is a function body and must `return` a value.
 * The result is always a JSON string {ok:true,v} | {ok:false,e}. It is NOT run through eval, so
 * page CSP does not block it.
 */
export function wrapJs(code, { statements = false } = {}) {
  const body = statements ? `(function(){${code}\n})()` : `(${code}\n)`;
  return (
    `(function(){${HELPERS}try{var __v=${body};` +
    `return JSON.stringify({ok:true,v:__v===undefined?null:__v})}` +
    `catch(e){return JSON.stringify({ok:false,e:String(e&&e.message||e)})}})()`
  );
}

/**
 * Async variant: the script may `await`. Safari's "do JavaScript" cannot wait for a promise, so the promise result is parked on
 * window.__smcp[id] and the caller polls it with `pollJs(id)`.
 */
export function wrapJsAsync(code, id) {
  return (
    `(function(){${HELPERS}window.__smcp=window.__smcp||{};var id=${JSON.stringify(id)};window.__smcp[id]=null;` +
    `(async function(){${code}\n})().then(function(v){window.__smcp[id]={ok:true,v:v===undefined?null:v}},` +
    `function(e){window.__smcp[id]={ok:false,e:String(e&&e.message||e)}});return JSON.stringify({ok:true,v:'started'})})()`
  );
}

export const pollJs = (id) => `(function(){var r=(window.__smcp||{})[${JSON.stringify(id)}];if(!r)return JSON.stringify({ok:true,v:{pending:true}});` +
  `delete window.__smcp[${JSON.stringify(id)}];return JSON.stringify({ok:true,v:{done:true,r:r}})})()`;

/** Code that needs the async path: contains an `await`. */
export const needsAsync = (code) => /\bawait\b/.test(code);

/** Key names for the native (System Events) keyboard tool -> macOS key codes. */
export const KEY_CODES = {
  return: 36, enter: 36, tab: 48, space: 49, escape: 53, esc: 53, delete: 51, backspace: 51,
  left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121,
};

export function parseResult(raw) {
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    // Safari returns "missing value" when the page navigated away mid-script.
    throw new Error(`Unexpected result from Safari: ${String(raw).slice(0, 200)}`);
  }
  if (!r.ok) throw new Error(`Page script error: ${r.e}`);
  return r.v;
}

export function truncate(s, max = 20000) {
  s = typeof s === "string" ? s : JSON.stringify(s, null, 1);
  return s.length > max ? s.slice(0, max) + `\n…[truncated ${s.length - max} chars]` : s;
}

export function hint(stderr) {
  if (/Allow JavaScript from Apple Events/i.test(stderr))
    return " Fix: Safari > Settings > Advanced > Show features for web developers, then Develop > Developer Settings > Allow JavaScript from Apple Events.";
  if (/not allowed to send keystrokes|\(1002\)/i.test(stderr))
    return " Fix: System Settings > Privacy & Security > Accessibility: allow the app that runs this MCP server (Claude / your terminal), then restart it. Only safari_native_key needs this.";
  if (/not authorized|-1743/i.test(stderr))
    return " Fix: System Settings > Privacy & Security > Automation: allow your terminal / Claude to control Safari.";
  return "";
}

/** Split a string (base64) into pieces small enough to pass through osascript argv. */
export function chunkString(s, size = 300000) {
  const out = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [""];
}

const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config", ".codex", ".claude", ".npm", "Keychains"]);
const SECRET_NAMES = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|p12|pfx|keychain|keychain-db))$/i;

/**
 * safari_upload hands local file bytes to a website, so refuse credential stores and key material.
 * Returns a reason string, or null when the absolute path is acceptable.
 */
export function uploadPathProblem(path) {
  if (!path.startsWith("/")) return "path must be absolute";
  const parts = path.split("/").filter(Boolean);
  const name = parts[parts.length - 1] || "";
  if (/^\/(private\/)?etc\//.test(path)) return "system configuration is not uploadable";
  const dir = parts.slice(0, -1).find((seg) => SECRET_DIRS.has(seg));
  if (dir) return `files under "${dir}" (credentials/config) are not uploadable`;
  if (SECRET_NAMES.test(name)) return `"${name}" looks like a secret or key file and is not uploadable`;
  return null;
}

export const MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", svg: "image/svg+xml",
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", json: "application/json", html: "text/html", md: "text/markdown",
  mp4: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg", zip: "application/zip", ipa: "application/octet-stream",
};
export const mimeFor = (name) => MIME_BY_EXT[(name.split(".").pop() || "").toLowerCase()] || "application/octet-stream";

// ---------- goal step (model-driven, used only inside safari_batch) ----------
/** The end state is believed at or above this (noul probability). */
export const GOAL_MET_MIN = 0.7;
/** The next control is trusted at or above this (choice confidence); below it the goal stops instead of guessing. */
export const GOAL_PICK_MIN = 0.6;
export const GOAL_MAX_CONTROLS = 60;
export const GOAL_TEXT_CHARS = 600;

/**
 * Page-side: lists the visible interactive controls for the model. Field values are never read (only aria-label, placeholder,
 * name, id), and password/hidden inputs are left out, so typed secrets are not sent to the model. `i` is the index into H.all({}).
 * Runs as a statements body; returns {url,title,text,items}. The URL has no query or fragment.
 */
export const GOAL_SNAPSHOT_JS =
  `var list=H.all({});var items=[];` +
  `list.slice(0,${GOAL_MAX_CONTROLS}).forEach(function(e,i){var t=e.tagName.toLowerCase(),ty=(e.getAttribute('type')||'').toLowerCase();` +
  `if(ty==='password'||ty==='hidden')return;` +
  `var field=e.isContentEditable||(/^(input|textarea|select)$/.test(t)&&!/^(button|submit|checkbox|radio|reset|image|file)$/.test(ty));` +
  `var lab=field?(e.getAttribute('aria-label')||e.placeholder||e.getAttribute('name')||e.id||'').slice(0,80):H.label(e);` +
  `items.push({i:i,kind:field?'field':(t==='a'?'link':'control'),label:lab})});` +
  `return {url:(location.origin==='null'?location.protocol:location.origin)+location.pathname,title:document.title,text:document.body.innerText.replace(/\\s+/g,' ').slice(0,${GOAL_TEXT_CHARS}),items:items}`;

/** Appended to a stopped goal's reason so a stop on a blank or wrong page reads differently from a page that lacks the control. */
export function pageNote(snap) {
  const url = snap?.url || "unknown";
  const blank = url === "about:blank" ? " (blank page: not loaded yet?)" : "";
  return ` [page: ${url}${blank} | "${snap?.title || ""}" | ${snap?.items?.length ?? 0} control(s) listed]`;
}

/** Labels a model-driven click may not press unless the goal itself names the action (the server acts as the user on logged-in sites). */
const RISKY = /\b(delete|remove|merge|pay|purchase|buy|transfer|revoke|deactivate|unsubscribe|publish|send)\b/i;
export function riskyControl(label, goal) {
  const m = RISKY.exec(label || "");
  return m && !String(goal || "").toLowerCase().includes(m[1].toLowerCase()) ? m[1].toLowerCase() : null;
}

/** Body of one POST /v1/systemone round: is the goal met, and which listed control is next. */
export function goalRequest({ goal, text, snap, history }) {
  const criteria = { none: "No listed control moves the page toward the goal, or the goal needs something the agent was not given." };
  for (const it of snap.items) criteria["c" + it.i] = `${it.kind}: "${it.label}"`;
  return {
    model: "jev-latest",
    state: { goal, textToType: text, page: { url: snap.url, title: snap.title, visibleText: snap.text }, controls: snap.items, stepsTaken: history },
    questions: {
      met: { type: "noul", instructions: "Is the `goal` already achieved on the current `page`, judging from its title, visible text and `stepsTaken`?" },
      next: {
        type: "choice",
        instructions: "Which single listed control should the agent use next to make progress toward `goal`? A field is filled only with `textToType`, and only when it is given. Answer none when nothing listed helps.",
        criteria,
      },
    },
  };
}

/** {met, pick (the chosen item or null for none), confidence} from a systemone response. */
export function readGoalAnswer(resp, items) {
  const met = resp.answers.met.noul;
  const { choice, confidence } = resp.answers.next;
  const pick = items.find((it) => "c" + it.i === choice) || null;
  return { met, pick, confidence };
}
