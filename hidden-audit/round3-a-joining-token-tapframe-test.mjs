// Round-3 slice A HIGH regressions (both trees; item 1 branch, item 5 main):
// 1. Branch known-id Drive preview-live ignored `open`: a closed
//    preview's retained viewer still answered with the file id, so
//    live proof returned true for a closed preview.
// 2. Token pending drain bypassed the pre blocker (picId unknown):
//    foreground auto started concurrent with the pre job for the
//    same (unproven) picture instead of waiting for it.
// 3. Early Drive gate cancelled pre on a non-queued switch without
//    cancelling the joining run: it woke and painted the left picture.
// 4. General/nhentai switch cancelled pre without cancelling the
//    joining run for the queued page.
// 5. Main sendRender dropped the tap frame when the picture had a
//    Drive id but the preview was not open: render went to frame 0.
// Run: node hidden-audit/round3-a-joining-token-tapframe-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const branch = sw.includes('async function drivePreviewLive(tabId, tab, picId)');
const extract = (start, end) => {
  const a = sw.indexOf(start);
  const b = sw.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return sw.slice(a, b);
};
const hasGeneralJoin = sw.includes('function cancelJoiningGeneralRun(');
const joinEnd = branch ? '\nlet driveSwitchPending' : '\n// Non-queued switch';
const parts = [
  extract('function samePageUrl(', '\nfunction preJobCancelled'),
  extract('function drivePicId(', '\nfunction drivePicFromClaimUrl'),
  extract('function drivePicFromClaimUrl(', '\nfunction sameDrivePic'),
  extract('function sameDrivePic(', branch ? '\n// A foreground run' : '\nfunction driveViewerFrameFor'),
  extract('function cancelJoiningDriveRun(',
    hasGeneralJoin ? '\n// General-page twin' : joinEnd),
];
if (hasGeneralJoin) parts.push(extract('function cancelJoiningGeneralRun(', joinEnd));
if (!branch) {
  parts.push(extract('function cancelPreOnSwitch(', '\n// Persisted pre-translate job'));
  parts.push(extract('function driveViewerFrameFor(', '\nfunction forgetDriveViewer'));
  parts.push(extract('async function drivePreviewLive(', '\nlet driveSwitchPending'));
  parts.push(extract('async function sendRender(', '\n// Cache hit:'));
} else {
  parts.push(extract('function driveViewerFrameEntry(', '\nfunction scheduleDrivePendingDrain'));
}
parts.push(extract('async function drainDriveSwitchPending(', '\n// General/nhentai page flip'));
parts.push(extract('async function maybeAutoStart(',
  '\n// ---------------------------------------------------------------- message router'));
const code = parts.join('\n');

const A = 'fileAAAAAA01';
const B = 'fileBBBBBB02';
const C = 'fileCCCCCC03';
const src = (id) => 'https://lh3.googleusercontent.com/u/0/d/' + id;
const claim = (id) => 'https://drive.google.com/drive/folders/f1#pic=' + encodeURIComponent(src(id));
const folder = 'https://drive.google.com/drive/folders/f1';
const page = (n) => 'https://nhentai.net/g/123/' + n + '/';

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
    chrome: { tabs: {
      get: async () => ({ id: 1, url: state.tabUrl || folder, active: true }),
      sendMessage: async (tabId, msg, opts) => {
        state.calls.push({ msg, frameId: opts && opts.frameId });
        return state.handler(msg, opts && opts.frameId);
      },
    } },
    withTimeout: (p) => p,
    MSG_TIMEOUT_MS: 1000,
    DATA_TIMEOUT_MS: 1000,
    MSG: { RENDER: 'ct/render' },
    driveSwitchPending: state.pending || new Map(),
    driveViewerFrames: state.viewerFrames || new Map(),
    lastDriveFileId: state.lastDriveFileId || new Map(),
    autoFired: state.autoFired || new Map(),
    autoStartPending: new Map(),
    navIdentityOf: (u) => String(u || ''),
    queueDriveSwitchPending: (tabId, source, claimUrl, picId) => {
      state.events.push('queue-pending:' + (picId || ''));
      (state.pending || new Map()).set(tabId, { source, claimUrl, picId, at: Date.now() });
    },
    queueGeneralSwitchPending: () => { state.events.push('queue-general'); },
    scheduleDrivePendingDrain: () => { state.events.push('schedule-drain'); },
    findLiveRunOnTab: () => null,
    foregroundRunState: () => ({ other: false }),
    getSettings: async () => ({ extensionEnabled: true, autoTranslateOnLoad: false, allowAllSites: true, siteWhitelist: [] }),
    hostOf: (u) => { try { return new URL(u).hostname; } catch { return ''; } },
    isSiteAllowed: () => true,
    ensureContent: async () => true,
    askLiveUrl: async () => null,
    checkCancelled: () => {},
    DRIVE_PENDING_MAX_MS: 600000,
  };
  // Drain calls maybeAutoStart: the extracted real one would run the
  // whole gate; a recorder dep is shadowed by the extracted function,
  // so drain tests instead assert via the auto-off gate outcome below.
  const names = Object.keys(deps);
  const fn = new Function(...names, code +
    '\nreturn { drivePreviewLive, drainDriveSwitchPending, maybeAutoStart' +
    (branch ? '' : ', cancelPreOnSwitch, sendRender') + ' };');
  return fn(...names.map((n) => deps[n]));
}

// --- 1. known-id closed retained viewer is not live (branch) ---
if (branch) {
  const mk = (viewer, top) => {
    const state = {
      events: [], calls: [],
      viewerFrames: new Map([[1, { frameId: 7, picId: B }]]),
      handler: (msg, frameId) => {
        if (msg.type === 'ct/drive-viewer-live') return viewer;
        if (msg.type === 'ct/drive-current-picture') return top;
        return null;
      },
    };
    return makeSandbox(state).drivePreviewLive(1, { url: folder }, B);
  };
  check('known-id closed retained viewer: not live',
    await mk({ ok: true, picId: B, open: false },
      { ok: true, id: '', viewer: false, open: false }) === false);
  check('known-id closed viewer, top silent: not live',
    await mk({ ok: true, picId: B, open: false }, null) === false);
  check('known-id open viewer: live',
    await mk({ ok: true, picId: B, open: true },
      { ok: true, id: '', viewer: false, open: false }) === true);
  check('known-id viewer zero-size but top iframe open on it: live',
    await mk({ ok: true, picId: B, open: false },
      { ok: true, id: B, viewer: true, open: true }) === true);
  check('known-id different picture open: not live',
    await mk({ ok: true, picId: C, open: true },
      { ok: true, id: C, viewer: true, open: true }) === false);
}

// --- 2. token pending drain waits for same-tab Drive pre ---
{
  // Pending picId unknown (token), pre job running for B on this tab.
  // Drain must schedule a retry, never start the foreground auto
  // (which the auto-off gate would report as a settings read; the
  // blocker path returns before any maybeAutoStart call).
  let settingsRead = false;
  const state = {
    events: [], calls: [],
    job: { drive: true, sourceTabId: 1, url: src(B), sourceUrl: claim(A), runId: 'pre1' },
    pending: new Map([[1, { source: 'content:drive-viewer', claimUrl: claim(B), picId: '', at: Date.now() }]]),
    lastDriveFileId: new Map([[1, B]]),
    viewerFrames: new Map([[1, { frameId: 7, picId: B }]]),
    handler: (msg, frameId) => {
      if (msg.type === 'ct/drive-viewer-live') return { ok: true, picId: '', open: true };
      if (msg.type === 'ct/drive-current-picture') {
        return frameId === 7
          ? { ok: true, id: '', viewer: true, open: true }
          : { ok: true, id: '', viewer: true, open: true };
      }
      return null;
    },
  };
  const sb = makeSandbox(state);
  await sb.drainDriveSwitchPending(1);
  check('token pending: drain waits for pre (retry scheduled)',
    state.events.includes('schedule-drain'));
  check('token pending: pending kept for pre-finish drain',
    state.pending.has(1));
  void settingsRead;
}
{
  // Known-id pending for a DIFFERENT picture than the pre target
  // still drains (blocker is same-picture / unknown only): it reaches
  // maybeAutoStart, whose auto-off gate returns without scheduling.
  const state = {
    events: [], calls: [],
    job: { drive: true, sourceTabId: 1, url: src(B), sourceUrl: claim(A), runId: 'pre1' },
    pending: new Map([[1, { source: 'content:drive-viewer', claimUrl: claim(C), picId: C, at: Date.now() }]]),
    lastDriveFileId: new Map([[1, C]]),
    viewerFrames: new Map([[1, { frameId: 7, picId: C }]]),
    handler: (msg, frameId) => {
      if (msg.type === 'ct/drive-viewer-live') return { ok: true, picId: C, open: true };
      if (msg.type === 'ct/drive-current-picture') {
        return { ok: true, id: C, viewer: true, open: true };
      }
      return null;
    },
  };
  const sb = makeSandbox(state);
  await sb.drainDriveSwitchPending(1);
  check('known different pending: drains past pre blocker',
    !state.events.includes('schedule-drain'));
}

// --- 3. early Drive gate: joining run cancelled before pre ---
{
  const runs = new Map([
    ['pre1', { tabId: null, drivePre: true, cancelled: false }],
    ['join', { tabId: 1, auto: false, picId: B, pageUrl: claim(B), cancelled: false }],
    ['other', { tabId: 1, auto: false, picId: A, pageUrl: claim(A), cancelled: false }],
  ]);
  const state = {
    events: [], calls: [], runs,
    job: { drive: true, sourceTabId: 1, url: src(B), sourceUrl: claim(A), runId: 'pre1' },
    handler: () => null,
  };
  const sb = makeSandbox(state);
  await sb.maybeAutoStart(1, { id: 1, url: claim(C), active: true }, 'content:drive-viewer', false);
  check('early gate: joining manual cancelled before pre',
    state.events[0] === 'cancel:join' && state.events[1] === 'pre');
  check('early gate: other-picture run untouched', runs.get('other').cancelled === false);
}

// --- 4. general/nhentai switch: joining run cancelled before pre ---
{
  const runs = new Map([
    ['pre1', { tabId: null, drivePre: false, cancelled: false }],
    ['join', { tabId: 1, auto: true, pageUrl: page(2), tabUrl: page(2), cancelled: false }],
    ['joinManual', { tabId: 1, auto: false, pageUrl: '', tabUrl: page(2), cancelled: false }],
    ['source', { tabId: 1, auto: false, pageUrl: '', tabUrl: page(1), cancelled: false }],
    ['otherTab', { tabId: 2, auto: true, pageUrl: page(2), tabUrl: page(2), cancelled: false }],
  ]);
  const state = {
    events: [], calls: [], runs, tabUrl: page(3),
    job: { drive: false, sourceTabId: 1, url: page(2), sourceUrl: page(1), runId: 'pre1' },
    handler: () => null,
  };
  const sb = makeSandbox(state);
  if (branch) {
    await sb.maybeAutoStart(1, { id: 1, url: page(3), active: true }, 'content:url-change', false);
  } else {
    sb.cancelPreOnSwitch(1, page(3), 'content:url-change');
  }
  check('general switch: joining runs cancelled before pre',
    runs.get('join').cancelled === true && runs.get('joinManual').cancelled === true &&
    state.events.indexOf('pre') > state.events.indexOf('cancel:join') &&
    state.events.indexOf('pre') > state.events.indexOf('cancel:joinManual'));
  check('general switch: source/other-tab runs untouched',
    runs.get('source').cancelled === false && runs.get('otherTab').cancelled === false);
}
{
  // Queued page itself: nothing cancelled. Source page switch-back
  // (round4 A1): pre kept, joining run for the left page cancelled.
  for (const target of [page(2), page(1)]) {
    const runs = new Map([
      ['join', { tabId: 1, auto: true, pageUrl: page(2), tabUrl: page(2), cancelled: false }],
    ]);
    const state = {
      events: [], calls: [], runs, tabUrl: target,
      job: { drive: false, sourceTabId: 1, url: page(2), sourceUrl: page(1), runId: 'pre1' },
      handler: () => null,
    };
    const sb = makeSandbox(state);
    if (branch) await sb.maybeAutoStart(1, { id: 1, url: target, active: true }, 'content:url-change', false);
    else sb.cancelPreOnSwitch(1, target, 'content:url-change');
    check('general switch-back ' + target + ': pre kept, joining ' +
        (target === page(2) ? 'kept (queued)' : 'cancelled (source)'),
      !state.events.includes('pre') &&
      runs.get('join').cancelled === (target !== page(2)));
  }
}

// --- 5. main sendRender keeps tap frame, Drive id, preview closed ---
if (!branch) {
  const state = {
    events: [], calls: [],
    viewerFrames: new Map(),
    handler: (msg) => {
      if (msg.type === 'ct/drive-current-picture') {
        return { ok: true, id: '', viewer: false, open: false };
      }
      if (msg.type === 'ct/render') return { ok: true, replaced: true };
      return null;
    },
  };
  const sb = makeSandbox(state);
  await sb.sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: src(B), uid: 'u1', frameId: 5 });
  const render = state.calls.find((c) => c.msg.type === 'ct/render');
  check('tap frame: render targeted to tap frame, not frame 0',
    !!render && render.frameId === 5 && render.msg.targetedFrame === true);
  // No tap frame + closed preview: grid/top frame as before.
  const state2 = {
    events: [], calls: [], viewerFrames: new Map(),
    handler: state.handler,
  };
  await makeSandbox(state2).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: src(B), uid: 'u1' });
  const render2 = state2.calls.find((c) => c.msg.type === 'ct/render');
  check('no tap frame: render to top frame as before',
    !!render2 && render2.frameId === 0);
  // Tap frame refuses (closed retained viewer): top copy confirms.
  const state3 = {
    events: [], calls: [], viewerFrames: new Map(),
    handler: (msg, frameId) => {
      if (msg.type === 'ct/drive-current-picture') {
        return { ok: true, id: '', viewer: false, open: false };
      }
      if (msg.type === 'ct/render') {
        return frameId === 5
          ? { ok: false, error: 'stale Drive viewer frame' }
          : { ok: true, replaced: true };
      }
      return null;
    },
  };
  await makeSandbox(state3).sendRender(1, 'run1', 'replace', 'data:,', 10, 10, [], {}, false,
    { srcUrl: src(B), uid: 'u1', frameId: 5 });
  const renders3 = state3.calls.filter((c) => c.msg.type === 'ct/render');
  check('tap frame refused: falls back to top frame',
    renders3.length === 2 && renders3[0].frameId === 5 && renders3[1].frameId === 0);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
