// Round-4 HIGH C (branch): Baberu deleted mid-download. The live
// attempt settles on the delete tombstone, classified permanent,
// and the persisted give-up stranded Translate for 24h:
// source-selected/manual could not clear it, the GET_MODELS heal
// refused an error/give-up file, and a want blocked behind the
// doomed attempt / delete was silently skipped. Also the
// double-delete race: modelDeleteInProgress was a Set, so the
// first delete dropped the guard while the second still removed
// bytes. Tombstone must clear on source-selected/manual/heal or
// a queued restart; deletes refcount + serialize per group.
// Run: node hidden-audit/round4-c-test.mjs
import { readFileSync } from 'node:fs';
import {
  baberuTombstoneClearable, baberuRestartWanted, requiredTombstoneClearable, requiredRestartWanted,
  requiredBaberuHealWanted, hayaiManualRestartWanted,
  hayaiDeleteAutoRestart, manualGroupDownloadRetry,
  queuedRestartSettleWanted,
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
const F = 'ocr-baberu-vision-v12';
const TOMB = 'download cancelled: ' + F + ' was deleted during download';

// ---------- pure decisions ----------
for (const source of ['source-selected', 'korean-selected', 'manual', 'models-heal']) {
  check('tombstone clearable: ' + source,
    baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source, includeBaberu: true }) === true);
}
check('tombstone clearable: manual even under Korean (not required)',
  baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source: 'manual', includeBaberu: false }) === true);
check('tombstone clearable: queued restart any source',
  baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source: 'run', includeBaberu: true, queued: true }) === true);
for (const source of ['run', 'install', 'watchdog', 'distil-enabled']) {
  check('tombstone NOT clearable: automatic ' + source,
    baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source, includeBaberu: true }) === false);
}
check('tombstone NOT clearable: source-selected while Baberu not required',
  baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source: 'source-selected', includeBaberu: false }) === false);
check('tombstone NOT clearable: heal while Baberu not required',
  baberuTombstoneClearable({ group: 'ocr-baberu', reason: TOMB, source: 'models-heal', includeBaberu: false }) === false);
check('tombstone NOT clearable: genuine permanent error',
  baberuTombstoneClearable({ group: 'ocr-baberu', reason: 'model file not found on Hugging Face', source: 'manual', includeBaberu: true }) === false);
check('tombstone NOT clearable: other group (round-6: inpaint manual now clears)',
  baberuTombstoneClearable({ group: 'ocr-distil', reason: TOMB, source: 'manual', includeBaberu: true }) === false &&
  baberuTombstoneClearable({ group: 'inpaint', reason: TOMB, source: 'manual', includeBaberu: true }) === true);

check('restart wanted: manual blocked queues (even Korean)',
  baberuRestartWanted({ group: 'ocr-baberu', source: 'manual', includeBaberu: false, blocked: true, deleteDoomed: true }) === true);
check('restart wanted: source-selected/heal blocked queues while required',
  baberuRestartWanted({ group: 'ocr-baberu', source: 'source-selected', includeBaberu: true, blocked: true, deleteDoomed: true }) === true &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'models-heal', includeBaberu: true, blocked: true, deleteDoomed: true }) === true);
check('restart wanted: automatic / not-required / unblocked never queues',
  baberuRestartWanted({ group: 'ocr-baberu', source: 'run', includeBaberu: true, blocked: true }) === false &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'models-heal', includeBaberu: false, blocked: true }) === false &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'manual', includeBaberu: true, blocked: false }) === false);

const stranded = { gaveUp: false, hasError: false, downloading: false };
check('heal: tombstone error file heals',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, hasError: true, tombstoneError: true }] }) === true);
check('heal: tombstone give-up file heals',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, gaveUp: true, tombstoneGaveUp: true, hasError: true, tombstoneError: true }] }) === true);
check('heal: genuine error/give-up still watchdog-owned',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, hasError: true }] }) === false &&
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, gaveUp: true, hasError: true, tombstoneError: true }] }) === false);
check('heal: tombstone while downloading / deleting / Korean never heals',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, hasError: true, tombstoneError: true, downloading: true }] }) === false &&
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: true,
    files: [{ ...stranded, hasError: true, tombstoneError: true }] }) === false &&
  requiredBaberuHealWanted({ includeBaberu: false, deleteInProgress: false,
    files: [{ ...stranded, hasError: true, tombstoneError: true }] }) === false);

// ---------- worker simulation ----------
function makeApi(S) {
  const code = [
    extract(sw, 'const modelDeleteInProgress', '\n// Bumped on every Hayai delete'),
    extract(sw, 'const HAYAI_MANUAL_RESTART_KEY', '\n// Effective Hayai use'),
    extract(sw, 'async function downloadAllMissingModels(', '\n// Wait until all models'),
    extract(sw, 'function isPermanentModelDownloadError(', '\nfunction isTransientModelDownloadError'),
    extract(sw, 'function modelRestartDecision(', '\n// A counted'),
  ].join('\n');
  const store = {};
  const chrome = { storage: { local: {
    get: async (k) => ({ [k]: store[k] }),
    set: async (o) => { Object.assign(store, o); },
    remove: async (k) => { delete store[k]; },
  } } };
  const preamble = `
    const MODEL_GROUPS = [
      { id: 'ocr-baberu', files: [{ id: '${F}' }] },
      { id: 'ocr-hayai', files: [{ id: 'ocr-hayai-x' }] },
    ];
    const MSG = { ML_RESET: 'ml-reset' };
    let hayaiDeleteGeneration = 0;
    let modelDownloadInflightRestore = null;
    const modelDownloadErrors = new Map();
    const modelDownloadGaveUp = new Map();
    const modelDownloadInflight = new Map();
    const modelWatchdogRestarts = new Map();
    const modelWatchdogProgress = new Map();
    const MODEL_DOWNLOAD_STALL_MS = 180000;
    const MODEL_NETWORK_BACKOFF_MS = 30000;
    const MODEL_TRANSIENT_BACKOFF_MS = 180000;
    const MODEL_MAX_RESTARTS = 3;
    const diagPush = () => {};
    const ensureModelWatchdog = () => {};
    const persistModelDownloadGaveUp = () => {};
    const persistModelDownloadInflight = () => {};
    const modelDownloadAttemptLive = (id) => S.live.has(id);
    const modelDownloadLastActive = (i) => (i && i.startedAt) || 0;
    const getSettings = async () => ({ sourceLang: S.sourceLang });
    const hayaiDeletedOptOut = async () => S.hayaiDeleted;
    const setHayaiDeletedOptOut = async (v) => { S.hayaiDeleted = !!v; };
    const includeDistilModels = async () => false;
    const includeHayaiModels = async () => S.sourceLang === 'ko' || S.sourceLang === 'auto';
    const includeOptionalModels = async () => ({
      sourceLang: S.sourceLang, includeDistil: false,
      includeHayai: S.sourceLang === 'ko' || S.sourceLang === 'auto',
      includeBaberu: S.sourceLang !== 'ko', includeInpaint: true,
    });
    const getModelDownloadState = async (opts = {}) => {
      const files = S.missing.map((id) => ({ id, group: modelGroupForFile(id), done: false, started: true }));
      return { files, missing: files.filter((f) =>
        !opts.onlyGroups || opts.onlyGroups.includes(f.group)) };
    };
    const triggerModelDownload = (id) => {
      if (S.live.has(id) || modelDownloadInflight.has(id)) return null;
      S.triggered.push(id);
      hayaiManualRestartPending.delete(id);
      hayaiManualRestartKind.delete(id);
      modelDownloadInflight.set(id, { startedAt: Date.now() });
      return Promise.resolve();
    };
    const deleteModelGroup = async (groupId) => {
      const n = ++S.deleteSeq;
      S.events.push('delete-start-' + n);
      await new Promise((r) => setTimeout(r, S.deleteDelay));
      S.events.push('delete-end-' + n);
    };
    const clearModelDownloadStateForGroup = (groupId) => {
      const g = MODEL_GROUPS.find((x) => x.id === groupId);
      for (const fl of (g && g.files) || []) {
        modelDownloadErrors.delete(fl.id);
        modelDownloadGaveUp.delete(fl.id);
      }
    };
    const callMl = async () => {};
  `;
  return new Function('chrome', 'S', 'hayaiManualRestartWanted',
    'hayaiDeleteAutoRestart', 'baberuTombstoneClearable', 'baberuRestartWanted', 'requiredTombstoneClearable', 'requiredRestartWanted',
    'manualGroupDownloadRetry', 'queuedRestartSettleWanted',
    preamble + code + `
    return { downloadAllMissingModels, maybeRestartPendingHayai,
      queueHayaiManualRestart, enqueueModelDelete,
      modelDeleteGuardAdd, modelDeleteGuardRelease, modelRestartDecision,
      modelDeleteInProgress, hayaiManualRestartPending, hayaiManualRestartKind,
      modelDownloadErrors, modelDownloadGaveUp, modelDownloadInflight,
      modelDeleteDoomedAttempts };`)(
    chrome, S, hayaiManualRestartWanted, hayaiDeleteAutoRestart,
    baberuTombstoneClearable, baberuRestartWanted, requiredTombstoneClearable, requiredRestartWanted,
    manualGroupDownloadRetry, queuedRestartSettleWanted);
}
const freshState = (over = {}) => ({
  sourceLang: 'ja', hayaiDeleted: false, missing: [F],
  live: new Set(), triggered: [], events: [], deleteSeq: 0, deleteDelay: 0,
  ...over,
});
const gateJa = { includeBaberu: true, includeInpaint: true, sourceLang: 'ja' };
const poison = (api) => {
  api.modelDownloadGaveUp.set(F, { reason: TOMB, permanent: true, at: Date.now() });
  api.modelDownloadErrors.set(F, { error: TOMB, at: Date.now() });
};

for (const [source, lang, gate] of [
  ['source-selected', 'ja', gateJa],
  ['models-heal', 'ja', gateJa],
  ['manual', 'ko', undefined],
  ['manual', 'ja', undefined],
]) {
  const S = freshState({ sourceLang: lang });
  const api = makeApi(S); poison(api);
  const r = await api.downloadAllMissingModels(source, ['ocr-baberu'], false, false, gate);
  check('downloadAll ' + source + ' (' + lang + '): tombstone cleared, download starts',
    r.started.includes(F) && S.triggered.includes(F) &&
    !api.modelDownloadGaveUp.has(F) && !api.modelDownloadErrors.has(F));
}
{
  const S = freshState();
  const api = makeApi(S); poison(api);
  const r = await api.downloadAllMissingModels('run', ['ocr-baberu'], false, false, gateJa);
  check('downloadAll run: tombstone permanent stands (heal/queue owns recovery)',
    !r.started.length && r.skippedGaveUp.length === 1 && !S.triggered.length);
}
{
  // Blocked behind the doomed live attempt: queue, then settle.
  const S = freshState();
  const api = makeApi(S);
  S.live.add(F);
  api.modelDownloadInflight.set(F, { startedAt: Date.now() });
  api.modelDeleteDoomedAttempts.set(F, 0); // delete stamped this attempt doomed (round-5 C2 proof)
  const r = await api.downloadAllMissingModels('source-selected', ['ocr-baberu'], false, false, gateJa);
  check('blocked source-selected: queued required restart, no duplicate start',
    !r.started.length && api.hayaiManualRestartPending.has(F) &&
    api.hayaiManualRestartKind.get(F) === 'required');
  // Doomed attempt settles on the tombstone.
  S.live.delete(F);
  api.modelDownloadInflight.delete(F);
  poison(api);
  check('queued file: restart decision backs off, never gives up',
    api.modelRestartDecision(F, new Map(), api.modelDownloadGaveUp) === 'backoff');
  await api.maybeRestartPendingHayai(F);
  check('settle: queued restart starts fresh, tombstone cleared, queue consumed',
    S.triggered.includes(F) && !api.modelDownloadGaveUp.has(F) &&
    !api.modelDownloadErrors.has(F) && !api.hayaiManualRestartPending.has(F));
}
{
  // Want during the delete itself: queue manual, guard holds it.
  const S = freshState({ sourceLang: 'ko' });
  const api = makeApi(S);
  api.modelDeleteGuardAdd('ocr-baberu');
  const r = await api.downloadAllMissingModels('manual', ['ocr-baberu'], false, false);
  check('manual during delete: queued manual-retry, no race start',
    !r.started.length && api.hayaiManualRestartKind.get(F) === 'manual-retry');
  await api.maybeRestartPendingHayai(F);
  check('queued restart waits out the delete guard',
    !S.triggered.length && api.hayaiManualRestartPending.has(F));
  api.modelDeleteGuardRelease('ocr-baberu');
  await api.maybeRestartPendingHayai(F);
  check('after delete: manual queued restart starts even under Korean',
    S.triggered.includes(F));
}
{
  // Required queue drops when source moves to Korean; manual does not.
  const S = freshState({ sourceLang: 'ko' });
  const api = makeApi(S);
  api.queueHayaiManualRestart(F, 'required');
  await api.maybeRestartPendingHayai(F);
  check('required queue + Korean: dropped, Baberu not resurrected',
    !S.triggered.length && !api.hayaiManualRestartPending.has(F));
}
{
  // Double delete: refcount + serialize, one restart at the end.
  const S = freshState({ deleteDelay: 25 });
  const api = makeApi(S);
  const d1 = api.enqueueModelDelete('ocr-baberu');
  const d2 = api.enqueueModelDelete('ocr-baberu');
  check('double delete: guard refcounted at receipt',
    api.modelDeleteInProgress.get('ocr-baberu') === 2);
  await sleep(35); // first delete done, second still removing bytes
  check('double delete: guard survives first delete (second in flight)',
    api.modelDeleteInProgress.has('ocr-baberu'));
  await Promise.all([d1, d2]);
  check('double delete: serialized, no interleaved byte removal',
    S.events.join(',') === 'delete-start-1,delete-end-1,delete-start-2,delete-end-2');
  check('double delete: required Baberu re-downloads once, guard empty',
    S.triggered.filter((id) => id === F).length === 1 &&
    api.modelDeleteInProgress.size === 0 &&
    !api.hayaiManualRestartPending.has(F));
}
{
  // Delete mid-download while required: aftermath queues behind
  // the doomed live attempt; its settle restarts.
  const S = freshState();
  const api = makeApi(S);
  S.live.add(F);
  api.modelDownloadInflight.set(F, { startedAt: Date.now() });
  await api.enqueueModelDelete('ocr-baberu');
  check('delete while required + live attempt: restart queued, no duplicate',
    !S.triggered.length && api.hayaiManualRestartPending.has(F));
  S.live.delete(F);
  api.modelDownloadInflight.delete(F);
  poison(api);
  await api.maybeRestartPendingHayai(F);
  check('delete mid-download: settle restarts required Baberu',
    S.triggered.includes(F) && !api.modelDownloadGaveUp.has(F));
}
{
  // Delete under Korean: sticks (not required), unless a manual
  // want arrived after the delete receipt.
  const S = freshState({ sourceLang: 'ko', deleteDelay: 20 });
  const api = makeApi(S);
  await api.enqueueModelDelete('ocr-baberu');
  check('delete under Korean: no re-download', !S.triggered.length);
  const S2 = freshState({ sourceLang: 'ko', deleteDelay: 20 });
  const api2 = makeApi(S2);
  const d = api2.enqueueModelDelete('ocr-baberu');
  api2.queueHayaiManualRestart(F, 'manual'); // want after receipt
  await d;
  check('manual want after delete receipt survives and restarts',
    S2.triggered.includes(F));
}
check('sw: DELETE_MODEL goes through serialized enqueue',
  /await enqueueModelDelete\(msg\.id\)/.test(sw));
check('sw: GET_MODELS heal passes tombstone flags',
  /tombstoneGaveUp:/.test(sw) && /tombstoneError:/.test(sw));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
