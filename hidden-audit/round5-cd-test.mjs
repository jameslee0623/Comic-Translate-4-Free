// Round-5 HIGH C+D (branch):
// C1 Baberu deleted mid-run: current + later pictures failed on
//    deleted bytes behind cached modelsReady (Hayai twin only).
// C2 Baberu restart queue behind a NORMAL live attempt auto-
//    restarted its permanent failure, give-up wiped: queue needs
//    delete-doomed proof; settle clears tombstone only.
// C3 Delete before queue-restore resurrected a saved manual
//    Baberu want under explicit Korean.
// C4 Permanent give-up had no UI retry: explicit group Download
//    must clear it (deliberate retry, no new button).
// D  Picture-source-only reuse inventoried as old translated:
//    translatedMarkerStale/realSrc/elementIdentitySrc scan
//    <picture><source> src/data-src/srcset/data-srcset.
// Run: node hidden-audit/round5-cd-test.mjs
import { readFileSync } from 'node:fs';
import {
  baberuRestartWanted, baberuOcrDeleteRecovery,
  manualGroupDownloadRetry, queuedRestartSettleWanted,
  baberuTombstoneClearable, hayaiManualRestartWanted,
  requiredTombstoneClearable, requiredRestartWanted,
  hayaiDeleteAutoRestart,
} from '../src/shared/model-specs.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const F = 'ocr-baberu-vision-v12';
const TOMB = 'download cancelled: ' + F + ' was deleted during download';
const PERM = 'model file not found on Hugging Face';

// ---------- pure decisions ----------
check('C2 restart: no delete-doomed proof never queues (normal live attempt)',
  baberuRestartWanted({ group: 'ocr-baberu', source: 'manual', includeBaberu: true, blocked: true }) === false &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'source-selected', includeBaberu: true, blocked: true, deleteDoomed: false }) === false &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'models-heal', includeBaberu: true, blocked: true }) === false);
check('C2 restart: doomed proof queues manual/required as before',
  baberuRestartWanted({ group: 'ocr-baberu', source: 'manual', includeBaberu: false, blocked: true, deleteDoomed: true }) === true &&
  baberuRestartWanted({ group: 'ocr-baberu', source: 'models-heal', includeBaberu: true, blocked: true, deleteDoomed: true }) === true);
check('C2 settle: tombstone only clears/restarts',
  queuedRestartSettleWanted({ errorReason: TOMB, gaveUpReason: TOMB }) === true &&
  queuedRestartSettleWanted({}) === true &&
  queuedRestartSettleWanted({ errorReason: PERM, gaveUpReason: PERM }) === false &&
  queuedRestartSettleWanted({ errorReason: 'download failed (network/CORS error)' }) === false &&
  queuedRestartSettleWanted({ errorReason: TOMB, gaveUpReason: PERM }) === false);
check('C1 recovery: required + missing only',
  baberuOcrDeleteRecovery({ includeBaberu: true, missing: true }) === true &&
  baberuOcrDeleteRecovery({ includeBaberu: false, missing: true }) === false &&
  baberuOcrDeleteRecovery({ includeBaberu: true, missing: false }) === false);
check('C4 manual group retry: scoped manual only',
  manualGroupDownloadRetry({ source: 'manual', group: 'ocr-baberu', groupIds: ['ocr-baberu'] }) === true &&
  manualGroupDownloadRetry({ source: 'manual', group: 'ocr-baberu', groupIds: undefined }) === false &&
  manualGroupDownloadRetry({ source: 'manual', group: 'inpaint', groupIds: ['ocr-baberu'] }) === false &&
  manualGroupDownloadRetry({ source: 'run', group: 'ocr-baberu', groupIds: ['ocr-baberu'] }) === false);

// ---------- worker simulation ----------
function makeApi(S) {
  const code = [
    extract(sw, 'const modelDeleteInProgress', '\n// Bumped on every Hayai delete'),
    extract(sw, 'const HAYAI_MANUAL_RESTART_KEY', '\n// Effective Hayai use'),
    extract(sw, 'async function downloadAllMissingModels(', '\n// Wait until all models'),
    extract(sw, 'function isPermanentModelDownloadError(', '\nfunction isTransientModelDownloadError'),
  ].join('\n');
  const store = S.store;
  const chrome = { storage: { local: {
    get: async (k) => { if (S.getDelay) await sleep(S.getDelay); return { [k]: store[k] }; },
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
    const diagPush = () => {};
    const ensureModelWatchdog = () => {};
    const persistModelDownloadGaveUp = () => {};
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
      if (modelDeleteInProgress.has(modelGroupForFile(id))) return null;
      S.triggered.push(id);
      hayaiManualRestartPending.delete(id);
      hayaiManualRestartKind.delete(id);
      modelDownloadInflight.set(id, { startedAt: Date.now() });
      return Promise.resolve();
    };
    const deleteModelGroup = async () => { await sleep(S.deleteDelay || 0); };
    const clearModelDownloadStateForGroup = (groupId) => {
      const g = MODEL_GROUPS.find((x) => x.id === groupId);
      for (const fl of (g && g.files) || []) {
        modelDownloadErrors.delete(fl.id);
        modelDownloadGaveUp.delete(fl.id);
      }
    };
    const callMl = async () => {};
  `;
  return new Function('chrome', 'S', 'sleep', 'hayaiManualRestartWanted',
    'hayaiDeleteAutoRestart', 'baberuTombstoneClearable', 'baberuRestartWanted', 'requiredTombstoneClearable', 'requiredRestartWanted',
    'manualGroupDownloadRetry', 'queuedRestartSettleWanted',
    preamble + code + `
    return { downloadAllMissingModels, maybeRestartPendingHayai,
      queueHayaiManualRestart, enqueueModelDelete, restoreHayaiManualRestart,
      modelDeleteInProgress, hayaiManualRestartPending, hayaiManualRestartKind,
      modelDownloadErrors, modelDownloadGaveUp, modelDownloadInflight,
      modelDeleteDoomedAttempts, modelAttemptDeleteDoomed,
      baberuGen: () => baberuDeleteGeneration };`)(
    chrome, S, sleep, hayaiManualRestartWanted, hayaiDeleteAutoRestart,
    baberuTombstoneClearable, baberuRestartWanted, requiredTombstoneClearable, requiredRestartWanted,
    manualGroupDownloadRetry, queuedRestartSettleWanted);
}
const freshState = (over = {}) => ({
  sourceLang: 'ja', hayaiDeleted: false, missing: [F],
  live: new Set(), triggered: [], store: {}, deleteDelay: 0, getDelay: 0,
  ...over,
});
const gateJa = { includeBaberu: true, includeInpaint: true, sourceLang: 'ja' };

{ // C2: want behind NORMAL live attempt queues nothing
  const S = freshState(); const api = makeApi(S);
  S.live.add(F); api.modelDownloadInflight.set(F, { startedAt: Date.now() });
  const r1 = await api.downloadAllMissingModels('manual', ['ocr-baberu'], false, false);
  const r2 = await api.downloadAllMissingModels('source-selected', ['ocr-baberu'], false, false, gateJa);
  check('C2 normal live attempt: manual/source wants queue nothing',
    !api.hayaiManualRestartPending.has(F) && !r1.started.length && !r2.started.length);
  // Permanent settle: nothing restarts, give-up stands.
  S.live.delete(F); api.modelDownloadInflight.delete(F);
  api.modelDownloadErrors.set(F, { error: PERM, at: Date.now() });
  api.modelDownloadGaveUp.set(F, { reason: PERM, permanent: true, at: Date.now() });
  await api.maybeRestartPendingHayai(F);
  check('C2 permanent settle: no auto-restart, give-up stands',
    !S.triggered.length && api.modelDownloadGaveUp.has(F));
}
{ // C2: queued behind doomed, genuine permanent settle drops queue
  const S = freshState(); const api = makeApi(S);
  api.queueHayaiManualRestart(F, 'required');
  api.modelDownloadErrors.set(F, { error: PERM, at: Date.now() });
  api.modelDownloadGaveUp.set(F, { reason: PERM, permanent: true, at: Date.now() });
  await api.maybeRestartPendingHayai(F);
  check('C2 queued + permanent settle: queue dropped, no restart, give-up kept',
    !S.triggered.length && !api.hayaiManualRestartPending.has(F) &&
    api.modelDownloadGaveUp.has(F) && api.modelDownloadErrors.has(F));
}
{ // C2: doomed proof via delete marking a live attempt
  const S = freshState(); const api = makeApi(S);
  S.live.add(F); api.modelDownloadInflight.set(F, { startedAt: Date.now() });
  const d = api.enqueueModelDelete('ocr-baberu');
  check('C2 delete marks live attempt doomed', api.modelAttemptDeleteDoomed(F) === true);
  await d; // aftermath queues required restart behind doomed attempt
  check('C1/C2 delete while required: generation bumped, restart queued',
    api.baberuGen() === 1 && api.hayaiManualRestartPending.has(F) && !S.triggered.length);
  S.live.delete(F); api.modelDownloadInflight.delete(F);
  api.modelDownloadErrors.set(F, { error: TOMB, at: Date.now() });
  await api.maybeRestartPendingHayai(F);
  check('C2 tombstone settle: queued restart starts, tombstone cleared',
    S.triggered.includes(F) && !api.modelDownloadErrors.has(F));
}
{ // C3: delete before restore must not resurrect saved manual want (ko)
  const S = freshState({ sourceLang: 'ko', getDelay: 30 });
  S.store.ctHayaiManualRestart = { [F]: 'manual' };
  const api = makeApi(S);
  const restore = api.restoreHayaiManualRestart();
  await api.enqueueModelDelete('ocr-baberu'); // delete wins, ko: no re-download
  await restore;
  await sleep(10);
  check('C3 delete-before-restore: saved manual Baberu not resurrected under ko',
    !S.triggered.length && !api.hayaiManualRestartPending.has(F));
  check('C3 cleaned queue persisted (no next-restart resurrection)',
    !S.store.ctHayaiManualRestart || !(F in S.store.ctHayaiManualRestart));
}
{ // C3: want queued AFTER delete receipt survives restore
  const S = freshState({ sourceLang: 'ko', getDelay: 30, deleteDelay: 5 });
  S.store.ctHayaiManualRestart = { [F]: 'manual' };
  const api = makeApi(S);
  const restore = api.restoreHayaiManualRestart();
  const d = api.enqueueModelDelete('ocr-baberu');
  api.queueHayaiManualRestart(F, 'manual'); // after receipt
  await d;
  await restore;
  check('C3 want after delete receipt survives restore and restarts',
    S.triggered.includes(F));
}
{ // C4: group Download clears permanent give-up + error, starts
  const S = freshState(); const api = makeApi(S);
  api.modelDownloadGaveUp.set(F, { reason: PERM, permanent: true, at: Date.now() });
  api.modelDownloadErrors.set(F, { error: PERM, at: Date.now() });
  const r = await api.downloadAllMissingModels('manual', ['ocr-baberu'], false, false);
  check('C4 group Download: permanent give-up cleared, download starts',
    r.started.includes(F) && !api.modelDownloadGaveUp.has(F) &&
    !api.modelDownloadErrors.has(F) && !r.skippedGaveUp.length);
}
{ // C4: unscoped manual / automatic keep permanent give-up
  const S = freshState(); const api = makeApi(S);
  api.modelDownloadGaveUp.set(F, { reason: PERM, permanent: true, at: Date.now() });
  const r1 = await api.downloadAllMissingModels('manual', undefined, false, false);
  const r2 = await api.downloadAllMissingModels('run', ['ocr-baberu'], false, false, gateJa);
  check('C4 unscoped manual + run: permanent give-up stands',
    !r1.started.length && !r2.started.length && api.modelDownloadGaveUp.has(F));
}

// ---------- C1 structural wiring ----------
check('C1 ensureModels: Baberu generation recheck clears ready + sticky error',
  /modelsBaberuDeleteGen/.test(sw) &&
  /Baberu OCR deleted mid-run/.test(sw) &&
  /baberuDeleteGeneration !== modelsBaberuDeleteGen/.test(sw));
check('C1 foreground OCR catch: Baberu recovery re-waits + retries',
  /Baberu OCR deleted during OCR/.test(sw) &&
  /baberuOcrDeleteRecovery\(/.test(sw));
check('C1 pre-translate: baberuMissing re-wait + catch recovery',
  /const baberuMissing = async/.test(sw) &&
  /Pre-translate: Baberu OCR deleted during OCR/.test(sw));
check('C1/C2 trigger: no attempt starts during group delete',
  /modelDeleteInProgress\.has\(modelGroupForFile\(fileId\)\)\) return null/.test(sw));
check('C2 DOWNLOAD_MODEL: Baberu queues only with doomed proof',
  /modelAttemptDeleteDoomed\(msg\.fileId\)/.test(sw));

// ---------- D content picture-source reuse ----------
{
  const code = [
    extract(content, '  function isPlaceholderUrl(', '\n  // Best (largest)'),
    extract(content, '  function srcsetBestUrl(', '\n  // Lazy-load fallback'),
    ...(content.includes('  function validOriginal(')
      ? [extract(content, '  function validOriginal(', '\n  function realSrc(')] : []),
    extract(content, '  function realSrc(', '\n  // Which picture'),
    extract(content, '  function dataStamp(', '\n  // Picture identity for URL comparison'),
    extract(content, '\n  const VOLATILE_Q', '\n  // Uid identity'),
  ].join('\n');
  const location = { href: 'https://reader.example.com/ch1/' };
  const api = new Function('location',
    'const pageIdentity = (u) => String(u || "");\n' + code +
    '\nreturn { realSrc, wasTranslatedEl, translatedMarkerStale, elementIdentitySrc, dataStamp };')(location);
  const RENDER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  const OLD = 'https://old.example.com/p1.jpg';
  const NEW = 'https://new.example.com/p2.jpg';
  const img = (sourceAttrsList, dataset = {}) => {
    const sources = sourceAttrsList.map((attrs) => ({
      getAttribute: (n) => (n in attrs ? attrs[n] : null),
    }));
    const im = {
      src: RENDER, currentSrc: RENDER, srcset: '',
      dataset: { ctOriginal: OLD, src: RENDER, ...dataset },
      parentElement: sources.length
        ? { tagName: 'PICTURE', querySelectorAll: () => sources } : null,
      getAttribute: (n) => (n === 'src' || n === 'data-src' ? RENDER : null),
    };
    im.dataset.ctRendered = api.dataStamp(RENDER);
    return im;
  };
  for (const [label, attrs] of [
    ['source src', { src: NEW }],
    ['source data-src', { 'data-src': NEW }],
    ['source srcset', { srcset: NEW + ' 1600w' }],
    ['source data-srcset', { 'data-srcset': NEW + ' 1600w' }],
  ]) {
    const im = img([attrs]);
    check('D ' + label + ' only swap: stale, untranslated, new identity',
      api.translatedMarkerStale(im, OLD) === true &&
      api.wasTranslatedEl(im, api.realSrc(im), OLD) === false &&
      api.realSrc(im) === NEW &&
      api.elementIdentitySrc(im) === NEW);
  }
  {
    const im = img([{ srcset: OLD + ' 1600w' }]);
    check('D same-identity picture source: still translated',
      api.translatedMarkerStale(im, OLD) === false &&
      api.wasTranslatedEl(im, api.realSrc(im), OLD) === true);
  }
  {
    const im = img([
      { srcset: 'https://old.example.com/p1.webp 1600w' },
      { srcset: OLD + ' 1600w' },
    ]);
    check('D multi-format sources incl. marker: not stale',
      api.translatedMarkerStale(im, OLD) === false &&
      api.wasTranslatedEl(im, api.realSrc(im), OLD) === true);
  }
  {
    const im = img([{ srcset: NEW + ' 1600w' }], { ctOriginal: '' });
    check('D no marker + new picture source: untranslated new picture',
      api.wasTranslatedEl(im, api.realSrc(im), '') === false &&
      api.realSrc(im) === NEW);
  }
  {
    const im = img([{ srcset: NEW + ' 1600w' }], { srcset: OLD + ' 1600w' });
    check('D picture swap wins over same-identity img srcset leftover',
      api.realSrc(im) === NEW && api.elementIdentitySrc(im) === NEW &&
      api.wasTranslatedEl(im, api.realSrc(im), OLD) === false);
  }
  {
    const im = img([]);
    check('D no picture parent: translated as before',
      api.wasTranslatedEl(im, api.realSrc(im), OLD) === true &&
      api.realSrc(im) === OLD);
  }
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
