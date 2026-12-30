// Round-5 A+B HIGH regressions (both trees):
// A1 Drive flip during render compose must not paint the wrong
//    picture: identity recomputed before paint, flip = page changed.
// A2 (branch) Drive switch-back dedupe calls the Drive twin cancel.
// A3 (main) targeted viewer render throw: preview no longer live ->
//    top/grid fallback; still open -> fail, no false done.
// B1 >cap done-marked untranslated head rotates behind unmarked tail.
// B2 over-cap/no-text partial with zero done still counts work-done
//    quota entries before returning.
// B3 transient storage read failure never overwrites pending quota
//    debt; debt + new key land distinct-once after recovery.
// B4 *.hath.network known-related wildcard (one permission); other
//    unrelated CDN stays exact.
// Run: node hidden-audit/round5-ab-test.mjs
import { readFileSync } from 'node:fs';
import * as siteAccess from '../src/shared/site-access.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const branch = !sw.includes('function cancelPreOnSwitch(');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};

// ---------- A1 ----------
{
  check('A1 no entry-cached driveViewerProven paint gate',
    !/\(driveViewerProven \|\|/.test(content) && !/driveViewerProven =/.test(content));
  check('A1 identity recomputed before paint (provenNow at paint site)',
    /driveViewerProvenNow\(\) && srcBoundToMain/.test(content));
  check('A1 flip during compose counts as page changed',
    /driveFlippedMidRender/.test(content) &&
    /pageChangedMidRender = [^;]*driveFlippedMidRender/.test(content));
}

// ---------- A2 (branch) / A3 (main) ----------
if (branch) {
  const dedupes = [...sw.matchAll(/same page within 2 minutes/g)].map(m => m.index);
  check('A2 three dedupe sites found', dedupes.length >= 3);
  check('A2 every dedupe site calls Drive twin cancel',
    dedupes.every(i => sw.slice(i, i + 400).includes('cancelStaleDrivePreOnSwitch')));
} else {
  const code = extract(sw, 'async function sendRender(', '\n// Cache hit:');
  const mk = (state) => {
    const deps = {
      checkCancelled: () => {},
      diagPush: () => {},
      runs: new Map([['r1', { pageUrl: 'https://drive.google.com/drive/folders/f1' }]]),
      drivePicId: (u) => { const m = /\/d\/([A-Za-z0-9_-]+)/.exec(String(u || '')); return m ? m[1] : ''; },
      drivePicFromClaimUrl: () => '',
      driveViewerFrameFor: () => 7,
      drivePreviewLive: async () => state.live,
      withTimeout: (p) => p,
      MSG: { RENDER: 'ct/render' },
      DATA_TIMEOUT_MS: 1000,
      chrome: { tabs: { sendMessage: async (tabId, msg, opts) => {
        const frameId = opts ? opts.frameId : undefined;
        state.calls.push(frameId);
        if (frameId === 7) {
          if (state.viewerThrow) throw new Error('message port closed');
          return state.viewerRes;
        }
        return { ok: true, replaced: true };
      } } },
    };
    const fn = new Function(...Object.keys(deps), code + '\nreturn sendRender;')(...Object.values(deps));
    return () => fn(1, 'r1', 'replace', 'data:,', 10, 10, [], {}, false,
      { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/fileAAAAAA01' });
  };
  { // targeted throw + preview closed -> grid fallback paints
    const state = { calls: [], live: 'fileAAAAAA01', viewerThrow: true };
    // live at entry check, closed at fallback check
    let n = 0;
    const run = (() => {
      const s = state;
      const depsLive = async () => (++n === 1 ? 'fileAAAAAA01' : '');
      // rebuild with counting live probe
      const code2 = code;
      const deps = {
        checkCancelled: () => {}, diagPush: () => {},
        runs: new Map([['r1', { pageUrl: 'https://drive.google.com/drive/folders/f1' }]]),
        drivePicId: (u) => { const m = /\/d\/([A-Za-z0-9_-]+)/.exec(String(u || '')); return m ? m[1] : ''; },
        drivePicFromClaimUrl: () => '', driveViewerFrameFor: () => 7,
        drivePreviewLive: depsLive, withTimeout: (p) => p,
        MSG: { RENDER: 'ct/render' }, DATA_TIMEOUT_MS: 1000,
        chrome: { tabs: { sendMessage: async (t, m, opts) => {
          const f = opts ? opts.frameId : undefined; s.calls.push(f);
          if (f === 7) throw new Error('message port closed');
          return { ok: true, replaced: true };
        } } },
      };
      const fn = new Function(...Object.keys(deps), code2 + '\nreturn sendRender;')(...Object.values(deps));
      return () => fn(1, 'r1', 'replace', 'data:,', 10, 10, [], {}, false,
        { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/fileAAAAAA01' });
    })();
    const res = await run().catch(e => ({ error: String(e.message || e) }));
    check('A3 targeted throw + preview closed -> top fallback', res.replaced === true && state.calls.join() === '7,0');
  }
  { // targeted throw + preview still open -> fail, no top paint
    const state = { calls: [], live: 'fileAAAAAA01', viewerThrow: true };
    const res = await mk(state)().catch(e => ({ error: String(e.message || e) }));
    check('A3 targeted throw + preview open -> fail, no top', !!res.error && state.calls.join() === '7');
  }
}

// ---------- B1 ----------
{
  const { pickRunImages } = siteAccess;
  const head = Array.from({ length: 60 }, (_, i) => ({ id: 'h' + i, translated: false }));
  const tail = Array.from({ length: 10 }, (_, i) => ({ id: 't' + i, translated: false }));
  const seq = new Map(head.map((im, i) => [im, i + 1]));
  const pick = pickRunImages([...head, ...tail], {
    cap: 50, manual: false,
    markerKind: (im) => (seq.has(im) ? 'done' : null),
    markerSeq: (im) => seq.get(im) || 0,
  });
  check('B1 unmarked tail picked before done-marked head',
    tail.every(im => pick.picked.includes(im)) && pick.picked.length === 50);
  check('B1 oldest head attempts rotate in first',
    pick.picked.includes(head[0]) && !pick.picked.includes(head[59]));
  check('B1 over-cap is the newest head remainder',
    pick.overCapList.length === 20 && pick.overCapList.every(im => head.indexOf(im) >= 40));
}

// ---------- B2 ----------
{
  const seg = extract(sw, 'if (!doneImgs.length) {', 'const err = new Error(\'no picture could be translated');
  const countAt = seg.indexOf('await countFinishedQuota();');
  const firstReturn = seg.indexOf('return result;');
  check('B2 work-done quota counted before partial/no-text returns',
    countAt >= 0 && firstReturn > countAt);
}

// ---------- B3 ----------
{
  const store = {};
  let failGet = false;
  globalThis.chrome = { storage: { local: {
    get: async (keys) => {
      if (failGet) throw new Error('transient read failure');
      const out = {};
      for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in store) out[k] = store[k];
      return out;
    },
    set: async (obj) => { Object.assign(store, obj); },
    remove: async (k) => { delete store[k]; },
  } } };
  const pro = await import('../src/shared/pro.js');
  const today = pro.dateStr();
  const debtKey = 'https://example.com/a.jpg';
  const newKey = 'https://example.com/b.jpg';
  store['ct-pro-usage'] = { date: today, count: 0, keys: [] };
  store['ct-pro-usage-pending'] = { date: today, keys: [debtKey] };
  failGet = true;
  const r1 = await pro.addProUsageForImages([{ key: newKey }]);
  check('B3 read failure returns -1', r1 === -1);
  check('B3 stored pending debt not overwritten on read failure',
    JSON.stringify(store['ct-pro-usage-pending'].keys) === JSON.stringify([debtKey]));
  failGet = false;
  await pro.addProUsageForImages([]);
  check('B3 debt + new key counted distinct-once after recovery',
    store['ct-pro-usage'].count === 2 && !store['ct-pro-usage-pending']);
  await pro.addProUsageForImages([{ key: newKey }]);
  check('B3 recount of same picture adds nothing', store['ct-pro-usage'].count === 2);
}

// ---------- B4 ----------
{
  const { pictureHostGrantOrigins, siteGrantOrigins, displayHost, originAccessPatterns } = siteAccess;
  const hath = pictureHostGrantOrigins('abc123.def456.hath.network', 'e-hentai.org');
  check('B4 hath picture host grants wildcard',
    hath.includes('*://*.hath.network/*') && hath.includes('*://hath.network/*'));
  check('B4 hath wildcard even without site context',
    pictureHostGrantOrigins('xyz.hath.network', '').includes('*://*.hath.network/*'));
  check('B4 e-hentai/exhentai one permission includes hath wildcard',
    siteGrantOrigins('e-hentai.org').includes('*://*.hath.network/*') &&
    siteGrantOrigins('exhentai.org').includes('*://*.hath.network/*'));
  check('B4 display names the wildcard', displayHost('abc.hath.network', 'e-hentai.org') === '*.hath.network');
  check('B4 access check accepts base wildcard for new random host',
    originAccessPatterns('newrandom.hath.network').includes('*://*.hath.network/*'));
  const cdn = pictureHostGrantOrigins('cdn.other-example.net', 'example.com');
  check('B4 unrelated CDN stays exact only',
    cdn.length === 1 && cdn[0] === '*://cdn.other-example.net/*' &&
    displayHost('cdn.other-example.net', 'example.com') === 'cdn.other-example.net');
  check('B4 unrelated site grant has no hath wildcard',
    !siteGrantOrigins('example.com').some(o => o.includes('hath.network')));
  check('B4 fake hath suffix host stays exact',
    !pictureHostGrantOrigins('evil-hath.network', 'e-hentai.org').includes('*://*.hath.network/*') &&
    !pictureHostGrantOrigins('hath.network.evil.com', 'e-hentai.org').includes('*://*.hath.network/*'));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
process.exit(failures ? 1 : 0);
