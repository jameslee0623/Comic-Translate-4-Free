// Drive auto/pre token-preview regression (James live, branch v2.4.69):
// auto finished every flip via the claim file-id fallback (viewer
// inventory had no usable main picture), then pre-translate skipped
// every time: "Drive preview not live on source picture". The token
// viewer/top iframe URL carries no file id to echo, so live proof
// rejected the same preview state auto had just used; switching to
// Settings and back (content injection / claim re-registration) was
// the only thing that made it work. Pre must queue the next picture
// cache-only from that state, with no front render, while a proven
// closed or different-picture preview still skips.
// Run: node hidden-audit/drive-pre-token-live-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const branch = sw.includes('async function drivePreviewLive(tabId, tab, picId)');
const extract = (start, end) => {
  const a = sw.indexOf(start);
  const b = sw.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return sw.slice(a, b);
};
const code = [
  extract('function drivePicId(', '\nfunction drivePicFromClaimUrl'),
  extract('function drivePicFromClaimUrl(', '\nfunction sameDrivePic'),
  extract('function sameDrivePic(', branch ? '\n// A foreground run' : '\nfunction driveViewerFrameFor'),
  branch
    ? extract('function driveViewerFrameEntry(', '\nasync function drivePreviewLive')
    : extract('function driveViewerFrameFor(', '\nfunction forgetDriveViewer'),
  branch
    ? extract('async function drivePreviewLive(', '\n// Resolve the viewer frame')
    : extract('async function drivePreviewLive(', '\nlet driveSwitchPending'),
  extract('function startDrivePretranslateJob(', '\n// Pure decision'),
  extract('async function pretranslateNextPageInner(', '\n// Resume a pre-translate'),
].join('\n');

const A = 'fileAAAAAA01';
const B = 'fileBBBBBB02';
const srcA = 'https://lh3.googleusercontent.com/u/0/d/' + A;
const srcB = 'https://lh3.googleusercontent.com/u/0/d/' + B;
const folder = 'https://drive.google.com/drive/folders/f1';
const claimA = folder + '#pic=' + encodeURIComponent(srcA);
const settings = { extensionEnabled: true, pretranslateNextPage: true };

function makeSandbox(state) {
  const deps = {
    diagPush: (line) => state.diag.push(String(line)),
    chrome: { tabs: {
      get: async () => ({ id: 1, url: folder, active: true }),
      sendMessage: async (tabId, msg, opts) => {
        const frameId = opts && opts.frameId;
        state.calls.push({ type: msg.type, frameId, currentId: msg.currentId });
        return state.handler(msg, frameId);
      },
    } },
    withTimeout: (p) => p,
    MSG_TIMEOUT_MS: 1000,
    DATA_TIMEOUT_MS: 1000,
    MSG: { NEXT_PAGE_URL: 'ct/next-page-url', RENDER: 'ct/render' },
    getSettings: async () => settings,
    siteAllowedForUrl: () => true,
    extensionOffFresh: async () => false,
    canAutoOrPre: async () => ({ ok: true }),
    proCheckDue: () => false,
    validateProLicense: async () => ({ ok: true }),
    isIncognitoTab: async () => false,
    navIdentityOf: (u) => String(u || '').split('#')[0],
    lastDriveFileId: state.lastDriveFileId,
    driveViewerFrames: state.driveViewerFrames,
    // Stale/absent content registration: injection makes the same
    // preview answer; no Settings-tab switch needed.
    ensureContent: async () => { state.injected = true; state.live = true; return true; },
    askLiveUrl: async () => { state.injected = true; state.live = true; return folder; },
    cancelPretranslate: () => { state.events.push('cancel-pre'); },
    preJobCancelled: () => false,
    queuePreRestart: () => { state.events.push('queue-restart'); },
    preTargetDone: () => false,
    pretranslateDoneUrls: new Set(),
    pretranslateSoftFails: new Map(),
    runs: new Map(),
    runSeq: 0,
    keepAliveStart: () => {},
    keepAliveStop: () => {},
    persistPretranslateJob: (rec) => state.events.push('persist:' + rec.nextUrl),
    awaitOldPreJob: async () => {},
    runPipeline: async (tabId, opts) => {
      state.pipeline.push({ tabId, ...opts });
      return { ok: true };
    },
    notePretranslateDone: () => {},
    notePretranslateSoftFail: () => {},
    clearPretranslateJob: () => {},
    drainDriveSwitchPending: async () => {},
    ensureNextPageRulesLoaded: async () => {},
    activeRuleFor: () => null,
    nextPageRules: {},
    predictedNext: new Map(),
    startPretranslateJob: () => { state.events.push('general-pre'); },
  };
  const names = Object.keys(deps);
  const fn = new Function(...names,
    'let pretranslateJob = null; let preJobGeneration = 0; let preSettingsGeneration = 0;\n' +
    code + '\nreturn { drivePreviewLive, pretranslateNextPageInner, getJob: () => pretranslateJob };');
  return fn(...names.map((n) => deps[n]));
}

function makeState(mode) {
  const state = {
    mode, live: mode !== 'stale', injected: false,
    diag: [], calls: [], events: [], pipeline: [],
    lastDriveFileId: new Map([[1, A]]),
    driveViewerFrames: new Map([[1, { frameId: 7, picId: A }]]),
    handler: (msg, frameId) => {
      if (msg.type === 'ct/drive-next-picture') return { ok: true, url: srcB };
      if (msg.type === 'ct/render') { state.events.push('render'); return { ok: true }; }
      if (!state.live) throw new Error('Could not establish connection. Receiving end does not exist.');
      if (msg.type === 'ct/drive-viewer-live') {
        // Branch viewer frame: token URL names no picture. A closed
        // preview's retained viewer document still answers, zero-size.
        if (mode === 'closed') return { ok: true, picId: '', open: false, url: 'https://drive.google.com/viewer/token' };
        if (mode === 'different') return { ok: true, picId: B, open: true, url: 'https://drive.google.com/viewerng/viewer?url=x' };
        return { ok: true, picId: '', open: true, url: 'https://drive.google.com/viewer/token' };
      }
      if (msg.type === 'ct/drive-current-picture') {
        if (frameId === 7) {
          // Main viewer frame: token URL, id unknown, layout open.
          if (mode === 'closed') return { ok: true, id: '', viewer: true, open: false };
          if (mode === 'different') return { ok: true, id: B, viewer: true, open: true };
          return { ok: true, id: '', viewer: true, open: true };
        }
        // Top frame about its viewer iframe.
        if (mode === 'closed') return { ok: true, id: A, viewer: false, open: false };
        if (mode === 'different') return { ok: true, id: B, viewer: true, open: true };
        return { ok: true, id: '', viewer: true, open: true };
      }
      return null;
    },
  };
  return state;
}
const tick = () => new Promise((r) => setTimeout(r, 20));

async function runPre(mode) {
  const state = makeState(mode);
  const sb = makeSandbox(state);
  await sb.pretranslateNextPageInner(1, claimA, settings, {});
  await tick();
  return state;
}

// Token preview, auto just done by claim file id: pre queues next.
{
  const s = await runPre('token');
  check('token: next picture asked for source id',
    s.calls.some((c) => c.type === 'ct/drive-next-picture' && c.currentId === A));
  check('token: next picture queued cache-only (drivePre pipeline)',
    s.pipeline.length === 1 && s.pipeline[0].srcUrl === srcB &&
    s.pipeline[0].drivePre === true && s.pipeline[0].auto === true);
  check('token: no front render', !s.events.includes('render') &&
    !s.calls.some((c) => c.type === 'ct/render'));
  check('token: no preview-not-live skip logged',
    !s.diag.some((l) => /preview (is )?not (open|live)/i.test(l)));
}
// Stale content registration: inject + re-probe, same outcome.
{
  const s = await runPre('stale');
  check('stale: content injected without Settings switch', s.injected === true);
  check('stale: next picture queued cache-only',
    s.pipeline.length === 1 && s.pipeline[0].srcUrl === srcB && s.pipeline[0].drivePre === true);
  check('stale: no front render', !s.events.includes('render'));
}
// Proven closed preview: still skips, no quota burn.
{
  const s = await runPre('closed');
  check('closed: no next-picture ask, no pipeline',
    !s.calls.some((c) => c.type === 'ct/drive-next-picture') && s.pipeline.length === 0);
}
// Proven different picture: still skips.
{
  const s = await runPre('different');
  check('different: no next-picture ask, no pipeline',
    !s.calls.some((c) => c.type === 'ct/drive-next-picture') && s.pipeline.length === 0);
}
// Registered claim for a different picture vetoes token acceptance.
{
  const s = makeState('token');
  s.lastDriveFileId = new Map();
  s.driveViewerFrames = new Map([[1, { frameId: 7, picId: B }]]);
  const sb = makeSandbox(s);
  const live = branch ? await sb.drivePreviewLive(1, { url: folder }, A)
    : await sb.drivePreviewLive(1, A);
  check('claim-conflict: token preview not live for old source', !live || live === false);
}
// Content side: token viewer answers instead of staying silent.
if (branch) {
  check('content: viewer-live reports layout open',
    /ct\/drive-viewer-live'[\s\S]{0,1600}open: window\.innerWidth > 0/.test(content));
  check('content: top current-picture reports iframe id',
    /ct\/drive-current-picture'[\s\S]{0,900}id: m \? m\[1\] : ''/.test(content));
  check('registration: claim file id recorded as last Drive file',
    /claimPicId[\s\S]{0,300}lastDriveFileId\.set\(tab\.id, claimPicId\)/.test(sw));
  check('registration: empty here picId preserves claim picId',
    /ct\/drive-viewer-here'[\s\S]{0,700}picId: msg\.picId \? String\(msg\.picId\) : \(prev/.test(sw));
} else {
  check('content: token viewer answers current-picture',
    !/if \(id\) sendResponse\(\{ ok: true, id, viewer: true/.test(content) &&
    /sendResponse\(\{ ok: true, id, viewer: true, open:/.test(content));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
