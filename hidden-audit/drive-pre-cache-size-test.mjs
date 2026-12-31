// Drive pre->switch cache across capture sizes (James live 2.6.2):
// pre captured next picture 1047x1600 and reported done; switch
// auto captured same file 630x962, content-hash+dims key missed,
// OCR/Gemini ran again, run partial from filmstrip thumbnails.
// Run: node hidden-audit/drive-pre-cache-size-test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failures++; };
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');

const a = sw.indexOf('const DRIVE_CACHE_ALIASES_KEY');
const b = sw.indexOf('// Shared page-cache lookup', a);
const c = sw.indexOf('function drivePicId(');
const d = sw.indexOf('function drivePicFromClaimUrl(', c);
if (a < 0 || b < 0 || c < 0 || d < 0) throw new Error('extract failed');
const helpers = sw.slice(a, b) + sw.slice(c, d);

const ID = '1x_k9uwhCEijOuTpyh1UnOvmENKg-ECuJ';
const preUrl = 'https://lh3.google.com/u/0/d/' + ID + '=h963-iv1?auditContext=forDisplay';
const autoUrl = 'https://lh3.googleusercontent.com/u/0/d/' + ID + '=w1920-h962-iv1';
const seg = 'auto~0.3~models~false~false~ocr-hayai';
const preKey = 'v2t3~PREHASH~1047x1600~' + seg;
const autoKey = 'v2t3~AUTOHASH~630x962~' + seg;
const otherEngineKey = 'v2t3~AUTOHASH~630x962~auto~0.3~models~false~false~ocr-baberu';
const entry = { imageDataUrl: 'data:image/webp;base64,AA', width: 1047, height: 1600, blocks: [{ text: 'x', translation: 'y' }] };
const store = {};
const sandbox = {
  URL, Map, Object,
  chrome: { storage: { session: {
    get: async (k) => ({ [k]: store[k] }),
    set: async (o) => { Object.assign(store, o); },
  } } },
  pageCacheGet: async (k) => (k === preKey ? entry : null),
};
vm.createContext(sandbox);
vm.runInContext(helpers + '\nglobalThis.__x = { drivePendingByTab, commitDriveCacheAlias, lookupDriveCacheAlias };', sandbox);
const x = sandbox.__x;

// Pre writes complete Tier-1 -> alias committed.
x.drivePendingByTab.set(7, ID);
await x.commitDriveCacheAlias(7, preKey);
// Switch: smaller capture, different content key -> alias hit, scaled entry.
const hit = await x.lookupDriveCacheAlias(autoUrl, autoKey, 630, 962);
check('pre 1047x1600 served on switch 630x962 by file id', hit && hit.tier1Key === preKey && hit.entry === entry);
check('same aspect other pairs', !!(await x.lookupDriveCacheAlias(autoUrl, autoKey, 517, 790)));
check('wrong aspect refused', !(await x.lookupDriveCacheAlias(autoUrl, autoKey, 962, 630)));
check('different engine refused', !(await x.lookupDriveCacheAlias(autoUrl, otherEngineKey, 630, 962)));
check('different file refused', !(await x.lookupDriveCacheAlias('https://lh3.google.com/u/0/d/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=h963', autoKey, 630, 962)));

// Wiring: lookup tries alias, commit only on complete write/hit,
// callers pass src, preview inventory counts normalized.
check('lookup alias on content miss', sw.includes('lookupDriveCacheAlias(srcUrl, tier1Key, w, h)'));
check('commit after inpaint write', sw.includes('if (stored === true) await commitDriveCacheAlias(tabId, tier1Key);'));
check('pre caller passes imageUrl', sw.includes("'pretranslate', imageUrl)"));
check('foreground caller passes src', sw.includes('manualSrc || img.src)'));
check('filmstrip counts normalized', (sw.match(/unresolved: 0, blockedBig: 0/g) || []).length >= 4);
console.log(failures ? failures + ' FAIL' : 'ALL PASS');
process.exit(failures ? 1 : 0);
