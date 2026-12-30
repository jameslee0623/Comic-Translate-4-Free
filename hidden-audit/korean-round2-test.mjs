// Round-2 slice C Korean HIGH regressions:
// 1. Auto wait: 2+ Hayai files giving up in one poll fall back to
//    Baberu (second give-up skipped, never throws); Baberu waited on.
// 2. Delete Hayai while source already Korean: auto re-download,
//    no button; legacy stuck state self-heals on GET_MODELS.
// 3. Manual Hayai Download after delete-mid-download (ja/en/zh):
//    queued, restarts after the doomed attempt settles.
// 4. Delete mid-run during detect/OCR load: current picture
//    recovers (auto Baberu / ko re-download), no generic missing.
// Run: node hidden-audit/korean-round2-test.mjs
import { readFileSync } from 'node:fs';
import {
  hayaiWaitGiveUpAction, hayaiDeleteAutoRestart,
  hayaiManualRestartWanted, hayaiOcrDeleteRecovery,
} from '../src/shared/model-specs.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');

// --- 1. two Hayai give-ups, same poll, Baberu still downloading ---
const missing = ['ocr-hayai', 'ocr-hayai', 'ocr-baberu', 'inpaint'];
check('1: first Hayai give-up falls back while Baberu downloads',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: true, fellBack: false, failedGroup: 'ocr-hayai', missingGroups: missing }) === 'fallback');
check('1: second Hayai give-up same poll is skipped, not thrown',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: false, fellBack: true, failedGroup: 'ocr-hayai', missingGroups: missing }) === 'skip');
check('1: third Hayai give-up also skipped',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: false, fellBack: true, failedGroup: 'ocr-hayai', missingGroups: ['ocr-hayai', 'ocr-baberu'] }) === 'skip');
check('1: Baberu give-up after fallback still throws (waited on, then clear fail)',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: false, fellBack: true, failedGroup: 'ocr-baberu', missingGroups: ['ocr-baberu'] }) === 'throw');
check('1: timeout with Baberu still missing throws',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: true, fellBack: false, failedGroup: null, missingGroups: missing }) === 'throw');
check('1: timeout with only Hayai left falls back',
  hayaiWaitGiveUpAction({ sourceLang: 'auto', useHayai: true, fellBack: false, failedGroup: null, missingGroups: ['ocr-hayai', 'ocr-hayai'] }) === 'fallback');
check('1: explicit Korean Hayai give-up throws (no Baberu substitute)',
  hayaiWaitGiveUpAction({ sourceLang: 'ko', useHayai: true, fellBack: false, failedGroup: 'ocr-hayai', missingGroups: ['ocr-hayai'] }) === 'throw');
check('1: wait loop skips Hayai files after fallback in both loops',
  (sw.match(/hayaiFellBack && f\.group === 'ocr-hayai'\) continue/g) || []).length >= 2);

// --- 2. delete while Korean already selected ---
check('2: ko delete auto-restarts', hayaiDeleteAutoRestart('ko') === true);
check('2: auto/ja/en/zh delete sticks (no auto re-download)',
  !hayaiDeleteAutoRestart('auto') && !hayaiDeleteAutoRestart('ja') &&
  !hayaiDeleteAutoRestart('en') && !hayaiDeleteAutoRestart('zh-CN'));
check('2: DELETE_MODEL re-downloads after delete when ko',
  /hayaiDeleteAutoRestart\(settingsNow\.sourceLang\)[\s\S]{0,600}downloadAllMissingModels\('korean-selected', \['ocr-hayai'\]\)/.test(sw));
check('2: GET_MODELS self-heals ko+deleted, guarded vs delete-in-progress',
  /hayaiDeleteAutoRestart\(opt\.sourceLang\) && !modelDeleteInProgress\.has\('ocr-hayai'\)/.test(sw));

// --- 3. manual tap after delete-mid-download queues restart ---
check('3: manual tap, was deleted, blocked attempt queues',
  hayaiManualRestartWanted({ explicitWant: true, wasDeleted: true, group: 'ocr-hayai', blocked: true }) === true);
check('3: tap with no delete before it never queues (running attempt is the download)',
  hayaiManualRestartWanted({ explicitWant: true, wasDeleted: false, group: 'ocr-hayai', blocked: true }) === false);
check('3: automatic path never queues',
  hayaiManualRestartWanted({ explicitWant: false, wasDeleted: true, group: 'ocr-hayai', blocked: true }) === false);
check('3: other groups never queue',
  hayaiManualRestartWanted({ explicitWant: true, wasDeleted: true, group: 'ocr-baberu', blocked: true }) === false);
check('3: download-all queues blocked Hayai files',
  /hayaiManualRestartWanted\(\{ explicitWant: hayaiManual, wasDeleted: hayaiWasDeleted/.test(sw));
check('3: per-file manual download queues too',
  /queueHayaiManualRestart\(msg\.fileId, 'manual-retry'\)/.test(sw));
check('3: settle hook restarts queued file',
  (sw.match(/maybeRestartPendingHayai\(fileId\)\.catch/g) || []).length >= 3);
check('3: fresh attempt start consumes queue (genuine failure not auto-restarted)',
  /hayaiManualRestartPending\.delete\(fileId\)\) \{[\s\S]{0,160}persistHayaiManualRestart\(\)/.test(sw));
check('3: queue persisted + restored + watchdog-swept (ja/en/zh watchdog excludes Hayai)',
  /ctHayaiManualRestart/.test(sw) &&
  /hayaiManualRestartRestore = restoreHayaiManualRestart\(\)/.test(sw) &&
  /for \(const id of \[\.\.\.hayaiManualRestartPending\]\) await maybeRestartPendingHayai/.test(sw));
check('3: delete again drops the queue',
  /clearHayaiManualRestartForGroup\(groupId\)/.test(sw) &&
  /group === 'ocr-hayai' && await hayaiDeletedOptOut\(\)/.test(sw));

// --- 4. delete mid-run during detect / OCR load, current picture ---
check('4: auto + Hayai missing recovers with Baberu',
  hayaiOcrDeleteRecovery({ sourceLang: 'auto', useHayai: true, missing: true }) === 'baberu');
check('4: ko + Hayai missing recovers by re-download (opt-out already cleared)',
  hayaiOcrDeleteRecovery({ sourceLang: 'ko', useHayai: true, missing: true }) === 'redownload');
check('4: Hayai present keeps original error',
  hayaiOcrDeleteRecovery({ sourceLang: 'auto', useHayai: true, missing: false }) === 'none');
check('4: Baberu run untouched',
  hayaiOcrDeleteRecovery({ sourceLang: 'ja', useHayai: false, missing: true }) === 'none');
check('4: main run re-checks models before OCR + retries once on recovery',
  /Delete during detect\/blocks \(HIGH 4\)[\s\S]{0,400}await ensureModels\(\);/.test(sw) &&
  /modelsReady = false;[\s\S]{0,120}await ensureModels\(\);[\s\S]{0,300}r = await callOcr\(\);/.test(sw));
check('4: pre-translate twin re-waits + retries once',
  /Delete during detect \(HIGH 4, pre twin\)/.test(sw) &&
  /await rewaitHayai\(\);[\s\S]{0,80}r = await callPreOcr\(\);/.test(sw));
check('4: delete generation forces re-check even with opt-out cleared',
  /hayaiDeleteGeneration !== modelsHayaiDeleteGen/.test(sw) &&
  /hayaiDeleteGeneration\+\+/.test(sw));

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
process.exit(failures ? 1 : 0);
