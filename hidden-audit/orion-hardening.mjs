// Orion/iOS hardening headless tests (2.5.3/1.9.3).
// Run: node hidden-audit/orion-hardening.mjs
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

let failures = 0;
const ok = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) failures++; };
const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

// --- streaming SHA-256 vs crypto, odd chunk splits + padding edges
const specs = await import('../src/shared/model-specs.js');
for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100000]) {
  const b = randomBytes(n);
  const h = specs.createSha256();
  for (let i = 0; i < n; i += 7) h.update(b.subarray(i, i + 7));
  ok('sha256 streaming n=' + n, h.hex() === createHash('sha256').update(b).digest('hex'));
}

// --- low-memory detection + crop-scaled OCR timeout (bridge)
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', maxTouchPoints: 5 },
  configurable: true,
});
const bridge = await import('../src/background/ml-bridge.js');
ok('lowmem iPhone UA', bridge.isLowMemoryDevice() === true);
const { MSG } = await import('../src/shared/contracts.js');
ok('ocr timeout floor 120s', bridge.mlTimeoutFor({ type: MSG.ML_OCR, crops: [{}] }) === 120000);
ok('ocr timeout scales', bridge.mlTimeoutFor({ type: MSG.ML_OCR, crops: Array(10).fill({}) }) === 180000);
ok('ocr timeout cap 300s', bridge.mlTimeoutFor({ type: MSG.ML_OCR, crops: Array(100).fill({}) }) === 300000);
ok('detect timeout unchanged', bridge.mlTimeoutFor({ type: MSG.ML_DETECT }) === 30000);

// --- source-level behavior pins
const b = src('src/background/ml-bridge.js');
ok('lowmem no in-process fallback', b.includes('refusing in-process compute'));
ok('alarm +60s grace', b.includes('+ 60000; // +60s grace'));
ok('alarm failure diag', b.includes('ML alarm backup could not be armed'));
ok('timeout no cancel poison', b.includes('timeoutOnly: true'));
ok('worker recycle stage boundary', b.includes('ML worker recycled after'));
ok('ready-wait excluded preflight', b.includes('Ready-wait excluded from the op timeout'));
ok('OOM freed mark', b.includes('e.mlFreed = true'));
ok('host-reset retry marks all sites', (b.match(/mlHostReset: true/g) || []).length >= 5 && b.includes('err.mlHostReset = true'));
ok('ensure awaits restart', b.includes('await restartingPromise') && b.includes('ensureMlHost(runId, true)'));

const o = src('src/offscreen/offscreen.js');
ok('ensureModel diag', o.includes("mlDiagLine('ensureModel '"));
ok('arena off lowmem', o.includes('enableCpuMemArena: false'));
ok('ML_DIAG realm/ua/touch/resident', o.includes('realm: context') && o.includes('resident: residentModels()'));
ok('download serialize lowmem', o.includes('downloadQueue'));
ok('OOM retry only freed', o.includes('nothing freed: retry would OOM identically'));
ok('crop stddev debug only', o.includes('...(debug ? { stddev:'));

const sw = src('src/background/service-worker.js');
ok('retry only host reset', sw.includes('e.mlTimeout && e.mlHostReset'));
ok('OOM retry only freed (SW)', sw.includes('e.mlFreed'));
ok('skip-inpaint gate', sw.includes('includeInpaint: !settings.bypassInpaint'));
ok('ensureContent single-flight', sw.includes('ensureContentInflight'));
ok('ad popup gate reverted (pendingUrl miss + permanent block)', !sw.includes('adPopupTabs'));
ok('no-pics proven via unresolved, no negative cache', sw.includes('e.noPicsProven') && sw.includes('err.noPicsProven = unresolved === 0') && !sw.includes('noPicsNegativeCache'));
// Tab close + navigation cancel every run on the tab, manual
// included (a manual run left going blocks other tabs / renders
// onto the new page) — the old auto-only predicate is stale.
ok('cancel runs close/nav (manual included)', (sw.match(/cancelRunsWhere\(r => r\.tabId === tabId[,)]/g) || []).length >= 2);
ok('orphan ML-death cap from checkpoint', sw.includes('const MAX_AUTO_RESUMES = mlDeath ? ocrResumeCap(ocrCpForCap) : 2'));
ok('alarm skip live', sw.includes('Alarm recovery skipped — run is still live'));
ok('keepalive sweep', sw.includes('Keepalive sweep: cleared dead run alarm'));
ok('persisted ML dispatch', sw.includes('beginMlTypeInFlight(runId, msg.type)') && sw.includes('mlType: type, mlAt: Date.now()'));
ok('fresh active recheck', sw.includes('tab no longer active'));
ok('poll backoff', sw.includes('pollDelay = Math.min(2000'));
ok('crop data debug only', sw.includes('data: settings.debugMode ? c.data : null'));
ok('no-pics terminal idle', sw.includes("setProgress(runId, 'idle', 0)"));

const c = src('src/content/content.js');
ok('content early ping listener', c.includes('__ctEarlyPingListener') && c.includes('__ctContentLoading'));
ok('force-load single-flight', c.includes('forceLoadInflight'));
ok('force-load hidden partial', c.includes('hiddenPartial'));
ok('idle quiet terminal', c.includes("st === 'idle'"));

const opt = src('src/ui/options.js');
ok('settings busy auto-retry', opt.includes('modelsBusyRetries'));
ok('settings focus refresh', opt.includes("addEventListener('focus'"));
ok('settings iOS hint', opt.includes('models_ios_hint'));
ok('runs format ml/resumes', opt.includes("' resumes='"));
ok('1-image header', opt.includes("imageCount === 1 ? '' : 's'"));

// --- locale parity for new keys
import { readdirSync } from 'node:fs';
const locales = readdirSync(new URL('../_locales', import.meta.url));
ok('22 locales', locales.length === 22);
for (const loc of locales) {
  const d = JSON.parse(src('_locales/' + loc + '/messages.json'));
  if (!d.models_retry || !d.models_ios_hint || !d.models_busy_retrying) ok('locale keys ' + loc, false);
}
ok('locale new keys all present', true);


ok('manual preempt honoured', sw.includes('manual run preempted this start'));
ok('ping timeout not absent', sw.includes('script may be present but not answering; not injecting on top'));
ok('injection late re-ping', sw.includes('answered after injection timeout'));
ok('inventory fallback after injection fail', sw.includes('trying picture inventory directly'));
ok('unproven empty not screenshot blame', sw.includes('still loading or the content script did not finish'));
ok('ensureContent joiner throwOnFail', sw.includes('Joiner keeps its own failure semantics'));
ok('ocr heartbeat diag 15s', sw.includes('OCR waiting ') && sw.includes('}, 15000);'));
ok('ocr prep diag + microstage', sw.includes('OCR prep: ') && sw.includes("persistDiagStage(runId, 'ocr-load')"));
ok('detect checkpoint write/read/clear', sw.includes('ctDetectCheckpoint') && sw.includes('Resuming from detect checkpoint'));
ok('lowmem threads=1 import', o.includes('__ctLowMemAtImport ? 1'));
ok('lowmem session basic+no prepack', o.includes("graphOptimizationLevel: 'basic'") && o.includes("disable_prepacking: '1'"));
ok('ensureModel start diag', o.includes("' start resident=["));
ok('ML_OCR entry/crop diag', o.includes('ML_OCR entry engine=') && o.includes('ML_OCR crop '));


// --- per-crop OCR checkpoint: kill simulation (make-it-work)
const oc = await import('../src/shared/ocr-checkpoint.js');
{
  // Kill after every single crop: each restart resumes next crop, completes.
  let store = oc.newOcrCheckpoint('k', 100, 100, 5);
  let restarts = 0, guard = 0;
  while (oc.ocrCheckpointProgress(store).remaining > 0 && guard++ < 50) {
    const cp = JSON.parse(JSON.stringify(store)); // persisted state only
    const id = [0,1,2,3,4].find(i => oc.ocrCropState(cp, i) === 'pending');
    oc.markOcrAttempt(cp, id); store = JSON.parse(JSON.stringify(cp)); // attempt persisted pre-call
    oc.recordOcrResult(cp, { id, text: 't' + id, chars: 2 });
    store = JSON.parse(JSON.stringify(cp)); restarts++; // kill here
  }
  const prog = oc.ocrCheckpointProgress(store);
  ok('kill-after-each-crop completes', prog.done === 5 && prog.remaining === 0 && restarts === 5);
  ok('checkpoint texts survive', [0,1,2,3,4].every(i => store.results[i].text === 't' + i));
}
{
  // Same crop kills at normal + half, split succeeds: bubble read, not skipped.
  let store = oc.newOcrCheckpoint('k', 100, 100, 3);
  const strategies = [];
  let guard = 0;
  while (oc.ocrCheckpointProgress(store).remaining > 0 && guard++ < 50) {
    const cp = JSON.parse(JSON.stringify(store));
    const id = [0,1,2].find(i => oc.ocrCropState(cp, i) === 'pending');
    const attempt = oc.markOcrAttempt(cp, id);
    if (id === 1) strategies.push(oc.ocrStrategyForAttempt(attempt));
    store = JSON.parse(JSON.stringify(cp));
    if (id === 1 && attempt < 3) continue; // dies at normal, then half
    oc.recordOcrResult(cp, { id, text: 't' + id, chars: 2 });
    store = JSON.parse(JSON.stringify(cp));
  }
  const prog = oc.ocrCheckpointProgress(store);
  ok('kill twice then split reads bubble', prog.done === 3 && prog.failed === 0 && strategies.join() === 'normal,half,split');
}
{
  // Crop kills at all three strategies: failed state, run must report
  // failure (SW throws), never skip-as-success.
  let store = oc.newOcrCheckpoint('k', 100, 100, 1);
  for (let a = 0; a < 3; a++) { oc.markOcrAttempt(store, 0); store = JSON.parse(JSON.stringify(store)); }
  ok('kill at all strategies = failed', oc.ocrCropState(store, 0) === 'failed' && oc.ocrCheckpointProgress(store).failed === 1);
  ok('resume cap bounded by attempts', oc.ocrResumeCap(store) === 6);
  ok('invalid checkpoint rejected', !oc.validOcrCheckpoint(store, 'other', 100, 100, 1));
  ok('failed crop throws, not skipped', sw.includes('Translation stopped instead of skipping it') && !sw.includes('continuing without it'));
  ok('half+split retry wired', sw.includes("strategy === 'half'") && sw.includes("strategy === 'split'") && sw.includes('resizeBilinearRGBA(c.data'));
}
ok('per-crop checkpoint wired', sw.includes('ctOcrCheckpoint') && sw.includes('markOcrAttempt(ocrCp, i)') && sw.includes('one crop at a time (checkpointed)'));
ok('degraded keeps smallest OCR', sw.includes('smallest OCR kept') && !sw.includes('ocrDistilTest: false'));
ok('orphan cap scales with checkpoint', sw.includes('ocrResumeCap(ocrCpForCap)'));


// --- FIX ROUND 1 (2.5.8/1.9.8) behavioral
{
  const cp100 = oc.newOcrCheckpoint('k', 10, 10, 100);
  ok('resume cap hard max 12 (not 303)', oc.ocrResumeCap(cp100) === 12);
  const stale = { ...oc.newOcrCheckpoint('k', 10, 10, 100), at: Date.now() - oc.OCR_CHECKPOINT_TTL_MS - 1 };
  ok('stale checkpoint cap 1 + invalid', oc.ocrResumeCap(stale) === 1 && !oc.validOcrCheckpoint(stale, 'k', 10, 10, 100));
  ok('degraded bypass key matches checkpoint', oc.checkpointKeyMatches('v2t3~h~1x1~ja~0.5~m~false~false', 'v2t3~h~1x1~ja~0.5~m~false~true')
    && oc.checkpointKeyFor('v2t3~h~1x1~ja~0.5~m~false~true') === 'v2t3~h~1x1~ja~0.5~m~false~cp');
  const cp = oc.newOcrCheckpoint(oc.checkpointKeyFor('a~false'), 10, 10, 2);
  oc.markOcrAttempt(cp, 0); oc.unmarkOcrAttempt(cp, 0);
  ok('ordinary error rolls attempt back', oc.ocrCropState(cp, 0) === 'pending' && !cp.attempts[0]);
  ok('valid checkpoint across bypass flip', oc.validOcrCheckpoint(cp, 'a~true', 10, 10, 2));
}
ok('download timeout covers serializer queue', bridge.mlTimeoutFor({ type: MSG.ML_DOWNLOAD }, 2) === 45 * 60 * 1000
  && bridge.mlTimeoutFor({ type: MSG.ML_DOWNLOAD }) === 15 * 60 * 1000);
ok('recycle only explicit stage boundary', b.includes('msg.recycleAfter && isLowMemoryDevice()') && !b.includes('msg.type === MSG.ML_OCR ||'));
ok('recycle download/restart guard', b.includes('await mlDownloadInFlight()') && b.includes('!restartingPromise'));
ok('timeoutOnly attempt-token-scoped', b.includes('attemptToken') && o.includes('cancelledAttempts') && o.includes('attemptToken ?? attempt'));
ok('download stop kills queued serializer jobs', o.includes('downloadStopGen') && o.includes('gen !== downloadStopGen'));
ok('OOM frees all groups (no short-circuit)', o.includes("].some(Boolean)") && !o.includes("|| (await resetGroup"));
ok('baberuRest sticky per run', o.includes('baberuRestRunId === runId') && o.includes('baberuRestRunId = runId'));
ok('desktop SHA native, lowmem streaming', src('src/shared/model-specs.js').includes('!lowMemHash && typeof crypto'));
ok('options busy timer single + seq-guarded', opt.includes('modelsBusyTimer') && opt.includes('retrySeq === refreshModelsSeq'));
ok('early ping loading re-injects', sw.includes('loading flag stuck'));
ok('fresh URL veto removed, active kept', !sw.includes('tab URL changed while starting') && sw.includes('tab no longer active'));
ok('cancel pill quiet on navigation', sw.includes('quietCancelPill') && sw.includes("{ quietPill: true }"));
ok('force-load partial clears dedupe', sw.includes('forceLoadPartial') && sw.includes('r.partial') && c.includes('document.hidden && needsScroll()'));
ok('below-min proven quiet', (sw.match(/err\.noPicsProven = unresolved === 0/g) || []).length === 2);
ok('content unresolved count', c.includes('lastInventoryUnresolved') && c.includes('unresolved: lastInventoryUnresolved'));
ok('stale mlType cleared on stage change', sw.includes('prev.stage === stage ? prev.mlType'));
ok('checkpoint poison rollback + failed clears', sw.includes('unmarkOcrAttempt(ocrCp, i)') && sw.includes('Next run starts fresh'));
ok('per-crop recycle last only', sw.includes('recycleAfter: pi === pendingIds.length - 1'));
ok('lowmem debug thumbs null-safe', sw.includes('crops.filter(x => x.data).slice(0, 40)'));
ok('skip-inpaint keeps download marks', sw.includes("f.group === 'inpaint' && includeInpaint === false"));

// --- FIX ROUND 2 (2.5.9/1.9.9)
ok('lowmem doc recycle stage-only success-only', b.includes('ML host document recycled after')
  && b.includes('settledOk && msg.recycleAfter && isLowMemoryDevice()')
  && b.includes('chrome.offscreen.closeDocument()'));
ok('force-load partial all-no-text return', sw.includes('noText: true, ...(forceLoadPartial ? { partial: true }'));
ok('mlType parallel branch preserved', sw.includes('mlTypeInFlight.get(runId)?.type')
  && sw.includes("withMlTypeInFlight(runId, MSG.ML_GPU_INPAINT")
  && sw.includes("{ mlType: '', mlAt: 0 }")
  && sw.includes("extra && 'mlType' in extra"));
{
  const gate = sw.slice(sw.indexOf('Master switch flipped during the gate await'));
  const order = ['await getSettings()', 'tab no longer active', 'manual run preempted this start', 'runPipeline(tabId, { auto: true']
    .map(s => gate.indexOf(s));
  ok('manual preempt after getSettings+active rechecks', order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])));
}
ok('recycle LOW sites (pretranslate/sliced/split)', sw.includes('threshold: settings.detectionThreshold, runId, recycleAfter: true')
  && sw.includes('recycleAfter: y1 >= h')
  && sw.includes('si === subs.length - 1'));
{
  // Behavioral: Chrome/Orion doc recycle on lowmem (iPhone UA above).
  let closes = 0, failDetect = false;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => msg.type === MSG.ML_PING ? { ok: true }
      : failDetect ? { ok: false, error: 'boom' } : { ok: true, boxes: [] } },
    offscreen: { closeDocument: async () => { closes++; }, createDocument: async () => {} },
    storage: { local: { get: async () => ({}) } },
  };
  await bridge.callMl({ type: MSG.ML_DETECT, recycleAfter: true });
  ok('doc recycled after successful stage', closes === 1);
  await bridge.callMl({ type: MSG.ML_DETECT });
  ok('no recycle without stage flag', closes === 1);
  failDetect = true;
  await bridge.callMl({ type: MSG.ML_DETECT, recycleAfter: true }).catch(() => {});
  ok('no recycle after failed stage (retry host kept)', closes === 1);
  delete globalThis.chrome;
}

// --- FIX ROUND 3 (2.5.10/1.9.10)
ok('recycle GPU guard both checks', (b.match(/activeChromeGpuJobs\.size === 0/g) || []).length >= 2);
ok('restartingPromise identity finally x2', (b.match(/if \(restartingPromise === p\) restartingPromise = null/g) || []).length === 2
  && !b.includes('finally(() => { restartingPromise = null; })'));
ok('restart rechecks claim after download await', b.includes('if (restartingPromise) { decide(true); return restartingPromise; }'));
ok('bounded closeDocument all sites', b.includes('ML_CLOSE_DOCUMENT_TIMEOUT_MS = 5000')
  && (b.match(/await closeMlDocumentBounded\(\);/g) || []).length === 4
  && (b.match(/chrome\.offscreen\.closeDocument\(\)/g) || []).length === 1);
{
  const gate = sw.slice(sw.indexOf('Master switch flipped during the gate await'));
  const order = ['manual run preempted this start', 'a run started on another tab while starting', 'runPipeline(tabId, { auto: true']
    .map(s => gate.indexOf(s));
  ok('auto final other-tab recheck before start', order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])));
}
{
  // Behavioral: recycle must not close the doc under a Chrome GPU
  // job (it bypasses callMl tracking), and a closeDocument that
  // never settles must not hang the recycle (5s bound).
  let closes = 0, hangClose = false;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => msg.type === MSG.ML_PING ? { ok: true } : { ok: true, boxes: [] } },
    offscreen: {
      closeDocument: () => { closes++; return hangClose ? new Promise(() => {}) : Promise.resolve(); },
      createDocument: async () => {},
    },
    storage: { local: { get: async () => ({}) } },
  };
  let resolveGpu;
  const gpuP = bridge.runChromeGpuInpaint({
    runId: 'gpu-run', patches: [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }],
    ensureHost: async () => {},
    sendGpuMessage: () => new Promise(r => { resolveGpu = r; }),
    cancelGpuMessage: () => {},
  });
  await new Promise(r => setTimeout(r, 50)); // job registered + sent
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'other-run', recycleAfter: true });
  ok('no doc recycle under GPU job', closes === 0);
  resolveGpu({ ok: true, results: [] });
  await gpuP;
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'other-run', recycleAfter: true });
  ok('doc recycle resumes after GPU job', closes === 1);
  hangClose = true;
  const t0 = Date.now();
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'other-run', recycleAfter: true });
  const waited = Date.now() - t0;
  ok('hung closeDocument bounded (~5s, not forever)', closes === 2 && waited >= 4000 && waited < 15000);
  delete globalThis.chrome;
}

// --- FIX ROUND 4 (2.5.11/1.9.11)
ok('restart GPU guard entry+recheck', (b.match(/activeChromeGpuJobs\.size !== 0/g) || []).length >= 4);
ok('blocked-kill GPU guard', b.includes('closing here would kill that job'));
ok('deferred restart GPU settle fire', b.includes('maybeFireDeferredRestart();\n  }\n}\n\n// Canvas'));
ok('late close seq + hasDocument recreate', b.includes('mlCloseSettledSeq !== closeSettledAtStart')
  && b.includes('chrome.offscreen.hasDocument') && b.includes('docGone = true'));
{
  // Behavioral: restart must not close the doc under a Chrome GPU
  // job; the deferred restart fires when the job settles.
  let closes = 0;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => msg.type === MSG.ML_PING ? { ok: true } : { ok: true, boxes: [] } },
    offscreen: { closeDocument: async () => { closes++; }, createDocument: async () => {} },
    storage: { local: { get: async () => ({}) } },
  };
  let resolveGpu;
  const gpuP = bridge.runChromeGpuInpaint({
    runId: 'gpu-run4', patches: [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }],
    ensureHost: async () => {},
    sendGpuMessage: () => new Promise(r => { resolveGpu = r; }),
    cancelGpuMessage: () => {},
  });
  await new Promise(r => setTimeout(r, 50)); // job registered + sent
  await bridge.restartMlHost('other-run4');
  ok('restart deferred under GPU job (no close)', closes === 0);
  resolveGpu({ ok: true, results: [] });
  await gpuP;
  await new Promise(r => setTimeout(r, 300)); // deferred restart fires
  ok('deferred restart fires after GPU job settles', closes === 1);
  delete globalThis.chrome;
}
{
  // Behavioral: a close settling after the 5s bound must not strand
  // restart's ensure poll for 60s — the poll sees the settlement,
  // recreates, and returns ready. No hasDocument in this mock: the
  // close sequence alone must carry it.
  let exists = true, ready = false, creates = 0;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) { if (ready) return { ok: true }; throw new Error('no listener'); }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: () => new Promise(r => setTimeout(() => { exists = false; ready = false; r(); }, 6000)),
      createDocument: async () => {
        creates++;
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true;
      },
    },
    storage: { local: { get: async () => ({}) } },
  };
  const t0 = Date.now();
  await bridge.restartMlHost('late-close-run');
  const waited = Date.now() - t0;
  ok('late close: ensure poll recreates, no 60s strand', ready && creates >= 2 && waited >= 5000 && waited < 20000);
  delete globalThis.chrome;
}
{
  // Behavioral: doc vanishing mid-poll with no close this SW
  // initiated (hasDocument reports absence) also recreates at once.
  let exists = true, ready = false, creates = 0;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) { if (ready) return { ok: true }; throw new Error('no listener'); }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: async () => { exists = false; ready = false; },
      createDocument: async () => {
        creates++;
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true;
      },
      hasDocument: async () => exists,
    },
    storage: { local: { get: async () => ({}) } },
  };
  const t0 = Date.now();
  const ensureP = bridge.ensureMlHost('gone-run');
  await new Promise(r => setTimeout(r, 300)); // poll running on loading doc
  exists = false; // external/late close lands
  await ensureP;
  const waited = Date.now() - t0;
  ok('doc gone mid-poll: recreate, no 60s strand', ready && creates >= 2 && waited < 10000);
  delete globalThis.chrome;
}

// --- FIX ROUND 5 (2.5.12/1.9.12)
ok('slow-start close GPU guard + recheck after download await',
  b.includes('activeChromeGpuJobs.size === 0 &&\n            !(await mlDownloadInFlight()) &&\n            activeChromeGpuJobs.size === 0'));
ok('timeout/OOM reporting keys off restart claim decision',
  b.includes('requestMlHostRestart(runId, resolve)') && b.includes('requestMlHostRestart(msg.runId, resolve)')
  && b.includes('if (await restartClaimed) hostReset = true')
  && b.includes('if (restartClaimed && !directHandlers()'));
{
  // Behavioral: under a registered GPU job the restart defers, so
  // neither a timeout (mlHostReset) nor an OOM (mlFreed) may report
  // the host reset/freed — callMlChecked would retry into the same
  // wedged/unfreed doc. The deferred restart still fires on settle,
  // and without a GPU job the OOM freed report returns.
  let closes = 0, detectOom = false;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) return { ok: true };
      if (msg.type === MSG.ML_DIAG) return new Promise(() => {}); // hung op: 10s timeout
      if (msg.type === MSG.ML_DETECT && detectOom) return { ok: false, error: 'out of memory' };
      return { ok: true, boxes: [] };
    } },
    offscreen: { closeDocument: async () => { closes++; }, createDocument: async () => {} },
    storage: { local: { get: async () => ({}) } },
  };
  const startGpu = (runId) => {
    let resolveGpu;
    const p = bridge.runChromeGpuInpaint({
      runId, patches: [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }],
      ensureHost: async () => {},
      sendGpuMessage: () => new Promise(r => { resolveGpu = r; }),
      cancelGpuMessage: () => {},
    });
    return { p, resolve: () => resolveGpu({ ok: true, results: [] }) };
  };
  // OOM under GPU job: no mlFreed, no close until the job settles.
  detectOom = true;
  const gpu1 = startGpu('gpu-run5a');
  await new Promise(r => setTimeout(r, 50)); // job registered + sent
  const oomErr = await bridge.callMl({ type: MSG.ML_DETECT, runId: 'oom-run5' }).catch(e => e);
  ok('OOM under GPU job: mlFreed not reported', oomErr instanceof Error && !oomErr.mlFreed && closes === 0);
  gpu1.resolve();
  await gpu1.p;
  await new Promise(r => setTimeout(r, 300)); // deferred restart fires
  ok('OOM deferred restart fires after GPU job settles', closes === 1);
  // OOM with no GPU job: freed reported, restart closes at once.
  const oomErr2 = await bridge.callMl({ type: MSG.ML_DETECT, runId: 'oom-run5' }).catch(e => e);
  await new Promise(r => setTimeout(r, 300));
  ok('OOM without GPU job: mlFreed reported + restart closes', oomErr2.mlFreed === true && closes === 2);
  detectOom = false;
  // Timeout under GPU job: mlHostReset not reported.
  const gpu2 = startGpu('gpu-run5b');
  await new Promise(r => setTimeout(r, 50));
  const toErr = await bridge.callMl({ type: MSG.ML_DIAG, runId: 'diag-run5' }).catch(e => e);
  ok('timeout under GPU job: mlTimeout but no mlHostReset', toErr.mlTimeout === true && !toErr.mlHostReset && closes === 2);
  gpu2.resolve();
  await gpu2.p;
  await new Promise(r => setTimeout(r, 300));
  ok('timeout deferred restart fires after GPU job settles', closes === 3);
  delete globalThis.chrome;
}

// --- FIX ROUND 6 (2.5.13/1.9.13)
ok('ensure joins creatingPromise before alive check',
  b.indexOf('  if (creatingPromise) {') >= 0
  && b.indexOf('  if (creatingPromise) {') < b.indexOf('  const closeSettledBeforeAlive = mlCloseSettledSeq;'));
ok('blocked-kill rechecks GPU/other/download after download await',
  b.includes('} else if (activeChromeGpuJobs.size !== 0 || otherRunsMlInFlight(runId) ||'));
ok('restart decision callback at claim/defer points',
  (b.match(/decide\(false\)/g) || []).length >= 5 && (b.match(/decide\(true\)/g) || []).length >= 2);
{
  // Behavioral: a fresh persisted download mark (download started
  // before a SW restart; in-memory count 0) defers the restart, so
  // neither OOM (mlFreed) nor timeout (mlHostReset) may report the
  // host freed/reset. Clearing the mark restores both reports.
  let closes = 0, detectOom = true;
  let dlMark = { ctModelDlInflight: { m: Date.now() } };
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) return { ok: true };
      if (msg.type === MSG.ML_DIAG) return new Promise(() => {}); // hung op: 10s timeout
      if (msg.type === MSG.ML_DETECT && detectOom) return { ok: false, error: 'out of memory' };
      return { ok: true, boxes: [] };
    } },
    offscreen: { closeDocument: async () => { closes++; }, createDocument: async () => {} },
    storage: { local: { get: async () => dlMark } },
  };
  const oomErr = await bridge.callMl({ type: MSG.ML_DETECT, runId: 'oom-run6' }).catch(e => e);
  await new Promise(r => setTimeout(r, 300));
  ok('OOM under persisted download: mlFreed not reported, no close',
    oomErr instanceof Error && !oomErr.mlFreed && closes === 0);
  detectOom = false;
  const toErr = await bridge.callMl({ type: MSG.ML_DIAG, runId: 'diag-run6' }).catch(e => e);
  await new Promise(r => setTimeout(r, 300));
  ok('timeout under persisted download: mlTimeout but no mlHostReset, no close',
    toErr.mlTimeout === true && !toErr.mlHostReset && closes === 0);
  dlMark = {};
  detectOom = true;
  const oomErr2 = await bridge.callMl({ type: MSG.ML_DETECT, runId: 'oom-run6' }).catch(e => e);
  await new Promise(r => setTimeout(r, 300));
  ok('OOM after persisted mark clears: mlFreed reported + restart closes',
    oomErr2.mlFreed === true && closes === 1);
  delete globalThis.chrome;
}
{
  // Behavioral: a GPU job registering during the blocked-kill close
  // must not send into the closing doc even when the doc answers
  // ping 'ready' mid-close (wedge cleared / scripts ran during the
  // slow close). Its ensure joins the creator, waits the close out,
  // recreates, and only then sends.
  const events = [];
  let exists = true, ready = false, creates = 0;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) {
        if (ready) return { ok: true };
        return new Promise(() => {}); // blocked: 3s probe race expires
      }
      if (msg.type === MSG.ML_GPU_INPAINT) {
        events.push('gpu-send exists=' + exists + ' ready=' + ready);
        return { ok: true, results: [] };
      }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: () => {
        events.push('close-start');
        return new Promise(r => setTimeout(() => {
          exists = false; ready = false; events.push('close-settled'); r();
        }, 1000));
      },
      createDocument: async () => {
        creates++;
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true; events.push('create');
      },
    },
    storage: { local: { get: async () => ({}) } },
  };
  const ensureErrP = bridge.ensureMlHost('blocked-run6').catch(e => e);
  // Wait for the blocked-kill close to start (2 blocked probes).
  for (let i = 0; i < 200 && !events.includes('close-start'); i++) {
    await new Promise(r => setTimeout(r, 50));
  }
  ok('blocked-kill close started', events.includes('close-start'));
  ready = true; // doc answers ping during the slow close
  const gpuRes = await bridge.runChromeGpuInpaint({
    runId: 'gpu-run6', patches: [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }],
    cancelGpuMessage: () => {},
  }).catch(e => e);
  const ensureErr = await ensureErrP;
  ok('blocked-kill creator reports host reset', ensureErr && ensureErr.mlHostReset === true);
  ok('GPU registering during close sends only to recreated doc',
    gpuRes && Array.isArray(gpuRes.results) && creates >= 1
    && events.indexOf('close-settled') >= 0
    && events.findIndex(e => e.startsWith('gpu-send')) > events.indexOf('close-settled')
    && events.some(e => e === 'gpu-send exists=true ready=true'));
  delete globalThis.chrome;
}

// --- FIX ROUND 7 (2.5.14/1.9.14)
ok('alive shortcuts snapshot close seq (joiner + main)',
  (b.match(/closeSettledBeforeAlive/g) || []).length >= 4
  && (b.match(/mlCloseSettledSeq === closeSettledBeforeAlive/g) || []).length === 2);
ok('poll ready rechecks close seq snapshot',
  (b.match(/mlCloseSettledSeq !== closeSettledAtStart/g) || []).length >= 2);
ok('persisted download storage read bounded 3s fail-open',
  b.includes('MODEL_DL_STORAGE_READ_TIMEOUT_MS = 3000')
  && b.includes('if (saved === readTimeout)'));
{
  // Behavioral: a late close (settling after the 5s bound, so no
  // creating/restarting promise is left to join) that settles
  // during ensure's alive ping must not release the caller on the
  // dead doc's 'ready' reply — ensure falls through and recreates.
  const events = [];
  let exists = true, ready = true, creates = 0, pingDelayMs = 0;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) {
        const wasReady = ready;
        if (pingDelayMs) await new Promise(r => setTimeout(r, pingDelayMs));
        if (wasReady) return { ok: true }; // reply sent before the close landed
        throw new Error('no listener');
      }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: () => new Promise(r => setTimeout(() => {
        exists = false; ready = false; events.push('close-settled'); r();
      }, 6000)), // past the 5s bound: recycle returns, close still pending
      createDocument: async () => {
        creates++;
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true; events.push('create');
      },
    },
    storage: { local: { get: async () => ({}) } },
  };
  // Stage recycle starts the close; its bounded await returns at
  // ~5s with the close still pending and restartingPromise cleared.
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'recycle-run7', recycleAfter: true });
  pingDelayMs = 1500; // close settles ~1s into this ping; reply lands after
  await bridge.ensureMlHost('late-close-alive-run7');
  ok('late close during alive ping: ensure recreates, no dead-doc release',
    creates >= 1 && exists && ready
    && events.indexOf('create') > events.indexOf('close-settled'));
  delete globalThis.chrome;
}
{
  // Behavioral: a persisted-download storage read that never
  // settles must not hang the restart claim/defer decision — it
  // bounds at 3s and fails open (no download), so the restart
  // claims and closes.
  let exists = true, ready = true, closes = 0, claimed = null;
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) { if (ready) return { ok: true }; throw new Error('no listener'); }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: async () => { closes++; exists = false; ready = false; },
      createDocument: async () => {
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true;
      },
    },
    storage: { local: { get: () => new Promise(() => {}) } }, // never settles
  };
  const t0 = Date.now();
  await bridge.restartMlHost('hung-storage-run7', (c) => { claimed = c; });
  const waited = Date.now() - t0;
  ok('hung persisted-download read: 3s bound, fail-open, restart claims',
    claimed === true && closes === 1 && ready && waited >= 2500 && waited < 10000);
  delete globalThis.chrome;
}

// --- FIX ROUND 8 (2.5.15/1.9.15)
ok('GPU job snapshots close seq at send, converts late-close failure',
  b.includes('closeSettledAtSend = mlCloseSettledSeq;')
  && b.includes('mlCloseSettledSeq !== closeSettledAtSend'));
{
  // Behavioral: a close still pending when ensure returns (bounded
  // close timed out, doc answered 'ready', no settlement during the
  // ping) settles after the GPU job is sent and kills the doc under
  // it. That failure is host teardown, not a GPU failure — it must
  // convert to gpuSkipped so the SW does not mark GPU dead for the
  // version. Negative control first: a real GPU failure with no
  // close settlement in the window stays a plain failure.
  let exists = true, ready = true, gpuMode = 'fail';
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) { if (ready) return { ok: true }; throw new Error('no listener'); }
      if (msg.type === MSG.ML_GPU_INPAINT) {
        if (gpuMode === 'fail') return { ok: false, error: 'GPU worker exploded' };
        // Job running in the doc; the late close kills it mid-job.
        while (exists) await new Promise(r => setTimeout(r, 50));
        throw new Error('The message port closed before a response was received');
      }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: () => new Promise(r => setTimeout(() => {
        exists = false; ready = false; r();
      }, 6000)), // past the 5s bound: recycle returns, close still pending
      createDocument: async () => {
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true;
      },
    },
    storage: { local: { get: async () => ({}) } },
  };
  const patch = [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }];
  const realErr = await bridge.runChromeGpuInpaint({
    runId: 'gpu-real-fail-run8', patches: patch, cancelGpuMessage: () => {},
  }).catch(e => e);
  ok('real GPU failure, no close settlement: not gpuSkipped',
    realErr instanceof Error && !realErr.gpuSkipped
    && String(realErr.message).includes('GPU worker exploded'));
  // Stage recycle starts the close; bounded await returns at ~5s
  // with the close still pending. Ensure's alive ping is instant
  // (no settlement during it), so the job sends into the closing
  // doc and the close settles ~1s later, under the running job.
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'recycle-run8', recycleAfter: true });
  gpuMode = 'late-close';
  const lateErr = await bridge.runChromeGpuInpaint({
    runId: 'gpu-late-close-run8', patches: patch, cancelGpuMessage: () => {},
  }).catch(e => e);
  ok('late close kills GPU job: gpuSkipped, no dead mark',
    lateErr instanceof Error && lateErr.gpuSkipped === true
    && String(lateErr.message).startsWith('GPU_SKIPPED: ML host document closed'));
  delete globalThis.chrome;
}

// --- FIX ROUND 9 (2.5.16/1.9.16)
ok('watchdog skips ML_GPU_CANCEL if close settled; offscreen only pending runId',
  b.includes('if (mlCloseSettledSeq === closeSettledAtSend)')
  && o.includes('[...chromeGpuPending.values()].some(p => p.runId === runId)'));
{
  // Behavioral (bridge): job started in a doc a late close then
  // kills; the doc is recreated (another run's job lives there)
  // before the hang watchdog fires. The watchdog must NOT send
  // ML_GPU_CANCEL — it would land in the recreated doc and
  // terminate its shared GPU worker, killing the other job. The
  // rejection still converts to gpuSkipped (round 8). Negative
  // control first: a real hang with no close settlement still
  // sends ML_GPU_CANCEL and stays a plain hang failure.
  let exists = true, ready = true;
  const cancels = [];
  globalThis.chrome = {
    runtime: { sendMessage: async (msg) => {
      if (msg.type === MSG.ML_PING) { if (ready) return { ok: true }; throw new Error('no listener'); }
      if (msg.type === MSG.ML_GPU_INPAINT) {
        // Started forward, then silence (hung job / dead doc).
        setTimeout(() => bridge.notifyChromeGpuProgress(msg.runId, 0), 0);
        return new Promise(() => {});
      }
      return { ok: true, boxes: [] };
    } },
    offscreen: {
      closeDocument: () => new Promise(r => setTimeout(() => {
        exists = false; ready = false; r();
      }, 6000)), // past the 5s bound: recycle returns, close still pending
      createDocument: async () => {
        if (exists) throw new Error('Only a single offscreen document may be created');
        exists = true; ready = true;
      },
    },
    storage: { local: { get: async () => ({}) } },
  };
  const patch = [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }];
  const hangErr = await bridge.runChromeGpuInpaint({
    runId: 'gpu-hang-run9', patches: patch, loadWindowMs: 400, watchdogInactivityMs: 400,
    cancelGpuMessage: (m) => cancels.push(m),
  }).catch(e => e);
  ok('real GPU hang, no close settlement: ML_GPU_CANCEL sent, not gpuSkipped',
    cancels.some(m => m.type === MSG.ML_GPU_CANCEL && m.runId === 'gpu-hang-run9')
    && hangErr instanceof Error && !hangErr.gpuSkipped
    && String(hangErr.message).includes('GPU inpaint hang'));
  cancels.length = 0;
  await bridge.callMl({ type: MSG.ML_DETECT, runId: 'recycle-run9', recycleAfter: true });
  const jobP = bridge.runChromeGpuInpaint({
    runId: 'gpu-late-close-run9', patches: patch, loadWindowMs: 3000, watchdogInactivityMs: 3000,
    cancelGpuMessage: (m) => cancels.push(m),
  }).catch(e => e);
  // Close settles ~1s after the send; another run recreates the
  // doc before the watchdog fires at ~3s.
  setTimeout(() => { exists = true; ready = true; }, 1500);
  const lateErr = await jobP;
  ok('watchdog after late close: no ML_GPU_CANCEL into recreated doc, gpuSkipped',
    !cancels.some(m => m.type === MSG.ML_GPU_CANCEL)
    && lateErr instanceof Error && lateErr.gpuSkipped === true
    && String(lateErr.message).startsWith('GPU_SKIPPED: ML host document closed'));
  delete globalThis.chrome;
}
{
  // Behavioral (offscreen): a stale ML_GPU_CANCEL whose runId has
  // no pending job in this doc must not terminate the shared GPU
  // worker (another run's job is pending there); the pending
  // runId's own cancel still terminates and rejects it.
  globalThis.document = {};
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0', gpu: {}, hardwareConcurrency: 4, maxTouchPoints: 0 },
    configurable: true,
  });
  let terminated = false;
  const posted = [];
  globalThis.Worker = class {
    constructor() { setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'ml-ready' } }), 0); }
    postMessage(m) {
      posted.push(m);
      // Started signal, as the real worker posts at dequeue: marks
      // the pending entry started (a queued bystander would reject
      // GPU_SKIPPED on terminate, the started job rejects cancelled).
      if (m.type === MSG.ML_INPAINT) {
        setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'inpaint-started', runId: m.runId, callId: m.callId } }), 0);
      }
    }
    terminate() { terminated = true; }
  };
  globalThis.chrome = { runtime: { getURL: (p) => p, sendMessage: async () => ({ ok: true }) } };
  const off = await import('../src/offscreen/offscreen.js');
  const jobOutcome = off.mlHandlers[MSG.ML_GPU_INPAINT]({
    patches: [{ id: 1, key: 'k', maskKey: 'm', width: 4, height: 4 }],
    runId: 'gpu-other-run9', jobId: 'gpu-other-run9#1',
  }).then(() => 'resolved', e => e);
  for (let i = 0; i < 100 && !posted.some(m => m.type === MSG.ML_INPAINT); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  ok('offscreen GPU job pending in recreated doc',
    posted.some(m => m.type === MSG.ML_INPAINT && m.runId === 'gpu-other-run9'));
  await new Promise(r => setTimeout(r, 50)); // inpaint-started lands: pending entry started
  off.mlHandlers[MSG.ML_GPU_CANCEL]({ runId: 'gpu-stale-run9' });
  ok('stale ML_GPU_CANCEL (no pending runId): worker not terminated', terminated === false);
  off.mlHandlers[MSG.ML_GPU_CANCEL]({ runId: 'gpu-other-run9' });
  const jobErr = await jobOutcome;
  ok('pending runId ML_GPU_CANCEL: worker terminated, job cancelled',
    terminated === true && jobErr instanceof Error && jobErr.cancelled === true);
  delete globalThis.chrome;
  delete globalThis.document;
  delete globalThis.Worker;
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);