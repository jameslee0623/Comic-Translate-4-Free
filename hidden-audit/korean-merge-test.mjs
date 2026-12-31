// Korean merge (main + korean-hayai) real-path headless checks:
// auto Hayai-first, kana fallback decision inputs, explicit Korean
// required, delete sticks under Auto, cache key engine segment,
// welcome/popup/options listing gates, locales, main-only features
// preserved (stop-download, DNR manifest, no Azure host, checkpoint).
// Run: node hidden-audit/korean-merge-test.mjs
import { readFileSync, readdirSync, existsSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const sw = read('src/background/service-worker.js');
const content = read('src/content/content.js');
const off = read('src/offscreen/offscreen.js');
const welcome = read('src/ui/welcome.js');
const popup = read('src/ui/popup.js');
const options = read('src/ui/options.js');

const { detectBlockLang, detectPageLang } = await import(new URL('../src/shared/lang-detect.js', import.meta.url));
const specs = await import(new URL('../src/shared/model-specs.js', import.meta.url));
const { cacheOcrEngineSegment, baseImageKey } = await import(new URL('../src/shared/page-cache.js', import.meta.url));
const { LANGS, NATIVE_LANGS } = await import(new URL('../src/shared/settings.js', import.meta.url));

// Language detection: Korean auto, Japanese kana, English auto.
check('ko hangul detected', detectBlockLang('오늘은 날씨가 좋네요') === 'ko');
check('ko hangul majority over stray kana', detectBlockLang('안녕하세요 여러분 오늘도 좋은 하루입니다 カ') === 'ko');
check('ja kana detected', detectBlockLang('今日はいい天気ですね') === 'ja');
check('en detected', detectBlockLang('Hello, how are you today?') === 'en');
check('page ko wins tie', detectPageLang(['안녕하세요', 'こんにちは']) === 'ko');

// Engine routing: auto/ko Hayai-first, ja/en/zh Baberu.
check('engine auto hayai', specs.ocrEngineForLang('auto') === 'ocr-hayai');
check('engine ko hayai', specs.ocrEngineForLang('ko') === 'ocr-hayai');
check('engine ja baberu', specs.ocrEngineForLang('ja') === 'ocr-baberu');
check('engine en baberu', specs.ocrEngineForLang('en') === 'ocr-baberu');
check('engine zh baberu', specs.ocrEngineForLang('zh-TW') === 'ocr-baberu');
check('offscreen auto hayai-first, distil ja-only',
  off.includes("const useDistilForRun = !!useDistil && sourceLang === 'ja'") &&
  off.includes('useHayai === false'));
check('offscreen kana fallback deferred (hayaiBad)',
  off.includes('const hayaiBad = []') && off.includes('koreanGuard(r.text)'));

// Model group: name, optional, files.
const hayai = specs.MODEL_GROUPS.find(g => g.id === 'ocr-hayai');
check('hayai group present optional', !!hayai && hayai.optional === true);
check('hayai label Korean OCR (optional)', hayai && hayai.label === 'Korean OCR (optional)' && hayai.labelKey === 'model_hayai');
check('hayai 4 files with sha256', !!hayai && hayai.files.length === 4 && hayai.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256 || '')));
check('hayai.js shipped source exists', existsSync(new URL('../src/offscreen/ml/hayai.js', import.meta.url)));

// Auto-download at beginning: install download-all + includeHayai gate.
check('install download-all present', sw.includes("downloadAllMissingModels('install'"));
check('includeHayai auto unless deleted opt-out',
  sw.includes('async function includeHayaiModels()') &&
  sw.includes("if (s.sourceLang !== 'auto') return false;") &&
  sw.includes('return !(await hayaiDeletedOptOut());'));
check('fingerprint covers hayai (update re-downloads)',
  read('src/shared/model-specs.js').includes('MODEL_GROUPS.map(g => [g.id, g.files.map'));

// Explicit Korean required / delete sticks / no re-download button.
check('hayaiDeleteAutoRestart ko only',
  specs.hayaiDeleteAutoRestart('ko') === true && specs.hayaiDeleteAutoRestart('auto') === false);
check('source select ko/auto korean-selected, ja source-selected',
  specs.sourceSelectDownloadSource('ja', 'ko') === 'korean-selected' &&
  specs.sourceSelectDownloadSource('ja', 'auto') === 'korean-selected' &&
  specs.sourceSelectDownloadSource('ko', 'ja') === 'source-selected');
check('options download-all skips deletedOptOut',
  options.includes('!g.deletedOptOut'));
check('no hayai re-download button wiring',
  !options.includes('redownloadHayai') && !popup.includes('redownloadHayai') && !welcome.includes('redownloadHayai'));
check('never auto-delete: delete only via DELETE_MODEL enqueue',
  sw.includes('await enqueueModelDelete(msg.id)'));

// Welcome listing + popup gate.
check('welcome lists hayai unless deletedOptOut',
  welcome.includes("g.id !== 'ocr-distil' && !g.deletedOptOut") &&
  welcome.includes('downloadStopped = !!r.stopped'));
check('popup gates hayai only when requiredForRun',
  popup.includes('g.requiredForRun !== false'));
check('get-models always lists hayai + requiredForRun ko-only',
  sw.includes('includeHayai: true') &&
  sw.includes("g.requiredForRun = g.id === 'ocr-hayai' ? opt.sourceLang === 'ko'"));

// Cache key includes engine.
check('cache segment auto hayai', cacheOcrEngineSegment({ sourceLang: 'auto' }) === 'ocr-hayai');
check('cache segment ko hayai', cacheOcrEngineSegment({ sourceLang: 'ko' }) === 'ocr-hayai');
check('cache segment ja baberu', cacheOcrEngineSegment({ sourceLang: 'ja' }) === 'ocr-baberu');
check('cache segment explicit engine wins',
  cacheOcrEngineSegment({ sourceLang: 'auto', cacheOcrEngine: 'baberu' }) === 'ocr-baberu');
check('baseImageKey keeps engine segment',
  baseImageKey('v2t3~aabbcc~800x3200~auto~0.5~detector:d@1|ocr:o@2~false~false~ocr-hayai')
    .endsWith('~ocr-hayai'));

// Source dropdowns include Korean.
check('LANGS ko', LANGS.some(([c]) => c === 'ko'));
check('NATIVE_LANGS ko', NATIVE_LANGS.some(([c, n]) => c === 'ko' && n === '한국어'));

// Locales: 22, model_hayai everywhere, parity.
const locales = readdirSync(new URL('../_locales', import.meta.url));
check('22 locales', locales.length === 22);
let parity = true, hayaiLabel = true, keyCount = -1;
for (const loc of locales) {
  const m = JSON.parse(read(`_locales/${loc}/messages.json`));
  if (keyCount < 0) keyCount = Object.keys(m).length;
  if (Object.keys(m).length !== keyCount) parity = false;
  if (!m.model_hayai || !m.model_hayai.message) hayaiLabel = false;
}
check('locale key parity', parity);
check('model_hayai in all locales', hayaiLabel);
check('en model_hayai exact', JSON.parse(read('_locales/en/messages.json')).model_hayai.message === 'Korean OCR (optional)');

// Main-only features preserved.
const manifest = JSON.parse(read('manifest.json'));
const manifestFf = JSON.parse(read('manifest.firefox.json'));
const manifestText = read('manifest.json') + read('manifest.firefox.json');
check('DNR with host access, no plain DNR warning permission',
  manifestText.includes('declarativeNetRequestWithHostAccess') &&
  !/"declarativeNetRequest"/.test(manifestText));
check('no Azure host', !/azure/i.test(manifestText));
check('stop-download preserved',
  sw.includes('STOP_MODEL_DOWNLOAD') && sw.includes('modelDownloadStopped') &&
  welcome.includes('stopDownloadBtn'));
check('ocr checkpoint preserved', existsSync(new URL('../src/shared/ocr-checkpoint.js', import.meta.url)) &&
  sw.includes('lowMemOcr'));
check('guide/welcome preserved', welcome.includes('closeGuideBtn') && existsSync(new URL('../src/ui/gemini-demo.js', import.meta.url)));
check('queue max1 / pretranslate present',
  sw.includes('pretranslateNextPage') && sw.includes('triggerPretranslate'));
check('grant related hosts present', sw.includes('surfaceMissingHosts') || sw.includes('related'));
check('clear log present', sw.includes('ct/clear-diag-log'));
check('lazy long page data-src present', content.includes('data-src') || content.includes('dataSrc'));
check('translation mismatch salvage present', read('src/background/translators.js').length > 0 &&
  (sw.includes('partialTranslation') || read('src/background/translators.js').includes('partial')));

check('waitForModels inpaint gate scoped (2.6.0 includeInpaint crash)',
  sw.includes("f.group === 'inpaint' && gate.includeInpaint === false") &&
  !sw.includes("f.group === 'inpaint' && includeInpaint === false"));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
