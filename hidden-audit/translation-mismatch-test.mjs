// James baramangaonline 06-04 (2026-12-30): Gemini returned 10
// translations for 11 lines, salvage rejected (#10 Simplified),
// Google fallback timed out, picture 5 never rendered/retried.
// Recovery: count-mismatch second chance, per-bubble Google
// isolation, salvage expands bad set, good bubbles render partial.
import { readFileSync } from 'node:fs';
import { translateBlocks, setTranslateLogger } from '../src/background/translators.js';
import { pickRunImages, lazyContinuationWanted, createProgressMarkers } from '../src/shared/site-access.js';

let fails = 0;
const ok = (cond, name) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) fails++; };
const logs = [];
setTranslateLogger((l) => logs.push(String(l)));

const SRC = Array.from({ length: 11 }, (_, i) => `原文${i + 1}あいう`);
const GOOD = Array.from({ length: 11 }, (_, i) => `這是第${i + 1}句繁體翻譯`);
const blocks = () => SRC.map((text) => ({ text }));
const settings = { translationBackend: 'gemini', geminiApiKey: 'test-key', sourceLang: 'ja', targetLang: 'zh-TW', backendFailover: true };
const jsonResp = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
const geminiResp = (arr) => jsonResp({ candidates: [{ content: { parts: [{ text: JSON.stringify(arr) }] } }] });
const gtxResp = (t, src) => jsonResp([[[t, src, null, null, 1]], null, 'ja']);

// 1. Count mismatch earns a Gemini second chance naming the count.
{
  let geminiCalls = 0, googleCalls = 0, retryPrompt = '';
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('generativelanguage')) {
      geminiCalls++;
      if (geminiCalls === 2) retryPrompt = JSON.parse(opts.body).contents[0].parts[0].text;
      return geminiResp(geminiCalls === 1 ? GOOD.slice(0, 10) : GOOD);
    }
    googleCalls++;
    return gtxResp('不該用到', 'x');
  };
  const b = blocks();
  const out = await translateBlocks(b, settings, null, null, 30000, () => false);
  ok(geminiCalls === 2 && googleCalls === 0, `mismatch second chance on Gemini (gemini=${geminiCalls} google=${googleCalls})`);
  ok(/10/.test(retryPrompt) && /11/.test(retryPrompt), 'retry prompt names got/expected counts');
  ok(out.length === 11 && out.every((t, i) => t === GOOD[i]), 'all 11 bubbles paired after second chance');
  ok(!b.some((x) => x.partialTranslation), 'no partial marks on full success');
}

// 2. Mismatch twice -> Google per-bubble: #10 Simplified, #11 fails.
//    Good 9 render partial; #10/#11 blank + marked, never throw/skip.
{
  let geminiCalls = 0;
  const googleSeen = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage')) { geminiCalls++; return geminiResp(GOOD.slice(0, 10)); }
    const q = new URL(u).searchParams.get('q') || '';
    const i = SRC.indexOf(q);
    googleSeen.push(i);
    if (i === 10) return new Response('bad', { status: 400, headers: { 'Content-Type': 'application/json' } });
    if (i === 9) return gtxResp('这个简体字不对', q);
    return gtxResp(GOOD[i], q);
  };
  const b = blocks();
  const out = await translateBlocks(b, settings, null, null, 30000, () => false);
  ok(geminiCalls === 2, `mismatch retried once then failover (gemini=${geminiCalls})`);
  ok(googleSeen.length === 11, `Google tried every bubble, one failure did not stop the rest (${googleSeen.length}/11)`);
  ok(out.slice(0, 9).every((t, i) => t === GOOD[i]), 'good 9 bubbles kept for render');
  ok(out[9] === '' && out[10] === '', 'bad bubbles blank (drop-untranslated on), not source/Simplified');
  ok(b[9].partialTranslation && b[10].partialTranslation && !b[0].partialTranslation, 'bad bubbles marked partialTranslation');
  ok(logs.some((l) => /partial/i.test(l)), 'partial outcome logged plainly');
}

// 2b. Subset failover succeeds but merged guard condemns it:
//     full-space partial renders the 10 good bubbles.
{
  let geminiCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage')) {
      geminiCalls++;
      // First: #11 kana. Bad-only second chance: #11 kana again.
      const arr = geminiCalls === 1 ? [...GOOD.slice(0, 10), 'まだ日本語です'] : ['まだ日本語です'];
      return geminiResp(arr);
    }
    const q = new URL(u).searchParams.get('q') || '';
    return gtxResp('这个简体字不对', q);
  };
  const b = blocks();
  const out = await translateBlocks(b, settings, null, null, 30000, () => false);
  ok(out.slice(0, 10).every((t, i) => t === GOOD[i]) && out[10] === '' && b[10].partialTranslation,
    'merged-guard partial renders 10 good, blanks bad #11');
}

// 3. Google primary: one bubble fails, rest still translate partial.
{
  globalThis.fetch = async (url) => {
    const q = new URL(String(url)).searchParams.get('q') || '';
    const i = SRC.indexOf(q);
    if (i === 1) return new Response('bad', { status: 400, headers: { 'Content-Type': 'application/json' } });
    return gtxResp(GOOD[i], q);
  };
  const b = blocks();
  const out = await translateBlocks(b, { ...settings, translationBackend: 'google' }, null, null, 30000, () => false);
  ok(out.filter(Boolean).length === 10 && out[1] === '' && b[1].partialTranslation,
    'Google one-bubble failure renders other 10 partial');
}

// 4. Partial picture refire pick + continuation guard.
{
  const markers = createProgressMarkers({ identityKey: (im) => im.src });
  const img = { src: 'https://x/06-04.jpg', uid: 'u5', translated: true };
  const other = { src: 'https://x/06-05.jpg', uid: 'u6', translated: true };
  ok(markers.note('page', img, 'partial') === true, 'first partial marker is progress');
  ok(markers.note('page', img, 'partial') === false, 'repeat partial marker is not progress (no loop)');
  const assigned = markers.assign('page', [img, other]);
  const pick = pickRunImages([img, other], {
    cap: 50, manual: false,
    markerKind: (im) => (assigned.get(im) || {}).kind || null,
    markerSeq: (im) => (assigned.get(im) || {}).seq || 0,
  });
  ok(pick.picked.includes(img) && !pick.picked.includes(other), 'auto refire re-picks partial picture, not finished ones');
  ok(markers.hasFailed('page', [img]), 'partial marker blocks done record');
  ok(lazyContinuationWanted({ ok: true, partial: true, translationPartial: 1, progress: 1 }), 'continuation wanted for translation partial with progress');
  ok(!lazyContinuationWanted({ ok: true, partial: true, translationPartial: 1, progress: 0 }), 'no continuation on zero progress');
}

// 5. SW wiring: partial never cached/counted, run result carries it.
{
  const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
  ok(/partialTranslation/.test(sw), 'SW reads partialTranslation marks');
  ok(/translationPartial/.test(sw), 'SW result carries translationPartial');
  const wtc = sw.slice(sw.indexOf('async function writeTranslateCache'), sw.indexOf('async function writeTranslateCache') + 1600);
  ok(/partialTranslation/.test(wtc), 'writeTranslateCache refuses partial translations');
}

console.log(fails ? `\n${fails} FAIL` : '\nALL PASS');
process.exit(fails ? 1 : 0);
