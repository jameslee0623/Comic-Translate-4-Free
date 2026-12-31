// Round-2 slice A HIGH regressions (main + korean-hayai merged):
// 1. Close Drive preview during join: folder claim proves close and
//    cancels pre — the joining run must be cancelled too, not wake
//    and claim-fetch/paint/count the closed picture.
// 2. Token preview + popup Translate: proven-open token preview is
//    a preview run serving the viewer picture, never the grid.
// 3. Right-click/long-press manual in a non-Drive iframe: find and
//    render go to the tap frame; normal top-frame manual unchanged.
// Run: node hidden-audit/drive-close-token-tapframe-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const extract = (start, end) => {
  const a = sw.indexOf(start);
  const b = sw.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return sw.slice(a, b);
};
const code = [
  extract('function drivePicId(', '\nfunction drivePicFromClaimUrl'),
  extract('function drivePicFromClaimUrl(', '\nfunction sameDrivePic'),
  extract('function sameDrivePic(', '\nfunction driveViewerFrameFor'),
  extract('function cancelJoiningDriveRun(', '\n// Non-queued switch'),
  extract('function cancelPreOnSwitch(', '\n// Persisted pre-translate job'),
  extract('async function getPipelineImages(', "\n// One picture's pixels"),
  extract('async function sendRender(', '\n// Cache hit:'),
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
    preJobCancelled: () => false,
    preTargetDone: () => false,
    cancelPretranslate: () => { state.events.push('pre'); },
    cancelRunsWhere: async (pred) => {
      for (const [id, r] of (state.runs || new Map())) {
        if (pred(r)) { r.cancelled = true; state.events.push('cancel:' + id); }
      }
    },
    abortRunResources: (id, r) => { r.cancelled = true; state.events.push('cancel:' + id); },
    chrome: { tabs: { sendMessage: async (tabId, msg, opts) => {
      state.calls.push({ msg, frameId: opts && opts.frameId });
      return state.handler(msg, opts && opts.frameId);
    } } },
    withTimeout: (p) => p,
    MSG_TIMEOUT_MS: 1000,
    DATA_TIMEOUT_MS: 1000,
    MSG: { RENDER: 'ct/render' },
    driveViewerFrameFor: () => (state.viewerFrame ?? null),
    forgetDriveViewer: () => {},
    drivePreviewLive: async () => state.liveId ?? '',
    lastDriveFileId: new Map(),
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
    checkCancelled: () => {},
  };
  const names = Object.keys(deps);
  const fn = new Function(...names, code +
    '\nreturn { cancelPreOnSwitch, getPipelineImages, sendRender };');
  return fn(...names.map((n) => deps[n]));
}
const tick = () => new Promise((r) => setTimeout(r, 10));

// --- 1. proven close during join cancels joining run + pre ---
{
  const runs = new Map([
    ['pre1', { tabId: null, drivePre: true, cancelled: false }],
    ['join', { tabId: 1, auto: true, picId: B, pageUrl: claim(srcB), cancelled: false }],
    ['otherPic', { tabId: 1, auto: true, picId: A, pageUrl: claim(srcA), cancelled: false }],
    ['otherTab', { tabId: 2, auto: true, picId: B, pageUrl: claim(srcB), cancelled: false }],
  ]);
  const state = {
    runs, events: [], calls: [],
    job: { drive: true, sourceTabId: 1, url: srcB, sourceUrl: claim(srcA), runId: 'pre1' },
    handler: () => ({ ok: true, viewer: false, open: false }),
  };
  makeSandbox(state).cancelPreOnSwitch(1, folder, 'content:poll');
  await tick();
  check('close: joining run cancelled', runs.get('join').cancelled === true);
  check('close: pre cancelled after joining run',
    state.events.join(',') === 'cancel:join,pre');
  check('close: other-picture run untouched', runs.get('otherPic').cancelled === false);
  check('close: other-tab run untouched', runs.get('otherTab').cancelled === false);
}
// Preview still open / ambiguous: nothing cancelled.
for (const [name, handler] of [
  ['open', () => ({ ok: true, viewer: true, open: true })],
  ['ambiguous', () => { throw new Error('no answer'); }],
]) {
  const runs = new Map([
    ['join', { tabId: 1, auto: true, picId: B, pageUrl: claim(srcB), cancelled: false }],
  ]);
  const state = {
    runs, events: [], calls: [],
    job: { drive: true, sourceTabId: 1, url: srcB, sourceUrl: claim(srcA), runId: 'pre1' },
    handler,
  };
  makeSandbox(state).cancelPreOnSwitch(1, folder, 'content:poll');
  await tick();
  check('close ' + name + ': joining run and pre kept',
    runs.get('join').cancelled === false && state.events.length === 0);
}
// Proven switch away (non-Drive claim) also stops the joining run.
{
  const runs = new Map([
    ['join', { tabId: 1, auto: false, picId: B, pageUrl: claim(srcB), cancelled: false }],
  ]);
  const state = {
    runs, events: [], calls: [],
    job: { drive: true, sourceTabId: 1, url: srcB, sourceUrl: claim(srcA), runId: 'pre1' },
    handler: () => null,
  };
  makeSandbox(state).cancelPreOnSwitch(1, 'https://example.com/other', 'content:url-change');
  await tick();
  check('switch away: joining run cancelled before pre',
    runs.get('join').cancelled === true && state.events.join(',') === 'cancel:join,pre');
}

// --- 2. token preview + popup Translate serves viewer, not grid ---
const listReply = (images) => ({
  ok: true, images, total: images.length, unresolved: 0, blockedBig: 0,
  diag: '', bigSrcs: [], bigHosts: [], viewerVisible: true, viewerPicId: '',
  // Current content shape (round13/14): viewer main proof.
  viewerMainSrc: images[0] ? images[0].src : '',
  viewerMainW: images[0] ? images[0].w : 0,
  viewerMainH: images[0] ? images[0].h : 0,
});
{
  const state = {
    events: [], calls: [], liveId: 'open', viewerFrame: 7,
    handler: (msg, frameId) => {
      if (msg.type !== 'ct/list-images') return null;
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
{
  // Closed preview: popup keeps the grid inventory.
  const state = {
    events: [], calls: [], liveId: '', viewerFrame: null,
    handler: (msg, frameId) => listReply([
      { src: 'https://example.com/grid.jpg', w: 800, h: 600, uid: 'g1' }]),
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('closed popup: grid inventory kept', r.images.length === 1 && r.images[0].uid === 'g1');
}
{
  // Known-id open preview: main picture only, filmstrip excluded.
  const state = {
    events: [], calls: [], liveId: B, viewerFrame: 7,
    handler: () => listReply([
      { src: srcB, w: 1200, h: 900, uid: 'main' },
      { src: srcA, w: 1200, h: 900, uid: 'strip' },
    ]),
  };
  const r = await makeSandbox(state).getPipelineImages(1, { minImageSize: 460 }, folder, {});
  check('known-id popup: preview picture only', r.images.length === 1 && r.images[0].uid === 'main');
}

// --- 3. non-Drive iframe manual: tap-frame find + render ---
{
  const state = {
    events: [], calls: [],
    handler: (msg, frameId) => frameId === 5
      ? { ok: true, image: { src: 'https://example.com/pic.jpg', w: 900, h: 700, uid: 'u1', match: 'uid' }, viewerVisible: true }
      : { ok: true, image: null, viewerVisible: true },
  };
  const r = await makeSandbox(state).getPipelineImages(
    1, { minImageSize: 460 }, 'https://example.com/page',
    { srcUrl: 'https://example.com/pic.jpg', uid: 'u1', frameId: 5 });
  check('iframe manual: found in tap frame', r.images[0].frameId === 5);
  check('iframe manual: top frame not asked after tap hit',
    state.calls.length === 1 && state.calls[0].frameId === 5);
}
{
  // Hidden-tab visibility reading must not defer the tapped copy to top.
  const state = {
    events: [], calls: [],
    handler: (msg, frameId) => frameId === 5
      ? { ok: true, image: { src: 'https://example.com/pic.jpg', w: 900, h: 700, uid: 'u1', match: 'uid' }, viewerVisible: false }
      : { ok: true, image: { src: 'https://example.com/pic.jpg', w: 300, h: 200, uid: 'top', match: 'src' }, viewerVisible: true },
  };
  const r = await makeSandbox(state).getPipelineImages(
    1, { minImageSize: 460 }, 'https://example.com/page',
    { srcUrl: 'https://example.com/pic.jpg', uid: 'u1', frameId: 5 });
  check('iframe manual: tapped copy wins over top copy', r.images[0].frameId === 5 && r.images[0].uid === 'u1');
}
{
  // Normal top-frame manual unchanged: attempts [0], no frameId tag.
  const state = {
    events: [], calls: [],
    handler: () => ({ ok: true, image: { src: 'https://example.com/pic.jpg', w: 900, h: 700, uid: 'u1', match: 'uid' }, viewerVisible: true }),
  };
  const r = await makeSandbox(state).getPipelineImages(
    1, { minImageSize: 460 }, 'https://example.com/page',
    { srcUrl: 'https://example.com/pic.jpg', uid: 'u1', frameId: 0 });
  check('top manual: frame 0 only, untagged',
    state.calls.length === 1 && state.calls[0].frameId === 0 && r.images[0].frameId === undefined);
}
{
  // Tap-frame miss falls back to top.
  const state = {
    events: [], calls: [],
    handler: (msg, frameId) => frameId === 0
      ? { ok: true, image: { src: 'https://example.com/pic.jpg', w: 900, h: 700, uid: 'top', match: 'src' }, viewerVisible: true }
      : { ok: true, image: null, viewerVisible: true },
  };
  const r = await makeSandbox(state).getPipelineImages(
    1, { minImageSize: 460 }, 'https://example.com/page',
    { srcUrl: 'https://example.com/pic.jpg', uid: 'u1', frameId: 5 });
  check('iframe manual: tap miss falls back to top', r.images[0].uid === 'top' && r.images[0].frameId === undefined);
}
{
  // Render to the tap frame carries targetedFrame; broadcast viewer
  // render (Drive, frame unknown) never does.
  const state = { events: [], calls: [], handler: () => ({ ok: true, replaced: true }) };
  await makeSandbox(state).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: 'https://example.com/pic.jpg', uid: 'u1', frameId: 5 });
  const c = state.calls[0];
  check('iframe render: targeted to tap frame',
    c.frameId === 5 && c.msg.viewerOnly === true && c.msg.targetedFrame === true);
}
{
  const state = {
    events: [], calls: [], liveId: B, viewerFrame: null,
    handler: () => ({ ok: true, replaced: true }),
  };
  await makeSandbox(state).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: srcB, uid: 'u1' });
  const viewerCall = state.calls.find((c) => c.msg.type === 'ct/render' && c.msg.viewerOnly); // round8 A1: holder probe precedes broadcast
  check('drive broadcast render: viewerOnly without targetedFrame',
    !!viewerCall && viewerCall.frameId === undefined && viewerCall.msg.targetedFrame === false);
}

// Content guard: targeted frame allowed, broadcast viewerOnly still
// Drive-viewer only; targeted render can refuse/reply.
check('content: frameAllowed targeted exception',
  content.includes('? (isViewerFrame || !!msg.targetedFrame)'));
check('content: targeted render canRefuse (round7 A proven-reply)',
  content.includes('!!msg.targetedFrame || holdingProven || viewerProven'));
check('content: targeted render replies on miss',
  content.includes('if (replaced || canRefuse) sendResponse({ ok: true, replaced,'));
check('sw: capture targetedFrame', sw.includes('targetedFrame: info.frameId != null'));
check('sw: menu verify tap frame first',
  sw.includes('for (const f of [info.frameId, vf, 0])'));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
