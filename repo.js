// ════ repo viewer — universal live repo loader ════
// One `await import(...)` turns any JS console (CodeHS sandbox, an online
// HTML viewer, or any page) into a viewer for ANY GitHub repo. The viewer
// contains no app code: at launch it fetches the repo's real files and
// assembles the site at runtime, so what you launch is always the current
// upstream version.
//
// Usage (console of any page, or via index.html):
//   await import('https://cdn.jsdelivr.net/gh/USER/LOADER-REPO@main/repo.js')
//   await import('...repo.js').then(m => m.view('owner/repo'))
//
// Three kinds of repos are supported:
//   web repo    — has an index.html the browser can run (SPA, classic
//                 scripts, multi-page, Unity/emscripten builds, wasm).
//                 The HTML's references are rewritten to absolute mirror
//                 URLs; the browser fetches everything lazily from the CDN.
//   distro repo — a source repo whose README links to a runnable distro
//                 repo (0k → b0k) is auto-forwarded to it.
//   source repo — no runnable HTML (TS/Svelte/React sources, WEB_ASSET()
//                 placeholders…). Falls back to a file browser + rendered
//                 README with build hints and a repo link.
//
// Mount architecture (Chromium-verified):
//   The app opens in an about:blank popup (inherits the host origin, so
//   history.pushState works for pathname SPAs). The entry HTML is rewritten
//   to mirror URLs, a runtime shim is injected FIRST, and the location is
//   replaced with /__rv__/<entry> — a virtual same-origin base. All
//   same-origin requests (fetch/XHR/element src/Worker) are mapped to the
//   mirror by the shim, with per-request fallback across mirrors:
//   jsDelivr (correct MIME, 20 MB file cap) → raw.githubusercontent
//   (no size cap, octet-stream/plain MIME → re-served with corrected MIME).
//   Service-worker-based apps get an explanatory overlay with fallbacks
//   (a viewer window cannot register a cross-origin service worker).

// ── configuration ──────────────────────────────────────────────────────────
const RV_DEFAULT_REPO = 'mightyhammerheadtree/read'; // overridden by build (RV_REPO) or ?repo=
const RV_FONT_URL = 'https://cdn.jsdelivr.net/gh/mightyhammerheadtree/read@main/assets/fonts/nunito-sans-latin.woff2';

// dirs that commonly hold the entry HTML of a build repo (relative to root)
const RV_ENTRY_DIRS = ['', 'dist/', 'docs/', 'site/', 'web/', 'public/', 'build/', 'app/', 'esm.sh/', 'jsdelivr/', 'statically/'];

// mirror ladder (first that serves the entry wins for the whole launch).
// pathPrefix = the mirror URL's pathname — used as the virtual mount path so
// pathname-SPA base derivation (from import.meta.url OR location) agrees.
function rvMirrors(owner, repo) {
  return [
    { base: `https://cdn.jsdelivr.net/gh/${owner}/${repo}@main`, pathPrefix: `/gh/${owner}/${repo}@main`, kind: 'jsd' },
    { base: `https://raw.githubusercontent.com/${owner}/${repo}/HEAD`, pathPrefix: `/${owner}/${repo}/HEAD`, kind: 'raw' },
  ];
}

// ── tiny helpers ───────────────────────────────────────────────────────────
function rvLog(...args) { console.info('[repo-viewer]', ...args); }
function rvErr(...args) { console.error('[repo-viewer]', ...args); }

function rvParseRepo(input) {
  let s = String(input || '').trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const gh = s.match(/github\.com\/([^\/\s#?]+)\/([^\/\s#?]+)/i);
  if (gh) return { owner: gh[1], repo: gh[2].replace(/\.git$/, '') };
  const m = s.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (m) return { owner: m[1], repo: m[2] };
  return null;
}

function rvTypeOf(path) {
  const p = String(path).toLowerCase().split('?')[0];
  if (p.endsWith('.wasm')) return 'application/wasm';
  if (p.endsWith('.woff2')) return 'font/woff2';
  if (p.endsWith('.woff')) return 'font/woff';
  if (p.endsWith('.ttf')) return 'font/ttf';
  if (p.endsWith('.otf')) return 'font/otf';
  if (p.endsWith('.css')) return 'text/css';
  if (p.endsWith('.html') || p.endsWith('.htm')) return 'text/html';
  if (p.endsWith('.json') || p.endsWith('.map')) return 'application/json';
  if (p.endsWith('.svg')) return 'image/svg+xml';
  if (p.endsWith('.mjs') || p.endsWith('.js')) return 'text/javascript';
  if (p.endsWith('.unityweb')) return 'application/octet-stream';
  return 'application/octet-stream';
}

function rvFetchText(url) {
  return fetch(url, { cache: 'no-store' }).then(r => {
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return r.text();
  });
}

// resolve 'x/y.js' relative to the file 'a/b/entry.html' → 'a/b/x/y.js'
function rvJoin(fromFile, rel) {
  const stack = fromFile.split('/');
  stack.pop();
  for (const part of String(rel).split('/')) {
    if (part === '.' || part === '') continue;
    else if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

// ── repo file tree discovery ───────────────────────────────────────────────
// Tiers: GitHub trees API (freshest, often rate-limited) → data.jsdelivr
// flat tree (no auth; refuses packages >50 MB) → null (probe fallback).
async function rvTree(owner, repo, log) {
  try {
    const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`,
      { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
    const data = await r.json();
    if (Array.isArray(data.tree)) {
      const files = data.tree.filter(t => t.type === 'blob').map(t => ({ path: t.path, size: t.size || 0 }));
      if (files.length) { log('tree from GitHub API: ' + files.length + ' files'); return files; }
    }
    throw new Error(data.message || 'empty tree');
  } catch (e) { log('GitHub tree API unavailable (' + String(e.message || e).slice(0, 60) + ')'); }

  try {
    const r = await fetch(`https://data.jsdelivr.com/v1/packages/gh/${owner}/${repo}@main?structure=flat`, { cache: 'no-store' });
    const data = await r.json();
    const files = (data.files || []).map(f => ({ path: f.name.replace(/^\//, ''), size: f.size || 0 }));
    if (files.length) { log('tree from data.jsdelivr: ' + files.length + ' files'); return files; }
    throw new Error(data.message || 'empty tree');
  } catch (e) { log('data.jsdelivr tree unavailable (' + String(e.message || e).slice(0, 60) + ')'); }

  return null;
}

// ── entry detection ────────────────────────────────────────────────────────
function rvDetectEntry(files) {
  const paths = new Set((files || []).map(f => f.path));
  for (const dir of RV_ENTRY_DIRS) {
    if (paths.has(dir + 'index.html')) return { entry: dir + 'index.html' };
  }
  const rootHtml = (files || []).find(f => /\.html?$/i.test(f.path) && !f.path.includes('/'));
  if (rootHtml) return { entry: rootHtml.path };
  const deep = (files || []).find(f => {
    const parts = f.path.split('/');
    return /\.html?$/i.test(f.path) && parts.length === 2 && RV_ENTRY_DIRS.includes(parts[0] + '/');
  });
  if (deep) return { entry: deep.path };
  return { entry: null };
}

// A root index.html that is a build template (src/*.ts module, WEB_ASSET())
// cannot run in a browser → source mode.
async function rvEntryIsRunnable(mirrorBase, entry, log) {
  try {
    const html = await rvFetchText(mirrorBase + '/' + entry);
    if (/WEB_ASSET\s*\(/.test(html)) { log(entry + ': WEB_ASSET() placeholders'); return { runnable: false, html }; }
    const modSrc = html.match(/<script[^>]*type=["']module["'][^>]*\ssrc=["']([^"']+)["']/i);
    if (modSrc && /\.(ts|tsx|jsx|svelte|vue)(\?|$)/i.test(modSrc[1])) {
      log(entry + ': module entry is ' + modSrc[1] + ' — not browser-runnable'); return { runnable: false, html }; }
    return { runnable: true, html };
  } catch (e) {
    log('entry fetch failed (' + String(e.message || e).slice(0, 60) + ')');
    return { runnable: false, html: null };
  }
}

// ── mirror selection ───────────────────────────────────────────────────────
async function rvPickMirror(owner, repo, entry, log) {
  const probe = entry || 'index.html';
  for (const m of rvMirrors(owner, repo)) {
    try {
      await rvFetchText(m.base + '/' + probe);
      log('mirror OK: ' + m.base + ' (' + m.kind + ')');
      return m;
    } catch (e) {
      log('mirror failed: ' + m.base + ' (' + String(e.message || e).slice(0, 60) + ')');
    }
  }
  return null;
}

// ── HTML / CSS rewriter ────────────────────────────────────────────────────
// Relative refs → absolute PRIMARY-mirror URLs (lazy: the browser fetches
// only what it renders). Absolute http(s)/data/blob/frag refs pass through.
function rvRewriteAttrs(html, map) {
  const attrRe = /(\s(?:src|href|poster|data|background)\s*=\s*)(["'])([^"']*)\2/gi;
  html = html.replace(attrRe, (m, pre, q, u) => {
    if (!u || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(u)) return m;
    const abs = map(u);
    return abs ? pre + q + abs + q : m;
  });
  const bareRe = /(\s(?:src|href|poster|data|background)\s*=\s*)([^\s"'>]+)/gi;
  html = html.replace(bareRe, (m, pre, u) => {
    if (!u || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(u)) return m;
    const abs = map(u);
    return abs ? pre + abs : m;
  });
  const srcsetRe = /(\ssrcset\s*=\s*)(["'])([^"']*)\2/gi;
  html = html.replace(srcsetRe, (m, pre, q, v) => {
    const out = v.split(',').map(part => {
      const t = part.trim(); if (!t) return '';
      const sp = t.split(/\s+/); const abs = map(sp[0]);
      return abs ? abs + (sp[1] ? ' ' + sp[1] : '') : t;
    }).filter(Boolean).join(', ');
    return pre + q + out + q;
  });
  return html;
}

function rvRewriteCssText(css, map) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => {
    const t = u.trim();
    if (!t || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(t)) return m;
    const abs = map(t);
    return abs ? 'url(' + (q || '"') + abs + (q || '"') + ')' : m;
  });
}

// map(ref) resolves ref (relative to entryPath's dir, or /repo-root for
// leading-slash refs) to an absolute mirror URL.
function rvMakeMap(entryPath, mirror) {
  return ref => {
    if (ref.startsWith('/')) return mirror.base + '/' + ref.replace(/^\/+/, '');
    return mirror.base + '/' + rvJoin(entryPath, ref);
  };
}

function rvRewriteHtml(html, entryPath, mirror) {
  const map = rvMakeMap(entryPath, mirror);
  let out = rvRewriteAttrs(html, map);
  out = out.replace(/<style([^>]*)>([\s\S]*?)<\/style>/gi, (m, a, css) => '<style' + a + '>' + rvRewriteCssText(css, map) + '</style>');
  out = out.replace(/<base\b[^>]*\/?>/gi, ''); // would hijack relative resolution
  return out;
}

// ── runtime shim (injected into the app window BEFORE the app) ────────────
// Maps same-origin virtual-mount paths (the primary mirror's pathname) and
// app-relative requests to the mirror, with per-request fallback
// jsDelivr → raw (per-file: jsDelivr 403s files over 20 MB, e.g.
// sittsm-web's 55 MB wasm — those go straight to raw). raw's text/plain JS
// is re-served as text/javascript so <script> tags and module imports keep
// working.
const RV_SHIM_SRC = (mirrors, entryDir, vbase) => `
(() => {
  const MIRRORS = ${JSON.stringify(mirrors)};   // [{base, kind}]
  const ENTRY_DIR = ${JSON.stringify(entryDir)};
  const VBASE = ${JSON.stringify(vbase)};   // primary mirror's pathname prefix
  const log = (...a) => console.info('[rv-shim]', ...a);

  function vPath() {
    try { return decodeURIComponent(location.pathname); } catch { return location.pathname; }
  }
  function isVirt(u) {
    try { const x = new URL(u, location.href); return x.origin === location.origin && x.pathname.startsWith(VBASE); }
    catch { return false; }
  }
  // app-relative or virtual path -> repo-relative path.
  // Only virtual-mount paths (VBASE = primary mirror's pathname) and
  // root-absolute app refs are mapped; any other same-origin path belongs
  // to the viewer host. Mirror pathPrefixes are excluded so mirrorFetch's
  // own absolute-URL fetches are never re-dispatched (recursion guard).
  const PREFIXES = MIRRORS.map(m => new URL(m.base, location.href).pathname);
  function repoPathOf(u) {
    try {
      const x = new URL(u, location.href);
      if (x.origin !== location.origin) return null;
      let p = decodeURIComponent(x.pathname);
      if (p.startsWith(VBASE)) {
        // strip the virtual mount AND the leading slash it leaves behind
        const rest = p.slice(VBASE.length).replace(/^\\/+/, '');
        return rest + (x.search || '');
      }
      if (p.startsWith('/') && !PREFIXES.some(px => p.startsWith(px))) {
        const rp = p.replace(/^\\/+/, '') + (x.search || '');
        // a same-origin path that is NOT under the virtual mount and NOT a
        // mirror path is an app route (SPA pushState) or host path — only
        // treat it as a repo file when the app was mounted at the origin
        // root (ENTRY_DIR === '' or entry at root); deep-mounted apps'
        // absolute refs resolve against their own deploy root, which equals
        // the virtual mount, so this branch only fires for root mounts.
        return VBASE === '/' ? rp : null;
      }
      return null;
    } catch { return null; }
  }
  function relToRepoPath(rel) {
    if (typeof rel !== 'string' || !rel) return null;
    if (/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|data:|blob:)/i.test(rel)) return null;
    if (rel.startsWith(VBASE)) return rel.slice(VBASE.length).replace(/^\\/+/, '');
    const stack = ENTRY_DIR ? ENTRY_DIR.split('/') : [];
    for (const part of rel.split('/')) {
      if (part === '.' || part === '') continue;
      else if (part === '..') stack.pop();
      else stack.push(part);
    }
    return stack.join('/');
  }

  // URL of a repo-relative path on a given mirror
  const on = (m, rp) => m.base + '/' + rp;

  // fetch a repo-relative path across the mirror ladder (with MIME fix on raw).
  // Uses rawFetch (the pre-patch fetch) directly.
  const fixCache = new Map();
  async function mirrorFetch(rp, init) {
    let lastErr = null;
    for (const m of MIRRORS) {
      try {
        const r = await rawFetch(on(m, rp), init);
        if (!r.ok) { lastErr = new Error('HTTP ' + r.status + ' on ' + m.kind); if (r.status === 404 || r.status === 403) continue; throw lastErr; }
        if (m.kind !== 'raw') return r;
        // raw: fix mislabeled MIME for the types apps load as scripts/links
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        const want = { 'js': 'text/javascript', 'mjs': 'text/javascript', 'css': 'text/css', 'wasm': 'application/wasm' }[(rp.split('?')[0].match(/\\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase()];
        if (!want || ct === want || (!ct.includes('text/plain') && ct !== 'application/octet-stream')) return r;
        const key = m.base + '/' + rp;
        if (fixCache.has(key)) return fixCache.get(key).clone();
        const buf = await r.arrayBuffer();
        const fixed = new Response(buf, { status: 200, headers: { 'content-type': want } });
        fixCache.set(key, fixed);
        return fixed.clone();
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('all mirrors failed for ' + rp);
  }

  // rewrite target: same-origin virtual/app-relative string or URL
  function targetOf(u) {
    const rp = repoPathOf(u) || (typeof u === 'string' ? relToRepoPath(u) : null);
    return rp || null;
  }

  // ── fetch shim ──
  const rawFetch = window.fetch;
  window.fetch = function (input, init) {
    let rp = null;
    if (typeof input === 'string') rp = targetOf(input);
    else if (input instanceof URL) rp = targetOf(input.href);
    else if (input && input.url) rp = targetOf(new URL(input.url, location.href).href);
    if (rp) {
      log('fetch', rp);
      return mirrorFetch(rp, init);
    }
    return rawFetch(input, init);
  };

  // ── XHR shim (Unity/emscripten loaders) — bridged to mirrorFetch with
  //    fallback + progress events. Implements the subset apps rely on:
  //    open/send/addEventListener('progress'|'load'|'error'|'loadend')/
  //    onreadystatechange, responseType, responseText, status, headers. ──
  const XO = window.XMLHttpRequest;
  class XMLHttpRequest {
    constructor() { this.__x = new XO(); this.__rp = null; this.__state = {}; }
    open(method, url, ...rest) {
      const rp = (typeof url === 'string' || url instanceof URL) ? (targetOf(String(url)) ?? relToRepoPath(String(url))) : null;
      this.__rp = rp;
      if (!rp) return this.__x.open(method, url, ...rest);
      this.__state.method = method; this.__state.url = url;
      this.__readyState = 1;
    }
    get readyState() { return this.__rp === null ? this.__x.readyState : (this.__readyState ?? 0); }
    get status() { return this.__rp === null ? this.__x.status : (this.__status ?? 0); }
    get statusText() { return this.__rp === null ? this.__x.statusText : (this.__statusText ?? ''); }
    get responseURL() { return this.__rp === null ? this.__x.responseURL : (this.__state.url ?? ''); }
    get responseText() {
      if (this.__rp === null) return this.__x.responseText;
      if (this.__text === undefined) this.__text = new TextDecoder().decode(this.__buf || new Uint8Array());
      return this.__text;
    }
    get response() {
      if (this.__rp === null) return this.__x.response;
      if (this.__rt === 'arraybuffer') return this.__buf?.buffer?.slice(0) ?? null;
      if (this.__rt === 'json') { try { return JSON.parse(this.responseText); } catch { return null; } }
      if (this.__rt === 'blob') return this.__buf ? new Blob([this.__buf]) : null;
      return this.responseText;
    }
    set responseType(v) {
      if (this.__rp === null) this.__x.responseType = v; else this.__rt = v;
    }
    get responseType() { return this.__rp === null ? this.__x.responseType : (this.__rt || ''); }
    set onreadystatechange(fn) { if (this.__rp === null) this.__x.onreadystatechange = fn; else this.__orsc = fn; }
    get onreadystatechange() { return this.__rp === null ? this.__x.onreadystatechange : this.__orsc; }
    set onprogress(fn) { if (this.__rp === null) this.__x.onprogress = fn; else this.__op = fn; }
    get onprogress() { return this.__rp === null ? this.__x.onprogress : this.__op; }
    set onload(fn) { if (this.__rp === null) this.__x.onload = fn; else this.__ol = fn; }
    get onload() { return this.__rp === null ? this.__x.onload : this.__ol; }
    set onerror(fn) { if (this.__rp === null) this.__x.onerror = fn; else this.__oe = fn; }
    get onerror() { return this.__rp === null ? this.__x.onerror : this.__oe; }
    set onloadend(fn) { if (this.__rp === null) this.__x.onloadend = fn; else this.__ole = fn; }
    get onloadend() { return this.__rp === null ? this.__x.onloadend : this.__ole; }
    set timeout(v) { if (this.__rp === null) this.__x.timeout = v; }
    get timeout() { return this.__rp === null ? this.__x.timeout : 0; }
    set withCredentials(v) { if (this.__rp === null) this.__x.withCredentials = v; }
    get withCredentials() { return this.__rp === null ? this.__x.withCredentials : false; }
    setRequestHeader(k, v) { if (this.__rp === null) this.__x.setRequestHeader(k, v); }
    getResponseHeader(k) {
      if (this.__rp === null) return this.__x.getResponseHeader(k);
      if (k.toLowerCase() === 'content-type') return this.__ct || null;
      if (k.toLowerCase() === 'content-length' && this.__buf) return String(this.__buf.length);
      return null;
    }
    getAllResponseHeaders() {
      if (this.__rp === null) return this.__x.getAllResponseHeaders();
      let h = '';
      if (this.__ct) h += 'content-type: ' + this.__ct + '\\r\\n';
      if (this.__buf) h += 'content-length: ' + this.__buf.length + '\\r\\n';
      return h;
    }
    abort() { if (this.__rp === null) this.__x.abort(); }
    addEventListener(ev, fn, ...rest) {
      if (this.__rp === null) return this.__x.addEventListener(ev, fn, ...rest);
      if (ev === 'progress') this.__op = fn;
      else if (ev === 'load') this.__ol = fn;
      else if (ev === 'error') this.__oe = fn;
      else if (ev === 'loadend') this.__ole = fn;
      else if (ev === 'readystatechange') this.__orsc = fn;
    }
    removeEventListener() {}
    overrideMimeType() {}
    send(body) {
      if (this.__rp === null) return this.__x.send(body);
      const ev = (name, extra) => {
        // ProgressEvent carries loaded/total/lengthComputable natively;
        // never assign Event.target (read-only — assignment throws)
        const e = new ProgressEvent(name, {
          lengthComputable: true,
          loaded: extra?.loaded ?? 0,
          total: extra?.total ?? 0,
        });
        const fn = { progress: this.__op, load: this.__ol, error: this.__oe, loadend: this.__ole }[name];
        if (typeof fn === 'function') { try { fn.call(this, e); } catch (err) { console.error(err); } }
        if (name === 'load' && typeof this.onload === 'function') { try { this.onload(e); } catch (err) { console.error(err); } }
      };
      mirrorFetch(this.__rp, this.__state.method === 'HEAD' ? { method: 'HEAD' } : undefined)
        .then(async r => {
          this.__status = r.status; this.__statusText = r.statusText || '';
          this.__ct = r.headers.get('content-type') || '';
          const total = +(r.headers.get('content-length') || 0);
          if (this.__rt === 'arraybuffer' || this.__rt === 'blob' || !this.__rt) {
            const reader = r.body?.getReader();
            if (reader) {
              const chunks = []; let got = 0;
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                chunks.push(value); got += value.length;
                if (this.__op) ev('progress', { loaded: got, total });
              }
              let buf = new Uint8Array(got); let off = 0;
              for (const c of chunks) { buf.set(c, off); off += c.length; }
              this.__buf = buf;
            } else {
              this.__buf = new Uint8Array(await r.arrayBuffer());
            }
          } else {
            this.__text = await r.text();
          }
          this.__readyState = 4;
          if (this.__orsc) { try { this.__orsc(); } catch (err) { console.error(err); } }
          ev('load', { loaded: this.__buf?.length || 0, total });
          ev('loadend');
        })
        .catch(e => {
          this.__status = 0; this.__readyState = 4;
          if (this.__orsc) { try { this.__orsc(); } catch (err) {} }
          ev('error'); ev('loadend');
          console.error('[rv-shim] xhr failed', this.__rp, e);
        });
    }
  }
  window.XMLHttpRequest = XMLHttpRequest;

  // ── element src/href setter patch (runtime-created nodes) ──
  // For script/link elements the target must have a correct MIME (Chromium
  // refuses text/plain JS). When the first mirror is 'raw'-like this pro-
  // actively fetches the file via mirrorFetch (MIME-corrected) and serves the
  // element a blob URL; other mirrors use direct absolute URLs.
  const redo = async v => {
    if (typeof v !== 'string' || !v) return v;
    const rp = targetOf(v) ?? relToRepoPath(v);
    if (!rp) return v;
    const ext = (rp.split('?')[0].match(/\\.(js|mjs|css)(?:$)/i) || [])[1]?.toLowerCase();
    if (ext && MIRRORS[0].kind === 'raw') {
      try {
        const r = await mirrorFetch(rp);
        const blob = await r.blob();
        return URL.createObjectURL(new Blob([blob], { type: { js: 'text/javascript', mjs: 'text/javascript', css: 'text/css' }[ext] }));
      } catch { return on(MIRRORS[0], rp); }
    }
    return on(MIRRORS[0], rp);
  };
  const patchProp = (proto, prop) => {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (desc && desc.set) {
      Object.defineProperty(proto, prop, {
        set(v) {
          if (typeof v === 'string' && (targetOf(v) ?? relToRepoPath(v))) {
            Promise.resolve(redo(v)).then(u => desc.set.call(this, u));
            return;
          }
          return desc.set.call(this, v);
        },
        get: desc.get, configurable: true,
      });
    }
  };
  for (const tag of ['script', 'img', 'link', 'audio', 'video', 'source', 'iframe', 'track']) {
    try { patchProp(document.createElement(tag).constructor.prototype, 'src'); } catch {}
  }
  try { patchProp(HTMLLinkElement.prototype, 'href'); } catch {}

  // ── Worker shim (emscripten/Unity workers from same-origin URLs) ──
  const RawWorker = window.Worker;
  class Worker extends RawWorker {
    constructor(url, opts) {
      const href = typeof url === 'string' ? url : (url && url.href);
      const rp = href ? (targetOf(href) ?? relToRepoPath(href)) : null;
      if (rp) {
        log('worker', rp);
        const wrap = "importScripts(" + JSON.stringify(on(MIRRORS[0], rp)) + ");";
        super(URL.createObjectURL(new Blob([wrap], { type: 'text/javascript' })), opts);
      } else super(url, opts);
    }
  }
  window.Worker = Worker;

  // ── service worker registration: explain + fallback ──
  // A viewer window cannot register the repo's service worker (cross-origin
  // script / scope). Intercept registration and show a notice instead of
  // letting the app die on the rejected promise.
  if (navigator.serviceWorker) {
    const fail = (scope) => {
      console.warn('[rv-shim] serviceWorker.register blocked by the viewer (cross-origin scope ' + scope + ')');
      const d = document.createElement('div');
      d.setAttribute('style', 'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:2147483647;max-width:90%;background:#1c1c1c;color:#eee;border:1px solid #ff69b4;border-radius:10px;padding:.6rem 1rem;font:13px/1.5 system-ui,sans-serif');
      d.innerHTML = 'service workers can\\'t be registered inside the repo viewer — some features may be unavailable. <a href="' + location.href + '" style="color:#ff69b4">reload</a>';
      document.addEventListener('DOMContentLoaded', () => document.body && document.body.appendChild(d));
      setTimeout(() => document.body && document.body.appendChild(d), 1500);
      return Promise.reject(new Error('service worker registration is not available inside the repo viewer'));
    };
    navigator.serviceWorker.register = fail;
  }

  // current virtual path for the app's own router (e.g. watch's __BANIME_BASE__)
  try { window.__RV_VIRTUAL_PATH__ = vPath(); } catch {}
  log('shim active — mirrors: ' + MIRRORS.map(m => m.kind).join(' → '));
})();
`;

// ── multipage capture ──────────────────────────────────────────────────────
// Link clicks to other repo HTML pages: fetch target HTML, rewrite, write
// into the same window. pushState SPAs are not intercepted (own router).
async function rvInstallMultipage(W, mirror, entryPath, log) {
  const D = W.document;
  // Bubble phase + .html-only: pathname SPA routers (which use extensionless
  // pushState routes and preventDefault themselves) are never intercepted;
  // true multi-page sites (.html links) get rewritten navigation.
  D.addEventListener('click', async (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target?.closest?.('a[href]');
    if (!a || (a.target && a.target !== '_self')) return;
    if (a.hasAttribute('download') || a.dataset.rvExternal !== undefined) return;
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return;
    if (!/\.html?(?:$|[#?])/i.test(href)) return; // SPAs use extensionless routes
    ev.preventDefault();
    const targetPath = href.startsWith('/') ? href.replace(/^\/+/, '') : rvJoin(entryPath, href);
    try {
      const html = await rvFetchText(mirror.base + '/' + targetPath);
      try { W.history.pushState(null, '', mirror.pathPrefix + '/' + targetPath); } catch {}
      await rvMountHtml(W, html, targetPath, mirror, log);
      log('multipage → ' + targetPath);
    } catch (e) {
      log('multipage nav failed: ' + String(e.message || e));
    }
  }, false);
}

// write rewritten HTML + shim into W (used by web mount and multipage)
async function rvMountHtml(W, html, entryPath, mirror, log) {
  const entryDir = entryPath.includes('/') ? entryPath.split('/').slice(0, -1).join('/') : '';
  const rewritten = rvRewriteHtml(html, entryPath, mirror);
  const D = W.document;
  D.open();
  D.write('<!doctype html><script>' + RV_SHIM_SRC(rvMirrors(mirror.owner, mirror.repo), entryDir, mirror.pathPrefix) + '</' + 'script>' + rewritten);
  D.close();
  rvInstallMultipage(W, mirror, entryPath, log);
}

// ── web-repo mount ─────────────────────────────────────────────────────────
async function rvMountWeb(appWindow, mirror, entry, log) {
  const entryDir = entry.includes('/') ? entry.split('/').slice(0, -1).join('/') : '';
  const html = await rvFetchText(mirror.base + '/' + entry);
  const D = appWindow.document;
  D.open();
  D.write('<!doctype html><script>' + RV_SHIM_SRC(rvMirrors(mirror.owner, mirror.repo), entryDir, mirror.pathPrefix) + '</' + 'script>' + rvRewriteHtml(html, entry, mirror));
  D.close();
  // virtual location = the mirror's own pathname + entry, so apps that
  // derive their base from import.meta.url (mirror URLs) or from
  // location.pathname both see the same consistent base
  try { appWindow.history.replaceState(null, '', mirror.pathPrefix + '/' + entry); } catch {}
  rvInstallMultipage(appWindow, mirror, entry, log);
  log('web repo mounted: ' + entry + ' (virtual path ' + mirror.pathPrefix + '/' + entry + ')');
}

// ── source-repo file browser ───────────────────────────────────────────────
async function rvMountSourceBrowser(appWindow, owner, repo, files, log) {
  const D = appWindow.document;
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  const fmt = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
  const list = files.filter(f => !f.path.startsWith('.github/')).map(f =>
    `<tr><td><a href="https://github.com/${owner}/${repo}/blob/main/${f.path}" target="_blank" rel="noopener">${f.path}</a></td>` +
    `<td class="sz">${fmt(f.size || 0)}</td></tr>`).join('');
  const ghUrl = `https://github.com/${owner}/${repo}`;

  let readmeHtml = '';
  const readmePath = files.find(f => /^readme\.md$/i.test(f.path))?.path;
  if (readmePath) {
    try {
      const md = await rvFetchText(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@main/${readmePath}`);
      const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const inline = s => esc(s)
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<em>[$1]</em>')
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      let out = '', inCode = false, inList = false;
      for (const line of md.split(/\r?\n/)) {
        if (/^```/.test(line)) { out += inCode ? '</pre>' : '<pre>'; inCode = !inCode; continue; }
        if (inCode) { out += esc(line) + '\n'; continue; }
        const h = line.match(/^(#{1,4})\s+(.*)/);
        if (h) { if (inList) { out += '</ul>'; inList = false; } out += `<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`; continue; }
        const li = line.match(/^\s*[-*]\s+(.*)/);
        if (li) { if (!inList) { out += '<ul>'; inList = true; } out += `<li>${inline(li[1])}</li>`; continue; }
        if (inList) { out += '</ul>'; inList = false; }
        if (line.trim()) out += `<p>${inline(line)}</p>`;
      }
      if (inList) out += '</ul>';
      if (inCode) out += '</pre>';
      readmeHtml = `<section class="card"><h2>readme</h2>${out}</section>`;
    } catch (e) { log('readme fetch failed: ' + e.message); }
  }

  D.open();
  D.write(`<!doctype html><title>${owner}/${repo}</title><style>
    *{box-sizing:border-box}
    body{margin:0;background:#000;color:#eee;font:15px/1.6 'Nunito Sans',system-ui,sans-serif;padding:2rem;max-width:56rem;margin-inline:auto}
    a{color:#ff69b4;text-decoration:none}a:hover{text-decoration:underline}
    h1{font-size:1.6rem;margin:.2rem 0 .4rem}h2{color:#ff69b4;font-size:1rem;letter-spacing:.04em;text-transform:lowercase}
    .sub{color:#999;font-size:.9rem;margin-bottom:2rem}
    .card{border:1px solid #333;border-radius:12px;padding:1rem 1.4rem;margin-bottom:1.4rem;background:#0a0a0a}
    pre{background:#111;border:1px solid #222;border-radius:8px;padding:.8rem;overflow:auto}
    code{background:#111;padding:.1rem .3rem;border-radius:4px;font-size:.9em}
    table{width:100%;border-collapse:collapse}
    td{padding:.3rem .5rem;border-bottom:1px solid #1c1c1c;vertical-align:top;word-break:break-all}
    .sz{color:#888;text-align:right;white-space:nowrap;font-size:.85rem}
    li{margin:.2rem 0}p{margin:.5rem 0}
  </style>
  <h1>${owner}/${repo}</h1>
  <div class="sub">source repo — not directly runnable in a browser · ${files.length} files · ${fmt(total)}</div>
  <section class="card"><h2>build &amp; run</h2>
    <p>this repo is application source — it needs a build step before it can run. to run it locally:</p>
    <pre>git clone ${ghUrl}.git
cd ${repo}
npm install &amp;&amp; npm run dev</pre>
    <p>or <a href="${ghUrl}" target="_blank" rel="noopener">open it on github</a></p>
  </section>
  ${readmeHtml}
  <section class="card"><h2>files</h2><table>${list}</table></section>`);
  D.close();
  log('source browser mounted');
}

// ── distro repo resolution ─────────────────────────────────────────────────
// Source repo whose README links to a runnable distro repo (0k → b0k):
// probe candidate repos for an entry HTML and forward to them.
async function rvFindDistro(owner, repo, files, log) {
  const readmePath = files.find(f => /^readme\.md$/i.test(f.path))?.path;
  const candidates = [];
  if (readmePath) {
    try {
      const md = await rvFetchText(`https://cdn.jsdelivr.net/gh/${owner}/${repo}@main/${readmePath}`);
      for (const m of md.matchAll(/(?:github\.com|cdn\.jsdelivr\.net\/gh|raw\.githubusercontent\.com)\/([\w.-]+)\/([\w.-]+)/gi)) {
        if (m[1] === owner && m[2] === repo) continue;
        const c = m[1] + '/' + m[2];
        if (!candidates.includes(c)) candidates.push(c);
      }
    } catch {}
  }
  // well-known distro repo names (0k → b0k)
  for (const name of [repo.replace(/0$/, 'k'), repo + '-dist', repo + '-web']) {
    if (name !== repo) candidates.push(owner + '/' + name);
  }
  for (const cand of candidates.slice(0, 6)) {
    for (const dir of RV_ENTRY_DIRS) {
      try {
        const html = await rvFetchText(`https://cdn.jsdelivr.net/gh/${cand}@main/${dir}index.html`);
        if (!/WEB_ASSET\s*\(/.test(html)) {
          log('distro found: ' + cand + (dir ? ' (/' + dir.replace(/\/$/, '') + ')' : ''));
          return { owner: cand.split('/')[0], repo: cand.split('/')[1] };
        }
      } catch {}
    }
  }
  return null;
}

// ── launcher UI ────────────────────────────────────────────────────────────
// The circular "open" button is the only thing on the page — black,
// flamingo-pink border/text, lowercase Nunito Sans. With no repo configured
// the circle becomes a minimal input for owner/repo.
const RV_LAUNCHER_CSS = `
.rv-launch, .rv-launch * { all: unset !important; box-sizing: border-box !important; }
.rv-launch { position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  display: grid !important; place-items: center !important; background: #000 !important; }
.rv-launch button, .rv-launch input { display: grid !important; place-items: center !important;
  width: min(38vmin, 22rem) !important; height: min(38vmin, 22rem) !important; min-width: 9rem !important; min-height: 9rem !important;
  margin: 0 !important; padding: 0 1.2rem !important;
  border: min(.8vmin, 4px) solid #ff69b4 !important; border-radius: 50% !important;
  background: #000 !important; color: #ff69b4 !important;
  font: 700 min(5.4vmin, 1.9rem)/1 'Nunito Sans', 'Nunito Sans Variable', system-ui, sans-serif !important;
  letter-spacing: .04em !important; text-transform: lowercase !important; cursor: pointer !important;
  transition: transform .15s ease !important; text-align: center !important; }
.rv-launch button:hover:not(:disabled) { transform: scale(1.04) !important; }
.rv-launch button:active:not(:disabled) { transform: scale(.97) !important; }
.rv-launch button:disabled { opacity: .45 !important; cursor: default !important; }
.rv-launch input { font-weight: 400 !important; font-size: min(4vmin, 1.3rem) !important; outline: none !important; }
.rv-launch input::placeholder { color: #ff69b488 !important; }
@font-face {
  font-family: 'Nunito Sans';
  src: url("${RV_FONT_URL}") format('woff2');
  font-weight: 200 1000; font-style: normal; font-display: swap;
}
`;

// splash inside the app window while the repo loads
const RV_SPLASH_CSS = `html,body{margin:0;height:100%;background:#000;display:grid;place-items:center}
.rv-splash{color:#ff69b4;font:600 1.05rem/1.7 'Nunito Sans',system-ui,sans-serif;letter-spacing:.04em;
text-transform:lowercase;text-align:center;padding:1rem;max-width:34rem}
.rv-splash a{color:#ff69b4}.rv-splash .err{color:#e77;font-size:.85rem;text-transform:none;letter-spacing:0}`;

// ── launch flow ────────────────────────────────────────────────────────────
async function rvView(input, log = rvLog) {
  const parsed = rvParseRepo(input);
  if (!parsed) throw new Error('cannot parse repo: ' + input);
  const { owner, repo } = parsed;

  // popup first — popup blockers want window.open inside the click handler
  const appWindow = window.open('about:blank', '_blank');
  if (!appWindow) throw new Error('popup blocked — allow pop-ups for this site, then click again');

  const D = appWindow.document;
  D.open();
  D.write('<!doctype html><title>' + owner + '/' + repo + '</title><style>' + RV_SPLASH_CSS + '</style>' +
    '<div class="rv-splash" id="st">loading ' + owner + '/' + repo + ' …</div>');
  D.close();
  const st = D.getElementById('st');

  try {
    const mirror0 = await rvPickMirror(owner, repo, 'index.html', log);
    let mirror = mirror0;
    let entry = null;

    // tree (may be null: both tree APIs down, or >50MB package)
    const files = await rvTree(owner, repo, log);

    if (files) {
      const det = rvDetectEntry(files);
      entry = det.entry;
    } else {
      log('no tree — probing index.html');
      entry = 'index.html';
    }

    if (!entry) {
      // no HTML anywhere → source browser
      if (!files) throw new Error('repo has no HTML and no tree available');
      const distro = await rvFindDistro(owner, repo, files, log);
      if (distro) { appWindow.close(); return rvView(distro.owner + '/' + distro.repo, log); }
      await rvMountSourceBrowser(appWindow, owner, repo, files, log);
      return appWindow;
    }

    // runnable check (fetch entry HTML once)
    const run = await rvEntryIsRunnable(mirror ? mirror.base : rvMirrors(owner, repo)[0].base, entry, log);
    if (!mirror) mirror = await rvPickMirror(owner, repo, entry, log);
    if (!mirror) throw new Error('no mirror can serve ' + owner + '/' + repo);

    if (!run.runnable) {
      // source repo (template entry): distro or file browser
      const distro = await rvFindDistro(owner, repo, files || [], log);
      if (distro) { appWindow.close(); return rvView(distro.owner + '/' + distro.repo, log); }
      if (!files) throw new Error('entry not runnable and no tree for the file browser');
      await rvMountSourceBrowser(appWindow, owner, repo, files, log);
      return appWindow;
    }

    // web repo: mount
    mirror.owner = owner; mirror.repo = repo;
    await rvMountWeb(appWindow, mirror, entry, log);
    return appWindow;
  } catch (e) {
    rvErr('launch failed', e);
    if (st) {
      st.innerHTML = 'could not open ' + owner + '/' + repo +
        '<br><span class="err">' + String(e.message || e).split('\n')[0] + '</span>' +
        '<br><a href="https://github.com/' + owner + '/' + repo + '" target="_blank" rel="noopener">open on github</a>';
    }
    throw e;
  }
}

// ── host-page bootstrap ────────────────────────────────────────────────────
(function () {
  if (window.__RV_LOADED__) return;
  window.__RV_LOADED__ = true;

  const style = document.createElement('style');
  style.textContent = RV_LAUNCHER_CSS;
  document.head.appendChild(style);

  const configured = (typeof RV_REPO !== 'undefined' && RV_REPO) ||
    new URLSearchParams(location.search).get('repo') || RV_DEFAULT_REPO;
  const page = document.createElement('div');
  page.className = 'rv-launch';

  if (rvParseRepo(configured)) {
    page.innerHTML = '<button type="button" title="open ' + configured + '">open</button>';
    const button = page.querySelector('button');
    button.addEventListener('click', () => {
      button.disabled = true;
      rvView(configured).catch(() => {}).finally(() => { button.disabled = false; });
    });
  } else {
    page.innerHTML = '<input type="text" spellcheck="false" placeholder="owner/repo" aria-label="github repo">';
    const input = page.querySelector('input');
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        const v = input.value.trim();
        if (rvParseRepo(v)) { input.blur(); rvView(v).catch(() => {}); }
      }
    });
  }
  // Host pages that embed the viewer as a library (like the demo index.html)
  // set window.RV_NO_TAKEOVER before importing: the launcher button is then
  // skipped entirely and only the RV_VIEW/view API is exposed. CodeHS-style
  // console imports get the full takeover: the circular "open" button is the
  // only thing on the page.
  if (window.RV_NO_TAKEOVER) { window.RV_VIEW = rvView; return; }
  document.body.replaceChildren(page);

  // public API (power users / tests)
  window.RV_VIEW = rvView;
}());

export { rvView as view };
