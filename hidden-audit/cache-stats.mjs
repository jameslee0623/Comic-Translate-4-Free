// Verifies page-cache distinct-image counting (page-cache.js):
// Tier-1 + Tier-2 of one image count as ONE image, and legacy
// v1/v2 entries of the same image still count as ONE image.
// Current key shapes (buildCacheKeyTier1/Tier2): Tier-1 =
// v2t3~hash~WxH~src~thr~models~distil~bypass~ocrEngine (branch
// OCR-engine segment; no build stamp — the old v2t1 shape carried
// one and is pruned as dead), Tier-2 = Tier-1 +
// ~t2~target~backend~model~failover~identity.
// Usage: node hidden-audit/cache-stats.mjs
import assert from 'node:assert';
import { baseImageKey } from '../src/shared/page-cache.js';

const t1 = (hash = 'aabbcc', distil = 'false', bypass = 'false') =>
  `v2t3~${hash}~800x3200~ja~0.5~detector:d@1|ocr:o@2~${distil}~${bypass}~ocr-baberu`;
const t2 = (target, backend, hash) =>
  `${t1(hash)}~t2~${target}~${backend}~~true~`;

// One image, Tier-1 + Tier-2 -> one distinct key.
assert.equal(baseImageKey(t1()), baseImageKey(t2('en', 'google')));
// Two different images -> two distinct keys.
assert.notEqual(baseImageKey(t1()), baseImageKey(t1('ddeeff')));
// Different target language/backend is still the same image
// (Tier-2 collapses onto its Tier-1 base).
assert.equal(baseImageKey(t2('en', 'google')), baseImageKey(t2('ja', 'azure')));
// Legacy v2 (v2~hash~WxH~src~target~backend~thr~models~distil~
// bypass~lmModel~...) maps onto the Tier-1 base: one image.
const v2 = (hash = 'aabbcc') =>
  `v2~${hash}~800x3200~ja~en~google~0.5~detector:d@1|ocr:o@2~false~false~~true~`;
assert.equal(baseImageKey(v2()), baseImageKey(t1()));
assert.equal(baseImageKey(v2()), baseImageKey(t2('en', 'google')));
assert.notEqual(baseImageKey(v2('ddeeff')), baseImageKey(t1()));
// Legacy v1 (pre-toggle) maps onto the default-toggle Tier-1 base.
const v1 = (hash = 'aabbcc') =>
  `v1~${hash}~800x3200~ja~en~google~0.5~detector:d@1|ocr:o@2`;
assert.equal(baseImageKey(v1()), baseImageKey(t1()));
assert.equal(baseImageKey(v1()), baseImageKey(t2('en', 'google')));
// A v1 entry for a different image still counts separately.
assert.notEqual(baseImageKey(v1('ddeeff')), baseImageKey(t1()));

console.log('cache-stats: all checks passed');
