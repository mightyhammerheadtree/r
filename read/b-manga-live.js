// ════ b-manga live loader ════
// EXPERIMENT: this file does NOT contain the app. At launch it fetches the
// real files of the upstream repo and builds the site from them, so every
// launch runs the current code — always up to date.
//
// Usage (CodeHS sandbox, or the console of any page):
//   await import('https://cdn.jsdelivr.net/gh/USER/b-manga@main/b-manga.js')
// Then click the circular "open" button. The app opens in its own
// about:blank window, assembled from freshly fetched repo files.
//
// Fetch strategy — pin the exact commit, so everything opens:
//   1. Resolve main's current commit sha (GitHub commits API), then fetch
//      every file from cdn.jsdelivr.net/gh/...@<sha>/... A @<sha> URL is
//      immutable (cache-control: immutable, max-age=1y): all files from ONE
//      commit, never stale, never skewed, no purging, no shuffling.
//   2. If the API is rate-limited or unreachable, fall back to ref mirrors
//      (first healthy wins for the whole launch):
//        raw.githubusercontent.com/HEAD (5-min cache, always current)
//        cdn.jsdelivr.net@main (fast CDN, purged first — branch caches lag)
//        github.io Pages (deployed site)
//
// If every mirror fails (offline / blocked), the splash offers a direct link
// to the deployed site and a retry button.
//
// Style follows abndnce/cod's bootstrap: replace host body -> launch button ->
// window.open('about:blank') -> mount app there.

let BM_SHA_API = "https://api.github.com/repos/mightyhammerheadtree/read/commits/main";
let BM_JSD_BASE = "https://cdn.jsdelivr.net/gh/mightyhammerheadtree/read";
const BM_REF_MIRRORS = [
  "https://raw.githubusercontent.com/mightyhammerheadtree/read/HEAD",
  "https://cdn.jsdelivr.net/gh/mightyhammerheadtree/read@main",
  "https://mightyhammerheadtree.github.io/read",
];
let BM_PURGE_BASE = "https://purge.jsdelivr.net/gh/mightyhammerheadtree/read@%s/";
const BM_FILE_LIST_APIS = [
  "https://api.github.com/repos/mightyhammerheadtree/read/git/trees/HEAD?recursive=1",
  "https://data.jsdelivr.com/v1/packages/gh/mightyhammerheadtree/read@HEAD",
];
const BM_FALLBACK_FILES = [
  "index.html",
  "app.js",
  "m3-ui.js",
  "net.js",
  "pulsar.js",
  "connectors.js",
  "zip.js",
  "sources/shared.js",
  "sources/manager.js",
  "sources/mangatown.js",
  "sources/mangataro.js",
  "sources/mangafox.js",
  "sources/madara.js",
  "sources/anilist.js",
  "sources/mangaupdates.js",
  "vendor/libcurl.mjs",
  "vendor/libcurl.wasm",
  "assets/m3svelte.js",
  "assets/app/styles.css",
  "assets/fonts/manrope-latin.woff2",
  "assets/fonts/nunito-sans-latin.woff2",
];
const BM_FALLBACK_URL = "https://mightyhammerheadtree.github.io/read/index.html";
const BM_REQUIRED = [
  "index.html",
  "app.js",
  "net.js",
  "assets/app/styles.css",
  "vendor/libcurl.mjs",
  "vendor/libcurl.wasm",
];

// Which repo files does the runtime need? Everything the site ships except
// the deploy workflow, README, and app.css (styles.css is the real sheet;
// app.css only @imports it for static hosting).
function bmWantedPaths(all) {
  return all.filter(p =>
    !p.startsWith('.github/') &&
    p !== 'README.md' && p !== 'app.css' &&
    /\.(js|mjs|css|html|wasm|woff2)$/.test(p));
}

// Discover the file list so new upstream files (a new sources/*.js, a
// renamed asset) are picked up without a loader update. Tiers:
//   1. GitHub trees API (freshest; 60 req/h per IP, may 403)
//   2. data.jsdelivr packages API (no auth, tracks the repo shortly after
//      each push)
//   3. baked-in list (offline last resort; fetch-on-miss self-heal below
//      covers files it doesn't know)
async function bmFileList(log) {
  for (let tier = 0; tier < BM_FILE_LIST_APIS.length; tier++) {
    try {
      const res = await fetch(BM_FILE_LIST_APIS[tier], { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const paths = Array.isArray(data.tree)
        ? data.tree.filter(t => t.type === 'blob').map(t => t.path)   // GitHub
        : bmFlattenJsDelivr(data.files || []);                        // data.jsdelivr
      const wanted = bmWantedPaths(paths);
      for (const req of BM_REQUIRED) {
        if (!wanted.includes(req)) throw new Error('required file missing from tree: ' + req);
      }
      log('file list from ' + (tier ? 'data.jsdelivr' : 'GitHub API') + ': ' + wanted.length + ' files');
      return wanted;
    } catch (e) {
      log('file-list tier ' + (tier + 1) + ' failed (' + String(e.message || e).slice(0, 60) + ')');
    }
  }
  log('using baked-in list of ' + BM_FALLBACK_FILES.length);
  return BM_FALLBACK_FILES;
}

// data.jsdelivr returns a nested {type:'directory', files:[...]} tree.
function bmFlattenJsDelivr(nodes, prefix = '') {
  const out = [];
  for (const n of nodes) {
    if (n.type === 'directory') out.push(...bmFlattenJsDelivr(n.files || [], prefix + n.name + '/'));
    else out.push(prefix + n.name);
  }
  return out;
}

function bmTypeOf(path) {
  if (path.endsWith('.wasm')) return 'application/wasm';
  if (path.endsWith('.woff2')) return 'font/woff2';
  if (path.endsWith('.css')) return 'text/css';
  if (path.endsWith('.html')) return 'text/html';
  return 'text/javascript';
}

// ── launcher UI (centered circular "open" button at any viewport) ──
// Black button, flamingo-pink border + text, lowercase Nunito Sans, smaller
// text. The button is the ONLY thing on the page — no status text of any
// kind ("fetching …", mirror names, nothing). The font is the repo's own
// nunito-sans woff2 pulled from the CDN (with a system-font fallback while
// it loads / if it fails, so the button never renders unstyled).
const BM_LAUNCHER_CSS = `
.bm-launch, .bm-launch * { all: unset !important; box-sizing: border-box !important; }
.bm-launch { position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
  display: grid !important; place-items: center !important; background: #000 !important; }
.bm-launch button { display: grid !important; place-items: center !important;
  width: min(38vmin, 22rem) !important; height: min(38vmin, 22rem) !important; min-width: 9rem !important; min-height: 9rem !important;
  margin: 0 !important; padding: 0 !important;
  border: min(.8vmin, 4px) solid #ff69b4 !important; border-radius: 50% !important;
  background: #000 !important; color: #ff69b4 !important;
  font: 700 min(5.4vmin, 1.9rem)/1 'Nunito Sans', 'Nunito Sans Variable', system-ui, sans-serif !important;
  letter-spacing: .04em !important; text-transform: lowercase !important; cursor: pointer !important;
  transition: transform .15s ease !important; }
.bm-launch button:hover:not(:disabled) { transform: scale(1.04) !important; }
.bm-launch button:active:not(:disabled) { transform: scale(.97) !important; }
.bm-launch button:disabled { opacity: .45 !important; cursor: default !important; }
@font-face {
  font-family: 'Nunito Sans';
  src: url("https://cdn.jsdelivr.net/gh/mightyhammerheadtree/read@main/assets/fonts/nunito-sans-latin.woff2") format('woff2');
  font-weight: 200 1000; font-style: normal; font-display: swap;
}
`;

// ── fetch helpers ──
async function bmFetch(url, asText) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  return asText ? res.text() : new Uint8Array(await res.arrayBuffer());
}

// Ask jsDelivr to drop its edge cache for the files under this mirror's ref
// (file-level purges; directory purges don't propagate). Fire-and-forget
// with a hard timeout — the launch must not wait on the purge service.
function bmPurgeMirror(base, paths, log) {
  let ref = (base.match(/@([^/]+)$/) || [])[1];
  if (!ref) return Promise.resolve();
  const files = paths.filter(p => /\.(js|mjs|css|html|wasm|woff2)$/.test(p)).slice(0, 40);
  log('purging jsDelivr edge for @' + ref + ' (' + files.length + ' files) …');
  return Promise.allSettled(files.map(p =>
    Promise.race([
      fetch(BM_PURGE_BASE.replace('%s', encodeURIComponent(ref)) + p, { mode: 'cors' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('purge timeout')), 3000)),
    ]).catch(() => {}) // purge failures are never fatal
  ));
}

// Resolve the tip commit of main. The GitHub commits API is the only
// browser-usable (CORS) endpoint that returns the commit sha; its 403
// rate-limit responses are CORS-readable too, so failure is catchable.
async function bmResolveSha(log) {
  const res = await fetch(BM_SHA_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from commits API');
  const data = await res.json();
  const sha = data.sha || data.commit?.tree?.sha;
  if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('no sha in commits API response');
  return sha;
}

// Probe fallback (branch) mirrors in order; the first that serves
// index.html wins for the whole launch.
async function bmPickRefMirror(log) {
  for (const base of BM_REF_MIRRORS) {
    try {
      log('probing ' + base + ' …');
      await bmFetch(base + '/index.html', true);
      log('mirror OK: ' + base);
      return base;
    } catch (e) {
      log('mirror failed: ' + base + ' (' + String(e.message || e).slice(0, 90) + ')');
    }
  }
  return null;
}

// Decide where this launch fetches from. Preferred: the jsDelivr URL pinned
// to main's current commit (immutable + atomic). Fallback: a branch mirror
// (commits API rate-limited), with a purge first when that mirror is
// jsDelivr (its branch edge cache can lag a push by hours).
async function bmPickMirror(paths, log) {
  try {
    const sha = await bmResolveSha(log);
    const base = BM_JSD_BASE + '@' + sha;
    log('resolved main @ ' + sha.slice(0, 10) + ' — fetching pinned commit');
    return base;
  } catch (e) {
    log('sha resolve failed (' + String(e.message || e).slice(0, 70) + ') — falling back to branch mirrors');
  }
  const base = await bmPickRefMirror(log);
  if (base && base.includes('cdn.jsdelivr.net')) await bmPurgeMirror(base, paths, log);
  return base;
}

// ── module-graph assembly over blob URLs ──
// Rewrites every relative import specifier that resolves to a fetched repo
// file into that file's blob URL. Unresolvable specifiers (bare names in
// metadata strings, https:// URLs) are left untouched.

// normalize './x.js' relative to 'sources/foo.js' -> 'sources/x.js'
function bmResolve(from, spec) {
  const stack = from.split('/');
  stack.pop();
  for (const part of spec.split('/')) {
    if (part === '.' || part === '') continue;
    else if (part === '..') stack.pop();
    else stack.push(part);
  }
  return stack.join('/');
}

// import ... from 'spec';  import 'spec';  export ... from 'spec';  import('spec')
const BM_IMPORT_RE = /((?:^|[\s;}])(?:import|export)\s+(?:[\w*${}\s,]+?\s+from\s+)?)(['"])([^'"]+)\2|import\s*\(\s*(['"])([^'"]+)\4\s*\)/g;

// All relative import specifiers in a text file (spec + resolved repo path).
function bmImportSpecs(path, text) {
  const out = [];
  let m;
  BM_IMPORT_RE.lastIndex = 0;
  while ((m = BM_IMPORT_RE.exec(text)) !== null) {
    const spec = m[3] !== undefined ? m[3] : m[5];
    if (spec && (spec.startsWith('./') || spec.startsWith('../'))) out.push({ spec, path: bmResolve(path, spec) });
  }
  return out;
}

// Fetch-on-miss: expand the file set until every relative import resolves.
// This makes the loader self-healing when the tree API is rate-limited (the
// baked-in fallback list may not know a brand-new file) or the tree is stale:
// any imported-but-missing file is fetched from the mirror directly, discovered
// from the code itself. Unfetchable specifiers are left for the runtime error
// path (graceful failure with a deployed-site link).
async function bmExpandFiles(list, base, log) {
  const known = new Set(list.map(f => f.path));
  for (let round = 0; round < 5; round++) {
    const missing = new Set();
    for (const f of list) {
      if (f.text === undefined) continue;
      for (const { path } of bmImportSpecs(f.path, f.text)) {
        if (!known.has(path)) missing.add(path);
      }
    }
    if (!missing.size) return list;
    const fetched = await Promise.all([...missing].map(async p => {
      try {
        const text = await bmFetch(base + '/' + p, true);
        log('fetch-on-miss: ' + p);
        return { path: p, type: bmTypeOf(p), text };
      } catch (_) { return null; } // genuinely absent upstream — leave it
    }));
    for (const f of fetched) if (f) { list.push(f); known.add(f.path); }
    if (!fetched.some(Boolean)) return list; // nothing new appeared
  }
  return list;
}

function bmBuildModuleGraph(files, wasmUrl) {
  const textFiles = files.filter(f => f.text !== undefined);
  const known = new Set(files.map(f => f.path));

  // Pass 1: rewrite all resolvable specifiers to a stable placeholder \u0001path\u0001.
  const staged = textFiles.map(f => {
    let out = '', last = 0, m;
    BM_IMPORT_RE.lastIndex = 0;
    while ((m = BM_IMPORT_RE.exec(f.text)) !== null) {
      const spec = m[3] !== undefined ? m[3] : m[5];
      let target = null;
      if (spec && (spec.startsWith('./') || spec.startsWith('../'))) {
        const p = bmResolve(f.path, spec);
        if (known.has(p)) target = p;
      }
      if (!target) continue; // leave unmatched text as-is
      out += f.text.slice(last, m.index);
      out += m[0].split(spec).join('\u0001' + target + '\u0001');
      last = BM_IMPORT_RE.lastIndex;
    }
    out += f.text.slice(last);
    return { path: f.path, text: out, type: f.type };
  });

  // Pass 2: blob every module whose pending placeholders are all resolved,
  // repeating until fixed-point (the graph is acyclic, so this terminates).
  const urlOf = new Map();               // path -> final blob URL
  urlOf.set('vendor/libcurl.wasm', wasmUrl);
  let changed = true, guard = 0;
  while (changed && guard++ < 10) {
    changed = false;
    for (const s of staged) {
      if (urlOf.has(s.path)) continue;
      const pending = [...s.text.matchAll(/\u0001([^\u0001]+)\u0001/g)].map(x => x[1]);
      if (pending.every(p => urlOf.has(p))) {
        let text = s.text;
        for (const p of new Set(pending)) {
          text = text.split('\u0001' + p + '\u0001').join(urlOf.get(p));
        }
        urlOf.set(s.path, URL.createObjectURL(new Blob([text], { type: s.type })));
        changed = true;
      }
    }
  }
  for (const s of staged) {
    if (!urlOf.has(s.path)) throw new Error('module graph: unresolved or cyclic ref at ' + s.path);
  }
  return urlOf;
}

// net.js calls load_wasm(new URL('./vendor/libcurl.wasm', import.meta.url).href).
// On a blob module import.meta.url is a blob: URL, so that breaks. Instead the
// loader hands libcurl a fetchable blob URL of the wasm; libcurl's
// getBinaryPromise() fetches blob: URLs fine (same-origin, no CORS needed).
// The match is on the CALL SHAPE, not surrounding comments, so upstream
// comment changes don't break it.
function bmPatchNet(text, wasmUrl) {
  const re = /load_wasm\(\s*new URL\([^)]*\)\.href\s*\)/;
  if (!re.test(text)) throw new Error('net.js: load_wasm(new URL(...)) not found (upstream changed)');
  return text.replace(re, "load_wasm(" + JSON.stringify(wasmUrl) + ")");
}

function bmInstallStorageShim(W) {
  // localStorage can throw in sandboxed iframes / some viewer hosts.
  try {
    const probe = W.localStorage;
    probe.setItem('__bm_probe__', '1');
    probe.removeItem('__bm_probe__');
    return; // real storage works — keep it
  } catch (_) { /* fall through to shim */ }
  let mem = {};
  const shim = {
    getItem: k => Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null,
    setItem: (k, v) => { mem[k] = String(v); },
    removeItem: k => { delete mem[k]; },
    clear: () => { mem = {}; },
    key: i => Object.keys(mem)[i] ?? null,
    get length() { return Object.keys(mem).length; },
  };
  try {
    Object.defineProperty(W, 'localStorage', { configurable: true, value: shim });
  } catch (_) {
    try { W.localStorage = shim; } catch (_) {}
  }
}

// ── fetch everything and build the mount kit ──
async function bmAssemble(log) {
  const t0 = performance.now();
  const paths = await bmFileList(log);
  const base = await bmPickMirror(paths, log);
  if (!base) throw new Error('no mirror reachable (offline?)');

  log('fetching ' + paths.length + ' repo files …');
  let list = await Promise.all(paths.map(async p => {
    const type = bmTypeOf(p);
    const isText = type !== 'application/wasm' && type !== 'font/woff2';
    const url = base + '/' + p;
    try {
      const load = isText ? await bmFetch(url, true) : await bmFetch(url, false);
      return { path: p, type, text: isText ? load : undefined, data: isText ? undefined : load };
    } catch (e) {
      // A required file must exist; anything else (e.g. a file removed
      // upstream after the tree snapshot / stale fallback list) is skipped —
      // the module graph only needs the files that are actually imported.
      if (BM_REQUIRED.includes(p)) throw e;
      log('skip ' + p + ' (' + String(e.message || e).slice(0, 40) + ')');
      return null;
    }
  }));
  list = list.filter(Boolean);
  const byPath = Object.fromEntries(list.map(f => [f.path, f]));

  // wasm as a fetchable blob URL (for net.js's patched load_wasm call).
  const wasmUrl = URL.createObjectURL(new Blob([byPath['vendor/libcurl.wasm'].data], { type: 'application/wasm' }));

  // Patch net.js BEFORE graph assembly so the rewritten load_wasm() call
  // references the wasm blob URL.
  byPath['net.js'].text = bmPatchNet(byPath['net.js'].text, wasmUrl);

  // Self-heal the file set: fetch any imported-but-missing file (catches new
  // upstream files when the tree API was rate-limited and the baked-in list
  // is stale).
  list = await bmExpandFiles(list, base, log);

  log('assembling module graph …');
  const urls = bmBuildModuleGraph(list, wasmUrl);

  // CSS: font url() -> data URIs (blob URLs would also work, but data URIs
  // keep the stylesheet self-contained and avoid same-origin font checks).
  let css = byPath['assets/app/styles.css'].text;
  for (const f of list) {
    if (f.path.endsWith('.woff2')) {
      const name = f.path.split('/').pop();
      const rel = f.path.replace(/^assets\//, '');
      let bin = '';
      for (let i = 0; i < f.data.length; i += 8192) bin += String.fromCharCode.apply(null, f.data.subarray(i, i + 8192));
      // styles.css references fonts as ../fonts/<name> (relative to assets/app/)
      css = css.split('../fonts/' + name).join('data:font/woff2;base64,' + btoa(bin));
      css = css.split('/' + rel).join('data:font/woff2;base64,' + btoa(bin));
    }
  }

  // HTML shell: the repo's real index.html minus script/link tags (app.js
  // mounts itself when imported as the graph entry). Title comes from the
  // fetched file too.
  const shell = byPath['index.html'].text
    .replace(/<script[^>]*src=[^>]*>\s*<\/script>/g, '')
    .replace(/<link[^>]*>/g, '');
  const title = (shell.match(/<title>([^<]*)<\/title>/) || [])[1] || 'b-manga';

  log('assembled in ' + Math.round(performance.now() - t0) + ' ms (mirror: ' + base.replace('https://', '') + ')');
  return { shell, css, urls, mirror: base, title };
}

function bmMountApp(appWindow, kit, log) {
  const W = appWindow, D = appWindow.document;
  D.open(); D.write(kit.shell); D.close();
  D.title = kit.title;

  const style = D.createElement('style');
  style.textContent = kit.css;
  D.head.appendChild(style);

  bmInstallStorageShim(W);

  // Import app.js — the whole graph resolves through blob URLs from there.
  // A module that fails at runtime (upstream bug, missing import) must not
  // leave a hanging splash: show the standard fallback UI in the app window.
  const entry = kit.urls.get('app.js');
  if (!entry) throw new Error('app.js blob URL missing');
  W.addEventListener('error', () => bmShowFallback(W, 'a module failed to load (see console)'), true);
  const s = D.createElement('script');
  s.type = 'module';
  s.textContent = 'import ' + JSON.stringify(entry) + ';';
  D.body.appendChild(s);
  log('app mounted (live from ' + kit.mirror.replace('https://', '') + ')');
}

// Splash-level failure UI: error message + deployed-site link (the only text
// ever shown besides the button — and only when something actually broke).
function bmShowFallback(W, message) {
  const D = W.document;
  const st = D.getElementById('st');
  if (!st) return;
  if (st.dataset.done) return;
  st.dataset.done = '1';
  st.hidden = false;
  st.innerHTML = '<div>could not build b-manga from the repo:<br>' + message + '</div>' +
    '<div><a href="' + BM_FALLBACK_URL + '" target="_blank" rel="noopener">open the deployed site instead</a></div>';
}

// Splash inside the app window while files download: just the styled
// circular button, disabled — no status text (progress details go to the
// console only). On failure the same window shows the error + fallback link.
const BM_SPLASH_CSS = `html,body{margin:0;height:100%;background:#000}
button{display:grid;place-items:center;width:min(38vmin,22rem);height:min(38vmin,22rem);
min-width:9rem;min-height:9rem;margin:0;padding:0;border:min(.8vmin,4px) solid #ff69b4;
border-radius:50%;background:#000;color:#ff69b4;opacity:.45;
font:700 min(5.4vmin,1.9rem)/1 'Nunito Sans','Nunito Sans Variable',system-ui,sans-serif;
letter-spacing:.04em;text-transform:lowercase}
@font-face{font-family:'Nunito Sans';src:url("https://cdn.jsdelivr.net/gh/mightyhammerheadtree/read@main/assets/fonts/nunito-sans-latin.woff2") format('woff2');
font-weight:200 1000;font-style:normal;font-display:swap}
.st{position:fixed;inset:auto 0 12vh;display:grid;place-items:center;gap:1rem;padding:0 1rem;
color:#e77;font:400 .85rem/1.5 system-ui,sans-serif;text-align:center}
.st a{color:#ff69b4}`;

function bmShowSplash(D) {
  D.open();
  D.write('<!doctype html><title>b-manga</title><style>' + BM_SPLASH_CSS + '</style>' +
    '<button type="button" disabled>open</button>' +
    '<div class="st" id="st" hidden></div>');
  D.close();
  return D.getElementById('st');
}

async function bmLaunch() {
  const appWindow = window.open('about:blank', '_blank');
  if (!appWindow) {
    const msg = document.createElement('div');
    msg.style.cssText = 'position:fixed;inset:auto 0 14vh;z-index:2147483647;display:flex;justify-content:center;pointer-events:none;';
    msg.innerHTML = '<span style="padding:.6rem 1rem;border-radius:10px;background:#2c2c2c;color:#fff;font:400 .85rem system-ui,sans-serif">b-manga: allow pop-ups for this site, then click again</span>';
    document.body.appendChild(msg);
    setTimeout(() => msg.remove(), 4000);
    return null;
  }

  const st = bmShowSplash(appWindow.document);
  const log = s => console.info('[b-manga]', s); // console only — no status text on screen

  try {
    const kit = await bmAssemble(log);
    bmMountApp(appWindow, kit, log);
    return appWindow;
  } catch (e) {
    console.error('[b-manga] assembly failed', e);
    const msg = e && e.message ? e.message : String(e);
    bmShowFallback(appWindow, msg);
    return null;
  }
}

// ── host-page bootstrap (cod-style) ──
(function () {
  if (window.__BM_LOADED__) return;
  window.__BM_LOADED__ = true;

  const style = document.createElement('style');
  style.textContent = BM_LAUNCHER_CSS;
  document.head.appendChild(style);

  const page = document.createElement('div');
  page.className = 'bm-launch';
  page.innerHTML = '<button type="button" title="open b-manga">open</button>';
  document.body.replaceChildren(page); // cod-style: take over the host page
  const button = page.querySelector('button');

  button.addEventListener('click', () => {
    button.disabled = true;
    Promise.resolve(bmLaunch()).finally(() => { button.disabled = false; });
  });

  // Also expose for power users / tests. BM_CONFIGURE({ shaApi, jsdBase,
  // refMirrors, fileListApis, purgeBase, fallbackFiles }) lets a host
  // override where files are fetched from (used by the test suite to point
  // at a local mirror).
  window.BM_LAUNCH = bmLaunch;
  window.BM_CONFIGURE = opts => {
    if (typeof opts.shaApi === 'string') BM_SHA_API = opts.shaApi;
    if (typeof opts.jsdBase === 'string') BM_JSD_BASE = opts.jsdBase;
    if (Array.isArray(opts.refMirrors) && opts.refMirrors.length) BM_REF_MIRRORS.splice(0, BM_REF_MIRRORS.length, ...opts.refMirrors);
    if (Array.isArray(opts.fileListApis) && opts.fileListApis.length) BM_FILE_LIST_APIS.splice(0, BM_FILE_LIST_APIS.length, ...opts.fileListApis);
    if (typeof opts.purgeBase === 'string') BM_PURGE_BASE = opts.purgeBase;
    if (Array.isArray(opts.fallbackFiles) && opts.fallbackFiles.length) BM_FALLBACK_FILES.splice(0, BM_FALLBACK_FILES.length, ...opts.fallbackFiles);
  };
}());

export { bmLaunch as launch };
