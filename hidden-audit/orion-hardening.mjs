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
ok('ad popup gate allow-all only', sw.includes("cross-host popup tab (allow-all off)"));
ok('no-pics negative cache proven only', sw.includes('e.noPicsProven') && sw.includes('err.noPicsProven = total === 0'));
ok('cancel auto close/nav', (sw.match(/cancelRunsWhere\(r => r\.tabId === tabId && r\.auto\)/g) || []).length >= 2);
ok('orphan ML-death cap from checkpoint', sw.includes('const MAX_AUTO_RESUMES = mlDeath ? ocrResumeCap(ocrCpForCap) : 2'));
ok('alarm skip live', sw.includes('Alarm recovery skipped — run is still live'));
ok('keepalive sweep', sw.includes('Keepalive sweep: cleared dead run alarm'));
ok('persisted ML dispatch', sw.includes('mlType: msg.type, mlAt: Date.now()'));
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


ok('manual clears negative cache', sw.includes('noPicsNegativeCache.delete(tabId);') && sw.includes('manual is never negative-cached'));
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

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);