// Round-6 HIGH C (branch, models):
// C1 Detector/inpaint delete stranded required models: no
//    aftermath, no GET_MODELS heal, no mid-run recheck.
// C2 Watchdog/wait bypassed a persisted give-up after SW
//    restart (no error record restored with it).
// C3 Baberu trigger delayed in ensureMlHost resurrected after
//    a delete under explicit Korean (no opt-out to re-read).
// C4 Hayai group manual retry during delete lost its
//    permanent-clear (aftermath downgraded to korean-selected).
// C5 Baberu delete during waitForModels: tombstone threw the
//    current picture instead of re-waiting.
// Run: node hidden-audit/round6-c-test.mjs
import { readFileSync } from 'node:fs';
import {
  requiredModelHealWanted, requiredTombstoneClearable,
  requiredRestartWanted, waitTombstoneRewaitWanted,
  queuedRestartSettleWanted, hayaiManualRestartWanted, hayaiWaitGiveUpAction,
  hayaiQueuedRestartWanted, deletedDuringEnsureAbort,
} from '../src/shared/model-specs.js';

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
const BAB = 'ocr-baberu-vision-v12';
const HAY = 'ocr-hayai-prefill-int4';
const TOMB = (id) => 'download cancelled: ' + id + ' was deleted during download';
const PERM = 'model file not found on Hugging Face';

// ---------- pure decisions ----------
check('C1 heal: stranded detector/inpaint heal, gave-up/genuine-error do not',
  requiredModelHealWanted({ required: true, files: [{ }] }) === true &&
  requiredModelHealWanted({ required: false, files: [{}] }) === false &&
  requiredModelHealWanted({ required: true, deleteInProgress: true, files: [{}] }) === false &&
  requiredModelHealWanted({ required: true, files: [{ gaveUp: true }] }) === false &&
  requiredModelHealWanted({ required: true, files: [{ gaveUp: true, tombstoneGaveUp: true, hasError: true, tombstoneError: true }] }) === true &&
  requiredModelHealWanted({ required: true, files: [{ downloading: true }] }) === false);
check('C1 tombstone clearable: required groups on heal/manual, not automatic, not skip-inpaint heal',
  requiredTombstoneClearable({ group: 'detector', reason: TOMB('detector'), source: 'models-heal' }) === true &&
  requiredTombstoneClearable({ group: 'inpaint', reason: TOMB('inpaint'), source: 'models-heal', includeInpaint: true }) === true &&
  requiredTombstoneClearable({ group: 'inpaint', reason: TOMB('inpaint'), source: 'models-heal', includeInpaint: false }) === false &&
  requiredTombstoneClearable({ group: 'inpaint', reason: TOMB('inpaint'), source: 'manual', includeInpaint: false }) === true &&
  requiredTombstoneClearable({ group: 'detector', reason: TOMB('detector'), source: 'run' }) === false &&
  requiredTombstoneClearable({ group: 'detector', reason: PERM, source: 'manual' }) === false);
check('C1 restart queue: doomed proof required for detector/inpaint too',
  requiredRestartWanted({ group: 'detector', source: 'models-heal', blocked: true, deleteDoomed: true }) === true &&
  requiredRestartWanted({ group: 'detector', source: 'models-heal', blocked: true }) === false &&
  requiredRestartWanted({ group: 'inpaint', source: 'models-heal', includeInpaint: false, blocked: true, deleteDoomed: true }) === false &&
  requiredRestartWanted({ group: 'inpaint', source: 'manual', includeInpaint: false, blocked: true, deleteDoomed: true }) === true);
check('C4 queue/settle provenance: manual retry queues without opt-out, settle keeps permanent-clear',
  hayaiManualRestartWanted({ explicitWant: true, wasDeleted: false, group: 'ocr-hayai', blocked: true, manualRetry: true }) === true &&
  hayaiManualRestartWanted({ explicitWant: true, wasDeleted: false, group: 'ocr-hayai', blocked: true }) === false &&
  queuedRestartSettleWanted({ errorReason: PERM, gaveUpReason: PERM, manualRetry: true }) === true &&
  queuedRestartSettleWanted({ errorReason: PERM, gaveUpReason: PERM }) === false);
check('C5 wait rewait: required tombstone only',
  waitTombstoneRewaitWanted({ group: 'ocr-baberu', errorReason: TOMB(BAB), includeBaberu: true }) === true &&
  waitTombstoneRewaitWanted({ group: 'ocr-baberu', gaveUpReason: TOMB(BAB), includeBaberu: true }) === true &&
  waitTombstoneRewaitWanted({ group: 'ocr-baberu', errorReason: TOMB(BAB), includeBaberu: false }) === false &&
  waitTombstoneRewaitWanted({ group: 'detector', errorReason: TOMB('detector') }) === true &&
  waitTombstoneRewaitWanted({ group: 'inpaint', errorReason: TOMB('inpaint'), includeInpaint: false }) === false &&
  waitTombstoneRewaitWanted({ group: 'ocr-baberu', errorReason: PERM, includeBaberu: true }) === false);
check('C1 heal/recheck wiring in worker source',
  sw.includes("for (const healGroup of ['detector', 'inpaint', 'ocr-baberu'])") &&
  sw.includes('detectorDeleteGeneration !== modelsDetectorDeleteGen') &&
  sw.includes('inpaintDeleteGeneration !== modelsInpaintDeleteGen'));

// ---------- worker simulation ----------
function makeApi(S) {
  const code = [
    extract(sw, 'function isPermanentModelDownloadError(', '\nfunction isTransientModelDownloadError'),
    extract(sw, 'function modelRestartDecision(', '\n// Live bytes for a file'),
    extract(sw, 'function clearModelDownloadStateForGroup(', '\n// Fire-and-forget one file'),
    extract(sw, 'function triggerModelDownload(', '\n// 2.4.30 (A-D6): the Distil'),
    extract(sw, 'const modelDeleteInProgress', '\n// Effective Hayai use'),
    extract(sw, 'async function downloadAllMissingModels(', '\n// Wait until all models'),
    extract(sw, 'async function waitForModels(', '\n// Model-download watchdog'),
    extract(sw, 'async function modelWatchdogTick(', '\n// 2.3.4: the watchdog alarm'),
  ].join('\n');
  const store = S.store;
  const chrome = { storage: { local: {
    get: async (k) => ({ [k]: store[k] }),
    set: async (o) => { Object.assign(store, o); },
    remove: async (k) => { delete store[k]; },
  } } };
  const preamble = `
    const MODEL_GROUPS = [
      { id: 'detector', files: [{ id: 'detector' }] },
      { id: 'inpaint', files: [{ id: 'inpaint' }] },
      { id: 'ocr-baberu', files: [{ id: '${BAB}' }] },
      { id: 'ocr-distil', files: [{ id: 'ocr-distil-u8s8' }] },
      { id: 'ocr-hayai', files: [{ id: '${HAY}' }] },
    ];
    const MSG = { ML_RESET: 'ml-reset', ML_DOWNLOAD: 'ml-download' };
    const MODEL_DOWNLOAD_STALL_MS = 180000;
    const MODEL_DOWNLOAD_WAIT_MS = 60000;
    const MODEL_MAX_RESTARTS = 3;
    const MODEL_NETWORK_BACKOFF_MS = 30000;
    const MODEL_TRANSIENT_BACKOFF_MS = 180000;
    const isNetworkModelDownloadError = () => false;
    const isTransientModelDownloadError = () => false;
    let hayaiDeletedCached = false;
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
    const runs = new Map();
    const diagPush = () => {};
    const ensureModelWatchdog = () => {};
    const clearModelWatchdog = () => {};
    const sweepStaleRuns = () => {};
    const isCancelled = () => false;
    const setProgress = () => {};
    const persistModelDownloadGaveUp = () => {};
    const persistModelDownloadInflight = () => {};
    const modelDownloadAttemptLive = (id) => S.live.has(id) || modelDownloadLiveAttempts.has(id);
    const modelDownloadLastActive = (i) => (i && (i.lastProgressAt || i.startedAt)) || 0;
    const modelLiveLoaded = (id, loaded) => loaded;
    const recordModelDownloadError = (id, e) => {
      if (modelDownloadCompleted.has(id)) return;
      modelDownloadErrors.set(id, { error: String((e && e.message) || e), at: Date.now() });
    };
    const getSettings = async () => { if (S.onGetSettings) { const f = S.onGetSettings; S.onGetSettings = null; f(api); } return { sourceLang: S.sourceLang, bypassInpaint: S.bypassInpaint }; };
    const hayaiDeletedOptOut = async () => S.hayaiDeleted;
    const setHayaiDeletedOptOut = async (v) => { S.hayaiDeleted = !!v; hayaiDeletedCached = !!v; };
    const includeDistilModels = async () => false;
    const includeHayaiModels = async () => S.sourceLang === 'ko' || S.sourceLang === 'auto';
    const includeOptionalModels = async () => ({
      sourceLang: S.sourceLang, includeDistil: false,
      includeHayai: S.sourceLang === 'ko' || (S.sourceLang === 'auto' && !S.hayaiDeleted),
      includeBaberu: S.sourceLang !== 'ko', includeInpaint: !S.bypassInpaint,
    });
    const getModelDownloadState = async (opts = {}) => {
      const files = MODEL_GROUPS.flatMap((g) => g.files.map((f) => ({
        id: f.id, group: g.id, done: !S.missing.has(f.id),
        started: S.started.has(f.id), loaded: 0, bytes: 100,
      })));
      const gated = files.filter((f) =>
        (!Array.isArray(opts.onlyGroups) || opts.onlyGroups.includes(f.group)) &&
        (opts.includeDistil || f.group !== 'ocr-distil') &&
        (opts.includeHayai || f.group !== 'ocr-hayai') &&
        (opts.includeBaberu !== false || f.group !== 'ocr-baberu') &&
        (opts.includeInpaint !== false || f.group !== 'inpaint'));
      const missing = gated.filter((f) => !f.done);
      return { files, missing, totalBytes: gated.length * 100, loadedBytes: 0 };
    };
    const ensureMlHost = async () => { if (S.ensureMs) await sleep(S.ensureMs); };
    const callMl = async (msg) => {
      if (msg.type === MSG.ML_DOWNLOAD) {
        S.downloaded.push(msg.fileId);
        S.missing.delete(msg.fileId);
        S.started.delete(msg.fileId);
      }
      return {};
    };
    const deleteModelGroup = async (groupId) => {
      const g = MODEL_GROUPS.find((x) => x.id === groupId);
      for (const f of (g && g.files) || []) { S.missing.add(f.id); S.started.delete(f.id); }
    };
  `;
  const api = new Function('S', 'chrome', 'sleep',
    'hayaiManualRestartWanted', 'requiredTombstoneClearable', 'requiredRestartWanted',
    'manualGroupDownloadRetry', 'queuedRestartSettleWanted', 'waitTombstoneRewaitWanted',
    'hayaiQueuedRestartWanted', 'deletedDuringEnsureAbort',
    'hayaiDeleteAutoRestart', 'hayaiWaitGiveUpAction',
    preamble + code + `
    return { downloadAllMissingModels, waitForModels, modelWatchdogTick,
      triggerModelDownload, enqueueModelDelete, deleteModelGroupAndRestart,
      maybeRestartPendingHayai, queueHayaiManualRestart, modelDeleteGuardAdd,
      modelDeleteGuardRelease, modelRestartDecision,
      modelDownloadErrors, modelDownloadGaveUp, modelDownloadInflight,
      hayaiManualRestartPending, hayaiManualRestartKind,
      bumpBaberuGen: () => { baberuDeleteGeneration++; } };
  `)(S, chrome, sleep,
    hayaiManualRestartWanted, requiredTombstoneClearable, requiredRestartWanted,
    (o) => o.source === 'manual' && Array.isArray(o.groupIds) && o.groupIds.includes(o.group),
    queuedRestartSettleWanted, waitTombstoneRewaitWanted,
    hayaiQueuedRestartWanted, deletedDuringEnsureAbort,
    (lang) => lang === 'ko', hayaiWaitGiveUpAction);
  return api;
}
const fresh = (over = {}) => ({
  store: {}, missing: new Set(), started: new Set(), live: new Set(),
  downloaded: [], sourceLang: 'ja', bypassInpaint: false,
  hayaiDeleted: false, ensureMs: 0, onGetSettings: null, ...over,
});

// C1 aftermath: detector + inpaint (skip off) re-download; skip on does not.
{
  const S = fresh({ missing: new Set() });
  const api = makeApi(S);
  await api.enqueueModelDelete('detector');
  await sleep(10);
  check('C1 aftermath: detector delete re-downloads', S.downloaded.includes('detector'));
  await api.enqueueModelDelete('inpaint');
  await sleep(10);
  check('C1 aftermath: inpaint delete re-downloads (skip-inpaint off)', S.downloaded.includes('inpaint'));
}
{
  const S = fresh({ bypassInpaint: true });
  const api = makeApi(S);
  await api.enqueueModelDelete('inpaint');
  await sleep(10);
  check('C1 aftermath: inpaint delete under skip-inpaint does not re-download',
    !S.downloaded.includes('inpaint') && S.missing.has('inpaint'));
}

// C2 watchdog + wait: persisted give-up, no error record.
{
  const S = fresh({ missing: new Set(['detector']) });
  const api = makeApi(S);
  api.modelDownloadGaveUp.set('detector', { reason: PERM, permanent: true, at: Date.now() });
  await api.modelWatchdogTick();
  check('C2 watchdog: persisted give-up without error is not restarted',
    !S.downloaded.includes('detector'));
  let threw = '';
  try {
    await api.waitForModels(1, false, false, undefined,
      { sourceLang: 'ja', includeBaberu: true, includeInpaint: true });
  } catch (e) { threw = String(e.message || e); }
  check('C2 wait: persisted give-up without error throws, no restart',
    threw.includes('not found') && !S.downloaded.includes('detector'));
}

// C3 Baberu delayed ensure + delete under ko: no resurrect.
//    Still required (ja): the attempt is the re-download.
{
  const S = fresh({ sourceLang: 'ko', missing: new Set([BAB]), ensureMs: 40 });
  const api = makeApi(S);
  const p = api.triggerModelDownload(BAB);
  await sleep(10);
  await api.deleteModelGroupAndRestart('ocr-baberu');
  await p.catch(() => {});
  await sleep(10);
  check('C3 Baberu: delete during ensure under ko does not resurrect',
    !S.downloaded.includes(BAB) && S.missing.has(BAB));
}
{
  const S = fresh({ sourceLang: 'ja', missing: new Set([BAB]), ensureMs: 40 });
  const api = makeApi(S);
  const p = api.triggerModelDownload(BAB);
  await sleep(10);
  api.bumpBaberuGen();
  await p.catch(() => {});
  await sleep(10);
  check('C3 Baberu: still-required attempt proceeds after delete generation bump',
    S.downloaded.includes(BAB));
}

// C4 Hayai group manual retry during queued delete queues
//    manual-retry; aftermath manual provenance clears permanent.
{
  const S = fresh({ sourceLang: 'ja', missing: new Set([HAY]) });
  const api = makeApi(S);
  api.modelDownloadGaveUp.set(HAY, { reason: PERM, permanent: true, at: Date.now() });
  api.modelDeleteGuardAdd('ocr-hayai'); // queued delete, opt-out not set yet
  await api.downloadAllMissingModels('manual', ['ocr-hayai']);
  check('C4 queue: group manual retry during delete queues manual-retry',
    api.hayaiManualRestartKind.get(HAY) === 'manual-retry');
  api.modelDeleteGuardRelease('ocr-hayai');
  // Doomed attempt settles permanent between the delete's
  // clear-state and the aftermath download-all.
  S.onGetSettings = (a) => {
    a.modelDownloadErrors.set(HAY, { error: PERM, at: Date.now() });
    a.modelDownloadGaveUp.set(HAY, { reason: PERM, permanent: true, at: Date.now() });
  };
  await api.deleteModelGroupAndRestart('ocr-hayai');
  await sleep(10);
  check('C4 aftermath: manual provenance clears permanent and downloads',
    S.downloaded.includes(HAY) && !api.modelDownloadGaveUp.has(HAY));
}
{
  // Settle side: queued manual-retry restarts past a genuine
  // permanent settle; required queue drops (round-5 rule).
  const S = fresh({ missing: new Set([HAY]) });
  const api = makeApi(S);
  api.queueHayaiManualRestart(HAY, 'manual-retry');
  api.modelDownloadErrors.set(HAY, { error: PERM, at: Date.now() });
  api.modelDownloadGaveUp.set(HAY, { reason: PERM, permanent: true, at: Date.now() });
  await api.maybeRestartPendingHayai(HAY);
  await sleep(10);
  check('C4 settle: manual-retry restarts past permanent settle', S.downloaded.includes(HAY));
}

// C5 wait tombstone re-waits and heals; genuine permanent throws.
{
  const S = fresh({ missing: new Set([BAB]), started: new Set([BAB]) });
  const api = makeApi(S);
  api.modelDownloadErrors.set(BAB, { error: TOMB(BAB), at: Date.now() });
  const waited = await api.waitForModels(2, false, false, undefined,
    { sourceLang: 'ja', includeBaberu: true, includeInpaint: true });
  check('C5 wait: Baberu tombstone re-waits, heals, returns',
    !!waited && S.downloaded.includes(BAB));
}
{
  const S = fresh({ missing: new Set([BAB]), started: new Set([BAB]) });
  const api = makeApi(S);
  api.modelDownloadErrors.set(BAB, { error: PERM, at: Date.now() });
  let threw = '';
  try {
    await api.waitForModels(3, false, false, undefined,
      { sourceLang: 'ja', includeBaberu: true, includeInpaint: true });
  } catch (e) { threw = String(e.message || e); }
  check('C5 wait: genuine permanent still throws', threw.includes('not found'));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
