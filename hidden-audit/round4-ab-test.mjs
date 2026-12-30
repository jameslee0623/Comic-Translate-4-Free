// Round-4 A+B HIGH regressions (both trees):
// A1 switch back to source/done keeps pre but must cancel the
//    joining run for the left queued page/picture (Drive+general).
// A2 tap-frame render refusal falls back to top thumbnail only on
//    frame gone/closed proof; other refusals fail, no false done.
// A3 (main) cancel during sendRender probe paints nothing:
//    checkCancelled before each attempt.
// B1 cross-host private picture host never asked in Allow/grant/
//    manual/collector/popup/gate; same-host private still asked.
// B2 fallback-tab redirect host surfaces pill/popup once per run,
//    cumulative; a new host re-surfaces the full list.
// Run: node hidden-audit/round4-ab-test.mjs
import { readFileSync } from 'node:fs';
import * as siteAccess from '../src/shared/site-access.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const branch = !sw.includes('function cancelPreOnSwitch(');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const A = 'fileAAAAAA01', B = 'fileBBBBBB02', C = 'fileCCCCCC03';
const src = (id) => 'https://lh3.googleusercontent.com/u/0/d/' + id;
const claim = (id) => 'https://drive.google.com/drive/folders/f1#pic=' + encodeURIComponent(src(id));
const folder = 'https://drive.google.com/drive/folders/f1';
const page = (n) => 'https://nhentai.net/g/123/' + n + '/';

// ---------- A1 ----------
{
  const joinEnd = branch ? '\nlet driveSwitchPending' : '\n// Non-queued switch';
  const parts = [
    extract(sw, 'function samePageUrl(', '\nfunction preJobCancelled'),
    extract(sw, 'function drivePicId(', '\nfunction drivePicFromClaimUrl'),
    extract(sw, 'function drivePicFromClaimUrl(', '\nfunction sameDrivePic'),
    extract(sw, 'function sameDrivePic(', branch ? '\n// A foreground run' : '\nfunction driveViewerFrameFor'),
    extract(sw, 'function cancelJoiningDriveRun(', '\n// General-page twin'),
    extract(sw, 'function cancelJoiningGeneralRun(', joinEnd),
  ];
  if (!branch) parts.push(extract(sw, 'function cancelPreOnSwitch(', '\n// Persisted pre-translate job'));
  else parts.push(extract(sw, 'async function maybeAutoStart(', '\n// ---------------------------------------------------------------- message router'));
  const code = parts.join('\n');
  const mk = (state) => {
    const deps = {
      diagPush: () => {},
      runs: state.runs,
      pretranslateJob: state.job || null,
      preJobCancelled: () => false,
      preTargetDone: state.done || (() => false),
      cancelPretranslate: () => { state.events.push('pre'); },
      cancelRunsWhere: async (pred) => {
        for (const [id, r] of state.runs) if (pred(r)) { r.cancelled = true; state.events.push('cancel:' + id); }
      },
      abortRunResources: (id, r) => { r.cancelled = true; state.events.push('cancel:' + id); },
      chrome: { tabs: {
        get: async () => ({ id: 1, url: state.tabUrl || folder, active: true }),
        sendMessage: async () => state.topReply || null,
      } },
      withTimeout: (p) => p,
      MSG_TIMEOUT_MS: 1000,
      driveSwitchPending: new Map(),
      driveViewerFrames: new Map(),
      lastDriveFileId: new Map(),
      autoFired: new Map(),
      autoStartPending: new Map(),
      navIdentityOf: (u) => String(u || ''),
      queueDriveSwitchPending: () => { state.events.push('queue-pending'); },
      queueGeneralSwitchPending: () => { state.events.push('queue-general'); },
      findLiveRunOnTab: () => null,
      foregroundRunState: () => ({ other: false }),
      getSettings: async () => ({ extensionEnabled: true, autoTranslateOnLoad: false, allowAllSites: true, siteWhitelist: [] }),
      hostOf: (u) => { try { return new URL(u).hostname; } catch { return ''; } },
      isSiteAllowed: () => true,
      ensureContent: async () => true,
      askLiveUrl: async () => null,
      checkCancelled: () => {},
    };
    const names = Object.keys(deps);
    const fn = new Function(...names, code +
      '\nreturn { ' + (branch ? 'maybeAutoStart' : 'cancelPreOnSwitch') + ' };');
    return fn(...names.map((n) => deps[n]));
  };
  const driveState = (done) => ({
    events: [],
    runs: new Map([
      ['pre1', { tabId: null, drivePre: true, cancelled: false }],
      ['join', { tabId: 1, auto: false, picId: B, pageUrl: claim(B), cancelled: false }],
    ]),
    job: { drive: true, sourceTabId: 1, url: src(B), sourceUrl: claim(A), runId: 'pre1' },
    done,
  });
  const generalState = (done) => ({
    events: [],
    runs: new Map([
      ['pre1', { tabId: null, drivePre: false, cancelled: false }],
      ['join', { tabId: 1, auto: false, pageUrl: '', tabUrl: page(2), cancelled: false }],
    ]),
    job: { drive: false, sourceTabId: 1, url: page(2), sourceUrl: page(1), runId: 'pre1' },
    done,
  });
  const driveClaim = async (state, url, source = 'content:drive-viewer') => {
    const sb = mk(state);
    if (branch) await sb.maybeAutoStart(1, { id: 1, url, active: true }, source, false);
    else sb.cancelPreOnSwitch(1, url, source);
    await new Promise((r) => setTimeout(r, 0));
  };
  const generalClaim = async (state, url) => {
    const sb = mk(state);
    if (branch) await sb.maybeAutoStart(1, { id: 1, url, active: true }, 'content:url-change', false);
    else sb.cancelPreOnSwitch(1, url, 'content:url-change');
    await new Promise((r) => setTimeout(r, 0));
  };
  // Drive source switch-back: joining cancelled, pre kept.
  let st = driveState(() => false);
  await driveClaim(st, claim(A));
  check('A1 Drive source: joining cancelled, pre kept',
    st.runs.get('join').cancelled === true && !st.events.includes('pre'));
  // Drive done picture switch-back.
  st = driveState((u) => String(u).includes(C));
  await driveClaim(st, claim(C));
  check('A1 Drive done: joining cancelled, pre kept',
    st.runs.get('join').cancelled === true && !st.events.includes('pre'));
  // Drive queued picture itself: both kept.
  st = driveState(() => false);
  await driveClaim(st, claim(B));
  check('A1 Drive queued: joining and pre kept',
    st.runs.get('join').cancelled === false && !st.events.includes('pre'));
  // Drive folder claim (ambiguous): both kept.
  st = driveState(() => false);
  st.topReply = { ok: true, viewer: true, open: true };
  await driveClaim(st, folder, 'content:poll');
  check('A1 Drive folder ambiguous: joining and pre kept',
    st.runs.get('join').cancelled === false && !st.events.includes('pre'));
  // General source switch-back.
  st = generalState(() => false);
  await generalClaim(st, page(1));
  check('A1 general source: joining cancelled, pre kept',
    st.runs.get('join').cancelled === true && !st.events.includes('pre'));
  // General done page switch-back.
  st = generalState((u) => u === page(3));
  await generalClaim(st, page(3));
  check('A1 general done: joining cancelled, pre kept',
    st.runs.get('join').cancelled === true && !st.events.includes('pre'));
  // General queued page itself: both kept.
  st = generalState(() => false);
  await generalClaim(st, page(2));
  check('A1 general queued: joining and pre kept',
    st.runs.get('join').cancelled === false && !st.events.includes('pre'));
}

// ---------- A2 + A3 ----------
{
  const parts = [];
  if (!branch) {
    parts.push(extract(sw, 'function drivePicId(', '\nfunction drivePicFromClaimUrl'));
    parts.push(extract(sw, 'function drivePicFromClaimUrl(', '\nfunction sameDrivePic'));
    parts.push(extract(sw, 'async function sendRender(', '\n// Cache hit:'));
  } else {
    parts.push(extract(sw, 'function drivePicId(', '\nfunction drivePicFromClaimUrl'));
    parts.push(extract(sw, 'function drivePicFromClaimUrl(', '\nfunction sameDrivePic'));
    parts.push(extract(sw, 'async function sendRender(', '\n// Cache hit:'));
  }
  const code = parts.join('\n');
  const mk = (state) => {
    const deps = {
      diagPush: () => {},
      runs: new Map([['run1', { pageUrl: claim(B) }]]),
      checkCancelled: state.checkCancelled || (() => {}),
      driveViewerFrameFor: () => null,
      resolveDriveViewerFrame: async () => null,
      drivePreviewLive: state.drivePreviewLive || (async () => ''),
      withTimeout: (p) => p,
      MSG_TIMEOUT_MS: 1000,
      DATA_TIMEOUT_MS: 1000,
      MSG: { RENDER: 'ct/render' },
      chrome: { tabs: { sendMessage: async (tabId, msg, opts) => {
        state.calls.push({ msg, frameId: opts && opts.frameId });
        return state.handler(msg, opts && opts.frameId);
      } } },
    };
    const names = Object.keys(deps);
    const fn = new Function(...names, code + '\nreturn { sendRender };');
    return fn(...names.map((n) => deps[n]));
  };
  const renders = (st) => st.calls.filter((c) => c.msg.type === 'ct/render');
  // Tap frame refuses (stale run): NO top fallback, fails.
  let st = { calls: [], handler: (msg, frameId) => {
    if (msg.type === 'ct/drive-current-picture') return { ok: true, viewer: true, open: true };
    if (msg.type === 'ct/render') return frameId === 5 ? { ok: false, error: 'stale run' } : { ok: true, replaced: true };
    return null;
  } };
  let threw = false;
  try {
    await mk(st).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
      { srcUrl: src(B), uid: 'u1', frameId: 5 });
  } catch { threw = true; }
  check('A2 tap refusal no proof: fails, no top fallback',
    threw && renders(st).length === 1 && renders(st)[0].frameId === 5);
  // frameClosed proof: top fallback allowed.
  st = { calls: [], handler: (msg, frameId) => {
    if (msg.type === 'ct/drive-current-picture') return { ok: true, viewer: false, open: false };
    if (msg.type === 'ct/render') return frameId === 5
      ? { ok: false, error: 'stale Drive viewer frame', frameClosed: true }
      : { ok: true, replaced: true };
    return null;
  } };
  await mk(st).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: src(B), uid: 'u1', frameId: 5 });
  check('A2 frameClosed proof: top fallback lands',
    renders(st).length === 2 && renders(st)[1].frameId === 0);
  // Frame-gone send error: top fallback allowed.
  st = { calls: [], handler: (msg, frameId) => {
    if (msg.type === 'ct/drive-current-picture') return { ok: true, viewer: false, open: false };
    if (msg.type === 'ct/render') {
      if (frameId === 5) throw new Error('No frame with id 5 in tab 1');
      return { ok: true, replaced: true };
    }
    return null;
  } };
  await mk(st).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: src(B), uid: 'u1', frameId: 5 });
  check('A2 frame-gone error: top fallback lands',
    renders(st).length === 2 && renders(st)[1].frameId === 0);
  if (!branch) {
    // A3: cancel lands during the preview probe -> no render attempt.
    let cancelled = false;
    st = { calls: [],
      checkCancelled: () => { if (cancelled) throw Object.assign(new Error('cancelled'), { cancelled: true }); },
      drivePreviewLive: async () => { cancelled = true; return ''; },
      handler: () => ({ ok: true, replaced: true }) };
    threw = false;
    try {
      await mk(st).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
        { srcUrl: src(B), uid: 'u1', frameId: 5 });
    } catch (e) { threw = !!(e && e.cancelled); }
    check('A3 cancel during probe: no render sent', threw && renders(st).length === 0);
  }
}

// ---------- B1 site-access ----------
{
  const { siteGrantOrigins, pictureHostGrantOrigins, addMissingHosts, missingHostsForSite } = siteAccess;
  const origins = siteGrantOrigins('example.com', ['192.168.1.5', 'localhost', 'printer.local', 'cdn.example.net']);
  check('B1 Allow origins: cross private excluded, public CDN kept',
    !origins.some((o) => /192\.168|localhost|printer\.local/.test(o)) &&
    origins.some((o) => o.includes('cdn.example.net')));
  check('B1 same-host private Allow kept',
    siteGrantOrigins('192.168.1.5', ['192.168.1.5']).some((o) => o.includes('192.168.1.5')));
  check('B1 pictureHostGrantOrigins cross private empty, same kept, unknown site closed',
    pictureHostGrantOrigins('10.0.0.9', 'example.com').length === 0 &&
    pictureHostGrantOrigins('10.0.0.9', '10.0.0.9').length > 0 &&
    pictureHostGrantOrigins('10.0.0.9', '').length === 0 &&
    pictureHostGrantOrigins('cdn.example.net', '').length > 0);
  const stored = addMissingHosts({}, 'example.com', ['192.168.1.5', 'cdn.example.net']);
  check('B1 missing hosts: cross private not recorded',
    JSON.stringify(missingHostsForSite(stored, 'example.com')) === JSON.stringify(['cdn.example.net']));
  const legacy = { 'example.com': { hosts: ['192.168.1.5', 'cdn.example.net'], at: 1 } };
  check('B1 missing hosts: stored cross private not surfaced',
    JSON.stringify(missingHostsForSite(legacy, 'example.com')) === JSON.stringify(['cdn.example.net']));
}

// ---------- B1 collector twins ----------
{
  const runCollector = (srcText, pageHost) => {
    const fnText = extract(srcText, 'function collectPageHostsInFrame(', '\nlet cachedImageHosts') ||
      '';
    return fnText;
  };
  const collect = (srcText, isPopup, pageHost) => {
    const start = srcText.indexOf('function collectPageHostsInFrame(');
    // function ends at the scan return + closing brace before next top-level decl
    const endMarker = isPopup ? '\nlet cachedImageHosts' : '\n  function allImages()';
    const end = srcText.indexOf(endMarker, start);
    if (start < 0 || end < 0) throw new Error('collector extract failed');
    const code = srcText.slice(start, end);
    const img = (url) => ({
      currentSrc: url, src: url, naturalWidth: 800, naturalHeight: 800,
      getBoundingClientRect: () => ({ width: 800, height: 800 }),
      getAttribute: () => null, parentElement: null,
    });
    const document = { querySelectorAll: (sel) => sel === 'img'
      ? [img('http://192.168.1.5/a.jpg'), img('https://cdn.example.net/b.jpg'),
         img('http://' + pageHost + '/c.jpg')]
      : [] };
    const location = { href: 'https://' + pageHost + '/page', hostname: pageHost };
    const fn = new Function('document', 'location', code + '\nreturn collectPageHostsInFrame;');
    return fn(document, location)(460);
  };
  for (const [name, text, isPopup] of [['content', content, false], ['popup', popup, true]]) {
    const hosts = collect(text, isPopup, 'example.com');
    check('B1 ' + name + ' collector: cross private excluded',
      !hosts.some((h) => h.endsWith('://192.168.1.5')) && hosts.includes('https://cdn.example.net'));
    const lan = collect(text, isPopup, '192.168.1.5');
    check('B1 ' + name + ' collector: same-host private kept', lan.includes('http://192.168.1.5'));
  }
  void runCollector;
}

// ---------- B1 gate + B2 surface dedupe ----------
{
  const parts = [
    extract(sw, 'async function surfaceMissingHosts(', '\nasync function checkImageHostPermissions'),
    extract(sw, 'async function checkImageHostPermissions(',
      branch ? '\nasync function fallbackCaptureViaTab' : '\n// sourceUrl is the run/job'),
  ];
  const code = parts.join('\n');
  const mk = (state) => {
    const deps = {
      diagPush: () => {},
      runs: state.runs,
      hostOf: (u) => { try { return new URL(u).hostname; } catch { return ''; } },
      displayHost: (h) => h,
      recordMissingHosts: async (owner, hosts) => { state.recorded.push([...hosts]); },
      isPrivateHost: siteAccess.isPrivateHost,
      isSameHost: siteAccess.isSameHost,
      isCrossHostPrivateHost: siteAccess.isCrossHostPrivateHost,
      mergeSchemeHostEntries: siteAccess.mergeSchemeHostEntries,
      parseSchemeHostEntry: siteAccess.parseSchemeHostEntry,
      originAccessPatterns: siteAccess.originAccessPatterns,
      withTimeout: (p) => p,
      MSG_TIMEOUT_MS: 1000,
      MSG: { PILL_NOTICE: 'ct/pill-notice' },
      chrome: {
        tabs: {
          get: async () => ({ id: 1, url: 'https://example.com/page', windowId: 1 }),
          sendMessage: async (tabId, msg) => { state.pills.push(msg.text); return { ok: true }; },
        },
        action: { openPopup: async () => { state.popups++; } },
        permissions: { contains: async () => false },
      },
    };
    const names = Object.keys(deps);
    const fn = new Function(...names, code + '\nreturn { surfaceMissingHosts, checkImageHostPermissions };');
    return fn(...names.map((n) => deps[n]));
  };
  const state = { runs: new Map([['run1', {}]]), recorded: [], pills: [], popups: 0 };
  const sb = mk(state);
  const opts = { runId: 'run1', pageUrl: 'https://example.com/page' };
  let cum = await sb.surfaceMissingHosts(1, ['redirect.example.net'], opts);
  cum = await sb.surfaceMissingHosts(1, ['redirect.example.net'], opts);
  check('B2 same redirect host: pill/popup once per run',
    state.pills.length === 1 && state.popups === 1 &&
    JSON.stringify(cum) === JSON.stringify(['redirect.example.net']));
  cum = await sb.surfaceMissingHosts(1, ['other.example.net'], opts);
  check('B2 new host: re-surfaces cumulative list',
    state.pills.length === 2 && state.popups === 2 &&
    state.pills[1].includes('redirect.example.net') && state.pills[1].includes('other.example.net') &&
    cum.length === 2);
  cum = await sb.surfaceMissingHosts(1, ['192.168.1.5'], opts);
  check('B1 surface: cross private never pill/popup/recorded',
    state.pills.length === 2 && state.popups === 2 &&
    !state.recorded.flat().includes('192.168.1.5'));
  const missing = await sb.checkImageHostPermissions(
    [{ src: 'http://192.168.1.5/a.jpg' }, { src: 'https://cdn.example.net/b.jpg' }],
    'https://example.com/page');
  check('B1 gate check: cross private not missing, public missing',
    JSON.stringify(missing) === JSON.stringify(['https://cdn.example.net'])); // scheme rides the entry (round9 B2)
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
