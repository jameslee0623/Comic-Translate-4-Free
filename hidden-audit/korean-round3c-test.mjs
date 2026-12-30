// Round-3 slice C Korean HIGH regression:
// ko -> ja/en/zh with Baberu missing (never downloaded under
// Korean, where it is gated out, or deleted) stranded the popup
// gate: Translate disabled, nothing downloading, watchdog alarm
// cleared under Korean. Fix: download-all starts on ANY source
// change, and GET_MODELS self-heals stranded required Baberu.
// Run: node hidden-audit/korean-round3c-test.mjs
import { readFileSync } from 'node:fs';
import {
  sourceSelectDownloadSource, requiredBaberuHealWanted,
} from '../src/shared/model-specs.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');

// --- 1. any source change starts download-all for the new gate ---
for (const lang of ['ja', 'en', 'zh-CN', 'zh-TW']) {
  check(`1: ko -> ${lang} starts source-selected (Baberu required again)`,
    sourceSelectDownloadSource('ko', lang) === 'source-selected');
}
check('1: ko -> auto starts korean-selected (Hayai + Baberu fallback)',
  sourceSelectDownloadSource('ko', 'auto') === 'korean-selected');
check('1: ja -> ko starts korean-selected (clears Hayai delete opt-out)',
  sourceSelectDownloadSource('ja', 'ko') === 'korean-selected');
check('1: ja -> en also starts download-all (any source change)',
  sourceSelectDownloadSource('ja', 'en') === 'source-selected');
check('1: auto -> ja starts source-selected, opt-out untouched',
  sourceSelectDownloadSource('auto', 'ja') === 'source-selected');
check('1: ko unchanged still heals required Hayai (settings save)',
  sourceSelectDownloadSource('ko', 'ko') === 'korean-selected');
check('1: ja/auto unchanged starts nothing (no poll-style retrigger)',
  sourceSelectDownloadSource('ja', 'ja') === null &&
  sourceSelectDownloadSource('auto', 'auto') === null);
check('1: storage listener routes through the decision',
  /sourceSelectDownloadSource\(ov\.sourceLang, nv\.sourceLang\)[\s\S]{0,200}downloadAllMissingModels\(sourceDl\)/.test(sw));
check('1: source-selected is not hayaiManual (ja select never clears Hayai opt-out)',
  !/hayaiManual = source === 'source-selected'/.test(sw) &&
  /const hayaiManual = source === 'korean-selected'/.test(sw));
check('1: Baberu-source select retries a non-permanent Baberu give-up',
  /source === 'source-selected' && f\.group === 'ocr-baberu'/.test(sw) &&
  /source === 'korean-selected' && \(f\.group === 'ocr-hayai' \|\| f\.group === 'ocr-baberu'\)/.test(sw));

// --- 2. GET_MODELS self-heals stranded required Baberu only ---
const stranded = { gaveUp: false, hasError: false, downloading: false };
check('2: required + stranded missing Baberu heals',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false, files: [stranded] }) === true);
check('2: explicit Korean (Baberu not required) never heals',
  requiredBaberuHealWanted({ includeBaberu: false, deleteInProgress: false, files: [stranded] }) === false);
check('2: delete in progress never heals (no race with the delete)',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: true, files: [stranded] }) === false);
check('2: already downloading does not re-trigger',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, downloading: true }] }) === false);
check('2: recorded error is watchdog-owned, poll does not hammer it',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, hasError: true }] }) === false);
check('2: gave-up stays gave-up on the poll (manual/source select retries)',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, gaveUp: true }] }) === false);
check('2: one stranded file among downloading/failed ones still heals',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false,
    files: [{ ...stranded, downloading: true }, { ...stranded, hasError: true }, stranded] }) === true);
check('2: nothing missing heals nothing',
  requiredBaberuHealWanted({ includeBaberu: true, deleteInProgress: false, files: [] }) === false);
check('2: GET_MODELS heals via non-retry models-heal scoped to Baberu',
  /requiredBaberuHealWanted\(\{[\s\S]{0,1100}downloadAllMissingModels\('models-heal', \['ocr-baberu'\]\)/.test(sw));
check('2: models-heal is not a retry source (give-up survives the poll)',
  !/source === 'models-heal'/.test(sw));

// --- 3. delete-in-progress guard ---
check('3: DELETE_MODEL tracks any group in flight (refcounted, serialized)',
  /enqueueModelDelete\(msg\.id\)/.test(sw) &&
  /modelDeleteGuardAdd\(groupId\)/.test(sw) &&
  /modelDeleteGuardRelease\(groupId\)/.test(sw));
check('3: download-all skips a deleting group, Hayai want still queues',
  /modelDeleteInProgress\.has\(f\.group\)[\s\S]{0,400}queueHayaiManualRestart\(f\.id, 'manual'\)/.test(sw));

console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
process.exit(failures ? 1 : 0);
