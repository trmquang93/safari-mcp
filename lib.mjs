// Pure helpers (no I/O) so they can be unit-tested without Safari.

/** "front" | "url:foo" | "title:foo" | "2:3" (window:tab, 1-based) -> {mode, needle} */
export function parseTab(spec) {
  if (spec === undefined || spec === null || spec === "" || spec === "front") return { mode: "front", needle: "" };
  const s = String(spec);
  if (s.startsWith("url:")) return { mode: "url", needle: s.slice(4) };
  if (s.startsWith("title:")) return { mode: "title", needle: s.slice(6) };
  if (/^\d+:\d+$/.test(s)) return { mode: "idx", needle: s };
  // bare text is treated as a URL fragment: the common case
  return { mode: "url", needle: s };
}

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
