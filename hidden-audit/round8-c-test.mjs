// Round-8 HIGH C (branch, models):
// C1 Distil ja required with no recovery, non-ja resurrects:
//    debug-optional, Baberu fallback missing/failed/delete ja,
//    watchdog/download gate ja+test only, delete sticks non-ja,
//    popup-consistent (never gates Translate).
// C2 Sticky modelsError + auto Hayai delete: no Baberu fallback.
// Run: node hidden-audit/round8-c-test.mjs
import { readFileSync } from 'node:fs';
import {
  distilDownloadWanted, distilBaberuFallbackWanted,
  deletedDuringEnsureAbort, requiredTombstoneClearable,
  requiredRestartWanted, hayaiWaitGiveUpAction,
  waitTombstoneRewaitWanted,
} from '../src/shared/model-specs.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const options = readFileSync(new URL('../src/ui/options.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};

// ---------- pure decisions ----------
check('C1 download gate ja+test only',
  distilDownloadWanted({ ocrDistilTest: true, sourceLang: 'ja' }) === true &&
  ['en', 'zh-CN', 'zh-TW', 'ko', 'auto'].every((l) =>
    distilDownloadWanted({ ocrDistilTest: true, sourceLang: l }) === false) &&
  distilDownloadWanted({ ocrDistilTest: false, sourceLang: 'ja' }) === false &&
  distilDownloadWanted({}) === false);
check('C1 Baberu fallback missing/delete-in-flight only while using Distil',
  distilBaberuFallbackWanted({ useDistil: true, missing: true }) === true &&
  distilBaberuFallbackWanted({ useDistil: true, deleteInProgress: true }) === true &&
  distilBaberuFallbackWanted({ useDistil: true, missing: false }) === false &&
  distilBaberuFallbackWanted({ useDistil: false, missing: true }) === false);
check('C1 ensure-host abort: deleted Distil non-ja aborts, ja proceeds, no delete proof no abort',
  deletedDuringEnsureAbort({ group: 'ocr-distil', genChanged: true, includeDistil: false }) === true &&
  deletedDuringEnsureAbort({ group: 'ocr-distil', deleteInProgress: true, includeDistil: false }) === true &&
  deletedDuringEnsureAbort({ group: 'ocr-distil', genChanged: true, includeDistil: true }) === false &&
  deletedDuringEnsureAbort({ group: 'ocr-distil', includeDistil: false }) === false);
check('C1 tombstone/queue: ja Distil clears+queues, non-ja never, distil-enabled scoped to Distil',
  requiredTombstoneClearable({ group: 'ocr-distil', reason: 'x deleted during download', source: 'models-heal', includeDistil: true }) === true &&
  requiredTombstoneClearable({ group: 'ocr-distil', reason: 'x deleted during download', source: 'models-heal', includeDistil: false }) === false &&
  requiredTombstoneClearable({ group: 'ocr-baberu', reason: 'x deleted during download', source: 'distil-enabled', includeBaberu: true }) === false &&
  requiredRestartWanted({ group: 'ocr-distil', source: 'source-selected', includeDistil: true, blocked: true, deleteDoomed: true }) === true &&
  requiredRestartWanted({ group: 'ocr-distil', source: 'source-selected', includeDistil: false, blocked: true, deleteDoomed: true }) === false &&
  requiredRestartWanted({ group: 'ocr-distil', source: 'manual', includeDistil: false, blocked: true, deleteDoomed: true }) === true);
check('C1 wiring: gate ja+test, wait/sticky/post-check exclude Distil, popup optional, options dl-all excludes',
  sw.includes('return distilDownloadWanted(s);') &&
  sw.includes('includeDistil: distilDownloadWanted(s),') &&
  sw.includes("getModelDownloadState({ includeDistil: false, includeHayai: useHayai") &&
  sw.includes('includeDistil: false, includeHayai: runUseHayai, // Distil optional') &&
  sw.includes("getModelStatus({ includeDistil: opt.ocrDistilTest") &&
  sw.includes("g.id === 'ocr-distil' ? false") &&
  popup.includes("g.id !== 'ocr-distil' && g.requiredForRun !== false") &&
  options.includes("g.id !== 'ocr-distil'") &&
  sw.includes('useDistil: runUseDistil') && sw.includes('useDistil: preUseDistil'));
check('C2 wiring: sticky re-check flips Baberu + cacheEngineFlipped',
  sw.includes('if (!onlyInpaint && (modelsReady || modelsError) && runUseHayai &&') &&
  sw.includes("diagPush('Korean OCR deleted — auto falls back to Baberu for the current picture.');"));

// ---------- waitForModels simulation ----------
{
  const code = extract(sw, 'async function waitForModels(', '\n// Model-download watchdog (2.3.2)');
  const makeWait = (distilMissing) => {
    const calls = [];
    const fn = new Function(
      'includeDistilModels', 'includeHayaiModels', 'hayaiDeletedOptOut',
      'setHayaiDeletedOptOut', 'downloadAllMissingModels',
      'getModelDownloadState', 'isCancelled', 'diagPush', 'setProgress',
      'modelDownloadInflight', 'persistModelDownloadInflight',
      'modelDeleteInProgress', 'hayaiWaitGiveUpAction',
      'waitTombstoneRewaitWanted', 'modelDownloadErrors',
      'modelDownloadGaveUp', 'modelDownloadAttemptLive',
      'modelDownloadLastActive', 'modelRestartDecision',
      'modelWaitGiveUpMessage', 'refundRestartCount',
      'triggerModelDownload', 'modelLiveLoaded',
      'MODEL_DOWNLOAD_STALL_MS', 'MODEL_DOWNLOAD_WAIT_MS',
      code + '\nreturn waitForModels;');
    const wait = fn(
      async () => true, async () => false, async () => false,
      async () => {}, async (...a) => { calls.push(a); },
      async (opts) => {
        if (opts.onlyGroups && opts.onlyGroups.includes('ocr-distil')) {
          return { missing: distilMissing ? [{ id: 'ocr-distil-u8s8', group: 'ocr-distil' }] : [], files: [] };
        }
        // Required gate: Distil must be excluded by the wait.
        if (opts.includeDistil) throw new Error('wait gated on Distil');
        return { missing: [], files: [], totalBytes: 1, loadedBytes: 1 };
      },
      () => false, () => {}, () => {}, new Map(), () => {},
      new Map(), hayaiWaitGiveUpAction, waitTombstoneRewaitWanted,
      new Map(), new Map(), () => false, () => 0,
      () => 'gaveup', () => 'gave up', () => {}, () => null,
      () => 0, 180000, 900000);
    return { wait, calls };
  };
  const miss = makeWait(true);
  const r1 = await miss.wait('run1', true, false, undefined,
    { sourceLang: 'ja', includeBaberu: true, includeInpaint: true });
  check('C1 wait: missing Distil returns Baberu fallback, download still started',
    r1.useDistil === false && miss.calls.length === 1 && miss.calls[0][2] === true);
  const present = makeWait(false);
  const r2 = await present.wait('run2', true, false, undefined,
    { sourceLang: 'ja', includeBaberu: true, includeInpaint: true });
  check('C1 wait: present Distil stays Distil', r2.useDistil === true);
}

// ---------- ensureModels simulation (C1 delete + C2 sticky) ----------
{
  const code = extract(sw, '    async function ensureModels(', '\n    let mlPrepped');
  const makeEnsure = (S) => {
    const preamble = `
      let modelsReady = ${S.modelsReady}, modelsError = ${S.modelsError ? "new Error('sticky')" : 'null'};
      let cacheEngineFlipped = false, inpaintReady = false, inpaintError = null;
      let runUseHayai = ${S.runUseHayai}, runUseDistil = ${S.runUseDistil};
      const runDistilWanted = ${S.runUseDistil};
      let hayaiDeleteGeneration = 1, baberuDeleteGeneration = 0;
      let detectorDeleteGeneration = 0, inpaintDeleteGeneration = 0;
      let distilDeleteGeneration = 1;
      let modelsHayaiDeleteGen = 0, modelsBaberuDeleteGen = 0;
      let modelsDetectorDeleteGen = 0, modelsInpaintDeleteGen = 0;
      let modelsDistilDeleteGen = 0;
      const settings = { sourceLang: '${S.sourceLang}', bypassInpaint: false, cacheOcrEngine: '' };
      const runId = 'run';
    `;
    const fn = new Function(
      'getModelDownloadState', 'hayaiDeletedOptOut', 'modelDeleteInProgress',
      'distilBaberuFallbackWanted', 'setCacheOcrEngine', 'diagPush',
      'persistDiagStage', 'waitForModels',
      preamble + code + `
      return { ensureModels, state: () => ({
        modelsReady, modelsError: !!modelsError, cacheEngineFlipped,
        runUseHayai, runUseDistil, cache: settings.cacheOcrEngine }) };`);
    return fn(
      async (opts) => {
        const g = (opts.onlyGroups || [])[0];
        if (g === 'ocr-hayai') return { missing: S.hayaiMissing ? [{ id: 'h' }] : [] };
        if (g === 'ocr-distil') return { missing: S.distilMissing ? [{ id: 'd' }] : [] };
        return { missing: [] };
      },
      async () => true, new Map(), distilBaberuFallbackWanted,
      (settings, useHayai, useDistil) => {
        settings.cacheOcrEngine = useHayai ? 'hayai' : (useDistil ? 'distil' : 'baberu');
      },
      () => {}, () => {},
      async () => ({ useHayai: false, useDistil: false }));
  };
  // C2: auto, sticky error, Hayai deleted+missing -> Baberu.
  const c2 = makeEnsure({ modelsReady: false, modelsError: true, runUseHayai: true, runUseDistil: false, sourceLang: 'auto', hayaiMissing: true, distilMissing: false });
  await c2.ensureModels();
  const s2 = c2.state();
  check('C2 sticky auto Hayai delete flips Baberu, clears sticky, cache flipped',
    s2.runUseHayai === false && s2.modelsReady === true && !s2.modelsError &&
    s2.cache === 'baberu' && s2.cacheEngineFlipped === true);
  // C1: ja+test ready, Distil deleted+missing -> Baberu, ready stands.
  const c1 = makeEnsure({ modelsReady: true, modelsError: false, runUseHayai: false, runUseDistil: true, sourceLang: 'ja', hayaiMissing: false, distilMissing: true });
  await c1.ensureModels();
  const s1 = c1.state();
  check('C1 Distil delete mid-run flips Baberu, modelsReady stands, cache flipped',
    s1.runUseDistil === false && s1.modelsReady === true &&
    s1.cache === 'baberu' && s1.cacheEngineFlipped === true);
}

// ---------- delete aftermath simulation ----------
{
  const code = extract(sw, 'async function deleteModelGroupAndRestart(', '\nfunction enqueueModelDelete');
  const makeDelete = (wanted) => {
    const downloads = [];
    const fn = new Function(
      'markDeleteDoomedAttempts', 'deleteModelGroup', 'modelDeleteGuardRelease',
      'clearModelDownloadStateForGroup', 'callMl', 'MSG', 'MODEL_GROUPS',
      'hayaiManualRestartPending', 'hayaiManualRestartKind',
      'getSettings', 'hayaiDeleteAutoRestart', 'hayaiQueuedRestartWanted',
      'dropQueuedRestart', 'includeOptionalModels', 'includeDistilModels',
      'downloadAllMissingModels', 'diagPush', 'setHayaiDeletedOptOut',
      'let baberuDeleteGeneration=0,detectorDeleteGeneration=0,inpaintDeleteGeneration=0,distilDeleteGeneration=0,hayaiDeleteGeneration=0;\n' +
      code + '\nreturn deleteModelGroupAndRestart;');
    const del = fn(
      () => {}, async () => {}, () => {}, () => {},
      async () => {}, { ML_RESET: 'ml-reset' },
      [{ id: 'ocr-distil', files: [{ id: 'ocr-distil-u8s8' }] }],
      new Set(), new Map(), async () => ({}), () => false, () => false,
      () => {}, async () => ({}), async () => wanted,
      async (...a) => { downloads.push(a); }, () => {}, async () => {});
    return { del, downloads };
  };
  const nonJa = makeDelete(false);
  await nonJa.del('ocr-distil');
  check('C1 delete non-ja sticks: no aftermath download', nonJa.downloads.length === 0);
  const ja = makeDelete(true);
  await ja.del('ocr-distil');
  check('C1 delete ja+test re-downloads via models-heal scope',
    ja.downloads.length === 1 && ja.downloads[0][0] === 'models-heal' &&
    ja.downloads[0][1].includes('ocr-distil'));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
