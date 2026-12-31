// Model inventory: exact HuggingFace artifacts (verified 2026-09-27).
// Downloaded on first use into IndexedDB ('ct-db'/'models'), never bundled.
// 2.4.35 (Tier 1-6): every file pins its SHA-256 (spec.sha256), taken
// from the Hugging Face resolver's X-Linked-ETag header (a HEAD request
// on the resolve URL — metadata only, the file body is never fetched),
// 2026-12-04. All six X-Linked-Size values matched spec.bytes exactly.
// The Distil hash is cross-checked against the repo's own published
// SHA256SUMS file (musgcab/manga-ocr-nar-small-distil, main), which
// lists the identical hash for onnx/manga_ocr_nar_small_distil_int8_u8s8.onnx.
// Downloads verify against the pinned hash, not the server-supplied
// header alone: a right-size wrong-content file is rejected instead of
// being cached.
import { openDb, idbGet, idbPut, idbDel, idbKeys, MSG, MODELS_STORE } from './contracts.js';

const hf = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;

export const MODEL_GROUPS = [
  {
    id: 'detector', labelKey: 'model_detector', label: 'Text detector', required: true,
    files: [
      { id: 'detector', file: 'detector-v4-s_int8.onnx', bytes: 11120765,
        sha256: '5fe9e4f576e49d4e7e8b0e029d6d3cdc252abd4694113e1cae120e62c931ea79',
        url: hf('ogkalu/comic-text-and-bubble-detector', 'detector-v4-s_int8.onnx') },
    ],
  },
  {
    id: 'inpaint', labelKey: 'model_inpaint', label: 'Manga inpainter', required: true,
    files: [
      { id: 'inpaint', file: 'lama-manga-dynamic.onnx', bytes: 206291843,
        sha256: 'de31ffa5ba26916b8ea35319f6c12151ff9654d4261bccf0583a69bb095315f9',
        url: hf('ogkalu/lama-manga-onnx-dynamic', 'lama-manga-dynamic.onnx') },
    ],
  },
  {
    id: 'ocr-baberu', labelKey: 'model_baberu', label: 'OCR (manga-trained)',
    files: [
      // v1.2 (2026-10-26): retrained with Manga109-s human labels (sound
      // effects 50%->74%, handwriting 60%->67%). All three files change,
      // but sizes are IDENTICAL to v1.1 (quantization fixes them) — so the
      // IDs bump (-v12): the downloader skips files whose cached size
      // matches, and same IDs would silently keep v1.1 weights.
      { id: 'ocr-baberu-vision-v12', file: 'vision_int4.onnx', bytes: 52293486,
        sha256: '1967ecef502e4c1e1e7c512ea0a2e06396b39ded87a8a9cc77bd7db2e981a361',
        url: hf('genshiai-daichi/baberu-ocr', 'onnx/vision_int4.onnx') },
      { id: 'ocr-baberu-prefill-v12', file: 'decoder_prefill_int8.onnx', bytes: 35133596,
        sha256: '187a59cb61d3870f1f97c9eb027eb34ff19d023fba801cda113a13870be0b724',
        url: hf('genshiai-daichi/baberu-ocr', 'onnx/decoder_prefill_int8.onnx') },
      { id: 'ocr-baberu-step-v12', file: 'decoder_step_int8.onnx', bytes: 34715466,
        sha256: '46640b0b3db77f0f0eef660bbe5dc9126a5e0fb49eb2786b2edba7b0371d9769',
        url: hf('genshiai-daichi/baberu-ocr', 'onnx/decoder_step_int8.onnx') },
    ],
  },
  {
    // Distil OCR test (2026-11-25): manga-ocr-nar-small-distil, Japanese
    // only, one forward pass per box (non-autoregressive) — the phone
    // speed test against Baberu. u8s8 is the ARM + x86-with-VNNI int8
    // encoding (phones are ARM, so this is the right one for the test;
    // x86 without VNNI would want u8u8). Optional, like Baberu: only
    // downloaded when the user enables the distil test.
    id: 'ocr-distil', labelKey: 'model_distil', label: 'OCR distil (Japanese test)',
    files: [
      { id: 'ocr-distil-u8s8', file: 'manga_ocr_nar_small_distil_int8_u8s8.onnx', bytes: 31397540,
        sha256: '9922ea6e35e646c313dc0280d2fe177fc2e602f7a5dde4ab01a93b69deba127b',
        url: hf('muscgab/manga-ocr-nar-small-distil', 'onnx/manga_ocr_nar_small_distil_int8_u8s8.onnx') },
    ],
  },
  {
    // Hayai OCR v2.7 Supernova int4 (Korean source, branch korean-hayai
    // 2026-12-22): manga/manhwa-trained, JA/ZH/KO/EN. Real-manhwa test
    // 24 crops: 17/24 exact, CER 0.078 (PP-OCRv5+line-det 10/24,
    // Kemolate 0/24). "Korean OCR (optional)": auto-downloads at the
    // beginning (fresh install source is auto), user may delete it
    // in Settings and the delete sticks until a manual Korean select
    // or Download (SW opt-out); never auto-deleted. Row always listed
    // (opts.includeHayai at the status call site). Base model
    // Apache-2.0 (hayai-ocr-v2.7-supernova card); ONNX export repo has
    // no card/license file of its own. Sizes/hashes from HF resolver
    // X-Linked-Size/X-Linked-ETag, 2026-12-22.
    id: 'ocr-hayai', labelKey: 'model_hayai', label: 'Korean OCR (optional)', optional: true,
    files: [
      { id: 'ocr-hayai-prefill-int4', file: 'hayai_prefill_int4.onnx', bytes: 112231104,
        sha256: 'bd20e4da252c473cff866669c336bbb65918db5abea467c03fb5ebfb32eaa91d',
        url: hf('JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx', 'hayai_prefill_int4.onnx') },
      { id: 'ocr-hayai-decode-int4', file: 'hayai_decode_int4.onnx', bytes: 62101526,
        sha256: '0169f02a68678fe0e180c75faef9e5f57fa63c179ea3d368f1aa8db59d0436e5',
        url: hf('JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx', 'hayai_decode_int4.onnx') },
      { id: 'ocr-hayai-tokenizer', file: 'tokenizer.json', bytes: 1247253,
        sha256: 'f8a0a909c628a684fe463094614e236a8b1d3609e7770f77e7beafaf1056bf13',
        url: hf('JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx', 'tokenizer.json') },
      { id: 'ocr-hayai-pos-embedding', file: 'pos_embedding.npy', bytes: 786560,
        sha256: '1f17badc2e3b79ce56ba095ea1b9b3cd1ed4edbeaffd03f9c230a5b4d803394f',
        url: hf('JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx', 'pos_embedding.npy') },
    ],
  },
];

// OCR engine routing by source language (LANGS in shared/settings.js):
//   ko/auto -> Hayai first ('ocr-hayai' group; manhwa-trained,
//     auto-downloads at the beginning; auto kana fallback Baberu)
//   ja/en/zh-CN/zh-TW -> Baberu ('ocr-baberu' group; manga-trained)
// (manga-ocr removed 2026-09-29: superseded by Baberu for Japanese.
// Pororo + PP-OCRv5 en/chinese models removed 2026-09-28: superseded.
// PP-OCRv6 small removed 2026-09-29: Baberu covers Traditional Chinese.
// PP-OCRv5 Korean removed 2026-09-29: OCR quality too low for translation.)
export function ocrEngineForLang(lang) {
  return (lang === 'ko' || lang === 'auto') ? 'ocr-hayai' : 'ocr-baberu';
}

// Korean HIGH round-2 decisions (pure, so they are headless-testable;
// the service worker owns the state and acts on these):
// 1. Auto wait give-up: the FIRST Hayai give-up falls back to Baberu;
//    a second Hayai file giving up in the same poll is 'skip', never
//    a throw — the wait keeps waiting on Baberu. A non-Hayai give-up,
//    or a timeout while other models are still missing, still throws.
export function hayaiWaitGiveUpAction({ sourceLang, useHayai, fellBack, failedGroup, missingGroups } = {}) {
  const missing = Array.isArray(missingGroups) ? missingGroups : [];
  if (sourceLang === 'auto' && fellBack && failedGroup === 'ocr-hayai') return 'skip';
  if (sourceLang !== 'auto' || !useHayai || !missing.length) return 'throw';
  if (failedGroup === 'ocr-hayai' || missing.every(g => g === 'ocr-hayai')) return 'fallback';
  return 'throw';
}
// 2. Korean selected means Hayai is required: deleting it while the
//    source is already Korean re-downloads it at once (no button).
export function hayaiDeleteAutoRestart(sourceLang) {
  return sourceLang === 'ko';
}
// 3. Manual/Korean download tap while a delete-doomed Hayai attempt
//    is still blocked (live, or a fresh in-flight mark): queue the
//    restart for when the old attempt settles. A tap with no delete
//    before it never queues — the running attempt is the download.
export function hayaiManualRestartWanted({ explicitWant, wasDeleted, group, blocked, manualRetry } = {}) {
  // Round-6 HIGH C4: an explicit group Download retry during a
  // QUEUED delete (opt-out not set yet, wasDeleted false) must
  // queue too — otherwise the delete executes after the tap,
  // sets the opt-out, and the retry is silently lost.
  return !!(explicitWant && (wasDeleted || manualRetry) && group === 'ocr-hayai' && blocked);
}
// 4. Hayai deleted mid-run (during detect / OCR load): auto falls
//    back to Baberu for the CURRENT picture, explicit Korean
//    re-downloads and retries it; anything else keeps its error.
//    Missing is the trigger, not the opt-out: a Korean delete now
//    clears the opt-out and re-downloads at once, so the current
//    picture can hit a missing Hayai with no opt-out standing.
export function hayaiOcrDeleteRecovery({ sourceLang, useHayai, missing } = {}) {
  if (!useHayai || !missing) return 'none';
  if (sourceLang === 'auto') return 'baberu';
  if (sourceLang === 'ko') return 'redownload';
  return 'none';
}
// 5. Round-3 HIGH C: explicit Korean excludes Baberu from the model
//    gate, so Baberu can be missing (never downloaded, or deleted to
//    free space) while the watchdog alarm sits cleared — nothing was
//    missing under Korean. Switching ko -> ja/en/zh then made Baberu
//    required with nothing downloading it: popup Translate disabled
//    forever. ANY source change starts download-all for the new
//    gate. ko/auto keep the 'korean-selected' source (manual select
//    clears the Hayai delete opt-out); ja/en/zh use
//    'source-selected', which must NOT clear that opt-out — picking
//    Japanese is not a request to resurrect deleted Korean OCR.
//    Korean unchanged still heals (a settings save while ko +
//    Hayai deleted); other unchanged saves start nothing.
export function sourceSelectDownloadSource(oldLang, newLang) {
  if (newLang === 'ko') return 'korean-selected';
  if (oldLang === newLang) return null;
  if (newLang === 'auto') return 'korean-selected';
  return 'source-selected';
}
// 6. GET_MODELS self-heal for required Baberu (the backstop when
//    the source changed while no storage listener ran): heal only a
//    file that is stranded — missing, not downloading, no recorded
//    error, no give-up. A recorded error / give-up is owned by the
//    watchdog backoff + restart cap (and the manual Download
//    button); re-triggering it on the popup's 3s poll would hammer
//    a failing download and defeat the give-up. Never heal while
//    Baberu is not required (explicit Korean) or while its delete
//    is in progress (the heal would race the delete).
//    Round-4 HIGH C exception: a delete-tombstone error/give-up
//    ("deleted during download") is not a download failure — the
//    delete doomed the old attempt, and Baberu has no delete
//    opt-out: while it is required it must download again. That
//    file is stranded exactly like the no-error case, so the heal
//    fires for it too (downloadAllMissingModels clears the
//    tombstone for the 'models-heal' source, see 7).
export function requiredModelHealWanted({ required, deleteInProgress, files } = {}) {
  if (required === false || deleteInProgress) return false;
  return (Array.isArray(files) ? files : []).some(f =>
    f && (!f.gaveUp || f.tombstoneGaveUp) &&
    (!f.hasError || f.tombstoneError) && !f.downloading);
}
export function requiredBaberuHealWanted({ includeBaberu, deleteInProgress, files } = {}) {
  return requiredModelHealWanted({ required: includeBaberu, deleteInProgress, files });
}
// 7. Round-4 HIGH C: Baberu deleted mid-download. The live attempt
//    settles on the delete tombstone, the error classified
//    permanent, and the persisted give-up stranded Translate for
//    24h — source-selected/manual download-all could not clear a
//    permanent give-up, and the GET_MODELS heal refused a file
//    with an error/give-up. Baberu is the required OCR for every
//    source except explicit Korean and has no delete opt-out
//    (unlike Hayai), so its tombstone is clearable whenever the
//    want is explicit or required: a manual download, selecting a
//    Baberu source, the required-Baberu heal, or a restart already
//    queued behind the doomed attempt. Automatic run/watchdog/
//    install starts keep the permanent treatment — those paths
//    recover through the heal/queue, never by resurrecting a
//    model on their own. Other groups keep permanent-until-manual
//    (Hayai has its own opt-out rule in the worker).
export function requiredTombstoneClearable({ group, reason, source, includeBaberu, includeInpaint, includeDistil, queued } = {}) {
  // Round-6 HIGH C1: detector (always required) and inpaint
  // (required while skip-inpaint is off) have no delete opt-out
  // either — their delete tombstone is clearable on the same
  // explicit/required wants as Baberu's. Manual always clears
  // (explicit download, even inpaint under skip-inpaint).
  const required = group === 'detector' ||
    (group === 'inpaint' && includeInpaint !== false) ||
    (group === 'ocr-baberu' && includeBaberu !== false) ||
    // Round-8 HIGH C1: Distil under ja+test (includeDistil) is
    // the selected test engine — its delete tombstone clears
    // on the same wants, or the aftermath re-download is
    // skipped as a permanent give-up. Non-ja: never required.
    (group === 'ocr-distil' && includeDistil === true);
  if (!required && !(source === 'manual' && (group === 'inpaint' || group === 'ocr-baberu' || group === 'ocr-distil'))) return false;
  if (!String(reason || '').includes('deleted during download')) return false;
  if (queued) return true;
  if (source === 'manual') return true;
  return required &&
    (source === 'source-selected' || source === 'korean-selected' ||
     source === 'models-heal' ||
     (source === 'distil-enabled' && group === 'ocr-distil'));
}
export function baberuTombstoneClearable(opts = {}) {
  return requiredTombstoneClearable(opts);
}
// 8. A Baberu want blocked by a delete in flight or by the live
//    (delete-doomed) attempt queues its restart for that attempt's
//    settle, like the Hayai manual queue (3): without it the tap /
//    source select / heal was silently skipped and nothing
//    restarted the required model once the old attempt died on
//    the tombstone. Manual queues even under explicit Korean
//    (explicit download); required-source queues only while
//    Baberu is actually required.
//    Round-5 HIGH C2: deleteDoomed proof is REQUIRED. A want
//    blocked behind a NORMAL live attempt must not queue — the
//    running attempt is the download, and the queue's settle
//    restart cleared its error/give-up, so a permanent failure
//    (404) auto-restarted once with the give-up wiped. Proof is
//    the delete itself (in flight/queued), a live attempt the
//    delete stamped doomed, or a recorded delete tombstone.
export function requiredRestartWanted({ group, source, includeBaberu, includeInpaint, includeDistil, blocked, deleteDoomed } = {}) {
  // Round-6 HIGH C1: detector/inpaint wants blocked behind a
  // delete queue the same way Baberu's do.
  if (!blocked || !deleteDoomed) return false;
  if (group !== 'ocr-baberu' && group !== 'detector' && group !== 'inpaint' && group !== 'ocr-distil') return false;
  if (source === 'manual') return true;
  const required = group === 'detector' ||
    (group === 'inpaint' && includeInpaint !== false) ||
    (group === 'ocr-baberu' && includeBaberu !== false) ||
    (group === 'ocr-distil' && includeDistil === true);
  return required &&
    (source === 'source-selected' || source === 'korean-selected' ||
     source === 'models-heal' ||
     (source === 'distil-enabled' && group === 'ocr-distil'));
}
export function baberuRestartWanted(opts = {}) {
  return requiredRestartWanted(opts);
}
// 9. Round-5 HIGH C1: Baberu deleted mid-run (the Hayai twin,
//    4). While Baberu is required for the run (every source
//    except explicit Korean with Hayai), a missing Baberu at
//    OCR time re-enters the model wait for the CURRENT picture
//    (the delete aftermath / heal re-downloads it) instead of
//    failing this and every later picture on the generic
//    missing-model error behind a cached modelsReady flag.
export function baberuOcrDeleteRecovery({ includeBaberu, missing } = {}) {
  return includeBaberu !== false && !!missing;
}
// 10. Round-5 HIGH C4: the Settings group Download button is a
//     deliberate retry for that group — it clears even a
//     PERMANENT give-up (404 / SHA-twice / quota), like the
//     per-file DOWNLOAD_MODEL retry always did. Without it the
//     button was a no-op for exactly the files showing
//     "download failed — tap to retry", and no UI retry existed.
//     Scoped manual only: an unscoped/internal manual call and
//     every automatic source keep the permanent give-up.
export function manualGroupDownloadRetry({ source, group, groupIds } = {}) {
  return source === 'manual' && Array.isArray(groupIds) &&
    groupIds.includes(group);
}
// 11. Round-5 HIGH C2, settle side: a queued restart may clear
//     only the delete tombstone it queued behind. If the doomed
//     attempt settled on a genuine failure instead (permanent
//     404, network, transient), that error/give-up stands and
//     the queue drops — clearing it auto-restarted a permanent
//     failure and wiped its give-up. No recorded error/give-up
//     (delete finished, attempt settled clean) restarts.
export function queuedRestartSettleWanted({ errorReason, gaveUpReason, manualRetry } = {}) {
  // Round-6 HIGH C4: a queued explicit group/per-file manual
  // RETRY keeps its permanent-clear provenance — the doomed
  // attempt settling on a genuine permanent failure does not
  // cancel the user's deliberate retry. Required/manual wants
  // keep the tombstone-only rule above.
  if (manualRetry) return true;
  const tombstone = (r) => !r ||
    String(r).includes('deleted during download') ||
    String(r).includes('Korean OCR was deleted');
  return tombstone(errorReason) && tombstone(gaveUpReason);
}
// 12. Round-6 HIGH C5/C1: a required model (Baberu, detector,
//     inpaint while skip-inpaint is off) deleted DURING a run's
//     model wait settles on the delete tombstone, classified
//     permanent — the wait threw the current picture instead of
//     re-waiting for the delete aftermath's re-download. A
//     tombstone error/give-up for a still-required group is a
//     re-wait, never a throw. Genuine failures still throw.
export function waitTombstoneRewaitWanted({ group, errorReason, gaveUpReason, includeBaberu, includeInpaint } = {}) {
  const required = group === 'detector' ||
    (group === 'inpaint' && includeInpaint !== false) ||
    (group === 'ocr-baberu' && includeBaberu !== false);
  if (!required) return false;
  const tombstone = (r) => !!r && String(r).includes('deleted during download');
  return tombstone(errorReason) || tombstone(gaveUpReason);
}

// 13. Round-7 HIGH C3: a Hayai restart queued as 'required'
//     (Korean selected / run under Korean, blocked behind a
//     delete) is only still wanted while Hayai is required —
//     explicit Korean or auto. Switching to ja/en/zh before the
//     restart lands (settle hook, watchdog, or the delete
//     aftermath) must drop it, exactly like the Baberu
//     required queue drops under Korean and the inpaint
//     required queue drops under skip-inpaint. A manual /
//     manual-retry want restarts regardless of source.
export function hayaiQueuedRestartWanted({ kind, sourceLang } = {}) {
  if (kind === 'manual' || kind === 'manual-retry') return true;
  return sourceLang === 'ko' || sourceLang === 'auto';
}
// 14. Round-7 HIGH C5 (Baberu round-6 C3 twin): a download
//     trigger delayed in ensureMlHost while its group was
//     deleted must not start after the delete when the group
//     is no longer required (Baberu under explicit Korean,
//     inpaint under skip-inpaint) — starting snapshots the
//     post-delete tombstone and resurrects the deleted model,
//     and the delete aftermath does not re-download a
//     not-required group, so nothing undoes it. Still-required
//     proceeds: it IS the aftermath re-download. Detector is
//     always required; Hayai has its opt-out gate instead.
export function deletedDuringEnsureAbort({ group, genChanged, deleteInProgress, includeBaberu, includeInpaint, includeDistil } = {}) {
  if (!genChanged && !deleteInProgress) return false;
  if (group === 'ocr-baberu') return includeBaberu === false;
  if (group === 'inpaint') return includeInpaint === false;
  // Round-8 HIGH C1: Distil deleted while its trigger waited in
  // ensureMlHost, under a source that does not want it (non-ja,
  // or the test off) — starting now resurrects the delete.
  if (group === 'ocr-distil') return includeDistil === false;
  return false;
}
// 15. Round-8 HIGH C1: Distil is a debug-optional Japanese test
//     model, never a required gate (the popup already treats it
//     that way). It downloads only while Japanese is selected
//     AND the test is on — the watchdog/download-all gate used
//     to check the test alone, so deleting Distil under
//     en/zh/ko/auto resurrected it. A delete under non-ja
//     sticks; an explicit Settings group Download still
//     fetches it (the worker's manual-scope exception).
export function distilDownloadWanted({ ocrDistilTest, sourceLang } = {}) {
  return !!ocrDistilTest && sourceLang === 'ja';
}
//     Missing / failed / deleted Distil under ja+test falls
//     back to Baberu for the current picture/run instead of
//     failing it — there was no recovery path at all. A delete
//     still in flight counts: OCR must not race the byte
//     removal when Baberu is already gated ready.
export function distilBaberuFallbackWanted({ useDistil, missing, deleteInProgress } = {}) {
  return !!useDistil && (!!missing || !!deleteInProgress);
}

// Baberu character vocab, bundled (JSON array; id>=4 -> charset[id-4]).
// From genshiai-daichi/baberu-ocr tokenizer/vocab.json.
export const BABERU_VOCAB_ASSET = 'src/offscreen/ml/dicts/baberu-vocab.json';

// Distil character vocab, bundled (JSON {characters: [...]}; id 6817 is
// end of text). From muscgab/manga-ocr-nar-small-distil
// nar_vocabulary_6817.json.
export const DISTIL_VOCAB_ASSET = 'src/offscreen/ml/dicts/distil-vocab.json';

export const ALL_FILES = MODEL_GROUPS.flatMap(g =>
  g.files.map(f => ({ ...f, group: g.id, groupLabel: g.label })));

// 2026-12-14 audit M15: "downloaded" used to count chunk RECORDS
// (any `fileId#*` key >= manifest.chunks), so a missing chunk #0 plus a
// stray #99 read as complete, the UI enabled Translate, the load failed
// with "missing chunk", and the download early-exit short-circuited as
// "intact" so the repair path never re-fetched. Chunk presence is now
// checked as the exact required index set 0..chunks-1 from the key
// list (keys only — reading chunk values here would materialize the
// whole model on the popup's 3s status poll). Actual chunk SIZES are
// verified where reading them is already paid for: readChunked at load
// (against manifest.chunkSizes, recorded at download) and the download
// early-exit repair path.
function chunkKeyInfo(keys, fileId) {
  const prefix = fileId + '#';
  const indices = new Set();
  const malformed = [];
  for (const k of keys) {
    if (typeof k !== 'string' || !k.startsWith(prefix)) continue;
    const suffix = k.slice(prefix.length);
    // Canonical indices only (reaudit LOW): '#00' used to parse as
    // index 0, so hasExactChunkSet could report complete while the
    // real '#0' record was missing, and strayChunkKeys reconstructed
    // the normalized name so the actual stray record survived sweeps.
    if (/^\d+$/.test(suffix) && suffix === String(Number(suffix))) indices.add(Number(suffix));
    else malformed.push(k);
  }
  return { indices, malformed };
}
// Stray = chunk records the manifest does not reference (index beyond
// the manifest, or a non-numeric suffix). They are unreachable garbage;
// the download path deletes them, status reports the count.
function strayChunkKeys(keys, fileId, chunks) {
  const { indices, malformed } = chunkKeyInfo(keys, fileId);
  const stray = [...malformed];
  for (const i of indices) if (!(i < chunks)) stray.push(chunkKey(fileId, i));
  return stray;
}
function hasExactChunkSet(keys, fileId, chunks) {
  if (!Number.isInteger(chunks) || chunks <= 0) return false;
  const { indices } = chunkKeyInfo(keys, fileId);
  for (let i = 0; i < chunks; i++) if (!indices.has(i)) return false;
  return true;
}
function contiguousChunkCount(keys, fileId) {
  const { indices } = chunkKeyInfo(keys, fileId);
  let n = 0;
  while (indices.has(n)) n++;
  return n;
}
// manifest.chunkSizes (recorded by the downloader since 2026-12-14) is
// a claim until readChunked compares it to the stored records; here we
// only check the claim is self-consistent. Legacy manifests have no
// chunkSizes: null = unknown, not invalid.
function manifestChunkSizesOk(rec) {
  if (!rec || rec.chunkSizes === undefined) return null;
  if (!Array.isArray(rec.chunkSizes) || rec.chunkSizes.length !== rec.chunks) return false;
  let sum = 0;
  for (const n of rec.chunkSizes) {
    if (!Number.isInteger(n) || n <= 0) return false;
    sum += n;
  }
  return sum === rec.bytes;
}

export async function getModelStatus(opts = {}) {
  const db = await openDb();
  const keys = await idbKeys(db).catch(() => []);
  const out = [];
  for (const g of MODEL_GROUPS) {
    // 2.4.30 (A-D6): the Distil test model is optional — it is not a
    // required model, so it is hidden from the gate/list unless the test
    // is on. Otherwise every install/run/popup treats the 31 MB test
    // file as required.
    if (g.id === 'ocr-distil' && !opts.includeDistil) continue;
    if (g.id === 'inpaint' && opts.includeInpaint === false) continue;
    if (g.id === 'ocr-hayai' && !opts.includeHayai) continue;
    const files = [];
    let done = true, sizeMismatch = false;
    for (const f of g.files) {
      const rec = await idbGet(db, f.id);
      // 2.2.12: "downloaded" requires the chunks to actually be present —
      // a manifest with correct bytes but missing chunks is an orphaned
      // manifest, not a usable model. Without this the UI shows "✓
      // downloaded" for a model that fails at run time.
      let downloaded = false;
      // 2.4.35 (Tier 1-6): a legacy single-record file is only "downloaded"
      // when its stored bytes actually are the file — the manifest's
      // rec.bytes is a claim, and a truncated record (claim full size,
      // data shorter) used to report downloaded=true and fail only at
      // load time. bytesOk is false for it, so it also sets sizeMismatch.
      // M15: a chunked manifest whose recorded chunk sizes do not add up
      // to the file size is likewise not bytesOk.
      const bytesOk = !!rec && rec.bytes === f.bytes &&
        (!rec.data || rec.data.byteLength === f.bytes) &&
        manifestChunkSizesOk(rec) !== false;
      // M15: exact required chunk set, not a record count. Stray chunks
      // alongside a complete set do not block use (the loader reads
      // 0..chunks-1), but they are reported and the download path
      // deletes them; a missing required chunk is not downloaded no
      // matter how many strays pad the count.
      const strayChunks = rec && !rec.data && Number.isInteger(rec.chunks)
        ? strayChunkKeys(keys, f.id, rec.chunks).length : 0;
      if (rec && bytesOk) {
        if (rec.data) downloaded = true;
        else downloaded = hasExactChunkSet(keys, f.id, rec.chunks);
      }
      // present: any stored record or chunk, even a partial
      // download with no manifest yet — Settings must offer
      // Delete for it (a partial Hayai otherwise can never be
      // deleted and its opt-out never set).
      const chunkInfo = chunkKeyInfo(keys, f.id);
      const present = !!rec || chunkInfo.indices.size > 0 || chunkInfo.malformed.length > 0;
      files.push({
        id: f.id, file: f.file, bytes: rec ? rec.bytes : 0,
        expectedBytes: f.bytes, downloaded, bytesOk, strayChunks, present,
        // 2.4.36 (M2): whether the cached bytes were verified against the
        // pinned SHA-256 (once per install — see downloadFileToIdb and
        // offscreen modelBuffer). Size-only bytesOk cannot tell a
        // right-size wrong-content file from a good one; this flag can.
        // downloaded stays size-based: a legacy unverified file is still
        // usable, it just has not had its one hash check yet.
        verified: !!rec && rec.verifiedSha256 === f.sha256,
      });
      // SC-5 (2026-12-01): check the mismatch BEFORE the continue — the
      // old order skipped it exactly when it would fire, so sizeMismatch
      // was always false. Only a stored record with the wrong size is a
      // mismatch; a file with no record at all is simply not downloaded.
      if (rec && !bytesOk) { done = false; sizeMismatch = true; }
      if (!downloaded) { done = false; continue; }
    }
    out.push({ id: g.id, label: g.label, labelKey: g.labelKey, required: !!g.required, optional: !!g.optional, downloaded: done, sizeMismatch, present: files.some(f => f.present), files });
  }
  return out;
}

// Download state for auto-download (2.2.2): per-file progress, including
// in-progress files whose manifest is not written yet. A file with chunk
// records but no manifest is mid-download; loaded is estimated from the
// 8MB chunk count, capped at the expected size. A manifest with the wrong
// byte count is stale (a newer file version), not done — it needs a full
// re-download, so loaded is 0 for it.
// 2.2.12: totalBytes/loadedBytes cover ALL files, not just the missing
// ones — the old missing-only sums made the pill percent go BACKWARDS
// each time a file completed (a finished file dropped out of both sums).
// 2.2.12: a manifest claiming "done" is only trusted when its chunks are
// actually present — an orphaned manifest (correct bytes, missing chunks)
// is treated as not done so it re-downloads instead of failing at run
// time with "missing chunk".
export async function getModelDownloadState(opts = {}) {
  const db = await openDb();
  const keys = await idbKeys(db).catch(() => []);
  const files = [];
  for (const f of ALL_FILES) {
    const rec = await idbGet(db, f.id).catch(() => null);
    let done = false, loaded = 0, started = false, needsVerify = false;
    if (rec && rec.bytes === f.bytes) {
      // Reaudit SH-1: a right-size file whose bytes were never
      // verified against the CURRENT pinned SHA-256 (legacy install,
      // or a hash-only pin change) is not "done" — download-all only
      // starts state.missing, so calling it done made
      // downloadFileToIdb's local re-verify/repair path unreachable
      // and wrong-content bytes persisted until load failed. Mark
      // it missing with needsVerify + loaded=full: the existing SW
      // download-all/watchdog triggers downloadFileToIdb, which
      // hash-verifies locally (no network when intact), stamps
      // verifiedSha256, and only re-downloads on mismatch. Gated on
      // crypto.subtle: without it verification returns null and
      // never stamps, so needsVerify would re-trigger forever.
      const unverified = !!f.sha256 && rec.verifiedSha256 !== f.sha256
        && typeof crypto !== 'undefined' && !!(crypto.subtle && crypto.subtle.digest);
      if (rec.data) {
        // 2.4.35 (Tier 1-6): legacy single-record format — the data is
        // the file only when its length matches the spec. A truncated
        // record is not done (its bytes are unusable: the downloader
        // restarts from 0), so loaded is 0, not f.bytes.
        if (rec.data.byteLength === f.bytes) {
          loaded = f.bytes;
          if (unverified) { needsVerify = true; started = true; }
          else done = true; // legacy single-record format: the data is the file
        } else {
          started = true;
        }
      } else if (Number.isInteger(rec.chunks) && rec.chunks > 0) {
        // Chunked format: trust "done" only when the exact required
        // chunk set is present (M15 — a stray chunk must not pad the
        // count over a missing required one) and the recorded chunk
        // sizes add up. loaded estimates from the CONTIGUOUS prefix:
        // resume refetches from the first gap, overwriting later
        // chunks, so only the prefix is real progress.
        if (hasExactChunkSet(keys, f.id, rec.chunks) && manifestChunkSizesOk(rec) !== false) {
          loaded = f.bytes;
          if (unverified) { needsVerify = true; started = true; }
          else done = true;
        } else {
          started = true;
          loaded = Math.min(contiguousChunkCount(keys, f.id) * IDB_CHUNK, f.bytes);
        }
      } else {
        // Manifest with no chunk count and no data: cannot verify — re-download.
        started = true;
      }
    } else {
      const n = contiguousChunkCount(keys, f.id);
      if (n > 0 || chunkKeyInfo(keys, f.id).indices.size > 0) {
        started = true;
        loaded = Math.min(n * IDB_CHUNK, f.bytes);
      }
    }
    files.push({ id: f.id, group: f.group, file: f.file, bytes: f.bytes, loaded, done, started, needsVerify });
  }
  // 2.4.30 (A-D6): the Distil test model is optional — files still lists
  // every file (per-file lookups keep working), but missing/totalBytes/
  // loadedBytes cover only the models the run actually needs. Distil
  // counts only when the test is on (opts.includeDistil).
  // includeBaberu/includeInpaint default true; explicit false
  // excludes the group (explicit Korean never loads Baberu;
  // skip-inpaint never loads LaMa). onlyGroups still scopes first,
  // so a partial inpaint-only resume gates on inpaint alone.
  const gated = files.filter(f =>
    (!Array.isArray(opts.onlyGroups) || opts.onlyGroups.includes(f.group)) &&
    (opts.includeDistil || f.group !== 'ocr-distil') &&
    (opts.includeHayai || f.group !== 'ocr-hayai') &&
    (opts.includeBaberu !== false || f.group !== 'ocr-baberu') &&
    (opts.includeInpaint !== false || f.group !== 'inpaint'));
  const missing = gated.filter(f => !f.done);
  return {
    files,
    missing,
    totalBytes: gated.reduce((a, f) => a + f.bytes, 0),
    loadedBytes: gated.reduce((a, f) => a + f.loaded, 0),
  };
}

// Deep repair check (reaudit SH-1, second half): a chunk whose
// ACTUAL stored size is wrong while the manifest's chunkSizes claim
// sums correctly reads as "done" in getModelDownloadState (keys
// only — reading chunk values on the status poll would materialize
// the model), and its verifiedSha256 stamp may still match the pin,
// so downloadFileToIdb's repair path never runs and the load fails
// in readChunked with no automatic repair. This reads the stored
// chunk sizes of every done chunked file once; a file that fails
// has its chunks + manifest deleted so the next download-all
// re-downloads it. Returns { checked: [ids], repaired: [ids] }.
// CALLER CONTRACT (SW): call once on install/startup when no model
// download is in flight, before downloadAllMissingModels('install')
// — never on a poll path. Best-effort per file: a read error leaves
// the file alone (the load path still reports it).
export async function verifyDownloadedModelFiles() {
  const checked = [], repaired = [];
  let db;
  try { db = await openDb(); } catch { return { checked, repaired }; }
  const keys = await idbKeys(db).catch(() => []);
  for (const f of ALL_FILES) {
    const rec = await idbGet(db, f.id).catch(() => null);
    if (!rec || rec.data || rec.bytes !== f.bytes) continue;
    if (!Number.isInteger(rec.chunks) || rec.chunks <= 0) continue;
    if (!hasExactChunkSet(keys, f.id, rec.chunks)) continue; // already missing
    if (manifestChunkSizesOk(rec) === false) continue; // already missing
    checked.push(f.id);
    let ok = true;
    try { ok = await verifyStoredChunkSizes(db, f.id, rec); } catch { ok = true; }
    if (!ok) {
      try {
        // Round15 C1: delete only if the manifest is still
        // the one just verified, in the same transaction
        // as the chunk deletes.
        const did = await idbConditionalFile(db, f.id,
          ({ manifest, keys }) => {
            if (!manifest || manifest.attempt !== rec.attempt ||
                manifest.downloadedAt !== rec.downloadedAt) {
              return { result: false };
            }
            const deletes = keys.filter(k =>
              typeof k === 'string' && k.startsWith(f.id + '#'));
            deletes.push(f.id);
            return { deletes, result: true };
          });
        if (did) repaired.push(f.id);
      } catch { /* next startup retries */ }
    }
  }
  return { checked, repaired };
}

// Delete tombstone (2026-12-14 audit L16): delete runs in the SW while
// a download of the same file may be in flight in the offscreen
// document — different contexts, so an in-memory flag cannot cross.
// deleteModelGroup stamps `ct-deleted~<fileId>` FIRST; a download that
// started before the stamp sees it change before its final manifest
// put and aborts instead of resurrecting the deleted model. One tiny
// record per deleted file, cleared by the next successful download.
const deletedKey = (fileId) => 'ct-deleted~' + fileId;
// Round15 C2: a manifest's ordering key is the attempt
// stamp that produced it (attemptAt), falling back to
// downloadedAt for legacy manifests. Millisecond equality
// used to make a same-ms fresh manifest / tombstone /
// attempt indistinguishable from the zombie's own.
const manifestOrderingOf = (rec) => rec
  ? (Number(rec.attemptAt) || Number(rec.downloadedAt) || 0) : 0;
export async function modelFileDeleteTombstoneAt(fileId) {
  try { return await deletedAt(await openDb(), fileId); } catch { return null; }
}
async function deletedAt(db, fileId) {
  const rec = await idbGet(db, deletedKey(fileId)).catch(() => null);
  return rec && Number.isFinite(rec.at) ? rec.at : 0;
}

export async function deleteModelGroup(groupId) {
  const db = await openDb();
  const g = MODEL_GROUPS.find(x => x.id === groupId);
  if (!g) return;
  for (const f of g.files) {
    // Round15 C1/C2: ONE readwrite transaction per file —
    // tombstone stamp (strictly ordered above the prior
    // tombstone, the live attempt, and the manifest) plus
    // chunk/manifest deletes apply atomically. The old
    // stamp-then-delete sequence let a zombie's conditional
    // write land between them. Failures propagate (M16).
    await idbConditionalFile(db, f.id, ({ attempt, manifest, tombstone, keys }) => {
      const at = Math.max(Date.now(),
        (Number(tombstone && tombstone.at) || 0) + 1,
        (Number(attempt && attempt.at) || 0) + 1,
        manifestOrderingOf(manifest) + 1);
      const deletes = keys.filter(k =>
        typeof k === 'string' && k.startsWith(f.id + '#'));
      deletes.push(f.id);
      return { puts: [{ id: deletedKey(f.id), at }], deletes, result: at };
    });
  }
}

// One-time cleanup for model files whose groups were removed from
// MODEL_GROUPS (Latin/Russian PP-OCRv5, 2026-09-28; Pororo + PP-OCRv5
// en/chinese, superseded 2026-09-28; manga-ocr encoder/decoder, superseded
// 2026-09-29 by Baberu): with no group row left in the UI
// there'd be no way to delete them otherwise.
// Baberu v1.0 decoders (2026-10-06): superseded by v1.1 (-v11 IDs); pruned
// before the v1.1 download so users don't carry ~70MB of stale weights.
// Baberu v1.1 files (2026-10-26): superseded by v1.2 (-v12 IDs); pruned
// before the v1.2 download so users don't carry ~122MB of stale weights.
// 2026-12-14 audit M16: ocr-baberu-vision-v11 (~52MB) was missing from
// the list — v1.1 users kept it forever with no UI row to delete it.
const PRUNED_MODEL_IDS = ['ocr-ppocr-latin', 'ocr-ppocr-eslav', 'ocr-pororo', 'ocr-ppocr-en', 'ocr-ppocr-chinese', 'ocr-ppocrv6', 'ocr-ppocr-ko', 'ocr-encoder', 'ocr-decoder-init', 'ocr-decoder-step', 'ocr-baberu-prefill', 'ocr-baberu-step', 'ocr-baberu-vision', 'ocr-baberu-prefill-v11', 'ocr-baberu-step-v11', 'ocr-baberu-vision-v11'];
export { PRUNED_MODEL_IDS };
// Fingerprint of the model list (group + file IDs + expected sizes +
// pinned SHA-256). URLs are excluded on purpose: a URL-only change
// needs no re-download (the downloader skips on matching size), while
// an ID, size, or hash change means a new or changed file must be
// downloaded. 2026-12-14 audit M18: the hash was excluded, so a
// same-id/same-size replacement (corrected pin, different weights)
// changed neither this fingerprint nor the page-cache key — no
// download was triggered and wrong-content bytes/translations
// persisted. With the hash in, onInstalled triggers the download
// check; getModelDownloadState marks a file whose verifiedSha256
// differs from the pin as missing (needsVerify, reaudit SH-1), so
// downloadFileToIdb's verified-flag comparison actually runs and
// re-verifies the cached bytes against the new pin. Used by the SW's onInstalled
// handler to lead the user to the models section only when an update
// actually makes a download necessary.
export function computeModelFingerprint() {
  return JSON.stringify(MODEL_GROUPS.map(g => [g.id, g.files.map(f => [f.id, f.file, f.bytes, f.sha256 || ''])]));
}
// Prune removed-model records. Returns {pruned:[id], failed:[{id,error}]}
// (2026-12-14 audit M16): the old version swallowed per-id failures and
// returned nothing, so settings.js recorded every pending id as pruned
// and a failed deletion was never retried. CALLER CONTRACT: record only
// result.pruned as done; result.failed must stay pending for the next
// attempt. Success is proven by re-listing keys after the delete, not
// assumed from the delete resolving.
// L4: all chunk+manifest deletes run in ONE transaction (the old code
// awaited one transaction per chunk on the getSettings read path).
export async function pruneModelIds(ids) {
  const wanted = [...new Set((ids || []).filter(id => typeof id === 'string' && id))];
  if (!wanted.length) return { pruned: [], failed: [] };
  const failAll = (e) => ({
    pruned: [],
    failed: wanted.map(id => ({ id, error: String((e && e.message) || e).slice(0, 160) })),
  });
  let db;
  try { db = await openDb(); } catch (e) { return failAll(e); }
  const isDoomed = (k) => typeof k === 'string' &&
    wanted.some(id => k === id || k.startsWith(id + '#'));
  try {
    // 2.2.12: delete the chunks by key prefix even when there is no
    // manifest — a mid-download file has chunk records but no manifest
    // (it is written last), and the old `if (!rec) continue` deleted
    // zero chunks, so the stall "prune and restart" was a no-op.
    const keys = await idbKeys(db);
    await deleteKeys(db, keys.filter(isDoomed));
    const after = await idbKeys(db);
    const pruned = [], failed = [];
    for (const id of wanted) {
      if (after.some(k => typeof k === 'string' && (k === id || k.startsWith(id + '#')))) {
        failed.push({ id, error: 'records still present after prune' });
      } else pruned.push(id);
    }
    return { pruned, failed };
  } catch (e) {
    return failAll(e);
  }
}

// ---- chunked model storage ----
// A model file is stored as N fixed-size IDB records plus a small manifest:
//   { id: fileId, bytes, chunks, downloadedAt }   <- manifest (written last)
//   { id: `${fileId}#${i}`, data: ArrayBuffer }    <- chunk i (8 MB each)
// A single IDB value as large as a model file (200+ MB) fails: the put
// throws UnknownError in a page and kills an offscreen document outright.
// Single-record files written by older builds ({ id, data, bytes }) are
// still read and deleted, so already-downloaded models keep working.
const IDB_CHUNK = 8 * 1024 * 1024;
const chunkKey = (fileId, i) => `${fileId}#${i}`;

// Delete keys in ONE transaction. Failures propagate: the old per-key
// best-effort deletes let prune/delete/download-cleanup report success
// while records remained (M16).
function deleteKeys(db, keys) {
  if (!keys.length) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MODELS_STORE, 'readwrite');
    const st = tx.objectStore(MODELS_STORE);
    for (const k of keys) st.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException('storage delete aborted', 'AbortError'));
  });
}

// Round15 C1: conditional write in ONE readwrite
// transaction. The attempt record, manifest, delete
// tombstone, and key list are re-read INSIDE the
// transaction; decide() runs on that snapshot and its
// puts/deletes apply in the same transaction. The old
// check-then-act (await idbGet guards, then a separate
// put/delete transaction) let a fresh attempt or a delete
// land between the check and the write — a zombie then
// overwrote/deleted the fresh records it had just proven
// were not there. IDB serializes readwrite transactions
// on the store, so decide+apply is atomic against every
// other conditional write and delete.
function idbConditionalFile(db, fileId, decide) {
  return new Promise((resolve, reject) => {
    let result;
    const tx = db.transaction(MODELS_STORE, 'readwrite');
    const st = tx.objectStore(MODELS_STORE);
    const got = {};
    let pending = 4;
    const step = () => {
      if (--pending) return;
      try {
        const plan = decide(got) || {};
        result = plan.result;
        for (const rec of plan.puts || []) st.put(rec);
        for (const k of plan.deletes || []) st.delete(k);
      } catch (e) {
        try { tx.abort(); } catch {}
        reject(e);
      }
    };
    const get = (key, name) => {
      const r = st.get(key);
      r.onsuccess = () => { got[name] = r.result || null; step(); };
      r.onerror = () => reject(r.error);
    };
    get('ct-download~' + fileId, 'attempt');
    get(fileId, 'manifest');
    get(deletedKey(fileId), 'tombstone');
    const kr = st.getAllKeys();
    kr.onsuccess = () => { got.keys = kr.result || []; step(); };
    kr.onerror = () => reject(kr.error);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ||
      new DOMException('storage write aborted', 'AbortError'));
  });
}

// Round16 C1: verified-sha stamp for load paths
// (offscreen modelBuffer, ml-bench-worker). The stamp is a
// manifest write: an unconditional put of the snapshot the
// loader read before hashing resurrects a manifest the
// user deleted during the hash, or overwrites a fresh
// re-download's manifest with the stale snapshot. Route
// it through the conditional transaction: stamp only the
// manifest still in place (same attempt/download stamps),
// and never past a newer delete tombstone.
export async function stampVerifiedSha256(db, fileId, snapshot, sha256) {
  if (!db || !fileId || !snapshot || !sha256) return false;
  return idbConditionalFile(db, fileId, ({ manifest, tombstone }) => {
    if (!manifest) return { result: false };
    if ((Number(tombstone && tombstone.at) || 0) >
        manifestOrderingOf(manifest)) return { result: false };
    if (manifest.attempt !== snapshot.attempt ||
        (Number(manifest.attemptAt) || 0) !== (Number(snapshot.attemptAt) || 0) ||
        (Number(manifest.downloadedAt) || 0) !== (Number(snapshot.downloadedAt) || 0) ||
        manifest.bytes !== snapshot.bytes ||
        manifest.chunks !== snapshot.chunks) return { result: false };
    if (manifest.verifiedSha256 === sha256) return { result: false };
    return { puts: [{ ...manifest, verifiedSha256: sha256 }], result: true };
  });
}

export async function readChunked(db, fileId, manifest) {
  // L16: manifest.bytes/chunks are stored claims — validate before
  // allocating. A corrupt manifest used to allocate manifest.bytes
  // unvalidated (huge/NaN) and fail as an OOM or a confusing RangeError.
  // The cap is derived, not magic: no legitimate file is larger than
  // the largest spec file, and a known file must match its spec size.
  const spec = ALL_FILES.find(f => f.id === fileId);
  const maxBytes = spec ? spec.bytes : Math.max(...ALL_FILES.map(f => f.bytes));
  if (!manifest || !Number.isInteger(manifest.bytes) || manifest.bytes <= 0 ||
      manifest.bytes > maxBytes ||
      !Number.isInteger(manifest.chunks) || manifest.chunks <= 0 ||
      manifest.chunks > manifest.bytes ||
      manifestChunkSizesOk(manifest) === false) {
    throw new Error(`model "${fileId}" has a corrupt manifest (bytes=${manifest && manifest.bytes}, chunks=${manifest && manifest.chunks}) — delete it in the popup and download again`);
  }
  const buf = new Uint8Array(manifest.bytes);
  let off = 0;
  for (let i = 0; i < manifest.chunks; i++) {
    const rec = await idbGet(db, chunkKey(fileId, i));
    if (!rec || !rec.data || !Number.isInteger(rec.data.byteLength)) {
      throw new Error(`model "${fileId}" is missing chunk ${i} of ${manifest.chunks} — delete it in the popup and download again`);
    }
    // M15: exact per-chunk size when the manifest recorded it; the
    // cumulative bound applies either way (a wrong-sized chunk used to
    // surface only as a buf.set overflow or a final total mismatch).
    if (Array.isArray(manifest.chunkSizes) && rec.data.byteLength !== manifest.chunkSizes[i]) {
      throw new Error(`model "${fileId}" chunk ${i} is ${rec.data.byteLength} bytes but should be ${manifest.chunkSizes[i]} — delete it in the popup and download again`);
    }
    if (off + rec.data.byteLength > manifest.bytes) {
      throw new Error(`model "${fileId}" chunks exceed ${manifest.bytes} bytes at chunk ${i} — delete it in the popup and download again`);
    }
    const u8 = new Uint8Array(rec.data);
    buf.set(u8, off);
    off += u8.length;
  }
  if (off !== manifest.bytes) {
    throw new Error(`model "${fileId}" reassembled to ${off} bytes but should be ${manifest.bytes} — delete it in the popup and download again`);
  }
  return buf.buffer;
}

// ---- download retry / resume helpers (audit 3c, 2026-11-26) ----
// Hugging Face behaviour proven live in the audit: the resolver answers
// 302 to a signed CloudFront URL; the CDN serves 200
// application/octet-stream with Accept-Ranges: bytes and honours Range
// with 206 + Content-Range; RateLimit-Policy says 3000 req / 5 min on
// the resolver; error bodies are plain text; the file SHA-256 is exposed
// as X-Linked-ETag. No Retry-After was observed on any response, so the
// 3-minute minimum wait below is UNVERIFIED — it is a deliberate floor,
// not a measured server value; do not tune it from testing alone.

const DOWNLOAD_MAX_ATTEMPTS = 3; // attempts per file per call, then give up
// 2.4.30 (A-D2): base back-off between attempts after a network/CORS
// fetch failure — 10s after the first failure, 20s after the second
// (10s x attempt). A network that just failed fails again at once, so
// retrying immediately burns all 3 attempts back-to-back with zero delay.
const DOWNLOAD_NETWORK_BACKOFF_MS = 10000;
// Minimum wait before retrying a 429/5xx when the server sends neither
// Retry-After nor a RateLimit reset. UNVERIFIED (see above): HF never
// sent Retry-After in the audit, so this floor is a guess that a rate
// limit needs minutes, not seconds, to clear — not a server fact.
const DOWNLOAD_MIN_RATE_WAIT_MS = 3 * 60 * 1000;
// SC-9 (2026-12-01): cap on a single 429/5xx retry wait.
// parseRetryWaitMs() returns Retry-After / an HTTP-date delta with no
// upper bound, so one large value used to stall a file's download for
// minutes-to-hours with no progress and no cancel path. The floor above
// (3 min) is untouched — only unbounded waits are cut down to 5 min.
const DOWNLOAD_MAX_RETRY_WAIT_MS = 5 * 60 * 1000;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// Guide Stop button (James, 2026-12-22): a user stop is not a failure.
// The error text is the contract the SW/UI match on to suppress the
// failure/give-up paths; partial chunks stay in IDB, so Resume continues
// with the existing Range resume and no manifest is ever written for a
// stopped file (it can never read as complete).
export const MODEL_DOWNLOAD_STOPPED = 'download stopped by user';
export function isModelDownloadStoppedError(text) {
  return typeof text === 'string' && text.includes(MODEL_DOWNLOAD_STOPPED);
}
const stoppedError = (fileId) => new Error(`${MODEL_DOWNLOAD_STOPPED} for ${fileId}`);
// Retry waits (429/5xx floor, network back-off) must not hold a stopped
// download hostage for minutes: reject at once when the stop signal fires.
function sleepAbortable(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(new Error(MODEL_DOWNLOAD_STOPPED));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(new Error(MODEL_DOWNLOAD_STOPPED)); };
    const cleanup = () => { clearTimeout(t); signal.removeEventListener('abort', onAbort); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Wait before retrying a 429/5xx, in ms, from the response headers:
// Retry-After first (seconds, or an HTTP-date), else the RateLimit
// reset (the `t=` / `reset=` seconds until the window resets), else the
// 3-minute floor. Exported so the retry timing is unit-testable.
export function parseRetryWaitMs(headers) {
  const retryAfter = headers && headers.get && headers.get('retry-after');
  if (retryAfter != null) {
    const s = String(retryAfter).trim();
    if (/^\d+$/.test(s)) return Number(s) * 1000;
    const when = Date.parse(s);
    if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  }
  const rateLimit = headers && headers.get && headers.get('ratelimit');
  if (rateLimit != null) {
    const m = String(rateLimit).match(/(?:^|[,\s])t=(\d+)/) ||
      String(rateLimit).match(/(?:^|[,\s])reset=(\d+)/);
    if (m) return Number(m[1]) * 1000;
  }
  return DOWNLOAD_MIN_RATE_WAIT_MS;
}

// Log the HF rate-limit headers when present. There is no diagnostic-log
// path reachable from this shared module (diagPush is owned by the SW;
// the offscreen doc reaches it only via bench messages), so the values
// go to the context console and, on a 429, into the thrown error —
// that is what lands in Settings via the offscreen error broadcast.
function logRateLimit(fileId, headers) {
  try {
    const rl = headers && headers.get && headers.get('ratelimit');
    const policy = headers && headers.get && headers.get('ratelimit-policy');
    if (rl != null || policy != null) {
      console.warn(`[ct-dl] ${fileId} rate-limit: RateLimit=${rl == null ? '(absent)' : rl} RateLimit-Policy=${policy == null ? '(absent)' : policy}`);
    }
  } catch { /* logging must never break a download */ }
}

// How many contiguous chunk records (0..n-1) exist for a file, and how
// many bytes they hold. Chunk records are written in order and each IDB
// put is atomic, so the records form a trustworthy byte prefix — except
// the LAST one, whose completeness cannot be verified without a hash
// (see the resume rule in downloadFileToIdb). lastBytes is that last
// chunk's size, so the caller can discard it.
async function contiguousChunks(db, fileId) {
  let count = 0, bytes = 0, lastBytes = 0;
  const sizes = [];
  for (;;) {
    if (count > 4096) break; // safety bound, not a real limit (~26 max)
    const rec = await idbGet(db, chunkKey(fileId, count)).catch(() => null);
    // L16: a corrupt chunk record (string data, missing byteLength)
    // used to yield NaN bytes and a `Range: bytes=NaN-` resume. A
    // chunk whose size is not a positive integer ends the trustworthy
    // prefix here; resume overwrites it and everything after.
    if (!rec || !rec.data || !Number.isInteger(rec.data.byteLength) ||
        rec.data.byteLength <= 0) break;
    lastBytes = rec.data.byteLength;
    sizes.push(lastBytes);
    bytes += lastBytes;
    count++;
  }
  return { count, bytes, lastBytes, sizes };
}

// M15: verify the stored chunk records' actual sizes against the
// manifest (exact per-chunk when chunkSizes was recorded, total
// otherwise). Reads every chunk record — download repair path only,
// never the status poll.
async function verifyStoredChunkSizes(db, fileId, manifest) {
  let sum = 0;
  for (let i = 0; i < manifest.chunks; i++) {
    const rec = await idbGet(db, chunkKey(fileId, i)).catch(() => null);
    if (!rec || !rec.data || !Number.isInteger(rec.data.byteLength) ||
        rec.data.byteLength <= 0) return false;
    if (Array.isArray(manifest.chunkSizes) &&
        rec.data.byteLength !== manifest.chunkSizes[i]) return false;
    sum += rec.data.byteLength;
  }
  return sum === manifest.bytes;
}

// Verify reassembled bytes against the pinned SHA-256 for the file
// (spec.sha256), falling back to the server-supplied X-Linked-ETag only
// for a file with no pinned hash. Returns true (match), false
// (mismatch), or null (no usable hash — neither a pinned hash nor a
// well-formed etag, or crypto.subtle missing — so the caller proceeds
// with the size check only). The reassembly holds the whole file in
// memory once (up to 206 MB); model loading already does exactly that
// in readChunked, so this adds no new allocation shape.

// Incremental SHA-256 (FIPS 180-4) for streaming verification: WebCrypto
// digest() needs the whole buffer, so verifying a 206MB model reassembled
// it in RAM — peak memory on low-memory devices. This hashes IDB chunks
// one at a time. Verified against crypto.subtle in headless tests.
const SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
export function createSha256() {
  const h = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const w = new Uint32Array(64);
  let buf = new Uint8Array(0);
  let total = 0;
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  function block(b, off) {
    for (let i = 0; i < 16; i++) {
      w[i] = (b[off + i * 4] << 24) | (b[off + i * 4 + 1] << 16) | (b[off + i * 4 + 2] << 8) | b[off + i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, bb, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  return {
    update(chunk) {
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      total += u8.length;
      let data = u8;
      if (buf.length) {
        data = new Uint8Array(buf.length + u8.length);
        data.set(buf); data.set(u8, buf.length);
      }
      const full = data.length - (data.length % 64);
      for (let off = 0; off < full; off += 64) block(data, off);
      buf = data.slice(full);
    },
    hex() {
      const bitLenHi = Math.floor(total / 0x20000000);
      const bitLenLo = (total << 3) >>> 0;
      const padLen = ((buf.length % 64) < 56 ? 56 : 120) - (buf.length % 64);
      const tail = new Uint8Array(buf.length + padLen + 8);
      tail.set(buf);
      tail[buf.length] = 0x80;
      const dv = new DataView(tail.buffer);
      dv.setUint32(tail.length - 8, bitLenHi >>> 0);
      dv.setUint32(tail.length - 4, bitLenLo);
      for (let off = 0; off < tail.length; off += 64) block(tail, off);
      return [...h].map(x => (x >>> 0).toString(16).padStart(8, '0')).join('');
    },
  };
}

async function verifyFileHash(db, fileId, chunkCount, totalBytes, expectedHash) {
  const clean = String(expectedHash == null ? '' : expectedHash).replace(/["\s]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    try { console.warn(`[ct-dl] ${fileId}: no pinned SHA-256 and X-Linked-ETag absent or not a SHA-256 (${String(expectedHash).slice(0, 40)}), skipping integrity check (size check only)`); } catch {}
    return null;
  }
  // Desktop: WebCrypto (native, fast) — JS streaming SHA over 206MB
  // took many seconds there for no memory need. Low-memory devices
  // keep streaming: one IDB chunk at a time, never the whole file.
  const lowMemHash = (() => { try {
    const nav = (typeof navigator !== 'undefined') ? navigator : {};
    const ua = nav.userAgent || '';
    return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)
      || /iPhone|iPad|iPod/.test(nav.platform || '')
      || (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 2);
  } catch { return false; } })();
  if (!lowMemHash && typeof crypto !== 'undefined' && crypto.subtle && crypto.subtle.digest) {
    const buf = await readChunked(db, fileId, { bytes: totalBytes, chunks: chunkCount });
    if (!buf || buf.byteLength !== totalBytes) return false;
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('') === clean;
  }
  const hasher = createSha256();
  let seen = 0;
  for (let i = 0; i < chunkCount; i++) {
    const rec = await idbGet(db, chunkKey(fileId, i));
    if (!rec || !rec.data) throw new Error(`missing chunk ${i} for ${fileId}`);
    const u8 = rec.data instanceof Uint8Array ? rec.data : new Uint8Array(rec.data);
    hasher.update(u8);
    seen += u8.length;
  }
  if (seen !== totalBytes) return false;
  return hasher.hex() === clean;
}

// Verify an in-memory buffer against an expected SHA-256 hex string.
// Same true / false / null contract as verifyFileHash, for callers that
// already hold the bytes (offscreen modelBuffer hashes the buffer it is
// about to hand to ONNX, so it pays no extra reassembly). Kept separate
// from verifyFileHash because that function is extracted standalone by
// the 2.4.35 harness test (tier1-modelhash.mjs §6) and must stay
// self-contained; this one is unit-tested the same way in t236-m2.
export async function verifyBufferHash(buffer, expectedHash) {
  const clean = String(expectedHash == null ? '' : expectedHash).replace(/["\s]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) return null;
  if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.subtle.digest) return null;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  return hex === clean;
}

// Download one file with progress. Runs in the offscreen document (a service
// worker can be killed mid-download); progress is broadcast to the UI.
// Bytes stream straight into 8 MB IDB chunks — the file is never held whole
// in memory and no single IDB value is large. The byte size is verified
// against the spec — a truncated or wrong file is rejected instead of being
// cached silently.
//
// Audit 3c (2026-11-26): resume + per-status retries. A failed download
// KEEPS its chunks and the next attempt resumes with
// `Range: bytes=<loaded>-`, expecting 206 + Content-Range; a 200 answer
// to a Range request means the server ignored Range, so the partial is
// discarded and the file restarts from 0. Up to 3 attempts per file per
// call. Permanent errors (401/403/404, Content-Length/Content-Type
// mismatch) throw at once; 429/5xx wait out Retry-After / the RateLimit
// reset (3-minute floor when neither is sent) before retrying. The
// pinned SHA-256 (spec.sha256) is verified against the reassembled
// bytes before the manifest is written. The SW-level unbounded retries
// are NOT touched here — they are a follow-up (see the audit fix report).
export async function downloadFileToIdb(fileId, url, onProgress, signal, opts) {
  const spec = ALL_FILES.find(f => f.id === fileId);
  // L16: an unknown fileId has no spec — no expected size, no pinned
  // hash — so every size/integrity check below would silently skip and
  // unbounded bytes would stream into IDB under an unowned id. Refuse.
  if (!spec) throw new Error(`unknown model file "${fileId}" — the extension may need an update`);
  if (signal && signal.aborted) throw stoppedError(fileId);
  const db = await openDb();
  // L16 delete-during-download: snapshot the delete tombstone now; if
  // it changes before we write the manifest, the user deleted this
  // model mid-download and finishing would resurrect it.
  const deleteStampAtStart = await deletedAt(db, fileId);
  // Round16 C2: a want queued in the ML host before a
  // delete must not start after it. The trigger passes the
  // tombstone stamp it saw; a different stamp at dequeue
  // (delete landed while queued) aborts before any attempt
  // stamp/chunk write can resurrect the model.
  if (opts && opts.wantTombstoneAt !== undefined &&
      opts.wantTombstoneAt !== null &&
      Number(opts.wantTombstoneAt) !== deleteStampAtStart) {
    throw new Error(`download cancelled: ${fileId} was deleted during download`);
  }
  // Round12 C1: attempt ownership. A zombie attempt (ML host
  // silence/restart left it running) can wake after the user
  // deleted the model AND a fresh re-download started or even
  // completed; its cleanup then prefix-deleted the FRESH
  // attempt's chunks/manifest (worst case Hayai under ja/en/zh,
  // where nothing restarts it). Each attempt stamps an owner
  // record + its token on the manifest; cleanup deletes only
  // records no newer attempt owns. The delete itself already
  // removed the pre-delete bytes, so skipping is safe.
  const attemptStart0 = Date.now();
  let attemptStartedAt = attemptStart0;
  const attemptToken = attemptStart0.toString(36) + '-' +
    Math.random().toString(36).slice(2, 10);
  const attemptKey = 'ct-download~' + fileId;
  try {
    // Round13 C1 + round15 C1/C2: stamp ownership in one
    // conditional transaction, strictly ordered above any
    // same-ms prior attempt/tombstone/manifest — and never
    // overwrite a NEWER attempt's record (a zombie waking
    // after a fresh attempt started keeps its old start,
    // so every guard still sees the fresh attempt as newer).
    attemptStartedAt = await idbConditionalFile(db, fileId,
      ({ attempt, manifest, tombstone }) => {
        const priorAt = Number(attempt && attempt.at) || 0;
        if (priorAt > attemptStart0) return { result: attemptStart0 };
        const at = Math.max(attemptStart0,
          priorAt === attemptStart0 ? attemptStart0 + 1 : 0,
          (Number(tombstone && tombstone.at) || 0) === attemptStart0
            ? attemptStart0 + 1 : 0,
          manifestOrderingOf(manifest) === attemptStart0
            ? attemptStart0 + 1 : 0);
        return {
          puts: [{ id: attemptKey, at, token: attemptToken }],
          result: at,
        };
      });
  } catch {}
  const isForeignFresh = (rec) => !!(rec && rec.bytes === spec.bytes &&
    Number.isInteger(rec.chunks) && rec.chunks > 0 &&
    rec.attempt !== attemptToken &&
    manifestOrderingOf(rec) >= attemptStart0);
  const foreignFreshManifest = async () => {
    const rec = await idbGet(db, fileId).catch(() => null);
    return isForeignFresh(rec) ? rec : null;
  };
  const newerAttemptOwns = async () => {
    if (await foreignFreshManifest()) return true;
    const a = await idbGet(db, attemptKey).catch(() => null);
    return !!(a && a.token && a.token !== attemptToken &&
      Number(a.at) >= attemptStartedAt);
  };
  // Round15 C1: every guarded write/delete below routes
  // through conditionalOwns/deleteOwnRecords — ownership
  // is re-decided inside the write transaction itself.
  const conditionalOwns = (planFn) =>
    idbConditionalFile(db, fileId, (snap) => {
      if (isForeignFresh(snap.manifest)) return { result: 'fresh' };
      const a = snap.attempt;
      if (a && a.token && a.token !== attemptToken &&
          Number(a.at) >= attemptStartedAt) {
        return { result: 'superseded' };
      }
      const tombAt = Number(snap.tombstone && snap.tombstone.at) || 0;
      if (tombAt !== deleteStampAtStart) {
        const deletes = snap.keys.filter(k =>
          typeof k === 'string' && k.startsWith(fileId + '#'));
        if (snap.manifest) deletes.push(fileId);
        return { deletes, result: 'deleted' };
      }
      return planFn(snap);
    });
  const deleteOwnRecords = async () =>
    idbConditionalFile(db, fileId, ({ attempt, manifest, keys }) => {
      if (isForeignFresh(manifest)) return { result: false };
      if (attempt && attempt.token && attempt.token !== attemptToken &&
          Number(attempt.at) >= attemptStartedAt) {
        return { result: false };
      }
      const deletes = keys.filter(k =>
        typeof k === 'string' && k.startsWith(fileId + '#'));
      deletes.push(fileId);
      return { deletes, result: true };
    });
  // Round13 C1: round12 guarded zombie DELETIONS, but its
  // chunk WRITES were unconditional — a zombie waking after a
  // fresh re-download completed overwrote the fresh chunks
  // with its own layout, leaving a verified manifest whose
  // chunk sizes no longer matched (Settings said downloaded,
  // every run failed, no recovery). Every write/delete below
  // now checks ownership first: a completed fresh manifest is
  // the result ('fresh'), a newer in-progress attempt or a
  // delete tombstone aborts this attempt before it touches a
  // record. The check is per 8 MB chunk flush, negligible
  // next to the flush itself.
  const supersededError = () => new Error(
    `download superseded by a newer attempt for ${fileId}`);
  const assertAttemptOwns = async () => {
    if (await foreignFreshManifest()) return 'fresh';
    const a = await idbGet(db, attemptKey).catch(() => null);
    if (a && a.token && a.token !== attemptToken &&
        Number(a.at) >= attemptStartedAt) throw supersededError();
    if (await deletedAt(db, fileId) !== deleteStampAtStart) {
      await deleteOwnRecords().catch(() => {});
      throw new Error(`download cancelled: ${fileId} was deleted during download`);
    }
    return null;
  };
  const assertNotDeleted = async () => {
    if (await deletedAt(db, fileId) !== deleteStampAtStart) {
      await deleteOwnRecords().catch(() => {});
      throw new Error(`download cancelled: ${fileId} was deleted during download`);
    }
  };
  // Already cached (either storage format) with the right size? Skip —
  // but only when the chunks are actually present. An orphaned manifest
  // (correct bytes, missing chunks) must NOT short-circuit: it would
  // report success while the model still fails at load time (2.2.12).
  const existing = await idbGet(db, fileId);
  if (existing && spec && spec.bytes && existing.bytes === spec.bytes) {
    let intact = true;
    if (existing.data) {
      // 2.4.35 (Tier 1-6): legacy single-record — the data is the file
      // only when its length matches the spec. A truncated record
      // (manifest bytes claim the full size, data shorter) must NOT
      // short-circuit: it would report success and fail only at load
      // time. intact=false falls through to a full re-download below
      // (no chunks exist for a legacy record, so it restarts from 0;
      // the final manifest put replaces the stale record).
      intact = existing.data.byteLength === spec.bytes;
    } else if (Number.isInteger(existing.chunks) && existing.chunks > 0) {
      // M15: exact required set, not a count (a stray #99 must not pad
      // over a missing #0), self-consistent recorded sizes, and stray
      // chunks deleted so they cannot accumulate. Actual chunk sizes
      // are verified below when the hash check will not read them.
      const keys = await idbKeys(db).catch(() => []);
      const stray = strayChunkKeys(keys, fileId, existing.chunks);
      if (stray.length) {
        // Round13/15 C1: stray sweep is a conditional
        // delete — a zombie must not sweep a fresh
        // attempt's chunks as "stray".
        try {
          await conditionalOwns(({ keys: nowKeys }) => ({
            deletes: strayChunkKeys(nowKeys, fileId, existing.chunks),
            result: 'ok',
          }));
        } catch { /* reported by status; usable set unaffected */ }
      }
      intact = hasExactChunkSet(keys, fileId, existing.chunks) &&
        manifestChunkSizesOk(existing) !== false;
      if (intact && existing.verifiedSha256 === spec.sha256) {
        // Verified flag matches, so no hash re-read will happen: verify
        // the stored chunk sizes directly (this is the repair path —
        // a wrong-sized chunk must re-download, not short-circuit).
        // When the flag does not match, verifyFileHash's reassembly
        // performs the same size checks while hashing.
        intact = await verifyStoredChunkSizes(db, fileId, existing);
        if (!intact) await deleteOwnRecords();
      }
    } else {
      intact = false; // manifest with no chunk count and no data: unverifiable
    }
    if (intact) {
      // 2.4.36 (M2): a right-size cached file used to short-circuit here
      // with no hash check, so wrong content already in the cache was
      // never re-verified. Verify once per install/version and stamp the
      // manifest with the hash it passed (verifiedSha256): a fresh
      // download already verified the bytes (see the manifest put
      // below), an older manifest pays one hash here, and later calls
      // skip it via the flag — hashing a ~50-200 MB file on every load
      // or status check would be slow. The flag is bound to the pinned
      // hash, not a bare boolean, so a corrected pin re-verifies.
      // getModelStatus stays size-only and only surfaces the flag.
      if (spec.sha256 && existing.verifiedSha256 !== spec.sha256) {
        let ok = null;
        try {
          ok = existing.data
            ? await verifyBufferHash(existing.data, spec.sha256)
            : await verifyFileHash(db, fileId, existing.chunks, spec.bytes, spec.sha256);
        } catch (e) {
          // Verification itself failed (a chunk went missing, digest
          // error): the cached bytes are not trustworthy — drop them
          // and re-download below.
          try { console.warn(`[ct-dl] ${fileId}: cached verification failed (${String((e && e.message) || e).slice(0, 120)}), re-downloading`); } catch {}
          ok = false;
        }
        if (ok === false) {
          // Wrong content in the cache: drop it and fall through to a
          // full re-download. The fresh bytes are hash-checked before
          // the manifest is written, so a wrong pinned hash surfaces
          // there (and stops after 2 failures — see hashFailures)
          // instead of being cached again.
          await deleteOwnRecords();
        } else {
          if (ok === true) {
            // Stamp the flag (best effort — a failed put just means the
            // next call re-verifies once). A legacy single-record stamp
            // rewrites the whole record once; chunked stamps are a
            // small manifest put. Round13 C1: the stamp put is a
            // manifest write — a zombie stamping its stale
            // `existing` spread over a fresh manifest would
            // revert its layout/attempt, so ownership first.
            const stampRes = await conditionalOwns(({ manifest }) => ({
              puts: [{ ...(manifest || existing),
                verifiedSha256: spec.sha256 }],
              result: 'ok',
            })).catch(() => 'ok');
            if (stampRes === 'fresh') return spec.bytes;
            if (stampRes === 'superseded') throw supersededError();
            if (stampRes === 'deleted') {
              throw new Error(`download cancelled: ${fileId} was deleted during download`);
            }
          }
          // ok null = no usable hash (no pinned hash, or crypto.subtle
          // missing): size check only, as before — the flag stays
          // unset and the next call retries the (cheap, no-reassembly)
          // check.
          if (await assertAttemptOwns() === 'fresh') return spec.bytes;
          return existing.bytes;
        }
      } else {
        if (await assertAttemptOwns() === 'fresh') return spec.bytes;
        return existing.bytes;
      }
    }
    // Orphaned manifest for the SAME file version: fall through and
    // resume from the chunks that are present (kept, not deleted).
  } else if (existing) {
    // Stale or wrong-version records: the file changed, so the old
    // chunks belong to another version — clear before writing.
    await deleteOwnRecords();
  }
  // L16: fresh bytes must pass the pinned SHA-256, which needs
  // crypto.subtle. Without it the old code proceeded size-only and
  // cached unverified bytes. Refuse before fetching (chunks already
  // stored stay for resume); an already-cached file above still
  // returns size-only, since refusing it would break a working model
  // over a verification-tool outage.
  if (spec.sha256 && (typeof crypto === 'undefined' || !crypto.subtle || !crypto.subtle.digest)) {
    throw new Error(`cannot verify ${fileId}: crypto.subtle unavailable in this context — download not started`);
  }
  // 2.2.12: fetch with an inactivity timeout. A server that accepts the
  // connection but never sends data (or stalls mid-stream) used to hang
  // the download forever — the 90s callMl timeout only rejects the
  // service-worker side while the host-side fetch keeps running. Abort
  // after 60s with no bytes received; a slow-but-progressing download
  // keeps resetting the timer, so it is never cut off for being slow.
  const DOWNLOAD_INACTIVITY_MS = 60000;
  const progressTotal = (spec && spec.bytes) || 0;
  let lastError = null;
  let fetchNetworkError = false; // this attempt's fetch threw a TypeError (network/CORS)
  let streamFailures = 0; // consecutive attempts ending in a stream error
  let hashFailures = 0; // attempts in this call ending in a SHA-256 mismatch (M2 escape hatch)
  let hashVerified = false; // this call's fresh bytes passed the pinned hash — stamped on the manifest
  let restartFromZero = false; // set after a 2nd consecutive stream error
  // Bytes of stored chunks already proven complete. Only the LAST chunk
  // is ever unverified (see below), so once it is discarded the rest of
  // the prefix is trusted — and a later attempt in this call that wrote
  // nothing new must NOT discard another chunk, or repeated failures
  // would drain the whole prefix one chunk per attempt. Any path that
  // deletes chunks resets this to 0 (a new generation is unproven).
  let trustedBytes = 0;

  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    if (signal && signal.aborted) throw stoppedError(fileId);
    // Round12 C1: a newer attempt already completed this file
    // while this one was zombie/retrying — its manifest is the
    // result; never compete with or clean up after it. A delete
    // during the retry wait aborts here instead of re-fetching
    // the whole file only to abort at the manifest put.
    if (await foreignFreshManifest()) return spec.bytes;
    await assertNotDeleted();
    // Resume point: the contiguous chunks already stored. A restart
    // requested by the expired-link path deletes them first.
    if (restartFromZero) {
      await deleteOwnRecords();
      trustedBytes = 0;
      restartFromZero = false;
    }
    const kept = await contiguousChunks(db, fileId);
    let resumeFrom = kept.bytes;
    let idx = kept.count;
    // M15: exact size of every chunk that will make up the file,
    // recorded in the manifest so load/status can verify sizes
    // instead of trusting a count. Kept-prefix sizes come from
    // contiguousChunks (it reads those records anyway); flushChunk
    // appends as it writes.
    let chunkSizes = kept.sizes.slice();
    if (spec && spec.bytes && resumeFrom > spec.bytes) {
      // Stored chunks hold MORE than the file should be: wrong file.
      await deleteOwnRecords();
      trustedBytes = 0;
      resumeFrom = 0; idx = 0; chunkSizes = [];
    } else if (resumeFrom > 0) {
      // Discard the LAST chunk — but only when the stored prefix grew
      // since the last discard. It is the only chunk whose completeness
      // cannot be proven: the download may have died while it was
      // being written, and a short chunk is indistinguishable from a
      // complete one without a hash. Every earlier chunk is a complete
      // prefix slice (IDB puts are atomic, and a chunk is only followed
      // by another chunk when more data arrived after it was flushed),
      // so resuming after it is safe. Cost: at most one chunk is
      // re-downloaded per generation of the prefix. If the stored
      // prefix SHRANK since the last discard (another path deleted
      // chunks), the old trust is void and the last chunk is discarded
      // again.
      if (kept.bytes < trustedBytes) trustedBytes = 0;
      if (kept.bytes > trustedBytes) {
        // Round13 C1: the resume last-chunk delete is a delete
        // like any other — a zombie resuming over a fresh
        // completed download must not delete its last chunk.
        const delRes = await conditionalOwns(() => ({
          deletes: [chunkKey(fileId, idx - 1)], result: 'ok',
        }));
        if (delRes === 'fresh') return spec.bytes;
        if (delRes === 'superseded') throw supersededError();
        if (delRes === 'deleted') {
          throw new Error(`download cancelled: ${fileId} was deleted during download`);
        }
        resumeFrom -= kept.lastBytes;
        idx -= 1;
        chunkSizes.pop();
        trustedBytes = resumeFrom;
      }
    }
    if (resumeFrom > 0) onProgress && onProgress(resumeFrom, progressTotal);
    // Per-attempt controller: a previous attempt may have aborted its own.
    const ctrl = new AbortController();
    // User stop aborts this attempt's fetch/stream at once (the
    // inactivity timer aborts the same controller; the catch sites
    // tell them apart by checking signal.aborted first).
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', () => { try { ctrl.abort(); } catch {} }, { once: true });
    }
    let inactivityTimer = null;
    const armInactivity = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        try { ctrl.abort(); } catch { /* already settled */ }
      }, DOWNLOAD_INACTIVITY_MS);
    };
    const stopInactivity = () => {
      if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    };

    // One attempt may fetch twice: with Range first, and — only if the
    // server answers 200 to the Range request (Range ignored) or a 206
    // whose Content-Range does not match the request — again from byte 0
    // after discarding the partial. That is not a retry, it is the same
    // attempt falling back to a full download.
    let resp = null;
    let etag = null;
    let loaded = resumeFrom;
    let attemptTotal = 0; // Content-Length of this attempt's response
    for (let fetchNo = 0; fetchNo < 2; fetchNo++) {
      const wantRange = resumeFrom > 0 && fetchNo === 0;
      try {
        armInactivity();
        resp = await fetch(url, wantRange
          ? { signal: ctrl.signal, headers: { Range: `bytes=${resumeFrom}-` } }
          : { signal: ctrl.signal });
      } catch (e) {
        stopInactivity();
        if (signal && signal.aborted) throw stoppedError(fileId);
        if (e && e.name === 'AbortError') {
          fetchNetworkError = false;
          lastError = new Error(`download timed out (no data for ${DOWNLOAD_INACTIVITY_MS / 1000}s) for ${fileId}`);
        } else if (e && e.name === 'TypeError') {
          fetchNetworkError = true;
          // Network error (DNS, offline, reset, TLS) or CORS rejection:
          // fetch gives no status, so the class is the diagnosis. Fetch
          // options are NOT changed here — CORS behaviour must be
          // verified in the real extension context first.
          lastError = new Error(`download failed (network/CORS error — ${String((e && e.message) || e).slice(0, 120)}) for ${fileId}`);
        } else {
          fetchNetworkError = false;
          lastError = e;
        }
        resp = null;
        break;
      }
      if (!resp.ok) break; // status branching below (timer stopped there)
      if (wantRange && resp.status === 200) {
        // Server ignored Range: discard the partial and restart from 0
        // inside this same attempt.
        stopInactivity();
        try { if (resp.body) await resp.body.cancel(); } catch { /* already closed */ }
        await deleteOwnRecords();
        trustedBytes = 0;
        resumeFrom = 0; idx = 0; loaded = 0; chunkSizes = [];
        resp = null;
        continue;
      }
      if (wantRange && resp.status === 206) {
        const cr = resp.headers.get('content-range');
        if (cr == null) {
          try { console.warn(`[ct-dl] ${fileId}: 206 without Content-Range, proceeding (size check still applies)`); } catch {}
        } else {
          const m = /bytes\s+(\d+)-\d+\/(\d+|\*)/.exec(String(cr).trim());
          const badRange = !m || Number(m[1]) !== resumeFrom ||
            (m[2] !== '*' && spec && spec.bytes && Number(m[2]) !== spec.bytes);
          if (badRange) {
            // Server's range does not match the request: discard and
            // restart from 0 inside this same attempt.
            stopInactivity();
            try { if (resp.body) await resp.body.cancel(); } catch { /* already closed */ }
            await deleteOwnRecords();
            trustedBytes = 0;
            resumeFrom = 0; idx = 0; loaded = 0; chunkSizes = [];
            resp = null;
            continue;
          }
        }
      }
      break; // usable response (200 full, or a matching 206 resume)
    }
    if (!resp) {
      // Fetch threw (lastError set above). Retry with resume while
      // attempts remain.
      if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
      // 2.4.30 (A-D2): a network/CORS failure retries immediately into
      // the same dead network — back off before the next attempt (10s,
      // then 20s), instead of burning all 3 attempts back-to-back.
      if (fetchNetworkError) await sleepAbortable(DOWNLOAD_NETWORK_BACKOFF_MS * attempt, signal).catch(e => { if (signal && signal.aborted) throw stoppedError(fileId); throw e; });
      continue;
    }
    logRateLimit(fileId, resp.headers);
    if (!resp.ok) {
      stopInactivity();
      const status = resp.status;
      if (status === 404 || status === 401 || status === 403) {
        // Permanent: the file is gone / forbidden under this URL. No
        // retry loop — a later extension update may fix the URL.
        throw new Error(`model file not found on Hugging Face (HTTP ${status}) — the extension may need an update`);
      }
      if (status === 429 || status >= 500) {
        streamFailures = 0; // not a stream failure; a fresh attempt starts clean
        const waitMs = Math.min(parseRetryWaitMs(resp.headers), DOWNLOAD_MAX_RETRY_WAIT_MS);
        if (attempt >= DOWNLOAD_MAX_ATTEMPTS) {
          if (status === 429) {
            throw new Error(`rate-limited, retry later (HTTP 429 for ${fileId} after ${DOWNLOAD_MAX_ATTEMPTS} attempts; RateLimit=${String(resp.headers.get('ratelimit') || 'absent')})`);
          }
          throw new Error(`download failed (HTTP ${status}) for ${fileId} after ${DOWNLOAD_MAX_ATTEMPTS} attempts`);
        }
        // Wait out the server's asked-for delay (or the 3-minute floor)
        // BEFORE the next attempt — restarting immediately would retry
        // straight into the same limit.
        await sleepAbortable(waitMs, signal).catch(e => { if (signal && signal.aborted) throw stoppedError(fileId); throw e; });
        continue;
      }
      // Any other 4xx: permanent, same as before, with the status kept.
      throw new Error(`download failed (HTTP ${status}) for ${fileId}`);
    }
    if (!resp.body) {
      stopInactivity();
      lastError = new Error(`download failed (empty response body) for ${fileId}`);
      if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
      continue;
    }
    const contentLengthRaw = resp.headers.get('content-length');
    const contentLength = contentLengthRaw != null ? parseInt(String(contentLengthRaw), 10) : NaN;
    const hasLength = !Number.isNaN(contentLength);
    if (hasLength && spec && spec.bytes) {
      // A 206 answers with the REMAINING length, a 200 with the full
      // file; either way resumeFrom + length must be the spec size.
      if (resumeFrom + contentLength !== spec.bytes) {
        stopInactivity();
        throw new Error(`server says this file is ${resumeFrom + contentLength} bytes, expected ${spec.bytes} — the model may have been updated`);
      }
    } else if (!hasLength) {
      try { console.warn(`[ct-dl] ${fileId}: no content-length on download response, proceeding`); } catch {}
    }
    const contentType = resp.headers.get('content-type');
    if (contentType != null) {
      const mediaType = String(contentType).split(';')[0].trim().toLowerCase();
      // HF serves .onnx as octet-stream but tokenizer.json as
      // text/plain; exact size + sha256 below are the real check.
      if (!['application/octet-stream', 'text/plain', 'application/json'].includes(mediaType)) {
        stopInactivity();
        throw new Error(`unexpected response from Hugging Face (got ${mediaType})`);
      }
    } else {
      try { console.warn(`[ct-dl] ${fileId}: no content-type on download response, proceeding`); } catch {}
    }
    etag = resp.headers.get('x-linked-etag');
    attemptTotal = hasLength ? contentLength : 0;

    const reader = resp.body.getReader();
    let pending = [], pendingLen = 0;
    const flushChunk = async () => {
      if (!pendingLen) return null;
      // Round13 C1: ownership/delete-stamp check BEFORE the
      // chunk write (see assertAttemptOwns). 'fresh' = a newer
      // attempt already completed the file; the caller returns
      // its result instead of overwriting its chunks.
      const buf = new Uint8Array(pendingLen);
      let off = 0;
      for (const c of pending) { buf.set(c, off); off += c.length; }
      pending = []; pendingLen = 0;
      try {
        // Round15 C1: chunk write is conditional in its
        // own transaction (fresh/superseded/deleted are
        // decided on the in-transaction snapshot).
        const putRes = await conditionalOwns(() => ({
          puts: [{ id: chunkKey(fileId, idx), data: buf.buffer }],
          result: 'ok',
        }));
        if (putRes === 'fresh') return 'fresh';
        if (putRes === 'superseded') throw supersededError();
        if (putRes === 'deleted') {
          throw new Error(`download cancelled: ${fileId} was deleted during download`);
        }
      } catch (e) {
        // M17: classify a quota failure instead of propagating the raw
        // IDB error. Retrying into a full disk cannot help; chunks
        // already stored stay, so freeing space and retrying resumes.
        // (SW retry classification is service-worker.js: it should
        // treat "storage quota exceeded" as permanent for the run.)
        if (e && e.name === 'QuotaExceededError') {
          throw new Error(`storage quota exceeded while saving ${fileId} — free up disk space, then download again`);
        }
        throw e;
      }
      chunkSizes[idx] = buf.length;
      idx++;
      return null;
    };
    let streamError = null;
    for (;;) {
      let readResult;
      try {
        readResult = await reader.read();
      } catch (e) {
        stopInactivity();
        if (signal && signal.aborted) throw stoppedError(fileId);
        if (e && e.name === 'AbortError') {
          streamError = new Error(`download timed out (no data for ${DOWNLOAD_INACTIVITY_MS / 1000}s) for ${fileId}`);
        } else {
          streamError = e;
        }
        break;
      }
      const { done, value } = readResult;
      if (done) break;
      armInactivity(); // bytes arrived — the connection is alive, reset the timer
      // M17: bound the stream by the expected size BEFORE writing. The
      // old loop only rejected oversize after the stream ended, so a
      // response with no Content-Length and an endless/wrong body
      // filled IDB (and quota) with chunks first. One network chunk
      // is already in memory when we see it, but it is never written.
      if (loaded + value.length > spec.bytes) {
        stopInactivity();
        try { ctrl.abort(); } catch { /* already settled */ }
        try { await reader.cancel(); } catch { /* stream already closed */ }
        // Wrong file, not resumable: drop every chunk of it, including
        // a resumed prefix the oversize stream just invalidated.
        // Round12 C1: unless a newer attempt already completed
        // the file — then its records are not this stream's to
        // drop, and the download is simply done.
        if (await foreignFreshManifest()) return spec.bytes;
        await deleteOwnRecords().catch(() => {});
        throw new Error(
          `downloaded ${fileId} exceeds ${spec.bytes} bytes — ` +
          `the server sent more than the expected file. Please try again.`);
      }
      pending.push(value);
      pendingLen += value.length;
      loaded += value.length;
      onProgress && onProgress(loaded, progressTotal || attemptTotal);
      if (pendingLen >= IDB_CHUNK) {
        // L16: the inactivity timer measures network silence, not IDB
        // speed — a slow flush (>60s on a busy phone) used to abort a
        // healthy download. Pause it across the flush, re-arm after.
        stopInactivity();
        try {
          if (await flushChunk() === 'fresh') {
            try { ctrl.abort(); } catch { /* already settled */ }
            try { await reader.cancel(); } catch { /* stream already closed */ }
            return spec.bytes;
          }
        } catch (e) {
          // Flush failure (quota classified in flushChunk) ends the
          // download: stop the stream instead of leaving it running
          // behind the thrown error. Stored chunks stay for resume.
          try { ctrl.abort(); } catch { /* already settled */ }
          try { await reader.cancel(); } catch { /* stream already closed */ }
          throw e;
        }
        armInactivity();
      }
      // Some proxies/middleboxes deliver every byte but never terminate the
      // stream — without this, the download hangs at 100% forever. Once we
      // hold the advertised content-length, stop waiting for {done: true}.
      // With a resume, attemptTotal is the REMAINING length, so the break
      // is at resumeFrom + attemptTotal.
      if (attemptTotal > 0 && loaded >= resumeFrom + attemptTotal) break;
      // yield so progress messages flush
      await new Promise(r => setTimeout(r, 0));
    }
    stopInactivity();
    try { await reader.cancel(); } catch { /* stream already closed */ }
    if (streamError) {
      // A stream error after bytes arrived is usually the signed CDN URL
      // expiring mid-download (a 403 surfaces as a stream error, with no
      // status). Re-fetching the resolver URL gives a fresh signed URL.
      streamFailures += 1;
      if (streamFailures >= 2) {
        restartFromZero = true;
        lastError = new Error(`download link expired, retrying ${fileId} from the start`);
        try { console.warn('[ct-dl] ' + lastError.message); } catch {}
      } else {
        lastError = streamError;
      }
      if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
      continue;
    }
    streamFailures = 0;
    if (await flushChunk() === 'fresh') return spec.bytes;
    if (spec && spec.bytes && loaded !== spec.bytes) {
      if (loaded > spec.bytes) {
        // More bytes than the file should be: wrong file, not resumable.
        if (await foreignFreshManifest()) return spec.bytes;
        await deleteOwnRecords();
        throw new Error(
          `downloaded ${fileId} is ${loaded} bytes but should be ${spec.bytes} — ` +
          `the download was truncated or is the wrong file. Please try again.`);
      }
      // Truncated: the stream ended early. Keep the chunks and resume.
      lastError = new Error(
        `downloaded ${fileId} is ${loaded} bytes but should be ${spec.bytes} — ` +
        `the download was truncated or is the wrong file. Please try again.`);
      if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
      continue;
    }
    // Integrity: verify the reassembled bytes against the pinned
    // SHA-256 (spec.sha256; the server's X-Linked-ETag only when a file
    // has no pinned hash), BEFORE the manifest is written. A right-size
    // wrong-content file is rejected instead of being cached.
    if (spec && spec.bytes) {
      let hashOk;
      try {
        hashOk = await verifyFileHash(db, fileId, idx, loaded, spec.sha256 || etag);
      } catch (e) {
        // Reassembly failed (a chunk went missing): the stored bytes
        // are not trustworthy — drop them and try again.
        // Round12 C1: a chunk can be missing because a newer
        // attempt replaced the records — its completed manifest
        // is the result, never this attempt's cleanup target.
        if (await foreignFreshManifest()) return spec.bytes;
        await deleteOwnRecords();
        trustedBytes = 0;
        lastError = e;
        if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
        continue;
      }
      if (hashOk === false) {
        if (await foreignFreshManifest()) return spec.bytes;
        await deleteOwnRecords();
        trustedBytes = 0;
        // 2.4.36 (M2): escape hatch — a wrong pinned hash used to make
        // all 3 attempts re-fetch the whole file (up to 206 MB each)
        // with no way out. Two hash failures in one call mean the bytes
        // on the server deterministically mismatch the pin: a transient
        // corruption would not survive a full re-fetch, so a third
        // re-fetch cannot help — stop here instead of burning it.
        hashFailures += 1;
        if (hashFailures >= 2) {
          throw new Error(`downloaded file failed integrity check (SHA-256 mismatch) for ${fileId} twice — the file on the server does not match the pinned hash; the extension may need an update`);
        }
        lastError = new Error(`downloaded file failed integrity check (SHA-256 mismatch) for ${fileId} — the file on the server does not match the pinned hash; the extension may need an update`);
        if (attempt >= DOWNLOAD_MAX_ATTEMPTS) throw lastError;
        continue;
      }
      // hashOk null = no usable hash (no pinned hash and no etag, or
      // crypto.subtle unavailable): size check only, already passed.
      // Logged inside verifyFileHash.
      hashVerified = hashOk === true;
    }
    // 2.4.36 (M2): stamp the hash the fresh bytes passed, so the
    // early-exit path and the first load skip re-hashing this install.
    // Only stamped when the hash actually passed (hashVerified) — a
    // size-only pass (no usable hash) leaves the flag unset.
    const manifest = { id: fileId, bytes: loaded, chunks: idx, chunkSizes: chunkSizes.slice(0, idx), downloadedAt: Date.now(), attempt: attemptToken, attemptAt: attemptStartedAt };
    if (hashVerified && spec && spec.sha256) manifest.verifiedSha256 = spec.sha256;
    if (signal && signal.aborted) throw stoppedError(fileId);
    // Round15 C1/C2: manifest put is conditional in its
    // transaction — a delete or fresh attempt landing
    // first wins atomically, no check-then-put window.
    // downloadedAt is strictly ordered above the prior
    // manifest/tombstone/attempt stamps.
    const putRes = await conditionalOwns(({ manifest: prior, tombstone }) => ({
      puts: [{ ...manifest,
        downloadedAt: Math.max(Date.now(),
          manifestOrderingOf(prior) + 1,
          (Number(tombstone && tombstone.at) || 0) + 1,
          attemptStartedAt + 1) }],
      result: 'ok',
    }));
    if (putRes === 'fresh') return spec.bytes;
    if (putRes === 'superseded') throw supersededError();
    if (putRes === 'deleted') {
      throw new Error(`download cancelled: ${fileId} was deleted during download`);
    }
    // Round15 C1/C2: stray sweep + tombstone clear +
    // attempt clear in one conditional transaction, only
    // while the manifest is still this attempt's. The
    // tombstone clears only if it is still the snapshot
    // this download started under (at === snapshot) — a
    // newer delete's tombstone is not ours to clear, and
    // clearing it would let a zombie reuse the stamp.
    // The attempt record clears only if still our token.
    try {
      await idbConditionalFile(db, fileId,
        ({ attempt, manifest: nowManifest, tombstone, keys }) => {
          if (!nowManifest || nowManifest.attempt !== attemptToken) {
            return { result: false };
          }
          const deletes = strayChunkKeys(keys, fileId, idx);
          if (tombstone &&
              (Number(tombstone.at) || 0) === deleteStampAtStart) {
            deletes.push(deletedKey(fileId));
          }
          if (attempt && attempt.token === attemptToken) {
            deletes.push(attemptKey);
          }
          return { deletes, result: true };
        });
    } catch { /* stray sweep is hygiene */ }
    return loaded;
  }
  throw lastError || new Error(`download failed for ${fileId}`);
}

export { MSG };
