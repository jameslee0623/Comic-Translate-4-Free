// Round-6 HIGH A+D regressions (both trees):
// A1 (main) identity-only manual find loses holding frame: frame
//    unknown, identity-broadcast render, never frame 0 first.
// A2 (branch) identity-broadcast stale frame reply is non-terminal:
//    known top frame 0 still paints; targeted stale still terminal.
// A3 manual-grid Drive pre resumes after worker restart: persisted
//    manualPicId proof, tab Drive + source, no preview proof.
// D picture <source> src/data-src variant poisoned in stick+guard+
//    confirm; post-render change to a new picture stays stale.
// Run: node hidden-audit/round6-ad-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const branch = sw.includes('stillSource = !srcId'); // merged main+Korean: main resume shape
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const SRC = 'https://lh3.googleusercontent.com/u/0/d/fileAAAAAA01';

// ---------- A1/A2 sendRender ----------
{
  const code = extract(sw, 'async function sendRender(', '\n// Cache hit:');
  const mkMain = (state) => {
    const deps = {
      checkCancelled: () => {}, diagPush: () => {},
      runs: new Map([['r1', { pageUrl: 'https://drive.google.com/drive/folders/f1' }]]),
      drivePicId: (u) => { const m = /\/d\/([A-Za-z0-9_-]+)/.exec(String(u || '')); return m ? m[1] : ''; },
      drivePicFromClaimUrl: () => '',
      driveViewerFrameFor: () => null,
      drivePreviewLive: async () => '',
      withTimeout: (p) => p,
      MSG: { RENDER: 'ct/render' }, DATA_TIMEOUT_MS: 1000, MSG_TIMEOUT_MS: 1000,
      chrome: { tabs: { sendMessage: async (tabId, msg, opts) => {
        const frameId = opts ? opts.frameId : undefined;
        state.calls.push({ type: msg.type, frameId, identityOnly: !!msg.identityOnly });
        if (msg.type === 'ct/frame-has-picture') return state.probe ? { ok: true } : null;
        if (msg.identityOnly) return state.broadcastRes;
        return { ok: true, replaced: true };
      } } },
    };
    const fn = new Function(...Object.keys(deps), code + '\nreturn sendRender;')(...Object.values(deps));
    return () => fn(1, 'r1', 'replace', 'data:,', 10, 10, [], {}, false,
      { srcUrl: SRC, uid: 'u1', frameId: null, frameUnknown: true });
  };
  const mkBranch = (state) => {
    const deps = {
      checkCancelled: () => {}, diagPush: () => {},
      runs: new Map([['r1', { pageUrl: 'https://drive.google.com/drive/folders/f1' }]]),
      drivePicId: (u) => { const m = /\/d\/([A-Za-z0-9_-]+)/.exec(String(u || '')); return m ? m[1] : ''; },
      drivePicFromClaimUrl: () => '',
      resolveDriveViewerFrame: async () => null,
      drivePreviewLive: async () => null,
      withTimeout: (p) => p,
      MSG: { RENDER: 'ct/render' }, DATA_TIMEOUT_MS: 1000,
      chrome: { tabs: { sendMessage: async (tabId, msg, opts) => {
        const frameId = opts ? opts.frameId : undefined;
        state.calls.push({ type: msg.type, frameId, identityOnly: !!msg.identityOnly });
        if (msg.type === 'ct/frame-has-picture') return { ok: true };
        if (msg.type === 'ct/drive-current-picture') return { ok: true, viewer: false, open: false };
        if (msg.identityOnly) return state.broadcastRes;
        if (frameId === 7) return { ok: false, error: 'stale run' };
        return { ok: true, replaced: true };
      } } },
    };
    const fn = new Function(...Object.keys(deps), code + '\nreturn sendRender;')(...Object.values(deps));
    return (extra) => fn(1, 'r1', 'replace', 'data:,', 10, 10, [], {}, false, extra);
  };
  if (!branch) {
    check('A1 identity find stamps frameUnknown, not tap/top',
      /info = \{ \.\.\.r\.image, frameId: null, frameUnknown: true \}/.test(sw));
    check('A1 frameUnknown threaded cache+tier1+final render',
      (sw.match(/frameUnknown: !!img\.frameUnknown/g) || []).length >= 2 &&
      /img\.frameId, !!img\.frameUnknown/.test(sw));
    check('A1 content probe + identity render gate',
      content.includes("msg.type === 'ct/frame-has-picture'") &&
      content.includes('identityProven'));
    { const st = { calls: [], probe: true, broadcastRes: { ok: true, replaced: true } };
      const r = await mkMain(st)();
      check('A1 holding frame paints via identity broadcast, no frame0',
        r.ok === true && st.calls.some(c => c.identityOnly) &&
        !st.calls.some(c => c.type === 'ct/render' && c.frameId === 0)); }
    { const st = { calls: [], probe: true, broadcastRes: { ok: false, error: 'stale run' } };
      const r = await mkMain(st)();
      check('A1/A2 stale broadcast non-terminal, top frame0 paints',
        r.ok === true && st.calls.some(c => c.type === 'ct/render' && c.frameId === 0)); }
    { const st = { calls: [], probe: false, broadcastRes: { ok: true, replaced: true } };
      const r = await mkMain(st)();
      check('A1 probe miss: no broadcast, top frame0 paints',
        r.ok === true && !st.calls.some(c => c.identityOnly) &&
        st.calls.some(c => c.type === 'ct/render' && c.frameId === 0)); }
  } else {
    { const st = { calls: [], broadcastRes: { ok: false, error: 'stale run' } };
      const r = await mkBranch(st)({ srcUrl: SRC, uid: 'u1', frameId: null, frameUnknown: true });
      check('A2 stale identity-broadcast non-terminal, top frame0 paints',
        r.ok === true && st.calls.some(c => c.identityOnly) &&
        st.calls.some(c => c.type === 'ct/render' && c.frameId === 0)); }
    { const st = { calls: [], broadcastRes: { ok: true, replaced: true } };
      let threw = '';
      try { await mkBranch(st)({ srcUrl: SRC, uid: 'u1', frameId: 7 }); }
      catch (e) { threw = String(e.message || e); }
      check('A2 targeted frame stale still terminal, no top paint',
        /stale run/.test(threw) &&
        !st.calls.some(c => c.type === 'ct/render' && c.frameId === 0)); }
  }
}

// ---------- A3 ----------
{
  check('A3 discovery passes manualPicId to Drive pre job',
    /startDrivePretranslateJob\(r\.url, sourceTabId, sourceUrl, settings, 0, Date\.now\(\), opts\.manualPicId \|\| null\)/.test(sw));
  check('A3 manual-grid proof persisted in pending record',
    /persistPretranslateJob\(\{[^}]*drive: true[^}]*manualPicId: manualPicId \|\| null/.test(sw));
  check('A3 resume: manual proof bypasses preview-live proof',
    /manualGridProof = !!\(rec\.manualPicId && srcId && rec\.manualPicId === srcId\)/.test(sw) &&
    (branch ? /stillSource = !srcId \|\| manualGridProof/.test(sw)
            : /!manualGridProof && !\(await drivePreviewLive/.test(sw)));
  check('A3 resume re-persists proof for next restart',
    /startDrivePretranslateJob\(rec\.nextUrl.*rec\.manualPicId \|\| null\)/.test(sw));
  check('A3 queued restart keeps manual proof',
    /manualPicId: manualPicId \|\| null \}\)/.test(sw));
}

// ---------- D ----------
{
  check('D confirm re-assign poisons picture sources',
    /poisonPictureSources\(el, dataUrl\)/.test(content));
  check('D guard observes source src/data-src',
    /attributeFilter: PICTURE_SOURCE_ATTRS/.test(content) &&
    /PICTURE_SOURCE_ATTRS = \['src', 'data-src', 'data-lazy-src', 'srcset', 'data-srcset', 'data-lazy-srcset'\]/.test(content));
  const code = [
    extract(content, '  function srcsetBestUrl(', '\n  // Lazy-load fallback'),
    extract(content, '  const stickGuards', '\n  function replaceMainImage'),
  ].join('\n');
  let observerCb = null; let disconnected = false;
  class FakeMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const api = new Function('MutationObserver', 'dataStamp', 'imageIdentity',
    'isPlaceholderUrl', 'validOriginal',
    code + '\nreturn { stickReplacedImage, poisonPictureSources, pictureSourceValues };')(
    FakeMutationObserver,
    (s) => s.length + ':x',
    (u) => String(u || '').replace(/=w\d+$/, ''),
    () => false,
    () => '');
  const RENDER = 'data:image/png;base64,RENDER';
  const OLD = 'https://cdn.example.com/p1.jpg';
  const VARIANT = 'https://cdn.example.com/p1.jpg=w800';
  const NEW = 'https://cdn.example.com/p2.jpg';
  const mkEl = (attrs) => ({
    attrs: { ...attrs }, dataset: {}, isConnected: true,
    hasAttribute(n) { return n in this.attrs; },
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; },
    setAttribute(n, v) { this.attrs[n] = v; },
    removeAttribute(n) { delete this.attrs[n]; },
  });
  const srcEl = mkEl({ src: VARIANT, 'data-src': VARIANT, srcset: OLD + ' 1600w', 'data-srcset': VARIANT + ' 800w' });
  const pic = { tagName: 'PICTURE', querySelectorAll: () => [srcEl] };
  const im = mkEl({ src: OLD, 'data-src': OLD });
  im.parentElement = pic; im.src = OLD; im.currentSrc = OLD;
  im.dataset.ctOriginal = OLD;
  api.stickReplacedImage(im, RENDER);
  im.currentSrc = RENDER; // browser: assigned src becomes currentSrc
  check('D stick poisons source src/data-src/srcset/data-srcset',
    ['src', 'data-src', 'srcset', 'data-srcset'].every(a => srcEl.attrs[a] === RENDER) &&
    im.src === RENDER);
  // Post-render swap-back to the poisoned variant: re-poisoned.
  srcEl.attrs['data-src'] = VARIANT;
  observerCb();
  check('D guard re-poisons source data-src swap-back variant',
    srcEl.attrs['data-src'] === RENDER && !disconnected);
  // Post-render change to a NEW picture: left alone (stale marker
  // inventories it), guard disconnects, never fought as old render.
  srcEl.attrs['data-src'] = NEW;
  observerCb();
  check('D post-render new picture source stays (stale), guard off',
    srcEl.attrs['data-src'] === NEW && disconnected);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
