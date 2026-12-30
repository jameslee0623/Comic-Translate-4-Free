// Round-5 HIGH D (main): picture-source-only reuse inventoried
// as old translated. translatedMarkerStale / realSrc /
// elementIdentitySrc scan <picture><source>
// src/data-src/srcset/data-srcset like the grant collector.
// Run: node hidden-audit/round5-d-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};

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
