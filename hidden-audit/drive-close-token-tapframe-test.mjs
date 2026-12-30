// Round-2 slice A HIGH regressions (korean-hayai branch):
// 1. Close Drive preview during join: folder claim proves close and
//    cancels pre — the joining run must be cancelled too, not wake
//    and claim-fetch/paint/count the closed picture.
// 2. Token preview + popup Translate: proven-open token preview is
//    a preview run serving the viewer picture, never the grid;
//    closed/ambiguous keeps the grid.
// (3. Tap-frame manual iframe is main-only; branch already has it.)
// Run: node hidden-audit/drive-close-token-tapframe-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const extract = (start, end) => {
  const a = sw.indexOf(start);
  const b = sw.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return sw.slice(a, b);
};
const code = [
  extract('function drivePicId(', '\nfunction drivePicFromClaimUrl'),
  extract('function drivePicFromClaimUrl(', '\nfunction sameDrivePic'),
  extract('function sameDrivePic(', '\n// A foreground run for the pre job'),
  extract('function cancelJoiningDriveRun(', '\nlet driveSwitchPending'),
  extract('async function getPipelineImages(', "\n// One picture's pixels"),
  extract('async function maybeAutoStart(', '\n// ---------------------------------------------------------------- message router'),
].join('\n');

const A = 'fileAAAAAA01';
const B = 'fileBBBBBB02';
const srcA = 'https://lh3.googleusercontent.com/u/0/d/' + A;
const srcB = 'https://lh3.googleusercontent.com/u/0/d/' + B;
const claim = (src) => 'https://drive.google.com/drive/folders/f1#pic=' + encodeURIComponent(src);
const folder = 'https://drive.google.com/drive/folders/f1';

function makeSandbox(state) {
  const deps = {
    diagPush: () => {},
    runs: state.runs || new Map(),
    pretranslateJob: state.job || null,
    autoFired: new Map(),
    autoStartPending: new Map(),
    driveSwitchPending: new Map(),
    generalSwitchPending: new Map(),
    lastDriveFileId: state.lastDriveFileId || new Map(),
    hostGateSkipLogged: new Set(),
    navIdentityOf: (u) => String(u || ''),
    hostOf: (u) => { try { return new URL(u).hostname; } catch { return ''; } },
    isSiteAllowed: () => true,
    getSettings: async () => ({ allowAllSites: true, extensionEnabled: true, autoTranslateOnLoad: true }),
    ensureContent: async () => {},
    canAutoOrPre: async () => ({ ok: true }),
    foregroundRunState: () => ({ own: false, other: false }),
    findLiveRunOnTab: () => null,
    queueDriveSwitchPending: () => {},
    queueGeneralSwitchPending: () => {},
    preTargetDone: () => false,
    preJobCancelled: () => false,
    cancelPretranslate: () => { state.events.push('pre'); },
    cancelRunsWhere: async (pred) => {
      for (const [id, r] of (state.runs || new Map())) {
        if (pred(r)) { r.cancelled = true; state.events.push('cancel:' + id); }
      }
    },
    abortRunResources: (id, r) => { r.cancelled = true; state.events.push('cancel:' + id); },
    chrome: { tabs: {
      get: async () => ({ id: 1, url: folder, active: true }),
      sendMessage: async (tabId, msg, opts) => {
        state.calls.push({ msg, frameId: opts && opts.frameId });
        return state.handler(msg, opts && opts.frameId);
      },
    } },
    withTimeout: (p) => p,
    MSG_TIMEOUT_MS: 1000,
    DATA_TIMEOUT_MS: 1000,
    resolveDriveViewerFrame: async () => (state.viewerFrame ?? null),
    driveViewerFrameEntry: () => state.viewerEntry || null,
    drivePreviewLive: async () => state.liveResult ?? null,
    checkImageHostPermissions: async () => [],
    displayedPictureEligible: (w, h, min) => w > 0 && h > 0 && Math.max(w, h) >= min,
    pickRunImages: (eligible) => ({
      picked: eligible.slice(0, 50), overCapList: [],
      settledSkipped: 0, settledFailedSkipped: 0,
      translatedImages: eligible.filter((im) => im.translated),
    }),
    // Slice B occurrence markers: getPipelineImages assigns markers
    // before the pick; no markers in this harness.
    assignProgressMarkers: () => new Map(),
    MAX_IMAGES_PER_PAGE: 50,
  };
  const names = Object.keys(deps);
  const fn = new Function(...names, code +
    '\nreturn { getPipelineImages, maybeAutoStart };');
  return fn(...names.map((n) => deps[n]));
}

// --- 1. proven close during join cancels joining run + pre ---
async function folderClaim(handler, liveResult) {
  const runs = new Map([
    ['pre1', { tabId: null, drivePre: true, cancelled: false }],
    ['join', { tabId: 1, auto: true, pageUrl: claim(srcB), srcUrl: '', cancelled: false }],
    ['otherPic', { tabId: 1, auto: true, pageUrl: claim(srcA), srcUrl: '', cancelled: false }],
    ['otherTab', { tabId: 2, auto: true, pageUrl: claim(srcB), srcUrl: '', cancelled: false }],
  ]);
  const state = {
    runs, events: [], calls: [], handler, liveResult,
    job: { drive: true, sourceTabId: 1, url: srcB, sourceUrl: claim(srcA), runId: 'pre1' },
  };
  const r = await makeSandbox(state).maybeAutoStart(
    1, { id: 1, url: folder, active: true }, 'content:poll', false);
  return { runs, state, r };
}
{
  const { runs, state, r } = await folderClaim(
    () => ({ ok: true, viewer: false, open: false }), null);
  check('close: folder claim skipped as drive-folder', r && r.skipped === 'drive-folder');
  check('close: joining run cancelled', runs.get('join').cancelled === true);
  check('close: pre cancelled after joining run',
    state.events.join(',') === 'cancel:join,pre');
  check('close: other-picture run untouched', runs.get('otherPic').cancelled === false);
  check('close: other-tab run untouched', runs.get('otherTab').cancelled === false);
}
{
  // Retained zero-size viewer = closed, even though it still answers.
  const { runs, state } = await folderClaim(
    () => ({ ok: true, viewer: true, open: false }), null);
  check('close zero-size viewer: joining run + pre cancelled',
    runs.get('join').cancelled === true && state.events.join(',') === 'cancel:join,pre');
}
for (const [name, handler, liveResult] of [
  ['open', () => ({ ok: true, viewer: true, open: true }), true],
  ['ambiguous', () => { throw new Error('no answer'); }, null],
]) {
  const { runs, state } = await folderClaim(handler, liveResult);
  check('close ' + name + ': joining run and pre kept',
    runs.get('join').cancelled === false && state.events.length === 0);
}

// --- 2. token preview + popup Translate serves viewer, not grid ---
const listReply = (images) => ({
  ok: true, images, total: images.length, unresolved: 0, blockedBig: 0,
  diag: '', bigSrcs: [], bigHosts: [],
  viewerMainSrc: images[0] ? images[0].src : '',
  viewerMainW: images[0] ? images[0].w : 0,
  viewerMainH: images[0] ? images[0].h : 0,
});
{
  const state = {
    events: [], calls: [], liveResult: true,
    viewerEntry: { frameId: 7, picId: '' },
    handler: (msg, frameId) => {
      if (msg.type === 'ct/drive-current-picture') {
        return { ok: true, viewer: true, open: true };
      }
      if (frameId === 7) return listReply([
        { src: 'https://lh3.googleusercontent.com/tokenXYZ=w1200', w: 1200, h: 900, uid: 'v1' },
        { src: 'https://lh3.googleusercontent.com/strip=w100', w: 100, h: 80, uid: 's1' },
      ]);
      return listReply([{ src: 'https://lh3.googleusercontent.com/grid=w800', w: 800, h: 600, uid: 'g1' }]);
    },
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('token popup: viewer picture served', r.images.length === 1 && r.images[0].uid === 'v1');
  check('token popup: viewer frame tagged', r.images[0].frameId === 7);
  check('token popup: grid frame never inventoried',
    !state.calls.some((c) => c.msg.type === 'ct/list-images' && c.frameId === 0));
}
for (const [name, current] of [
  ['closed', { ok: true, viewer: false, open: false }],
  ['zero-size retained viewer', { ok: true, viewer: true, open: false }],
]) {
  const state = {
    events: [], calls: [], liveResult: true,
    viewerEntry: { frameId: 7, picId: '' },
    handler: (msg) => msg.type === 'ct/drive-current-picture'
      ? current
      : listReply([{ src: 'https://example.com/grid.jpg', w: 800, h: 600, uid: 'g1' }]),
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('token popup ' + name + ': grid inventory kept',
    r.images.length === 1 && r.images[0].uid === 'g1');
}
{
  // Ambiguous top frame: grid kept (proven-open only).
  const state = {
    events: [], calls: [], liveResult: true,
    viewerEntry: { frameId: 7, picId: '' },
    handler: (msg) => {
      if (msg.type === 'ct/drive-current-picture') throw new Error('no answer');
      return listReply([{ src: 'https://example.com/grid.jpg', w: 800, h: 600, uid: 'g1' }]);
    },
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('token popup ambiguous: grid inventory kept', r.images.length === 1 && r.images[0].uid === 'g1');
}
{
  // Known-id open preview unchanged: main picture only.
  const state = {
    events: [], calls: [], liveResult: true, viewerFrame: 7,
    lastDriveFileId: new Map([[1, B]]),
    viewerEntry: { frameId: 7, picId: B },
    handler: () => listReply([
      { src: srcB, w: 1200, h: 900, uid: 'main' },
      { src: srcA, w: 1200, h: 900, uid: 'strip' },
    ]),
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('known-id popup: preview picture only', r.images.length === 1 && r.images[0].uid === 'main');
}

check('sw: joining cancel wired at proven switch',
  sw.includes('cancelJoiningDriveRun(tabId, job);'));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
