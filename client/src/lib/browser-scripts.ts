/*
 * In-page scripts the renderer executes against the preview `<webview>`
 * (issue #170).
 *
 * The agent-controlled preview is a guest page in an Electron `<webview>`, so
 * "find an element" means running JS inside that page. The scripts here are
 * the payloads `executeJavaScript` ships across the IPC boundary — they must
 * be self-contained, serializable strings, and they must not depend on any
 * framework on the page. They speak only DOM APIs.
 *
 * Three responsibilities:
 *
 * 1. `buildClickScript` / `buildTypeScript` — resolve a selector (using
 *    locator-style engines: `text=`, `role=`, `label=`, `placeholder=`,
 *    `ref=`, or plain CSS) and perform the action in a single round-trip.
 *    Resolving and acting in the same script keeps the action in sync with
 *    the page state — a separate `lookup` script could match an element that
 *    disappears before the click fires.
 *
 * 2. `buildSnapshotScript` — emit the page as either the existing visible-text
 *    plus interactive-elements listing (default) or a structured accessibility
 *    tree (`--a11y`) where every interesting node carries a stable ref.
 *
 * 3. `parseSelector` — exposed so callers (CLI help text, tests) can recognize
 *    a selector prefix without re-implementing the dispatch table.
 *
 * The accessibility tree is the same source of truth for the refs: each
 * element picked for inclusion gets a sequential ref id (`e1`, `e2`, ...) and
 * a CSS selector the renderer can re-`querySelector` later. The default
 * snapshot mode also emits refs for the elements it lists, so the agent never
 * needs to ask for both.
 */

/** Bound values the action scripts need to do their work. */
export interface ScriptBindings {
  selector: string;
  refs: Record<string, string>;
  /** `type` only. */
  text?: string;
  /** `type` only. */
  submit?: boolean;
}

/**
 * Bound values for `buildSetFilesScript` (issue #356).
 *
 * `files` carries the path→name→bytes triples pre-loaded by the Electron
 * main process. Bytes are base64-encoded so they survive a single
 * `executeJavaScript` round-trip without needing a streaming channel.
 * `maxSize` is the page-observed `maxFileSize` if the input advertised
 * one — `null`/`undefined` means the page did not opt in. The script
 * uses it to short-circuit `too-large` decisions without waiting for
 * the page's own validation event.
 *
 * Each file carries a per-call `index` (its position in the input
 * list) so the renderer can correlate the per-file outcome back to
 * the original CLI argument even when two paths share a basename
 * (issue #356 review, P2).
 */
export interface SetFilesBindings {
  selector: string;
  refs: Record<string, string>;
  files: Array<{
    index: number;
    name: string;
    type: string;
    contentBase64: string;
  }>;
  /** Best-effort `maxFileSize` from the input element (in bytes). */
  maxSize?: number | null;
}

/** Per-file outcome returned by the set-files script. */
export interface SetFilesResultEntry {
  /** Echoed back from the input binding so the renderer can map by position. */
  index: number;
  name: string;
  accepted: boolean;
  reason?: string;
}

/** Result shape returned by the action scripts. */
export interface ActionResult {
  ok: boolean;
  engine?: string;
  error?: string;
  /** `setFiles` only: per-file outcome, in input order, keyed by index. */
  files?: SetFilesResultEntry[];
}

/** Shared JS body for resolving a selector to an element. */
const RESOLVE_BODY = `
    function cssEscape(value){
      if (window.CSS && CSS.escape) return CSS.escape(value);
      return String(value).replace(/(["\\\\\\[\\]\\:\\.\\#\\>\\+\\~\\*\\=\\^\\$\\|\\?\\(\\)])/g, '\\\\$1');
    }
    function visible(el){
      if (!el) return false;
      if (el.nodeType !== 1) return false;
      if (el.disabled) return false;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      return true;
    }
    function actionable(el, checkObstruction){
      if (!el.isConnected && el.isConnected !== undefined) return 'detached';
      var style = window.getComputedStyle(el);
      var rect = el.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) return 'hidden';
      if (el.disabled || el.closest && el.closest('[disabled], [aria-disabled="true"], [inert]')) return 'disabled';
      if (checkObstruction && document.elementFromPoint) {
        var x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        var hit = document.elementFromPoint(x, y);
        // Keep valid host/container hits: mouse events from shadow descendants
        // propagate through their hosts, but Element.contains cannot cross roots.
        var reachesTarget = false;
        while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
          if (hit === el || el.contains(hit)) reachesTarget = true;
          var innerHit = hit.shadowRoot.elementFromPoint(x, y);
          if (!innerHit || innerHit === hit) break;
          hit = innerHit;
        }
        if (!hit) return 'obscured';
        if (!reachesTarget && hit !== el && !el.contains(hit)) return 'obscured';
      }
      return null;
    }
    function flatten(root){
      var out = [];
      function visit(node){
        if (node.nodeType === 1) {
          out.push(node);
          if (node.shadowRoot) visit(node.shadowRoot);
        }
        var children = node.children || [];
        for (var i = 0; i < children.length; i++) visit(children[i]);
      }
      visit(root);
      return out;
    }
    function deepQuery(selector){
      var parts = selector.split(/\\s*>>>\\s*/);
      var scope = document;
      for (var i = 0; i < parts.length; i++) {
        if (!parts[i]) return null;
        var match = scope.querySelector(parts[i]);
        if (!match && i === 0) {
          var nodes = flatten(document.body);
          for (var j = 0; j < nodes.length && !match; j++) {
            if (nodes[j].shadowRoot) match = nodes[j].shadowRoot.querySelector(parts[i]);
          }
        }
        if (!match) return null;
        if (i === parts.length - 1) return match;
        scope = match.shadowRoot;
        if (!scope) return null;
      }
      return null;
    }
    function isEditingHost(el){
      return el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
    }
    function implicitRole(el){
      switch (el.tagName) {
        case 'A': return el.hasAttribute('href') ? 'link' : null;
        case 'BUTTON': return 'button';
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
        case 'IMG': return el.hasAttribute('alt') ? 'img' : null;
        case 'INPUT': {
          var t = (el.getAttribute('type') || 'text').toLowerCase();
          if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
          if (t === 'checkbox') return 'checkbox';
          if (t === 'radio') return 'radio';
          if (t === 'range') return 'slider';
          if (el.hasAttribute('list') && /^(text|search|tel|url|email)$/.test(t)) return 'combobox';
          if (t === 'search') return 'searchbox';
          if (t === 'number') return 'spinbutton';
          if (t === 'text' || t === 'email' || t === 'tel' || t === 'url') return 'textbox';
          return null;
        }
        case 'NAV': return 'navigation';
        case 'SELECT': return 'combobox';
        case 'TEXTAREA': return 'textbox';
        default: return isEditingHost(el) ? 'textbox' : null;
      }
    }
    function byText(query, includeHidden){
      var needle = String(query).trim().toLowerCase();
      if (!needle) return null;
      var exact = null, partial = null;
      var nodes = flatten(document.body);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!includeHidden && !visible(el)) continue;
        var t = (el.innerText || el.textContent || '').trim();
        if (!t) continue;
        // Skip if this node has a more specific descendant with overlapping
        // text (we want the most specific match).
        var hasDescendant = false;
        for (var j = 0; j < nodes.length; j++) {
          if (nodes[j] === el) continue;
          if (el.contains(nodes[j]) && (includeHidden || visible(nodes[j]))) {
            var dt = (nodes[j].innerText || nodes[j].textContent || '').trim();
            if (dt && dt.length < t.length && t.toLowerCase().indexOf(dt.toLowerCase()) >= 0) {
              hasDescendant = true; break;
            }
          }
        }
        if (hasDescendant) continue;
        var tl = t.toLowerCase();
        if (tl === needle) { exact = el; break; }
        if (tl.indexOf(needle) >= 0 && !partial) partial = el;
      }
      return exact || partial;
    }
    function byRole(role, name, includeHidden){
      var r = String(role || '').toLowerCase();
      if (!r) return null;
      var matchName = name ? String(name).toLowerCase() : null;
      var nodes = flatten(document.body);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!includeHidden && !visible(el)) continue;
        var explicit = el.getAttribute('role');
        var implicit = implicitRole(el);
        var actual = (explicit || implicit || '').toLowerCase();
        if (actual !== r) continue;
        if (matchName != null) {
          var n = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').trim().toLowerCase();
          if (n !== matchName) continue;
        }
        return el;
      }
      return null;
    }
    function byLabel(query, includeHidden){
      var needle = String(query).trim().toLowerCase();
      if (!needle) return null;
      var nodes = flatten(document.body);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!includeHidden && !visible(el)) continue;
        var aria = (el.getAttribute('aria-label') || '').toLowerCase();
        if (aria === needle) return el;
        if (el.id) {
          var lab = document.querySelector('label[for="' + cssEscape(el.id) + '"]');
          if (lab && (lab.textContent || '').trim().toLowerCase() === needle) return el;
        }
        if (el.tagName === 'LABEL' && (el.textContent || '').trim().toLowerCase() === needle) {
          var control = el.htmlFor ? document.getElementById(el.htmlFor) : el.querySelector('input,textarea,select,[contenteditable]');
          if (control && (includeHidden || visible(control))) return control;
        }
      }
      return null;
    }
    function byPlaceholder(query, includeHidden){
      var needle = String(query).trim().toLowerCase();
      if (!needle) return null;
      var nodes = flatten(document.body);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!includeHidden && !visible(el)) continue;
        var p = (el.getAttribute('placeholder') || '').toLowerCase();
        if (p === needle) return el;
      }
      return null;
    }
    function resolve(selector, refs, includeHidden){
      if (selector == null || selector === '') return { ok: false, error: 'empty selector' };
      var raw = String(selector);
      var lower = raw.toLowerCase();
      if (lower.indexOf('text=') === 0) {
        var el = byText(raw.slice(5), includeHidden);
        return el ? { ok: true, engine: 'text', element: el } : { ok: false, engine: 'text', error: 'no element matches' };
      }
      if (lower.indexOf('role=') === 0) {
        var rest = raw.slice(5);
        var m = /^(.+?)\\[name=(["'])(.*?)\\2\\]\\s*$/.exec(rest);
        var role, name;
        if (m) { role = m[1]; name = m[3]; } else { role = rest; }
        var rel = byRole(role, name, includeHidden);
        return rel ? { ok: true, engine: 'role', element: rel } : { ok: false, engine: 'role', error: 'no element matches' };
      }
      if (lower.indexOf('label=') === 0) {
        var ll = byLabel(raw.slice(6), includeHidden);
        return ll ? { ok: true, engine: 'label', element: ll } : { ok: false, engine: 'label', error: 'no element matches' };
      }
      if (lower.indexOf('placeholder=') === 0) {
        var pp = byPlaceholder(raw.slice(12), includeHidden);
        return pp ? { ok: true, engine: 'placeholder', element: pp } : { ok: false, engine: 'placeholder', error: 'no element matches' };
      }
      if (lower.indexOf('ref=') === 0) {
        var id = raw.slice(4);
        var sel = refs && refs[id];
        if (!sel) return { ok: false, engine: 'ref', error: 'unknown ref' };
        var re = deepQuery(sel);
        return re ? { ok: true, engine: 'ref', element: re } : { ok: false, engine: 'ref', error: 'stale ref' };
      }
      var ce = deepQuery(raw);
      return ce ? { ok: true, engine: 'css', element: ce } : { ok: false, engine: 'css', error: 'no element matches' };
    }
`;

/**
 * Resolve an actionable target and return its guest viewport coordinates.
 * Electron sends the actual mouse gesture so popup handlers receive trusted input.
 */
export function buildClickScript(b: ScriptBindings, receipt?: string): string {
  return `(function(selector, refs){
    ${RESOLVE_BODY}
    var r = resolve(selector, refs, true);
    if (!r.ok) return { ok: false, engine: r.engine, error: r.error };
    if (r.element.isConnected === false) return { ok: false, engine: r.engine, error: 'detached' };
    r.element.scrollIntoView({ block: 'center', inline: 'center' });
    var reason = actionable(r.element, true);
    if (reason) return { ok: false, engine: r.engine, error: reason };
    var rect = r.element.getBoundingClientRect();
    ${receipt ? buildInputReceiptScript(receipt, "click", "r.element") : ""}
    return { ok: true, engine: r.engine,
      x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })(${JSON.stringify(b.selector)}, ${JSON.stringify(b.refs)})`;
}

/* Capture before application handlers can remove the target or navigate. The
 * console bridge survives navigation, unlike a later executeJavaScript read.
 * The receipt proves trusted event delivery, not application completion. */
export function buildInputReceiptScript(token: string, event: "click" | "keydown", target = "null", key = ""): string {
  return `
    (function(target) {
      var timer;
      var report = console.debug.bind(console);
      function cleanup() {
        window.removeEventListener(${JSON.stringify(event)}, receive, true);
        clearTimeout(timer);
      }
      function receive(event) {
        if (!event.isTrusted) return;
        ${event === "keydown" ? `if (event.key !== ${JSON.stringify(key)}) return;` : ""}
        var delivered = !target || event.composedPath().indexOf(target) !== -1;
        cleanup();
        report(${JSON.stringify(token)} + (delivered ? ':delivered' : ':wrong-target'));
      }
      window.addEventListener(${JSON.stringify(event)}, receive, true);
      timer = setTimeout(cleanup, 2000);
    })(${target});
  `;
}

/**
 * Build a script that resolves `selector` to an `<input type="file">` (or
 * dropzone container) and attaches the supplied files (issue #356).
 *
 * The script handles the three target shapes a real page uses:
 *
 * - `<input type="file">` — assigns `input.files` from a `DataTransfer`
 *   and dispatches `change`/`input` so the page's listeners fire.
 * - `<input type="file" multiple>` — same, but accepts every file in
 *   the input list. Per-file validation (`accept`/`maxFileSize`) is
 *   surfaced as a structured reason so the agent can retry.
 * - Dropzone container — synthesizes a `drop` event carrying a
 *   `DataTransfer` with `File` objects. This is the fallback for
 *   pages that wire `dragenter`/`dragover`/`drop` instead of a
 *   visible input; the page's existing listener observes the same
 *   shape it would from a real OS drop.
 *
 * Bytes arrive base64-encoded (from the Electron main process); the
 * script decodes to `Uint8Array` before constructing each `File`. The
 * page's own validation (size/type) runs first in this script so the
 * agent gets a clean "rejected: too-large" error instead of guessing
 * why `change` never fired.
 *
 * Returns `{ ok, files? }` so the agent can see exactly which files
 * landed. `ok=true` with `files=[…accepted=false…]` is a valid outcome
 * (partial success on a multi-file input).
 */
export function buildSetFilesScript(b: SetFilesBindings): string {
  return `(function(selector, refs, files, maxSize){
    ${RESOLVE_BODY}
    ${SET_FILES_BODY}
    return runSetFiles(selector, refs, files, maxSize);
  })(${JSON.stringify(b.selector)}, ${JSON.stringify(b.refs)}, ${JSON.stringify(b.files)}, ${JSON.stringify(b.maxSize ?? null)})`;
}

/**
 * JS body for `buildSetFilesScript`. Exposed so tests can assert the
 * per-file acceptance contract against a mocked DOM (mirrors how
 * `SNAPSHOT_BODY` is reused by `browser-scripts.test.ts`).
 */
export const SET_FILES_BODY = `
    function b64ToBytes(b64){
      // atob is available in every browser/Electron we ship; the inverse
      // (btoa -> Uint8Array) is what we use to ship bytes back from main.
      var bin = atob(b64);
      var len = bin.length;
      var out = new Uint8Array(len);
      for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function matchesAccept(file, accept){
      if (!accept || accept.trim() === '') return true;
      var parts = accept.split(',').map(function(p){ return p.trim(); }).filter(Boolean);
      var name = (file.name || '').toLowerCase();
      var type = (file.type || '').toLowerCase();
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (part.charAt(0) === '.') {
          if (name.endsWith(part.toLowerCase())) return true;
        } else if (part.endsWith('/*')) {
          var prefix = part.slice(0, -1).toLowerCase();
          if (type.indexOf(prefix) === 0) return true;
        } else {
          if (type === part.toLowerCase()) return true;
        }
      }
      return false;
    }
    function buildFile(entry){
      var bytes = b64ToBytes(entry.contentBase64);
      // Wrap in an ArrayBuffer; the File constructor expects an ArrayBuffer
      // or a string of bytes, but Uint8Array's underlying buffer is
      // accepted directly in Chromium.
      try {
        return new File([bytes], entry.name, { type: entry.type || 'application/octet-stream' });
      } catch (e) {
        // Older runtimes (and some test shims) only accept BlobPart arrays.
        return new File([new Blob([bytes])], entry.name, { type: entry.type || 'application/octet-stream' });
      }
    }
    function fire(target, type, dt){
      var evt;
      try {
        evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      } catch (e) {
        // jsdom-style environments may not implement DragEvent with
        // DataTransfer; fall back to a plain Event and assign the
        // dataTransfer manually so the listener can read it.
        evt = new Event(type, { bubbles: true, cancelable: true });
      }
      try { Object.defineProperty(evt, 'dataTransfer', { value: dt }); } catch (e) {}
      target.dispatchEvent(evt);
    }
    function runSetFiles(selector, refs, files, maxSize){
      var r = resolve(selector, refs);
      if (!r.ok) return { ok: false, engine: r.engine, error: r.error };
      var target = r.element;
      var isFileInput = target && target.tagName === 'INPUT'
        && (target.type || '').toLowerCase() === 'file';
      if (!isFileInput && files.length > 0) {
        // Walk up to the nearest input[type=file] for the validation path
        // — dropzone wrappers themselves never carry the accept/maxSize
        // attributes the page uses for filtering. We still synthesize a
        // drop event on the requested element so the page's drop handler
        // fires on the right node.
        var walker = target;
        while (walker && walker !== document.body) {
          if (walker.tagName === 'INPUT' && (walker.type || '').toLowerCase() === 'file') {
            target = walker; isFileInput = true; break;
          }
          walker = walker.parentElement;
        }
      }
      var accept = isFileInput ? target.getAttribute('accept') : null;
      var pageMaxSize = isFileInput && target.hasAttribute('max-file-size')
        ? Number(target.getAttribute('max-file-size'))
        : null;
      var effectiveMaxSize = (typeof pageMaxSize === 'number' && isFinite(pageMaxSize)) ? pageMaxSize : maxSize;
      var results = [];
      var acceptedFiles = [];
      for (var i = 0; i < files.length; i++) {
        var entry = files[i];
        var file = buildFile(entry);
        var entryIndex = (typeof entry.index === 'number') ? entry.index : i;
        if (!matchesAccept(file, accept)) {
          results.push({ index: entryIndex, name: entry.name, accepted: false, reason: 'type-mismatch' });
          continue;
        }
        if (typeof effectiveMaxSize === 'number' && isFinite(effectiveMaxSize) && file.size > effectiveMaxSize) {
          results.push({ index: entryIndex, name: entry.name, accepted: false, reason: 'too-large' });
          continue;
        }
        acceptedFiles.push(file);
        results.push({ index: entryIndex, name: entry.name, accepted: true });
      }
      if (isFileInput) {
        if (!acceptedFiles.length) {
          // Nothing to attach. Emit the per-file outcome so the agent
          // knows every file was rejected; we do not dispatch a change
          // event because the page would observe an empty file list
          // and the listener might log it as success.
          return { ok: true, files: results, engine: r.engine };
        }
        var dt = new DataTransfer();
        for (var j = 0; j < acceptedFiles.length; j++) dt.items.add(acceptedFiles[j]);
        // Multi-file inputs accept the whole list in one assignment;
        // single-file inputs overwrite the prior selection with the
        // first file only (matching the OS picker behavior). If the
        // agent sent more than one file to a single-file input we
        // surface that as an explicit rejection on the extras so the
        // agent doesn't believe they all landed.
        var isMultiple = target.hasAttribute('multiple');
        if (!isMultiple) {
          if (acceptedFiles.length > 1) {
            // Keep only the first; mark the rest as rejected for
            // mismatch-with-input-shape so the agent can split the
            // call. The per-file outcomes are correlated by index
            // (issue #356 review, P2), so a basename collision can't
            // collapse the result back to the first match.
            for (var k = 1; k < results.length; k++) {
              if (results[k].accepted) {
                results[k] = { index: results[k].index, name: results[k].name, accepted: false, reason: 'single-file-input' };
              }
            }
            dt = new DataTransfer();
            dt.items.add(acceptedFiles[0]);
          }
        }
        try {
          // Direct assignment is the standard setter; some browsers
          // require the getOwnPropertyDescriptor trick from the type
          // script above. Try the simple path first.
          target.files = dt.files;
        } catch (e) {
          var proto = HTMLInputElement.prototype;
          var desc = Object.getOwnPropertyDescriptor(proto, 'files');
          if (desc && desc.set) desc.set.call(target, dt.files);
          else throw e;
        }
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, files: results, engine: r.engine };
      }
      // Dropzone path: synthesize a drop event with the same
      // DataTransfer. Pages that listen for the drop on a wrapper
      // (and never expose an <input>) get exactly the data shape
      // they'd see from a real OS drop, including preventDefault
      // cancellation tokens.
      if (!acceptedFiles.length) {
        return { ok: true, files: results, engine: r.engine };
      }
      var ddt = new DataTransfer();
      for (var m = 0; m < acceptedFiles.length; m++) ddt.items.add(acceptedFiles[m]);
      var dropTarget = target;
      fire(dropTarget, 'dragenter', ddt);
      fire(dropTarget, 'dragover', ddt);
      fire(dropTarget, 'drop', ddt);
      return { ok: true, files: results, engine: r.engine };
    }
`;

/** Build a script that resolves `selector`, focuses it, types `text`, and
 *  optionally submits its form. */
export function buildTypeScript(b: ScriptBindings): string {
  const text = b.text ?? "";
  const submit = Boolean(b.submit);
  return `(function(selector, refs, value, submit){
    ${RESOLVE_BODY}
    var r = resolve(selector, refs, true);
    if (!r.ok) return { ok: false, engine: r.engine, error: r.error };
    var el = r.element;
    if (el.isConnected === false) return { ok: false, engine: r.engine, error: 'detached' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    if (/^role=textbox\\s*$/i.test(selector)) {
      var textboxes = flatten(document.body).filter(function(node){
        return visible(node) && (node.getAttribute('role') || implicitRole(node)) === 'textbox';
      });
      if (textboxes.length > 1) return { ok: false, engine: r.engine, error: 'ambiguous textbox; use a name or ref' };
    }
    function editable(node){
      if (!node) return false;
      if (node.tagName === 'TEXTAREA') return true;
      if (node.tagName === 'INPUT') {
        return /^(text|search|url|tel|email|password|number|date|time|month|week|datetime-local)$/i.test(node.getAttribute('type') || 'text');
      }
      return isEditingHost(node);
    }
    if (!editable(el)) {
      var candidates = flatten(el).filter(function(node){ return node !== el && editable(node); });
      if (candidates.length !== 1) return { ok: false, engine: r.engine, error: 'target is not a unique editable field' };
      el = candidates[0];
    }
    var reason = actionable(el, true);
    if (reason) return { ok: false, engine: r.engine, error: reason };
    if (el.readOnly) return { ok: false, engine: r.engine, error: 'read-only' };
    el.focus();
    if (isEditingHost(el)) {
      // Chromium's editing command follows the same input pipeline as a
      // keyboard edit, which Polymer/Lit editors listen to. Replace the
      // entire field, matching the input/textarea behavior below.
      var selection = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      if (!document.execCommand || !document.execCommand('insertText', false, value)) {
        el.textContent = value;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value); else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (submit && el.form) {
      if (el.form.requestSubmit) el.form.requestSubmit(); else el.form.submit();
    }
    return { ok: true, engine: r.engine };
  })(${JSON.stringify(b.selector)}, ${JSON.stringify(b.refs)}, ${JSON.stringify(text)}, ${JSON.stringify(submit)})`;
}

/** Inspect a page condition once; the renderer owns the bounded polling loop. */
export function buildWaitCheckScript(condition: "visible" | "text" | "url", value: string, refs: Record<string, string>): string {
  return `(function(condition, value, refs){
    ${RESOLVE_BODY}
    if (condition === 'url') return { matched: location.href.includes(value), observed: location.href };
    if (condition === 'text') {
      var bodyText = document.body ? (document.body.innerText || document.body.textContent || '') : '';
      return { matched: bodyText.includes(value), observed: bodyText.slice(0, 160) };
    }
    var r = resolve(value, refs, true);
    if (!r.ok) return { matched: false, observed: r.error };
    var el = r.element, style = window.getComputedStyle(el), rect = el.getBoundingClientRect();
    var shown = el.isConnected !== false && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    return { matched: shown, observed: shown ? 'visible' : (el.isConnected === false ? 'detached' : 'hidden') };
  })(${JSON.stringify(condition)}, ${JSON.stringify(value)}, ${JSON.stringify(refs)})`;
}

/**
 * Build the snapshot script. `mode` selects between the text-plus-interactive
 * default and the structured accessibility tree. Both modes return refs.
 */
export function buildSnapshotScript(
  selector: string | undefined,
  mode: "default" | "a11y"
): string {
  return `(function(sel, mode){
    ${SNAPSHOT_BODY}
  })(${JSON.stringify(selector ?? null)}, ${JSON.stringify(mode)})`;
}

/**
 * JS body shared by the snapshot script. Exposed for tests so they can assert
 * the contract without parsing the whole serialised function.
 */
export const SNAPSHOT_BODY = `
    function cssEscape(value){
      if (window.CSS && CSS.escape) return CSS.escape(value);
      return String(value).replace(/(["\\\\\\[\\]\\:\\.\\#\\>\\+\\~\\*\\=\\^\\$\\|\\?\\(\\)])/g, '\\\\$1');
    }
    function cheapSelector(el){
      // Fast, attribute-only heuristic. Used as the first try; the caller
      // verifies the result actually matches the source element before
      // accepting it.
      var tab = el.getAttribute && el.getAttribute('data-testid');
      if (tab) return '[data-testid="' + tab + '"]';
      var name = el.getAttribute && el.getAttribute('name');
      if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]';
      var role = el.getAttribute && el.getAttribute('role');
      if (role) return '[role="' + role + '"]';
      return el.tagName.toLowerCase();
    }
    function nthOfType(el){
      // :nth-of-type(n) where n is the element's position among same-tag
      // siblings. Always unique within its parent, so chained up the tree
      // it identifies exactly one node.
      var parent = el.parentElement;
      if (!parent) return el.tagName.toLowerCase();
      var nth = 0;
      for (var i = 0; i < parent.children.length; i++) {
        if (parent.children[i].tagName === el.tagName) {
          nth += 1;
          if (parent.children[i] === el) {
            return el.tagName.toLowerCase() + ':nth-of-type(' + nth + ')';
          }
        }
      }
      return el.tagName.toLowerCase();
    }
    function uniqueSelector(el){
      var owner = el.getRootNode ? el.getRootNode() : document;
      var scope = owner && owner.querySelector ? owner : document;
      var prefix = owner && owner.host ? uniqueSelector(owner.host) + ' >>> ' : '';
      // An id is unique by definition. Short-circuit so refs are stable as
      // long as the page keeps the id, even if the DOM around it changes.
      if (el.id) return prefix + '#' + cssEscape(el.id);
      // Try the cheap heuristic first. Accept it only when it actually
      // resolves to this element — querySelectorAll(base).length === 1 is
      // not enough, because the lone match could be a sibling with the
      // same attributes.
      var base = cheapSelector(el);
      var cheapMatch = scope.querySelector(base);
      if (cheapMatch === el) return prefix + base;
      // Build a positional path up the tree. Anchor on the nearest id'd
      // ancestor when we hit one — that keeps the selector short and
      // stable against DOM changes outside the id'd subtree. If the
      // resulting selector does not uniquely resolve to the source
      // element, fall back to a full nth-of-type chain to the root.
      var path = [];
      var cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur !== el && cur.id) {
          path.unshift('#' + cssEscape(cur.id));
          break;
        }
        path.unshift(nthOfType(cur));
        cur = cur.parentElement;
      }
      var sel = path.join(' > ');
      if (scope.querySelector(sel) === el) return prefix + sel;
      // Last-resort chain from the source element to the document root.
      // We stop when c has no parentElement — that is the documentElement,
      // which we still want to include in the chain (it carries the
      // document's tag, e.g. "html"). Walking past it would error.
      var fullPath = [];
      var c = el;
      while (c && c.nodeType === 1) {
        fullPath.unshift(nthOfType(c));
        if (!c.parentElement) break;
        c = c.parentElement;
      }
      return prefix + fullPath.join(' > ');
    }
    function isEditingHost(el){
      return el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable);
    }
    function implicitRole(el){
      switch (el.tagName) {
        case 'A': return el.hasAttribute('href') ? 'link' : null;
        case 'BUTTON': return 'button';
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
        case 'IMG': return el.hasAttribute('alt') ? 'img' : null;
        case 'INPUT': {
          var t = (el.getAttribute('type') || 'text').toLowerCase();
          if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
          if (t === 'checkbox') return 'checkbox';
          if (t === 'radio') return 'radio';
          if (t === 'range') return 'slider';
          if (el.hasAttribute('list') && /^(text|search|tel|url|email)$/.test(t)) return 'combobox';
          if (t === 'search') return 'searchbox';
          if (t === 'number') return 'spinbutton';
          if (t === 'text' || t === 'email' || t === 'tel' || t === 'url') return 'textbox';
          return null;
        }
        case 'NAV': return 'navigation';
        case 'SELECT': return 'combobox';
        case 'TEXTAREA': return 'textbox';
        default: return isEditingHost(el) ? 'textbox' : null;
      }
    }
    function accessibleName(el){
      var aria = el.getAttribute('aria-label');
      if (aria && aria.trim()) return aria.trim();
      if (el.tagName === 'IMG') {
        var alt = el.getAttribute('alt');
        if (alt && alt.trim()) return alt.trim();
      }
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        var placeholder = el.getAttribute('placeholder');
        if (placeholder && placeholder.trim()) return placeholder.trim();
        var v = el.value;
        if (v && el.getAttribute('type') === 'submit') return v;
      }
      var text = (el.innerText || el.textContent || '').trim();
      return text.length > 80 ? text.slice(0, 80).trim() + '…' : text;
    }
    function hiddenSubtree(el){
      if (!el || el.nodeType !== 1) return true;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
      return window.getComputedStyle(el).display === 'none';
    }
    function visible(el){
      if (!el || el.nodeType !== 1) return false;
      if (hiddenSubtree(el)) return false;
      var style = window.getComputedStyle(el);
      if (style.visibility === 'hidden') return false;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      return true;
    }
    function composedChildren(el){
      var children = [];
      if (el.shadowRoot) children = children.concat(Array.from(el.shadowRoot.children));
      return children.concat(Array.from(el.children || []));
    }
    function allElements(root){
      var out = [];
      function visit(el){
        if (hiddenSubtree(el)) return;
        if (visible(el)) out.push(el);
        composedChildren(el).forEach(visit);
      }
      visit(root);
      return out;
    }
    function collectInteractive(root){
      return allElements(root).filter(function(el){
        var tag = el.tagName;
        var role = el.getAttribute('role');
        return tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
          || isEditingHost(el)
          || role === 'button' || role === 'textbox' || role === 'dialog' || role === 'menu'
          || role === 'menuitem' || role === 'option' || role === 'combobox';
      });
    }
    function deepQuery(selector){
      var parts = selector.split(/\\s*>>>\\s*/);
      var scope = document;
      for (var i = 0; i < parts.length; i++) {
        var match = scope.querySelector(parts[i]);
        if (!match && i === 0) {
          var nodes = allElements(document.body);
          for (var j = 0; j < nodes.length && !match; j++) {
            if (nodes[j].shadowRoot) match = nodes[j].shadowRoot.querySelector(parts[i]);
          }
        }
        if (!match) return null;
        if (i === parts.length - 1) return match;
        scope = match.shadowRoot;
        if (!scope) return null;
      }
      return null;
    }
    var root = sel ? deepQuery(sel) : document.body;
    if (!root) return { found: false };
    var refs = Object.create(null);
    var counter = 0;
    function refId(){ counter += 1; return 'e' + counter; }
    function record(el){
      var id = refId();
      var sel = uniqueSelector(el);
      refs[id] = sel;
      return id;
    }
    if (mode === 'a11y') {
      function walk(el, depth, lines){
        if (!el || el.nodeType !== 1) return;
        // Skip pure-presentation subtrees.
        if (hiddenSubtree(el)) return;
        // Skip hidden controls entirely. ref= resolves the stored
        // selector later and clicks it programmatically; clicks on
        // display:none / visibility:hidden elements still dispatch,
        // so a hidden dialog in the snapshot would let an agent
        // trigger a control the user cannot see. Issue #170 review.
        var children = composedChildren(el);
        if (!visible(el)) {
          children.forEach(function(c){ walk(c, depth, lines); });
          return;
        }
        var interactive = collectInteractive(el).length > 0;
        var hasText = (el.textContent || '').trim().length > 0;
        if (!interactive && !hasText) {
          children.forEach(function(c){ walk(c, depth, lines); });
          return;
        }
        var role = (el.getAttribute('role') || implicitRole(el) || el.tagName.toLowerCase());
        var name = accessibleName(el);
        var id = record(el);
        var indent = '  '.repeat(depth);
        var label = name ? ' "' + name.replace(/"/g, "'") + '"' : '';
        lines.push(indent + '- ' + role + label + ' [ref=' + id + ']');
        children.forEach(function(c){ walk(c, depth + 1, lines); });
      }
      var lines = [];
      walk(root, 0, lines);
      return { found: true, url: location.href, title: document.title, text: lines.join('\\n'), refs: refs, refCount: counter };
    }
    // Default: visible text + a flat list of interactive elements (with refs).
    // Collect overlay text separately so it can lead the snapshot without
    // appearing again in the page-wide text pass.
    var overlays = allElements(root).filter(function(el){
      var role = el.getAttribute('role');
      return role === 'dialog' || role === 'alertdialog' || role === 'menu'
        || (el.tagName === 'DIALOG' && el.open)
        || (el.hasAttribute('popover') && el.matches && el.matches(':popover-open'));
    });
    var overlaySet = new Set(overlays);
    var textParts = [];
    function gatherText(el, includedOverlay){
      if (hiddenSubtree(el) || (overlaySet.has(el) && el !== includedOverlay)) return;
      if (visible(el)) {
        if (el.childNodes) {
          Array.from(el.childNodes).forEach(function(node){
            if (node.nodeType === 3 && node.textContent.trim()) textParts.push(node.textContent.trim());
          });
        } else if (!composedChildren(el).length && (el.innerText || el.textContent || '').trim()) {
          textParts.push((el.innerText || el.textContent).trim());
        }
      }
      composedChildren(el).forEach(function(child){ gatherText(child, includedOverlay); });
    }
    gatherText(root, null);
    // Upload forms often append their active modal at the end of a large
    // page. Give its text and controls priority over the page-wide caps.
    var overlayText = [];
    overlays.forEach(function(overlay){
      var before = textParts;
      textParts = [];
      gatherText(overlay, overlay);
      overlayText.push(textParts.join('\\n'));
      textParts = before;
    });
    var text = (overlayText.join('\\n') + '\\n' + textParts.join('\\n'))
      .replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 8000);
    var seen = new Set();
    var nodes = [];
    overlays.forEach(function(overlay){
      collectInteractive(overlay).forEach(function(el){ if (!seen.has(el)) { seen.add(el); nodes.push(el); } });
    });
    collectInteractive(root).forEach(function(el){ if (!seen.has(el)) { seen.add(el); nodes.push(el); } });
    nodes = nodes.slice(0, 80);
    var interactiveLines = [];
    nodes.forEach(function(el){
      if (!visible(el)) return;
      var s = uniqueSelector(el);
      if (!s) return;
      var id = record(el);
      var label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').trim().slice(0, 60);
      interactiveLines.push('- ' + el.tagName.toLowerCase() + ' ' + s + (label ? ' — ' + label : '') + ' [ref=' + id + ']');
    });
    var full = text + (interactiveLines.length ? '\\n\\nInteractive elements:\\n' + interactiveLines.join('\\n') : '');
    return { found: true, url: location.href, title: document.title, text: full, refs: refs, refCount: counter };
  `;

export { parseSelector } from "./selectors.ts";
