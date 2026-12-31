// Round-7 HIGH C (branch, models):
// C1 Persisted Hayai/Distil give-up/inflight dropped on SW
//    restart (restore gate excluded optional groups).
// C2 Sticky modelsError never recovered when models finished.
// C3 Hayai required queue resurrected under ja/en/zh (queue
//    restart + delete aftermath).
// C4 Inpaint delete after OCR failed current picture;
//    detector + pre-translate twins.
// C5 Inpaint trigger delayed in ensureMlHost resurrected
//    after delete under skip-inpaint.
// Run: node hidden-audit/round7-c-test.mjs
import { readFileSync } from 'node:fs';
import { hayaiQueuedRestartWanted, deletedDuringEnsureAbort } from '../src/shared/model-specs.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HAY = 'ocr-hayai-prefill-int4';
const DIS = 'ocr-distil-u8s8';
const BAB = 'ocr-baberu-vision-v12';

// ---------- pure decisions ----------
check('C3 required Hayai queue wanted only ko/auto, manual always',
  hayaiQueuedRestartWanted({ kind: 'required', sourceLang: 'ko' }) === true &&
  hayaiQueuedRestartWanted({ kind: 'required', sourceLang: 'auto' }) === true &&
  ['ja', 'en', 'zh-CN', 'zh-TW'].every((l) =>
    hayaiQueuedRestartWanted({ kind: 'required', sourceLang: l }) === false) &&
  hayaiQueuedRestartWanted({ kind: 'manual', sourceLang: 'ja' }) === true &&
  hayaiQueuedRestartWanted({ kind: 'manual-retry', sourceLang: 'en' }) === true);
check('C5 ensure-gate abort: not-required Baberu/inpaint only, delete proof required',
  deletedDuringEnsureAbort({ group: 'inpaint', genChanged: true, includeInpaint: false }) === true &&
  deletedDuringEnsureAbort({ group: 'inpaint', deleteInProgress: true, includeInpaint: false }) === true &&
  deletedDuringEnsureAbort({ group: 'inpaint', genChanged: true, includeInpaint: true }) === false &&
  deletedDuringEnsureAbort({ group: 'inpaint', includeInpaint: false }) === false &&
  deletedDuringEnsureAbort({ group: 'ocr-baberu', genChanged: true, includeBaberu: false }) === true &&
  deletedDuringEnsureAbort({ group: 'ocr-baberu', genChanged: true, includeBaberu: true }) === false &&
  deletedDuringEnsureAbort({ group: 'detector', genChanged: true }) === false);
check('C2/C4 wiring: sticky presence clear, inpaint ensure+retry, detector+pre retry',
  sw.includes('const stickyError = onlyInpaint ? inpaintError : modelsError;') &&
  sw.includes('Models finished downloading after the earlier wait failed') &&
  sw.includes('await ensureModels(true);\n        parProgress') &&
  sw.includes('Inpaint model deleted during inpaint — re-downloading') &&
  sw.includes('Detector deleted during detection — re-downloading') &&
  sw.includes("preGroupMissing('detector')") &&
  sw.includes("preGroupMissing('inpaint')") &&
  sw.includes('callPreInpaintMl') && sw.includes('callInpaintMl'));

// ---------- worker simulation ----------
function makeApi(S) {
  const code = [
    extract(sw, 'async function restoreModelDownloadInflight()', '\n// 2.4.30 (A-D8)'),
    extract(sw, 'async function restoreModelDownloadGaveUp()', '\n// 2.4.41 (round 2'),
    extract(sw, 'function clearModelDownloadStateForGroup(', '\n// Fire-and-forget one file'),
    extract(sw, 'function triggerModelDownload(', '\n// 2.4.30 (A-D6)'),
    extract(sw, 'function dropQueuedRestart(', '\nfunction clearHayaiManualRestartForGroup'),
    extract(sw, 'async function maybeRestartPendingHayai(', '\nasync function restoreHayaiManualRestart'),
    extract(sw, 'async function deleteModelGroupAndRestart(', '\nfunction enqueueModelDelete'),
  ].join('\n');
  const preamble = `
    const MODEL_GROUPS = [
      { id: 'detector', files: [{ id: 'detector' }] },
      { id: 'inpaint', files: [{ id: 'inpaint' }] },
      { id: 'ocr-baberu', files: [{ id: '${BAB}' }] },
      { id: 'ocr-distil', files: [{ id: '${DIS}' }] },
      { id: 'ocr-hayai', files: [{ id: '${HAY}' }] },
    ];
    const MSG = { ML_RESET: 'ml-reset', ML_DOWNLOAD: 'ml-download' };
    const MODEL_DL_INFLIGHT_KEY = 'ctModelDlInflight';
    const MODEL_DL_GAVEUP_KEY = 'ctModelDlGaveUp';
    const MODEL_DL_GAVEUP_TTL_MS = 24 * 60 * 60 * 1000;
    const MODEL_DOWNLOAD_STALL_MS = 180000;
    let hayaiDeletedCached = false;
    let baberuDeleteGeneration = 0;
    let hayaiDeleteGeneration = 0;
    let detectorDeleteGeneration = 0;
    let inpaintDeleteGeneration = 0;
    let modelDownloadAttemptSeq = 0;
    let modelDownloadInflightRestore = null;
    const modelDownloadErrors = new Map();
    const modelDownloadGaveUp = new Map();
    const modelDownloadInflight = new Map();
    const modelDownloadLiveAttempts = new Map();
    const modelDownloadCompleted = new Set();
    const modelByteProgress = new Map();
    const modelWatchdogRestarts = new Map();
    const modelWatchdogProgress = new Map();
    const modelDeleteInProgress = new Map();
    const modelDeleteDoomedAttempts = new Map();
    const hayaiManualRestartPending = new Set();
    const hayaiManualRestartKind = new Map();
    const chrome = { storage: { local: {
      get: async (k) => ({ [k]: S.store[k] }),
      set: async (o) => { Object.assign(S.store, o); },
      remove: async (k) => { delete S.store[k]; },
    } } };
    const diagPush = () => {};
    const ensureModelWatchdog = () => {};
    const persistModelDownloadInflight = () => {};
    const persistModelDownloadGaveUp = () => {};
    const persistHayaiManualRestart = () => {};
    const modelDownloadAttemptLive = () => false;
    const modelDownloadLastActive = (m) => (m && m.startedAt) || 0;
    const recordModelDownloadError = (id, e) => { S.recorded.push([id, String(e && e.message)]); };
    const hayaiDeletedOptOut = async () => !!S.optOut;
    const setHayaiDeletedOptOut = async (v) => { S.optOut = !!v; };
    const getSettings = async () => ({ sourceLang: S.sourceLang });
    const includeOptionalModels = async () => S.opt;
    const ensureMlHost = () => S.ensureGate;
    const callMl = async (m) => { S.mlCalls.push(m); return {}; };
    const deleteModelGroup = async () => {};
    const modelDeleteGuardRelease = () => {};
    const markDeleteDoomedAttempts = () => {};
    const downloadAllMissingModels = async (source, groups) => { S.downloadAll.push([source, groups]); return { started: [], skippedGaveUp: [] }; };
    const modelGroupForFile = (id) => id === 'detector' ? 'detector' : id === 'inpaint' ? 'inpaint'
      : String(id).startsWith('ocr-hayai-') ? 'ocr-hayai'
      : String(id).startsWith('ocr-baberu-') ? 'ocr-baberu'
      : String(id).startsWith('ocr-distil-') ? 'ocr-distil' : null;
    const getModelDownloadState = async (opts = {}) => {
      // Mirror the real gate: Hayai/Distil excluded unless included.
      const missing = S.missing.filter((id) => {
        const g = modelGroupForFile(id);
        if (Array.isArray(opts.onlyGroups) && !opts.onlyGroups.includes(g)) return false;
        if (g === 'ocr-hayai' && !opts.includeHayai) return false;
        if (g === 'ocr-distil' && !opts.includeDistil) return false;
        return true;
      }).map((id) => ({ id, group: modelGroupForFile(id) }));
      return { missing, files: [] };
    };
    const hayaiDeleteAutoRestart = (l) => l === 'ko';
    const hayaiQueuedRestartWanted = ${hayaiQueuedRestartWanted.toString()};
    const deletedDuringEnsureAbort = ${deletedDuringEnsureAbort.toString()};
    const queuedRestartSettleWanted = () => true;
  `;
  const api = new Function('S', preamble + code + `
    return { restoreModelDownloadInflight, restoreModelDownloadGaveUp,
      triggerModelDownload, maybeRestartPendingHayai, deleteModelGroupAndRestart,
      modelDownloadInflight, modelDownloadGaveUp,
      hayaiManualRestartPending, hayaiManualRestartKind,
      bumpInpaintGen: () => { inpaintDeleteGeneration++; },
      bumpBaberuGen: () => { baberuDeleteGeneration++; } };
  `)(S);
  return api;
}
const freshS = () => ({
  store: {}, missing: [], optOut: false, sourceLang: 'ja',
  opt: { includeBaberu: true, includeInpaint: true },
  ensureGate: Promise.resolve(), mlCalls: [], downloadAll: [], recorded: [],
});

// C1: persisted Hayai+Distil inflight/give-up survive restart restore
{
  const S = freshS();
  S.missing = [HAY, DIS, 'inpaint'];
  S.store.ctModelDlInflight = { [HAY]: 111, [DIS]: 222, inpaint: 333, detector: 444 };
  S.store.ctModelDlGaveUp = {
    [HAY]: { reason: 'x', permanent: true, at: Date.now() },
    [DIS]: { reason: 'y', permanent: false, at: Date.now() },
    detector: { reason: 'done-file', permanent: true, at: Date.now() },
  };
  const api = makeApi(S);
  await api.restoreModelDownloadInflight();
  await api.restoreModelDownloadGaveUp();
  check('C1 restore keeps missing Hayai/Distil inflight+give-up, drops completed',
    api.modelDownloadInflight.has(HAY) && api.modelDownloadInflight.has(DIS) &&
    api.modelDownloadInflight.has('inpaint') && !api.modelDownloadInflight.has('detector') &&
    api.modelDownloadGaveUp.has(HAY) && api.modelDownloadGaveUp.has(DIS) &&
    !api.modelDownloadGaveUp.has('detector'));
}

// C3: required queue drops under ja, restarts under ko; manual restarts under ja
for (const [kind, lang, want] of [
  ['required', 'ja', false], ['required', 'en', false], ['required', 'zh-CN', false],
  ['required', 'ko', true], ['required', 'auto', true], ['manual', 'ja', true],
]) {
  const S = freshS();
  S.missing = [HAY]; S.sourceLang = lang;
  const api = makeApi(S);
  api.hayaiManualRestartPending.add(HAY);
  api.hayaiManualRestartKind.set(HAY, kind);
  await api.maybeRestartPendingHayai(HAY);
  await sleep(10);
  const started = S.mlCalls.some((m) => m.fileId === HAY);
  check(`C3 queue ${kind} under ${lang} ${want ? 'restarts' : 'drops'}`,
    started === want && (want || !api.hayaiManualRestartPending.has(HAY)));
}
// C3 aftermath: required queue + ja = no resurrect, opt-out stands, queue dropped
{
  const S = freshS();
  S.sourceLang = 'ja';
  const api = makeApi(S);
  api.hayaiManualRestartPending.add(HAY);
  api.hayaiManualRestartKind.set(HAY, 'required');
  await api.deleteModelGroupAndRestart('ocr-hayai');
  check('C3 aftermath required+ja: no download, opt-out stands, queue dropped',
    S.downloadAll.length === 0 && S.optOut === true &&
    !api.hayaiManualRestartPending.has(HAY));
}
{
  const S = freshS();
  S.sourceLang = 'ko';
  const api = makeApi(S);
  api.hayaiManualRestartPending.add(HAY);
  api.hayaiManualRestartKind.set(HAY, 'required');
  await api.deleteModelGroupAndRestart('ocr-hayai');
  check('C3 aftermath required+ko: re-downloads',
    S.downloadAll.length === 1 && S.downloadAll[0][0] === 'korean-selected');
}

// C5: inpaint trigger delayed in ensure, delete lands, skip-on = abort;
// skip-off (required) = proceeds; Baberu twin unchanged
for (const [fileId, bump, opt, wantStart, name] of [
  ['inpaint', 'bumpInpaintGen', { includeInpaint: false, includeBaberu: true }, false, 'inpaint skip-on aborts'],
  ['inpaint', 'bumpInpaintGen', { includeInpaint: true, includeBaberu: true }, true, 'inpaint required proceeds'],
  [BAB, 'bumpBaberuGen', { includeInpaint: true, includeBaberu: false }, false, 'baberu ko aborts'],
]) {
  const S = freshS();
  S.opt = opt;
  let release;
  S.ensureGate = new Promise((r) => { release = r; });
  const api = makeApi(S);
  const p = api.triggerModelDownload(fileId);
  api[bump]();
  release();
  await p.catch(() => {});
  await sleep(10);
  const started = S.mlCalls.some((m) => m.type === 'ml-download' && m.fileId === fileId);
  check('C5 ' + name, started === wantStart);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
