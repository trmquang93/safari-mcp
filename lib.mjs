// Pure helpers (no I/O) so they can be unit-tested without Safari.
import { parse as parseDomain } from "tldts";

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

/**
 * Page-side editing layer (appended to H). Everything here runs inside the page: Selection/Range/execCommand and synthetic events,
 * so no real keyboard, no foreground and no Safari chrome are involved.
 * Plain DOM (contenteditable, input, textarea): the real selection is set, so later typing lands where the click was.
 * Google Docs: text is not in the DOM (canvas), and the caret lives in Docs' own model; it is moved with mouse events that carry
 * real coordinates, and text goes through Docs' hidden input iframe (.docs-texteventtarget-iframe).
 */
export const EDITOR_JS = String.raw`
H.isDocs=function(){return location.hostname==='docs.google.com'&&!!document.querySelector('.docs-texteventtarget-iframe')};
H.sink=function(){var f=document.querySelector('.docs-texteventtarget-iframe');var d=f&&f.contentDocument;return d?(d.querySelector('[contenteditable]')||d.body):null};
H.host=function(e){var h=null;for(;e&&e.nodeType===1;e=e.parentElement){if(e.isContentEditable)h=e;else if(h)break}return h};
H.textRange=function(root,needle,nth){
 var w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),nodes=[],full='',n;
 while((n=w.nextNode())){nodes.push({n:n,s:full.length});full+=n.nodeValue}
 var idx=-1,from=0;for(var k=0;k<(nth||1);k++){idx=full.indexOf(needle,from);if(idx<0)return null;from=idx+1}
 function pos(off,end){for(var i=0;i<nodes.length;i++){var a=nodes[i],l=a.n.nodeValue.length;if(end?off<=a.s+l:off<a.s+l)return [a.n,off-a.s]}return null}
 var a=pos(idx,false),b=pos(idx+needle.length,true);if(!a||!b)return null;
 var r=document.createRange();r.setStart(a[0],a[1]);r.setEnd(b[0],b[1]);return r};
H.setSel=function(range){
 var c=range.startContainer,host=H.host(c.nodeType===1?c:c.parentElement);
 if(host&&host.focus)host.focus({preventScroll:true});
 var s=getSelection();s.removeAllRanges();s.addRange(range);return s};
/** Range for a position inside element e: all | start | end | point (x,y; default center) | match (find text). Null when impossible. */
H.rangeIn=function(e,where,o){
 o=o||{};var r=document.createRange();
 if(where==='match'){return H.textRange(e,o.find,o.nth)}
 if(where==='all'){r.selectNodeContents(e);return r}
 if(where==='start'||where==='end'){r.selectNodeContents(e);r.collapse(where==='start');return r}
 var b=e.getBoundingClientRect(),x=o.x!==undefined?o.x:b.left+b.width/2,y=o.y!==undefined?o.y:b.top+b.height/2;
 var p=document.caretRangeFromPoint&&document.caretRangeFromPoint(x,y);
 if(p&&e.contains(p.startContainer))return p;
 r.selectNodeContents(e);r.collapse(false);return r};
H.isField=function(e){return /^(INPUT|TEXTAREA)$/.test(e.tagName)};
/** Select/caret inside e without moving focus anywhere outside the page. Returns a short description of the resulting selection. */
H.select=function(e,where,o){
 o=o||{};
 if(H.isField(e)){e.focus({preventScroll:true});var v=e.value||'',a=0,z=v.length;
  if(where==='start')z=0;else if(where==='match'){a=v.indexOf(o.find);if(a<0)throw new Error('text not found in field');z=a+o.find.length}
  else if(where==='all'){a=0}else{a=z=(o.x!==undefined?z:z)}
  if(where==='end')a=z;
  e.setSelectionRange(a,z);return {kind:'field',selected:v.slice(a,z),caret:a}}
 if(e===document.body&&H.isDocs())return H.docsSelect(e,where,o);
 var rg=H.rangeIn(e,where,o);if(!rg)throw new Error(where==='match'?'text "'+o.find+'" not found in '+H.desc(e):'cannot place a caret in '+H.desc(e));
 var s=H.setSel(rg);return {kind:'dom',selected:s.toString(),collapsed:s.isCollapsed,caretIn:H.desc(s.anchorNode&&(s.anchorNode.nodeType===1?s.anchorNode:s.anchorNode.parentElement))}};
/** Click-time caret: after the synthetic click, make the real caret sit where the click was (a synthetic click never moves it). */
H.placeCaret=function(e,x,y,mode){
 try{
  if(e===document.body)return;
  if(H.isField(e)){if(mode==='start')e.setSelectionRange(0,0);else if(mode==='end'||mode===undefined||mode==='auto')e.setSelectionRange(e.value.length,e.value.length);return}
  if(!e.isContentEditable&&!H.host(e))return;
  H.select(e,mode==='start'?'start':mode==='end'?'end':'point',{x:x,y:y})}catch(err){}};
/** Replace the contents of element e (the whole editor when e is the host) with text v, through the editing pipeline (undo, input events). */
H.replaceIn=function(e,v){
 H.select(e,'all');return H.insertText(v)};
H.insertText=function(v){
 var ok=v===''?document.execCommand('delete',false,null):document.execCommand('insertText',false,v);
 if(!ok){var t=document.activeElement;if(t&&H.isField(t)){var p=t.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
   var a=t.selectionStart,z=t.selectionEnd;Object.getOwnPropertyDescriptor(p,'value').set.call(t,t.value.slice(0,a)+v+t.value.slice(z));t.setSelectionRange(a+v.length,a+v.length);t.dispatchEvent(new Event('input',{bubbles:true}));ok=true}}
 return ok};

/* ---- Google Docs (canvas): the text is not in the DOM, so lines are found from the canvas pixels and the caret is read back from Docs' own caret element ---- */
H.sleep=function(ms){return new Promise(function(r){setTimeout(r,ms)})};
H.DOCS_KEYS={Backspace:8,Tab:9,Enter:13,Escape:27,Delete:46,End:35,Home:36,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,PageUp:33,PageDown:34,' ':32};
H.keyDocs=function(sk,k,m){
 m=m||{};var w=sk.ownerDocument.defaultView;
 if(k.length===1&&!m.meta&&!m.ctrl&&!m.alt){sk.focus();sk.ownerDocument.execCommand('insertText',false,k);return}
 if(m.meta&&k==='Home')k='ArrowUp';else if(m.meta&&k==='End')k='ArrowDown'; // Docs on Mac: Cmd+Up/Down = document start/end
 var code=H.DOCS_KEYS[k]||(k.length===1?k.toUpperCase().charCodeAt(0):0);
 ['keydown','keyup'].forEach(function(n){var ev=new w.KeyboardEvent(n,{key:k,code:k,keyCode:code,which:code,bubbles:true,cancelable:true,metaKey:!!m.meta,altKey:!!m.alt,shiftKey:!!m.shift,ctrlKey:!!m.ctrl});
  if(ev.keyCode!==code){Object.defineProperty(ev,'keyCode',{get:function(){return code}});Object.defineProperty(ev,'which',{get:function(){return code}})}
  sk.dispatchEvent(ev)})};
/** Visible text lines of the page canvas, top to bottom, in viewport CSS px: [{top,bottom,mid,left,right}]. Empty lines have no ink and are not listed. */
H.docsLines=function(){
 var out=[];[].forEach.call(document.querySelectorAll('canvas.kix-canvas-tile-content'),function(c){
  var r=c.getBoundingClientRect();if(!c.width||r.bottom<0||r.top>innerHeight)return;
  var sc=c.width/r.width,W=c.width,Hh=c.height,d=c.getContext('2d').getImageData(0,0,W,Hh).data,cur=null;
  for(var y=0;y<=Hh;y++){var a=-1,b=-1;
   if(y<Hh)for(var x=0;x<W;x++){var i=(y*W+x)*4;if(d[i+3]>0&&(d[i]<200||d[i+1]<200||d[i+2]<200)){if(a<0)a=x;b=x}}
   if(a>=0){if(!cur)cur={y0:y,y1:y,x0:a,x1:b};else{cur.y1=y;cur.x0=Math.min(cur.x0,a);cur.x1=Math.max(cur.x1,b)}}
   else if(cur){var L={top:r.top+cur.y0/sc,bottom:r.top+(cur.y1+1)/sc,left:r.left+cur.x0/sc,right:r.left+(cur.x1+1)/sc};L.mid=(L.top+L.bottom)/2;
    if(L.bottom>0&&L.top<innerHeight)out.push(L);cur=null}}});
 return out.sort(function(p,q){return p.top-q.top})};
H.docsCaret=function(){var c=document.querySelector('.kix-cursor-caret');if(!c)return null;var r=c.getBoundingClientRect();return r.height?{x:r.left,y:r.top,h:r.height,mid:r.top+r.height/2}:null};
H.docsLineAt=function(y){var L=H.docsLines();for(var i=0;i<L.length;i++)if(y>=L[i].top-3&&y<=L[i].bottom+3)return i+1;return 0};
H.docsOutline=function(){return [].map.call(document.querySelectorAll('.navigation-item-content'),function(e){return e.textContent.trim()}).filter(Boolean)};
H.mouseAt=function(x,y){var el=document.elementFromPoint(x,y);if(!el)throw new Error('nothing at '+Math.round(x)+','+Math.round(y));
 ['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(n){var C=n.indexOf('pointer')===0?PointerEvent:MouseEvent;
  el.dispatchEvent(new C(n,{bubbles:true,cancelable:true,pointerType:'mouse',isPrimary:true,button:0,buttons:n.slice(-4)==='down'?1:0,detail:1,view:window,clientX:x,clientY:y,screenX:x,screenY:y}))});return el};
/** Put Docs' caret on text line o.line (nth visible non-empty line) or on the heading named o.heading (via the outline), then check where it really is. */
H.docsPlace=async function(o){
 var L=null;
 if(o.line){L=H.docsLines()[o.line-1];if(!L)throw new Error('Google Docs: no visible text line '+o.line+' ('+H.docsLines().length+' visible)');H.mouseAt((L.left+L.right)/2,L.mid)}
 else if(o.heading){var items=[].filter.call(document.querySelectorAll('.navigation-item-content'),function(e){return e.textContent.indexOf(o.heading)>-1});
  var it=items[(o.nth||1)-1];if(!it)throw new Error('Google Docs: no heading containing "'+o.heading+'" in the outline (headings: '+H.docsOutline().join(' | ')+')');
  var b=it.getBoundingClientRect();H.mouseAt(b.left+b.width/2,b.top+b.height/2)}
 else throw new Error('Google Docs: give line:<n> or the text of a heading (the page text is canvas, so it cannot be searched)');
 await H.sleep(o.heading?700:300);
 var c=H.docsCaret();if(!c)throw new Error('Google Docs: no caret after the click');
 var at=H.docsLineAt(c.mid);
 if(o.line&&at!==o.line)throw new Error('Google Docs: caret landed on line '+at+', not '+o.line+'; nothing was edited');
 return {line:at,caretY:Math.round(c.mid)}};
H.docsSelect=async function(e,where,o){
 if(where==='match')throw new Error('Google Docs: find is not supported (text is canvas); target a line or heading, or select it all');
 var sk=H.sink();if(!sk)throw new Error('Google Docs editor is not ready');sk.focus();
 var p=await H.docsPlace(o);
 if(where==='start'){H.keyDocs(sk,'Home');await H.sleep(150)}
 else if(where==='end'){H.keyDocs(sk,'End');await H.sleep(150)}
 else if(where==='all'){H.keyDocs(sk,'Home');await H.sleep(150);H.keyDocs(sk,'End',{shift:true});await H.sleep(200)}
 return {kind:'docs',line:p.line,where:where}};
H.docsEdit=async function(e,value,where,o){
 var sk=H.sink();if(!sk)throw new Error('Google Docs editor is not ready');
 var r={};if(where)r=await H.docsSelect(e,where,o);
 sk.focus();
 if(value==='')H.keyDocs(sk,'Backspace');else sk.ownerDocument.execCommand('insertText',false,value);
 await H.sleep(300);
 var c=H.docsCaret();
 if(!c&&value!==''){H.keyDocs(sk,'ArrowRight');await H.sleep(250);c=H.docsCaret()} // Docs leaves replacement text selected (no caret drawn); collapse to its end

 return {target:'Google Docs',line:r.line||null,inserted:value,caretLine:c?H.docsLineAt(c.mid):null,outline:H.docsOutline()}};
/** Resolve the target of an editing call: Docs (a line number or heading text, no DOM match) or a DOM element. */
H.target=function(sel,tx,nth,line){
 if(H.isDocs()&&!sel){if(tx&&!line)return {e:document.body,docs:{heading:tx,nth:nth}};return {e:document.body,docs:{line:line||0}}}
 var e=H.find({selector:sel,text:tx,nth:nth,anyVisibility:true});if(e)return {e:e};
 throw new Error('No matching element')};
/** Default actions for navigation/edit keys on plain DOM editors (synthetic key events do not perform them). */
H.keyDefault=function(k,m){
 m=m||{};var s=getSelection(),alter=m.shift?'extend':'move';
 var mod=function(dir,gran){s.modify(alter,dir,gran);return true};
 switch(k){
  case 'ArrowLeft':return mod('backward',m.meta?'lineboundary':m.alt?'word':'character');
  case 'ArrowRight':return mod('forward',m.meta?'lineboundary':m.alt?'word':'character');
  case 'ArrowUp':return mod('backward',m.meta?'documentboundary':'line');
  case 'ArrowDown':return mod('forward',m.meta?'documentboundary':'line');
  case 'Home':return mod('backward',m.meta?'documentboundary':'lineboundary');
  case 'End':return mod('forward',m.meta?'documentboundary':'lineboundary');
  case 'Backspace':return document.execCommand('delete',false,null);
  case 'Delete':return document.execCommand('forwardDelete',false,null);
  case 'Enter':return document.execCommand('insertParagraph',false,null);
  case 'a':if(m.meta||m.ctrl){document.execCommand('selectAll',false,null);return true}break;
 }
 if(k.length===1&&!m.meta&&!m.ctrl)return H.insertText(k);
 return false};
`;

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
 disabled:function(e){return !!(e.closest&&(e.closest(':disabled')))},
 /** What a real click would have to know and a synthetic one hides. */
 doubts:function(e){var d=[];
  if(e.closest('[aria-disabled=true]'))d.push('it is marked aria-disabled');
  var r=e.getBoundingClientRect(),t=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
  if(r.width&&r.height&&t&&!e.contains(t)&&!t.contains(e)&&!(t.closest('label')&&t.closest('label').control===e))d.push(H.desc(t)+' is on top of it');
  return d},
 /** Starts watching for the page's reaction to a click; REACTED_JS reads it. */
 watch:function(){var w=window.__smcpFx={n:0,href:location.href};
  w.mo=new MutationObserver(function(l){w.n+=l.length});w.mo.observe(document,{subtree:true,childList:true,attributes:true,characterData:true})},
 desc:function(e){return e?(e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+' "'+H.label(e)+'"'):null},
 tap:function(e,o){o=o||{};if(o.x===undefined)e.scrollIntoView({block:'center',inline:'center'});e.focus&&e.focus({preventScroll:true});
  var r=e.getBoundingClientRect(),x=o.x!==undefined?o.x:r.left+r.width/2,y=o.y!==undefined?o.y:r.top+r.height/2;
  var tgt=o.x!==undefined?(document.elementFromPoint(x,y)||e):e;
  ['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(n){var C=n.indexOf('pointer')===0?PointerEvent:MouseEvent;
   tgt.dispatchEvent(new C(n,{bubbles:true,cancelable:true,pointerType:'mouse',isPrimary:true,button:0,buttons:n==='pointerdown'||n==='mousedown'?1:0,detail:1,view:window,clientX:x,clientY:y,screenX:x,screenY:y}))});
  if(o.caret!=='none'&&H.placeCaret)H.placeCaret(e,x,y,o.caret)},
 setValue:function(e,v){e.focus&&e.focus();
  if(e.isContentEditable){H.replaceIn(e,v);return}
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
 key:function(e,k,m){m=m||{};['keydown','keypress','keyup'].forEach(function(n){e.dispatchEvent(new KeyboardEvent(n,{key:k,code:k,bubbles:true,cancelable:true,metaKey:!!m.meta,ctrlKey:!!m.ctrl,altKey:!!m.alt,shiftKey:!!m.shift}))})}
};
`+EDITOR_JS;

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

/** After H.watch and a click: false only when the same document shows no change at all (gone or navigated counts as a reaction). */
export const REACTED_JS = "var w=window.__smcpFx;if(!w)return true;w.n+=w.mo.takeRecords().length;w.mo.disconnect();delete window.__smcpFx;return w.n>0||location.href!==w.href";
export const NO_REACTION_NOTE = "the page showed no change within 0.5s (no DOM change or navigation): it may have ignored the click (an untrusted synthetic click, or a window Safari is not painting). Verify before relying on it";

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

// ---------- guards for real (System Events) keystrokes ----------
/** command+<key> combinations that Safari itself handles (navigation, tabs, windows, address bar). A real keystroke would hit the browser, not the page. */
export function isBrowserShortcut(key, modifiers) {
  if (!modifiers.includes("command")) return false;
  if (modifiers.includes("control")) return true;
  return /^(left|right|up|down|home|end|\[|\]|l|t|w|n|q|r|h|d|m|,|\.|\/|[0-9])$/i.test(String(key));
}
/** Google Docs/Sheets/Slides editors draw their own caret (canvas), so a real key lands where the page's model says, not where a click was. */
export function isGoogleEditorUrl(url) {
  return /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\//.test(String(url));
}

// ---------- saved logins (Keychain) and secret requests ----------
// Secrets are handled in the server process only. Nothing here logs, and everything that can end up in a tool result goes through redact().

const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\]|::1)$|\.localhost$/;
export const isLocalHost = (h) => LOCAL_HOSTS.test(String(h || ""));

/** "https://a.b/c?d", "a.b:8443" or "a.b" -> "a.b" (lowercase, no port, no trailing dot); "" when it is not a host. */
export function hostOf(s) {
  s = String(s ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "https://" + s);
    return u.hostname.replace(/\.$/, "").toLowerCase();
  } catch { return ""; }
}

/** What two hosts must share to count as the same site: the registrable domain (eTLD+1, public suffix list incl. private suffixes such as github.io); an IP, a bare suffix or a single label only equals itself. */
export function siteKey(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return "";
  const p = parseDomain(h, { allowPrivateDomains: true });
  return p.isIp ? h : p.domain || h;
}

function pageGate(u, host, allowLocalhost) {
  const local = isLocalHost(host);
  if (local && !allowLocalhost) return "localhost is not allowed (test mode only)";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && local && allowLocalhost) return null;
  return "the page is " + u.protocol.replace(":", "") + "://" + host + ", not https: nothing is filled on a non-https page";
}
/**
 * Anti-phishing gate for filling a saved login: the page must be https (http only on localhost when allowLocalhost, i.e. tests) and the
 * Keychain item's server must be the same site (eTLD+1) as the page's real host. The reason names hosts, never accounts or secrets.
 */
export function loginHostDecision({ pageUrl, server, allowLocalhost = false }) {
  let u;
  try { u = new URL(pageUrl); } catch { return { ok: false, reason: "the page URL is not readable" }; }
  const pageHost = u.hostname.replace(/\.$/, "").toLowerCase();
  const gate = pageGate(u, pageHost, allowLocalhost);
  if (gate) return { ok: false, reason: gate };
  const itemHost = hostOf(server);
  if (!itemHost) return { ok: false, reason: "the Keychain item has no usable server host" };
  if (siteKey(itemHost) !== siteKey(pageHost)) return { ok: false, reason: "the Keychain item is for " + itemHost + " but the page is on " + pageHost };
  return { ok: true, pageHost, itemHost };
}
/** Destination check for a page that receives a secret (no Keychain item involved). */
export function pageDestinationDecision({ pageUrl, allowLocalhost = false }) {
  let u;
  try { u = new URL(pageUrl); } catch { return { ok: false, reason: "the page URL is not readable" }; }
  const pageHost = u.hostname.replace(/\.$/, "").toLowerCase();
  const gate = pageGate(u, pageHost, allowLocalhost);
  return gate ? { ok: false, reason: gate } : { ok: true, pageHost };
}
/** A form that posts to another site would hand the secret over: its action must stay on the page's site (and be https, like the page). */
export function actionDecision({ pageUrl, actionUrl, allowLocalhost = false }) {
  if (actionUrl === null || actionUrl === undefined) return { ok: true };
  let a, p;
  try { a = new URL(actionUrl); p = new URL(pageUrl); } catch { return { ok: false, reason: "the form's action URL is not readable" }; }
  const ah = a.hostname.toLowerCase(), ph = p.hostname.toLowerCase();
  if (a.protocol !== "https:" && !(a.protocol === "http:" && allowLocalhost && isLocalHost(ah))) return { ok: false, reason: "the form posts to " + a.protocol.replace(":", "") + "://" + (ah || "(no host)") + ", not https" };
  if (siteKey(ah) !== siteKey(ph)) return { ok: false, reason: "the form posts to " + ah + " but the page is on " + ph };
  return { ok: true };
}

/** ASCII-only JS string literal (non-ASCII as \uXXXX), so a secret survives any text encoding between this process and the page. */
export const asciiJs = (s) => JSON.stringify(String(s)).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
/** Same for a whole generated script (valid when non-ASCII occurs only inside string literals, as in our generated code). */
export const toAsciiJs = (code) => String(code).replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
/** AppleScript string literal. */
export const appleScriptString = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + '"';

/** Every spelling of a secret that could reach a log or a tool result: raw, JSON/JS/AppleScript escaped, URL-encoded, base64(url), hex. */
export function secretForms(secret) {
  const s = String(secret ?? "");
  if (!s) return [];
  const inner = (q) => q.slice(1, -1);
  const set = new Set([s, inner(JSON.stringify(s)), inner(asciiJs(s)), inner(appleScriptString(s)), inner(appleScriptString(asciiJs(s))), inner(appleScriptString(JSON.stringify(s)))]);
  if (s.length >= 4) {
    const b = Buffer.from(s, "utf8");
    set.add(b.toString("base64")); set.add(b.toString("base64").replace(/=+$/, "")); set.add(b.toString("base64url"));
    set.add(b.toString("hex")); set.add(b.toString("hex").toUpperCase());
    set.add(encodeURIComponent(s)); set.add(encodeURI(s));
  }
  return [...set].filter(Boolean).sort((x, y) => y.length - x.length);
}
export function redact(text, secrets) {
  let out = String(text);
  for (const sec of secrets || []) for (const f of secretForms(sec)) out = out.split(f).join("[redacted]");
  return out;
}

/** One quoted token for "security -i" (commands are read from stdin, so the value never appears in a process's argv). */
export function securityQuote(s) {
  s = String(s);
  if (/[\0\r\n]/.test(s)) throw new Error("the value contains a line break or NUL, which cannot be stored this way");
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
/**
 * add-internet-password line for "security -i". Without trustSecurity the item gets an empty trusted-app list (-T ""): every program that
 * reads it, /usr/bin/security included, makes macOS ask the user once (Allow / Always Allow). trustSecurity is for throwaway test keychains only.
 */
export function addInternetPasswordLine({ server, account, label, password, keychain, trustSecurity = false }) {
  const q = securityQuote;
  const parts = ["add-internet-password", "-U", "-s", q(server), "-a", q(account), "-l", q(label || server + " (" + account + ")"), "-r", "htps"];
  if (!trustSecurity) parts.push("-T", '""');
  parts.push("-w", q(password));
  if (keychain) parts.push(q(keychain));
  return parts.join(" ") + "\n";
}
/** The "password:" line that security find-internet-password -g prints on stderr: 0xHEX  "rendering" (anything not plain) or "plain". null when absent. */
export function parsePasswordLine(stderr) {
  const m = /^password: (.*)$/m.exec(String(stderr));
  if (!m) return null;
  const v = m[1];
  const hex = /^0x([0-9A-Fa-f]*)(?:\s+".*")?\s*$/.exec(v);
  if (hex) return Buffer.from(hex[1], "hex").toString("utf8");
  const q = /^"(.*)"\s*$/.exec(v);
  if (q) return q[1].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  return v === "" ? "" : null;
}

/** Parses security dump-keychain (no -d: metadata only, no secrets) into internet-password items. */
export function parseKeychainDump(text) {
  const items = [];
  let cur = null;
  const val = (type, raw) => {
    raw = raw.trim();
    if (raw.startsWith("<NULL>")) return null;
    const hex = /^0x([0-9A-Fa-f]+)\s*(?:"(.*)")?$/.exec(raw);
    if (hex) return type === "blob" ? Buffer.from(hex[1], "hex").toString("utf8").replace(/\0+$/, "") : hex[2] ?? (parseInt(hex[1], 16) ? hex[1] : null);
    const q = /^"(.*)"$/.exec(raw);
    return q ? q[1] : raw;
  };
  for (const line of String(text).split("\n")) {
    const c = /^class: (.*)$/.exec(line);
    if (c) { cur = c[1].trim() === '"inet"' ? {} : null; if (cur) items.push(cur); continue; }
    if (/^keychain: /.test(line)) { cur = null; continue; }
    if (!cur) continue;
    const a = /^\s+"(\w{4})"<(\w+)>=(.*)$/.exec(line);
    if (a) {
      const v = val(a[2], a[3]);
      if (a[1] === "srvr") cur.server = v; else if (a[1] === "acct") cur.account = v; else if (a[1] === "ptcl") cur.protocol = v; else if (a[1] === "path") cur.path = v;
      continue;
    }
    const l = /^\s+0x00000007 <blob>=(.*)$/.exec(line);
    if (l) cur.label = val("blob", l[1]);
  }
  return items.filter((i) => i.server && i.account).map((i) => ({ server: i.server, host: hostOf(i.server), account: i.account, protocol: i.protocol || null, label: i.label || null }));
}

// ---- page side: finding the login fields. Runs in the page (plain ES); never reads or returns a password input's value. ----
/** Statements that define uf (username field), pw (password field), form, formAction and step for the visible login form. */
export const LOGIN_FIELDS_JS = String.raw`
function ord(a,b){return a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING?-1:1}
var HINT=/user|login|signin|email|mail|account|phone|mobile|tel|identifier|uid/i;
function hint(e){return [e.getAttribute('autocomplete'),e.name,e.id,e.placeholder,e.getAttribute('aria-label'),e.type==='email'?'email':''].join(' ')}
var ins=[].slice.call(document.querySelectorAll('input')).filter(function(e){return H.vis(e)&&!e.disabled});
var pws=ins.filter(function(e){return e.type==='password'});
var texts=ins.filter(function(e){return /^(text|email|tel|)$/.test(e.getAttribute('type')||'text')&&!e.readOnly});
var pw=pws[0]||null,uf=null;
if(pw){
 var before=texts.filter(function(e){return ord(e,pw)<0&&(!pw.form||e.form===pw.form)});
 var hb=before.filter(function(e){return HINT.test(hint(e))});
 uf=(hb.length?hb:before).slice(-1)[0]||null;
}else{
 var ha=texts.filter(function(e){return HINT.test(hint(e))});
 if(ha.length)uf=ha[0];
 else{var f0=texts[0];if(f0&&texts.filter(function(e){return e.form===f0.form}).length===1)uf=f0}
}
var form=((pw||uf)&&(pw||uf).form)||null;
var formAction=null;
if(form){var act=form.getAttribute('action');try{formAction=new URL(act||'',document.baseURI).href}catch(e){formAction='invalid:'}}
var step=pw&&uf?'both':pw?'password':uf?'username':'none';
function dsc(e){return e?e.tagName.toLowerCase()+'[type='+(e.getAttribute('type')||'text')+']'+(e.name?'[name='+e.name+']':e.id?'#'+e.id:''):null}
`;
/** Read-only look at the page: where it is, which login step it shows, where the form posts. No values. */
export const LOGIN_PROBE_JS = LOGIN_FIELDS_JS +
  "var newPw=!!pw&&/new-password/.test(pw.getAttribute('autocomplete')||'');" +
  "window.__smcpPin=window.__smcpPin||Math.random().toString(36).slice(2)+Date.now().toString(36);" +
  "return {href:location.href,pin:window.__smcpPin,frames:document.querySelectorAll('iframe,frame').length,step:step,passwordFields:pws.length,newPassword:newPw,formAction:formAction,userField:dsc(uf),passwordField:dsc(pw)}";
const SUBMIT_JS =
  "var btn=null;" +
  "if(form){btn=[].slice.call(form.querySelectorAll('button,input[type=submit]')).filter(function(b){return H.vis(b)&&!b.disabled&&(b.type||'submit')==='submit'})[0]||null}" +
  "if(!btn){btn=H.all({selector:'button,input[type=submit],[role=button]'}).filter(function(b){return /^(sign in|log in|login|continue|next|submit)/i.test(H.label(b))})[0]||null}" +
  "if(btn){setTimeout(function(){H.tap(btn,{caret:'none'})},150);sub='click'}" +
  "else if(form&&form.requestSubmit){setTimeout(function(){form.requestSubmit()},150);sub='form'}" +
  "else if(last){setTimeout(function(){H.key(last,'Enter')},150);sub='enter'}";
/** Fill: re-finds the fields, checks the page is still the probed one, sets values (native setter + events), optionally submits. Returns which steps were filled; never a value. */
export function loginFillJs({ host, protocol, step, formAction, user, password, submit, pin }) {
  return (pin ? "if(window.__smcpPin!==" + JSON.stringify(pin) + ")throw new Error('this is not the tab (or page) that was checked; nothing was filled');" : "") + LOGIN_FIELDS_JS +
    "var X={host:" + JSON.stringify(host) + ",proto:" + JSON.stringify(protocol) + ",step:" + JSON.stringify(step) + ",action:" + JSON.stringify(formAction) + ",user:" + JSON.stringify(user ?? null) + ",pw:" + (password === null || password === undefined ? "null" : asciiJs(password)) + "};" +
    "if(location.hostname.toLowerCase()!==X.host||location.protocol!==X.proto)throw new Error('the page changed (now '+location.hostname+'); nothing was filled');" +
    "if(String(formAction)!==String(X.action)||step!==X.step)throw new Error('the login form changed; nothing was filled');" +
    "var done=[],last=null,sub=null;" +
    "if(X.user!==null&&uf){H.setValue(uf,X.user);if(uf.value.length!==X.user.length)throw new Error('the page did not keep the username');done.push('username');last=uf}" +
    "if(X.pw!==null&&pw){H.setValue(pw,X.pw);if(pw.value.length!==X.pw.length)throw new Error('the page did not keep the password');done.push('password');last=pw}" +
    "if(!done.length)throw new Error('no field was filled');" +
    (submit ? SUBMIT_JS : "") +
    "X=null;return {filled:done,submitted:sub}";
}

// ---------- fields page script cannot reach: other origins' frames and shadow DOM (read through accessibility, `vscreen ax`) ----------
// A row is {i, role, subrole, label, frames}; frames = [the page's URL, ..., the URL of the document that holds the element].
// Nothing here knows any site: what is expected comes from the call or the saved login.
/** The last of a row's frames when the document that holds the element cannot be established (vscreen ax): never filled. */
export const UNKNOWN_DOCUMENT = "";
/**
 * WebKit leaves the web area of an <iframe role=…> (role=none on account.apple.com) out of the accessibility tree, so the frame's
 * address cannot be read. These take the role off the page's own frames (open shadow roots included) while the tree is read and used,
 * and put it back. A hidden frame further down, inside another origin, stays out of reach: its fields come with UNKNOWN_DOCUMENT.
 */
export const SHOW_FRAMES_JS = "var l=window.__smcpRoles=window.__smcpRoles||[],n=0;(function walk(root){[].forEach.call(root.querySelectorAll('*'),function(e){" +
  "if(e.shadowRoot)walk(e.shadowRoot);if(/^I?FRAME$/.test(e.tagName)&&e.hasAttribute('role')){l.push([e,e.getAttribute('role')]);e.removeAttribute('role');n++}})})(document);return n";
export const HIDE_FRAMES_JS = "(window.__smcpRoles||[]).forEach(function(p){p[0].setAttribute('role',p[1])});delete window.__smcpRoles;return true";
export const sameUrl = (a, b) => { try { return new URL(a).href === new URL(b).href; } catch { return false; } };
/** The rows of the tab whose page is href: anything else in the window's tree is not the tab that was looked at. */
export const rowsOfPage = (rows, href) => rows.filter((e) => sameUrl(e.frames[0], href));
export const inFrame = (e) => e.frames.length > 1;
export const originOf = (url) => { try { const u = new URL(url); return u.origin === "null" ? u.protocol : u.origin; } catch { return "(unreadable)"; } };
/** origin + path of a document: a query can hold tokens. */
export const frameName = (url) => { if (url === UNKNOWN_DOCUMENT) return "(unknown document)"; try { return originOf(url) + new URL(url).pathname; } catch { return "(unreadable)"; } };
export const framesKey = (frames) => frames.join("\n");
const framesSeen = (rows) => {
  const names = [...new Set(rows.filter(inFrame).map((e) => frameName(e.frames.at(-1))))];
  return names.length ? "frames on this page: " + names.slice(0, 5).join(", ") : "no frame content is readable on this page";
};
const wantedHost = (expected, fallback) => (!expected || expected === "any" ? fallback : hostOf(expected));

/**
 * Whether a secret may go into the document that holds an element, and what the owner must be told. Refused: a page or holder that is
 * not https, or an unverifiable one (about:, data:, …). thirdParty: the holder is another site than the page or than expected, so the
 * owner approves that origin first.
 */
export function frameDecision({ frames, expected, allowLocalhost = false }) {
  if (!frames?.length) return { ok: false, reason: "the element's document is unknown" };
  if (frames.at(-1) === UNKNOWN_DOCUMENT) return { ok: false, reason: "the address of the document that holds the field cannot be established (a frame WebKit hides from accessibility): the user has to type it there themselves" };
  const top = pageDestinationDecision({ pageUrl: frames[0], allowLocalhost });
  if (!top.ok) return top;
  const holder = pageDestinationDecision({ pageUrl: frames.at(-1), allowLocalhost });
  if (!holder.ok) return { ok: false, reason: "the frame cannot be verified: " + holder.reason };
  // a wrapper in between may be about:blank (it takes its parent's origin), never plain http
  const wrapper = frames.slice(1, -1).find((u) => !String(u).startsWith("about:") && !pageDestinationDecision({ pageUrl: u, allowLocalhost }).ok);
  if (wrapper) return { ok: false, reason: "a frame around the field is not https: " + originOf(wrapper) };
  const want = wantedHost(expected, top.pageHost);
  if (!want) return { ok: false, reason: "the expected site is not a host or URL" };
  if (frames.length === 1 && siteKey(want) !== siteKey(top.pageHost)) return { ok: false, reason: "site " + want + " is not the page's site " + top.pageHost };
  const thirdParty = siteKey(holder.pageHost) !== siteKey(top.pageHost) || siteKey(holder.pageHost) !== siteKey(want);
  return { ok: true, host: holder.pageHost, pageHost: top.pageHost, origin: originOf(frames.at(-1)), pageOrigin: originOf(frames[0]), frameUrl: frames.at(-1), thirdParty };
}
const isFrameField = (e) => e.role === "AXTextField" || e.role === "AXTextArea" || e.role === "AXComboBox";
export const isSecureRow = (e) => e.subrole === "AXSecureTextField";
const labelHas = (e, text) => e.label.toLowerCase().includes(String(text).toLowerCase());

/** {e, d}: the fields that may take a secret, those of the expected site first choice. why: why others were refused. */
function candidates(rows, { expected, allowLocalhost }, keep) {
  const found = rows.filter((e) => isFrameField(e) && keep(e)).map((e) => ({ e, d: frameDecision({ frames: e.frames, expected, allowLocalhost }) }));
  const ok = found.filter((c) => c.d.ok);
  const of = ok.filter((c) => siteKey(c.d.host) === siteKey(wantedHost(expected, c.d.pageHost)));
  return { list: of.length ? of : ok, expectedSite: of.length > 0, why: found.find((c) => !c.d.ok)?.d.reason };
}
const otherOrigins = (list) => [...new Set(list.map((c) => c.d.origin))];
const AMBIGUOUS = (list) => "several frames of other sites match (" + otherOrigins(list).join(", ") + "); name one as the expected site";

/** The field whose label contains text; secure: only a password field will do. */
export function pickFrameField(rows, { expected, text, nth = 1, secure = false, allowLocalhost = false }) {
  const c = candidates(rows, { expected, allowLocalhost }, (e) => labelHas(e, text) && (!secure || isSecureRow(e)));
  if (!c.expectedSite && otherOrigins(c.list).length > 1) return { ok: false, reason: AMBIGUOUS(c.list) };
  const hit = c.list[nth - 1];
  if (hit) return { ok: true, row: hit.e, ...hit.d };
  const fields = rows.filter(isFrameField);
  return { ok: false, reason: c.why || "no " + (secure ? "password " : "") + "field labelled " + JSON.stringify(text) + "; " +
    (fields.length ? "fields seen: " + fields.map((e) => JSON.stringify(e.label) + (isSecureRow(e) ? " (password)" : "")).slice(0, 8).join(", ") : framesSeen(rows)) };
}

/** Split one-time-code boxes: `boxes` fields in a row of one document, from the one labelled text; without text, a document with exactly that many fields. */
export function pickFrameBoxes(rows, { expected, text, boxes, allowLocalhost = false }) {
  const fields = rows.filter(isFrameField);
  const sameDocument = (row) => fields.filter((e) => framesKey(e.frames) === framesKey(row.frames));
  if (text) {
    const first = pickFrameField(rows, { expected, text, allowLocalhost });
    if (!first.ok) return first;
    const all = sameDocument(first.row), run = all.slice(all.indexOf(first.row), all.indexOf(first.row) + boxes);
    return run.length === boxes ? { ...first, rows: run } : { ok: false, reason: "only " + run.length + " field(s) from the one labelled " + JSON.stringify(text) + ", not " + boxes };
  }
  const c = candidates(rows, { expected, allowLocalhost }, (e) => sameDocument(e).length === boxes);
  const documents = new Set(c.list.map((x) => framesKey(x.e.frames)));
  if (documents.size !== 1) return { ok: false, reason: documents.size ? "several documents have " + boxes + " fields; name the first box with text" : c.why || "no document has exactly " + boxes + " fields; name the first box with text" };
  return { ok: true, row: c.list[0].e, rows: c.list.map((x) => x.e), ...c.list[0].d };
}

const ACCOUNT_LABEL = /user|log.?in|sign.?in|e-?mail|account|phone|mobile|identifier|\bid\b|tài khoản|đăng nhập|điện thoại/i;
/** The sign-in step shown where page script cannot reach: {ok, step: username|password|both, user, password, frames, frameUrl, host, thirdParty}. */
export function frameLoginPlan(rows, { expected, allowLocalhost = false }) {
  const documents = new Map();
  for (const e of rows.filter(isFrameField)) {
    const k = framesKey(e.frames);
    documents.set(k, [...(documents.get(k) || []), e]);
  }
  let plans = [], why = "";
  for (const fields of documents.values()) {
    const d = frameDecision({ frames: fields[0].frames, expected, allowLocalhost });
    const secure = fields.filter(isSecureRow);
    if (secure.length > 1 || secure.some((e) => /\b(new|create|choose|confirm|repeat)\b/i.test(e.label))) { why ||= "a frame shows a sign-up or change-password form, not a sign-in form"; continue; }
    const password = secure[0] || null;
    const texts = fields.filter((e) => e.role === "AXTextField" && !isSecureRow(e) && (!password || e.i < password.i));
    const hinted = texts.filter((e) => ACCOUNT_LABEL.test(e.label));
    const user = password ? (hinted.length ? hinted : texts).at(-1) || null : hinted[0] || (texts.length === 1 ? texts[0] : null);
    if (!user && !password) continue;
    if (!d.ok) { why ||= d.reason; continue; }
    plans.push({ e: fields[0], d, step: user && password ? "both" : password ? "password" : "username", user, password, frames: fields[0].frames });
  }
  // a password field says "sign in" more surely than a lone text box (a search or newsletter field)
  if (plans.some((p) => p.password)) plans = plans.filter((p) => p.password);
  const of = plans.filter((p) => siteKey(p.d.host) === siteKey(wantedHost(expected, p.d.pageHost)));
  if (of.length) plans = of;
  if (!plans.length) return { ok: false, reason: why || "no sign-in field found; " + framesSeen(rows) };
  if (plans.length > 1) return { ok: false, reason: of.length ? "several frames show sign-in fields; refusing to guess" : AMBIGUOUS(plans) };
  const [{ e, d, ...plan }] = plans;
  return { ok: true, ...plan, ...d };
}

const PRESSABLE = new Set(["AXButton", "AXLink", "AXCheckBox", "AXRadioButton", "AXPopUpButton"]);
const SIGN_IN_LABEL = /^(sign in|log in|login|continue|next|submit|verify|đăng nhập|tiếp tục)(?![\p{L}])/iu;
/** The button of one document: by its text, or (no text) its sign-in button. null when none or more than one could be meant. */
export function pickFrameButton(rows, frames, text) {
  const buttons = rows.filter((e) => e.role === "AXButton" && framesKey(e.frames) === framesKey(frames));
  if (text === undefined) { const l = buttons.filter((e) => SIGN_IN_LABEL.test(e.label)); return l.length === 1 ? l[0] : null; }
  const exact = buttons.filter((e) => e.label.toLowerCase() === String(text).toLowerCase());
  const l = exact.length ? exact : buttons.filter((e) => labelHas(e, text));
  return l.length === 1 ? l[0] : null;
}
/** The nth control labelled text in a document of the named site (a click hands nothing over, so any protocol). */
export function pickFrameControl(rows, { expected, text, nth = 1, exact = false }) {
  const want = String(text).toLowerCase(), site = siteKey(hostOf(expected));
  const row = rows.filter((e) => (PRESSABLE.has(e.role) || isFrameField(e)) && site && siteKey(hostOf(e.frames.at(-1))) === site)
    .filter((e) => (exact ? e.label.toLowerCase() === want : labelHas(e, text)))[nth - 1];
  return row ? { ok: true, row } : { ok: false, reason: "no control labelled " + JSON.stringify(text) + " in a document of " + (hostOf(expected) || "(invalid site)") + "; " + framesSeen(rows) };
}
/** Controls for safari_elements, frames first. Field contents are never in the rows. */
export const frameElements = (rows) => rows.filter((e) => e.role !== "AXStaticText" && e.role !== "AXHeading")
  .sort((a, b) => Number(inFrame(b)) - Number(inFrame(a)))
  .map((e) => ({ role: e.role.slice(2), label: e.label, password: isSecureRow(e) || undefined, frame: frameName(e.frames.at(-1)), page: inFrame(e) ? undefined : true }));
/** Visible text of every frame for safari_read. */
export function frameText(rows) {
  const by = new Map();
  for (const e of rows.filter(inFrame)) {
    if (isFrameField(e) || !e.label) continue;
    const k = frameName(e.frames.at(-1));
    by.set(k, [...(by.get(k) || []), e.label]);
  }
  return [...by].map(([frame, lines]) => ({ frame, text: lines.join("\n") }));
}
/** One argument for /bin/sh -c. */
export const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
/**
 * The command the hub shows the owner before it asks: the comment lines are what they approve (origins from the browser, never words
 * from the page), then frame-put.mjs, which only hands the typed value back.
 */
export function approvalCommand({ decision, what, argv }) {
  const lines = [
    what + " the frame from " + decision.origin,
    "on the page " + decision.pageOrigin,
    ...(decision.thirdParty ? ["WARNING: that frame is another site than the one expected"] : []),
  ];
  return [...lines.map((l) => "# " + l.replace(/[^\P{C}]|[\r\n\u2028\u2029]/gu, "")), argv.map(shQuote).join(" ")].join("\n");
}
export const approvedAnswer = (v) => /^\s*(ok|yes|có|đồng ý)\s*$/i.test(String(v ?? ""));

// ---------- focus: nothing may raise Safari or take the keyboard while the user is at the Mac ----------
/** Seconds without keyboard/mouse input before the user counts as away. */
export const USER_AWAY_SECONDS = 300;
/** null when `what` may go ahead; otherwise the refusal. An unknown idle time (not a number) counts as active. */
export function focusRefusal(what, idleSeconds, route) {
  if (idleSeconds >= USER_AWAY_SECONDS) return null;
  const seen = Number.isFinite(idleSeconds) ? `touched the keyboard/mouse ${Math.round(idleSeconds)}s ago` : "may be at the Mac (idle time unreadable)";
  return `Refused: ${what} would take the screen or keyboard, and the user ${seen} (allowed only after ${USER_AWAY_SECONDS}s without input). Do not work around it with osascript activate, open -a or bring_to_front. Background route: ${route}`;
}

/** macOS virtual key codes (ANSI layout) of the letters and digits. */
const CHAR_CODES = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17, o: 31, u: 32,
  i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, 9: 25, 7: 26, 8: 28, 0: 29,
};

/**
 * The presses for a background keystroke ({code, modifiers, char}); null when it cannot be sent that way: punctuation and non-ASCII,
 * and command/control shortcuts (those can go through Safari's menus, which act on whatever window has Safari's focus). char goes
 * with the event so that a letter arrives as itself under any keyboard layout.
 */
export function backgroundPresses(key, modifiers, repeat) {
  if (modifiers.includes("command") || modifiers.includes("control")) return null;
  const mods = [...modifiers];
  const name = String(key).toLowerCase();
  const named = KEY_CODES[name] !== undefined;
  if (!named && !/^[a-z0-9]+$/i.test(key)) return null;
  const one = named ? [{ code: KEY_CODES[name], modifiers: mods }]
    : [...key].map((c) => {
      const m = /[A-Z]/.test(c) && !mods.includes("shift") ? [...mods, "shift"] : mods;
      return { code: CHAR_CODES[c.toLowerCase()], modifiers: m, char: m.includes("shift") ? c.toUpperCase() : c };
    });
  const n = Math.max(1, Math.min(50, repeat | 0));
  return Array.from({ length: n }, () => one).flat();
}

// ---------- the locked screen ----------
/** From `ioreg -n Root -d1`. */
/** lines: what vscreen guard wrote, "front <app>" (Safari had taken the front) or "window <app>" (the window had got over others). */
export function raisedNote(lines) {
  const app = (l) => l.slice(l.indexOf(" ") + 1);
  const taken = lines.find((l) => l.startsWith("front "));
  return "[focus] Safari raised the agent window on its own (a sign-in or passkey offer, \"Save Password?\", or the page asked for focus). " +
    (taken ? "The server put the window back behind and gave " + app(taken) + " the front again." : "The server put the window back behind the others.") +
    " Such a sheet may still be open in the window.";
}
export const screenIsLocked = (ioreg) => /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(String(ioreg));
export const AX_LOCKED = "The Mac's screen is locked: frames and shadow roots are reached through the accessibility tree, which Safari does not give out until it is unlocked. Nothing was typed or clicked. Only the user can unlock it.";
export const DIALOG_LOCKED = "The Mac's screen is locked: Safari's dialogs cannot be seen or pressed until it is unlocked, so one may well be open and blocking. Only the user can unlock it; then call safari_dialog again.";

// ---------- steps only the user can do ----------
/** Page-side: whether the page shows a field for a password, a one-time code or a username. */
export const USER_STEP_JS =
  "return [].some.call(document.querySelectorAll('input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=username]')," +
  "function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0&&!e.disabled&&getComputedStyle(e).visibility!=='hidden'})";
/** What an agent is told when the user may have to act in the page. */
export const USER_STEP_NOTE =
  "If only the user can do this step (sign-in, password, 2FA, captcha): call safari_window action=show, then TELL them to do it in the Safari window " +
  "with that title (clicking Safari in the Dock brings it up), and call safari_window action=done once they say it is done.";
