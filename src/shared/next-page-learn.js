// Learned next-page rules — pure helpers, no chrome APIs.
// A rule is learned from real URL changes only: the user moves from one page
// to another on the same site and exactly one number in the URL goes up by 1.
// A rule becomes active after LEARN_REPEATS observations of the same pattern
// and is forgotten after LEARN_MAX_MISSES misses in a row.
// Guard: the URL must carry at least 2 digit runs, so a bare id change
// (one gallery -> the next gallery) is never learned as "next page" — the
// built-in +1 rules already cover single-number URLs.
// A rule is { pattern, count, misses, lastSeen }, keyed by its shape (the URL
// with every digit run replaced by '{n}'). Rules are stored per shape, so one
// site can hold several (gallery pages vs image pages, …).
export const LEARN_REPEATS = 2;
export const LEARN_MAX_MISSES = 10;
// Link/pic-link evidence tiers (audit M19; reaudit SH-3). A click
// whose move carries forward-number evidence (a +1 turn, incl.
// chapter-1 -> chapter-2) or same-skeleton token evidence (every
// changed segment keeps its letter skeleton and carries a digit —
// chapter-5 -> chapter-7) activates at LEARN_REPEATS like a URL
// rule. A move where a changed segment is a pure word or changed
// its skeleton (/manga/anything -> /manga/other, series-a1 ->
// series-b2, hash tokens) is weak evidence: it needs twice the
// repeats, so clicking a same-text series link twice no longer
// teaches "next". Backward number moves never teach at all. A
// strong/medium observation upgrades a weak rule; weak observations
// never downgrade a proven one.
export const LEARN_REPEATS_WEAK = LEARN_REPEATS * 2;
// Store bound (audit L12): rules are browsing history (origins, shapes,
// link texts) and were unbounded. Cap derivation: a rule's shape is capped
// at MAX_SHAPE_LEN below, so one rule is ~1.1KB of JSON worst case;
// 200 rules ≈ 220KB, ~2% of the 10MB chrome.storage.local quota shared
// with settings/usage. Coverage: a site holds a few rules (shapes + link
// texts + pic-link, ~5), so 200 rules cover ~40 sites before the
// least-recently-seen inactive rules are evicted.
export const MAX_LEARN_RULES = 200;
const MAX_SHAPE_LEN = 1024;

// The rule key: origin + path + query with every digit run masked.
export function urlShape(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname.replace(/\d+/g, '{n}') + u.search.replace(/\d+/g, '{n}');
  } catch { return null; }
}

// Count the digit runs in a URL's path + query (port digits excluded).
function digitRunCount(url) {
  try {
    const u = new URL(url);
    return ((u.pathname + u.search).match(/\d+/g) || []).length;
  } catch { return 0; }
}

// Learn a next-page pattern from one real navigation, or null.
export function learnPattern(oldUrl, newUrl) {
  let a, b;
  try { a = new URL(oldUrl); b = new URL(newUrl); } catch { return null; }
  if (a.origin !== b.origin || a.href === b.href) return null;
  const shape = urlShape(oldUrl);
  if (!shape || shape.length > MAX_SHAPE_LEN || shape !== urlShape(newUrl)) return null;
  const sa = a.pathname.split('/'), sb = b.pathname.split('/');
  if (sa.length !== sb.length) return null;
  let diff = null;
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] === sb[i]) continue;
    if (diff) return null; // two segments changed: not a page turn
    diff = { i, from: sa[i], to: sb[i] };
  }
  if (diff) {
    // Same series needs a second number that stayed put (gallery id, …),
    // and the changed number must be the LAST digit run in the URL —
    // otherwise a gallery hop (id +1, page unchanged) would be learned
    // as "next page".
    if (digitRunCount(oldUrl) < 2) return null;
    const after = sa.slice(diff.i + 1).join('/') + a.search;
    if (/\d/.test(after)) return null;
    if (/^\d+$/.test(diff.from) && /^\d+$/.test(diff.to) &&
        parseInt(diff.to, 10) === parseInt(diff.from, 10) + 1) {
      return { kind: 'seg', index: diff.i, shape };
    }
    const ma = /^(\d+)-(\d+)$/.exec(diff.from), mb = /^(\d+)-(\d+)$/.exec(diff.to);
    if (ma && mb && ma[1] === mb[1] &&
        parseInt(mb[2], 10) === parseInt(ma[2], 10) + 1) {
      return { kind: 'dash', index: diff.i, shape };
    }
    return null;
  }
  // No path change: exactly one query param occurrence changed, +1,
  // named page/p. No digit-count guard here — the identical path is the
  // series evidence. Duplicate page/p params are rejected: which copy
  // the server reads is unknowable, so neither learn nor apply may guess
  // (audit L12). Other params are compared occurrence by occurrence, so
  // a change hiding in a second copy is not missed.
  if (a.search === b.search) return null;
  const qa = new URLSearchParams(a.search), qb = new URLSearchParams(b.search);
  if (qa.getAll('page').length > 1 || qb.getAll('page').length > 1 ||
      qa.getAll('p').length > 1 || qb.getAll('p').length > 1) return null;
  const keys = new Set([...qa.keys(), ...qb.keys()]);
  let qdiff = null;
  for (const k of keys) {
    const va = qa.getAll(k), vb = qb.getAll(k);
    if (va.length !== vb.length) return null;
    for (let i = 0; i < va.length; i++) {
      if (va[i] === vb[i]) continue;
      if (qdiff) return null;
      qdiff = { k, va: va[i], vb: vb[i] };
    }
  }
  if (!qdiff) return null;
  if ((qdiff.k === 'page' || qdiff.k === 'p') &&
      /^\d+$/.test(qdiff.va || '') && /^\d+$/.test(qdiff.vb || '') &&
      parseInt(qdiff.vb, 10) === parseInt(qdiff.va, 10) + 1) {
    return { kind: 'query', name: qdiff.k, shape };
  }
  return null;
}

// Increment a digit string, preserving leading-zero width (007 -> 008,
// not 8). Sites using zero-padded page numbers get wrong predictions
// otherwise, which are then scored as misses (2.2.12).
function incPreserveWidth(s) {
  return String(parseInt(s, 10) + 1).padStart(s.length, '0');
}

// Build the next URL from a learned pattern, or null when the URL does not
// match the pattern's shape.
export function applyPattern(pattern, url) {
  if (!pattern || typeof pattern !== 'object' || urlShape(url) !== pattern.shape) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (pattern.kind === 'seg' || pattern.kind === 'dash') {
    if (!Number.isInteger(pattern.index) || pattern.index < 0) return null;
    const segs = u.pathname.split('/');
    const s = segs[pattern.index];
    if (pattern.kind === 'seg') {
      if (!/^\d+$/.test(s || '')) return null;
      segs[pattern.index] = incPreserveWidth(s);
    } else {
      const m = /^(\d+)-(\d+)$/.exec(s || '');
      if (!m) return null;
      segs[pattern.index] = m[1] + '-' + incPreserveWidth(m[2]);
    }
    u.pathname = segs.join('/');
    return u.href;
  }
  if (pattern.kind === 'query') {
    if (typeof pattern.name !== 'string' || !pattern.name) return null;
    // Replace just this param's value in the raw search string (2.2.12:
    // re-encoding the whole query broke the worker's strict same-page
    // string comparison). The raw value may be percent-encoded
    // (page=%32 learned as page 2 — audit L12): decode it, increment,
    // and re-encode in the same style so the prediction string-matches
    // the URL the site itself produces. Duplicate params are ambiguous
    // (which copy the server reads) and return null.
    const nameRe = pattern.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('([?&]' + nameRe + '=)([^&]*)', 'g');
    const matches = [...u.search.matchAll(re)];
    if (matches.length !== 1) return null;
    const raw = matches[0][2];
    let decoded;
    try { decoded = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return null; }
    if (!/^\d+$/.test(decoded)) return null;
    let next = incPreserveWidth(decoded);
    if (raw.includes('%')) {
      // Percent-encode each digit (%33 etc.). Hex for digits 0-9 is
      // 30-39, so there is no letter-case style to match.
      next = [...next].map(c => '%' + c.charCodeAt(0).toString(16)).join('');
    }
    u.search = u.search.replace(re, (m, prefix) => prefix + next);
    return u.href;
  }
  return null;
}

// The number at the pattern's increment spot, for the forward/back check
// (a forward jump past the prediction is a miss; going back never is).
export function patternNumber(pattern, url) {
  if (!pattern || typeof pattern !== 'object') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (pattern.kind === 'seg') {
    if (!Number.isInteger(pattern.index) || pattern.index < 0) return null;
    const s = u.pathname.split('/')[pattern.index];
    return /^\d+$/.test(s || '') ? parseInt(s, 10) : null;
  }
  if (pattern.kind === 'dash') {
    if (!Number.isInteger(pattern.index) || pattern.index < 0) return null;
    const m = /^(\d+)-(\d+)$/.exec(u.pathname.split('/')[pattern.index] || '');
    return m ? parseInt(m[2], 10) : null;
  }
  if (pattern.kind === 'query') {
    if (typeof pattern.name !== 'string' || !pattern.name) return null;
    const v = new URLSearchParams(u.search).get(pattern.name);
    return /^\d+$/.test(v || '') ? parseInt(v, 10) : null;
  }
  return null;
}

// --- Stored-rule hygiene (audit L12) -------------------------------------
// One corrupt stored rule used to throw on every navigation observation
// (cur.pattern.kind with pattern missing) or wedge forever (misses
// missing -> NaN, never reaching the delete threshold). Every fold
// sanitizes the store and enforces the cap.
function isValidRule(r) {
  if (!r || typeof r !== 'object' ||
      !r.pattern || typeof r.pattern !== 'object' ||
      typeof r.pattern.kind !== 'string' ||
      !Number.isFinite(r.count)) return false;
  // Bound stored strings (reaudit LOW): the 200-rule cap did not
  // bound bytes when a corrupt rule carried a huge shape/text/key.
  const p = r.pattern;
  if (p.shape !== undefined && (typeof p.shape !== 'string' || p.shape.length > MAX_SHAPE_LEN)) return false;
  if (p.text !== undefined && (typeof p.text !== 'string' || p.text.length > 40)) return false;
  if (p.origin !== undefined && (typeof p.origin !== 'string' || p.origin.length > MAX_SHAPE_LEN)) return false;
  return true;
}
function requiredRepeats(r) {
  return r && r.pattern && r.pattern.weak ? LEARN_REPEATS_WEAK : LEARN_REPEATS;
}
function pruneRules(rules, keepKey) {
  const next = {};
  for (const [key, r] of Object.entries(rules || {})) {
    if (key.length > MAX_SHAPE_LEN + 64) continue; // corrupt oversized key
    if (isValidRule(r)) next[key] = migrateClickRule(r);
  }
  const keys = Object.keys(next);
  if (keys.length <= MAX_LEARN_RULES) return next;
  // Evict inactive first, then least-recently-seen, then lowest count.
  // The just-updated rule (keepKey) is never evicted by its own fold.
  const evictable = keys.filter(k => k !== keepKey).sort((x, y) => {
    const rx = next[x], ry = next[y];
    const ax = rx.count >= requiredRepeats(rx) ? 1 : 0;
    const ay = ry.count >= requiredRepeats(ry) ? 1 : 0;
    if (ax !== ay) return ax - ay;
    const lx = Number.isFinite(rx.lastSeen) ? rx.lastSeen : 0;
    const ly = Number.isFinite(ry.lastSeen) ? ry.lastSeen : 0;
    if (lx !== ly) return lx - ly;
    return rx.count - ry.count;
  });
  for (let i = 0; keys.length - i > MAX_LEARN_RULES && i < evictable.length; i++) {
    delete next[evictable[i]];
  }
  return next;
}

// --- Click evidence classification (audit M19; reaudit SH-3) -----------
// Classify a clicked navigation as 'strong' | 'medium' | 'weak' | null.
//   strong: learnPattern sees a +1 turn, or one letter+digit segment's
//           last number goes +1 with nothing numeric after it
//           (chapter-1 -> chapter-2, page5 -> page6), or a hash page
//           number goes +1 with the same skeleton (#page4 -> #page5).
//   medium: same first segment, same depth, every changed segment
//           keeps its letter skeleton (digits masked identical —
//           chapter-5 -> chapter-7, a page jump) and no number moves
//           backward. A changed skeleton (series-a1 -> series-b2) is
//           a different named thing: weak, never medium.
//   weak:   same first segment/depth but a changed segment is a pure
//           word or changed its skeleton — a different named thing
//           (series/section slug, hash token), not obviously a page
//           turn. Needs LEARN_REPEATS_WEAK repeats.
//   null:   cross-origin, same page, depth change (index <-> chapter),
//           query-only change (filter/sort), a pure-number id hop with
//           a page number after it (gallery hop), or a backward number
//           move — in ANY changed segment or the hash, even when a
//           later segment carries a digit (chapter-5/page-1 ->
//           chapter-3/page-1 is a previous-chapter click; the old
//           check skipped direction then and taught it as "next" at
//           medium tier, reaudit SH-3).
function classifyTurn(oldUrl, newUrl) {
  let a, b;
  try { a = new URL(oldUrl); b = new URL(newUrl); } catch { return null; }
  if (a.origin !== b.origin || a.href === b.href) return null;
  if (learnPattern(oldUrl, newUrl)) return 'strong';
  const splitPath = (p) => {
    const segs = p.split('/');
    while (segs.length > 1 && segs[segs.length - 1] === '') segs.pop();
    return segs;
  };
  const sa = splitPath(a.pathname), sb = splitPath(b.pathname);
  const changed = [];
  if (sa.length === sb.length) {
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) changed.push(i);
  }
  // Direction check across every changed segment (SH-3): compare
  // digit runs segment by segment. The FIRST changed run decides —
  // chapter-5/page-9 -> chapter-6/page-1 is a forward chapter turn
  // (first changed run increases, page resets), while
  // chapter-5/page-1 -> chapter-3/page-1 and page-9 -> page-1 with
  // no earlier increase are backward. A segment whose run count
  // changed carries no direction evidence.
  let firstDirection = 0;
  for (const i of changed) {
    const runsA = sa[i].match(/\d+/g) || [], runsB = sb[i].match(/\d+/g) || [];
    if (!runsA.length || runsA.length !== runsB.length) continue;
    for (let j = 0; j < runsA.length; j++) {
      const from = parseInt(runsA[j], 10), to = parseInt(runsB[j], 10);
      if (to !== from) {
        if (!firstDirection) firstDirection = to > from ? 1 : -1;
        break;
      }
    }
    if (firstDirection) break;
  }
  if (firstDirection < 0) return null; // went backward: not a next-page click
  // Strong: single changed segment, last number +1, nothing numeric
  // after it (the learnPattern shape with letters attached).
  if (changed.length === 1) {
    const i = changed[0];
    const runsA = sa[i].match(/\d+/g) || [], runsB = sb[i].match(/\d+/g) || [];
    const after = sa.slice(i + 1).join('/') + a.search;
    if (runsA.length && runsA.length === runsB.length && !/\d/.test(after) &&
        runsA.slice(0, -1).join() === runsB.slice(0, -1).join()) {
      const from = parseInt(runsA[runsA.length - 1], 10);
      const to = parseInt(runsB[runsB.length - 1], 10);
      if (to === from + 1 && /[a-zA-Z]/.test(sa[i])) return 'strong';
    }
  }
  // Structural evidence needs the same section at the same depth. A depth
  // change is index<->chapter navigation, not a page turn.
  if (sa.length !== sb.length) return null;
  const fa = sa[1], fb = sb[1];
  if (!fa || fa !== fb) return null;
  if (!changed.length) {
    // Same path: only a hash change can be a page turn (SPA readers);
    // query-only changes are filters/sorts unless learnPattern took them.
    // Hash direction/skeleton (SH-3): #page5 -> #page4 is backward
    // (null, never teaches "next"); #page4 -> #page5 is strong;
    // a same-skeleton forward jump is medium; a changed skeleton
    // (hash token aa11 -> bb22) is weak.
    if (a.hash === b.hash) return null;
    const ha = a.hash.slice(1), hb = b.hash.slice(1);
    const runsA = ha.match(/\d+/g) || [], runsB = hb.match(/\d+/g) || [];
    const sameSkeleton = ha.replace(/\d+/g, '{n}') === hb.replace(/\d+/g, '{n}');
    if (sameSkeleton && runsA.length && runsA.length === runsB.length) {
      let dir = 0, plusOne = false;
      for (let j = 0; j < runsA.length; j++) {
        const from = parseInt(runsA[j], 10), to = parseInt(runsB[j], 10);
        if (to !== from) { dir = to > from ? 1 : -1; plusOne = to === from + 1; break; }
      }
      if (dir < 0) return null;
      if (dir > 0) return plusOne ? 'strong' : 'medium';
      return 'weak'; // same numbers, different hash text
    }
    return 'weak';
  }
  for (const i of changed) {
    // Pure-number segment changed while a later segment carries a number:
    // an id hop (next gallery), the shape learnPattern already rejects.
    if (/^\d+$/.test(sa[i]) && /\d/.test(sa.slice(i + 1).join('/'))) return null;
  }
  // Medium requires every changed segment to keep its letter
  // skeleton and carry a digit (SH-3): series-a1 -> series-b2
  // changed the skeleton (a different series), so it is weak even
  // though both segments carry digits.
  const skeleton = (seg) => seg.replace(/\d+/g, '{n}');
  return changed.every(i => /\d/.test(sa[i]) && /\d/.test(sb[i])
    && skeleton(sa[i]) === skeleton(sb[i])) ? 'medium' : 'weak';
}

// Pre-existing link/pic rules (reaudit SH-3): rules learned before
// the medium-tier direction/skeleton checks carry no weak flag and
// no version, so a false rule taught by previous-chapter or
// series-hop clicks stayed active immediately after update, dying
// only after 10 scored misses. Migration deactivates them: weak +
// count capped below the activation bar, stamped v:2 so it runs
// once. Re-activation needs fresh qualifying observations under
// the current classifier. URL seg/dash/query rules are
// learnPattern-verified (+1 turns) and are not migrated.
function migrateClickRule(r) {
  if (!r || !r.pattern) return r;
  if (r.pattern.kind !== 'link-text' && r.pattern.kind !== 'pic-link') return r;
  if (r.pattern.v === 2) return r;
  return {
    ...r,
    pattern: { ...r.pattern, weak: true, v: 2 },
    count: Math.min(r.count, LEARN_REPEATS - 1),
  };
}

// Fold one classified click into a link/pic-link rule.
function foldClickRule(rules, key, pattern, evidence) {
  const next = { ...(rules || {}) };
  const cur = isValidRule(next[key]) ? migrateClickRule(next[key]) : next[key];
  const now = Date.now();
  if (isValidRule(cur) && cur.pattern.kind === pattern.kind) {
    const pat = { ...cur.pattern, v: 2 };
    if (!(pat.weak && evidence === 'weak')) delete pat.weak;
    next[key] = { ...cur, pattern: pat, count: cur.count + 1, misses: 0, lastSeen: now };
  } else {
    next[key] = {
      pattern: { ...pattern, v: 2, ...(evidence === 'weak' ? { weak: true } : {}) },
      count: 1,
      misses: 0,
      lastSeen: now,
    };
  }
  return pruneRules(next, key);
}

// --- Learned link text ("next" in the site's own words, e.g. Romanian
// "următorul") ---
// Learned per origin from clicks: the user clicks a link and the page
// advances. Same repeat/miss rules as URL rules, same store, keyed
// 'link:<origin>|<normalized text>'. The prediction is the link's href, so
// it also covers pages whose URLs carry no number at all (hash URLs).
export function normalizeLinkText(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!s || s.length > 40) return null;
  return s;
}
export function linkTextKey(origin, text) {
  const t = normalizeLinkText(text);
  return t ? 'link:' + origin + '|' + t : null;
}
// Fold one clicked link into the rules. The click must really have caused
// this navigation (href matches the new URL — checked by the caller) and
// the move must classify as a page turn (see classifyTurn).
export function observeLinkRules(rules, origin, text, oldUrl, newUrl) {
  const key = linkTextKey(origin, text);
  if (!key) return pruneRules(rules, null);
  const evidence = classifyTurn(oldUrl, newUrl);
  if (!evidence) return pruneRules(rules, null);
  return foldClickRule(rules, key,
    { kind: 'link-text', origin, text: normalizeLinkText(text) }, evidence);
}
// Active learned link texts for this origin.
export function activeLinkTexts(rules, origin) {
  const out = [];
  for (const [key, raw] of Object.entries(rules || {})) {
    const r = isValidRule(raw) ? migrateClickRule(raw) : raw;
    if (isValidRule(r) && r.pattern.kind === 'link-text' &&
        r.pattern.origin === origin && typeof r.pattern.text === 'string' &&
        r.count >= requiredRepeats(r)) {
      out.push({ text: r.pattern.text, key });
    }
  }
  return out;
}

// --- Learned picture link ("the picture IS the next link") ---
// Learned per origin from clicks on picture links: the user clicks the
// picture and the page advances. Same repeat/miss bars. Keyed
// 'piclink:<origin>'. The rule carries no text or URL — the prediction is
// "the link around the biggest picture on the page" (see findPictureLink).
export function picLinkKey(origin) { return 'piclink:' + origin; }
export function observePicLinkRules(rules, origin, oldUrl, newUrl) {
  const evidence = classifyTurn(oldUrl, newUrl);
  if (!evidence) return pruneRules(rules, null);
  return foldClickRule(rules, picLinkKey(origin), { kind: 'pic-link', origin }, evidence);
}
export function activePicLinkRule(rules, origin) {
  const raw = (rules || {})[picLinkKey(origin)];
  const r = isValidRule(raw) ? migrateClickRule(raw) : raw;
  if (!isValidRule(r) || r.pattern.kind !== 'pic-link' || r.count < requiredRepeats(r)) return null;
  return { pattern: r.pattern, key: picLinkKey(origin) };
}

// Fold one observed navigation into the rules. Same pattern again counts up;
// a different pattern for the same shape restarts that shape from 1.
export function observeRules(rules, oldUrl, newUrl) {
  const pattern = learnPattern(oldUrl, newUrl);
  if (!pattern) return pruneRules(rules, null);
  const next = { ...(rules || {}) };
  const cur = next[pattern.shape];
  if (isValidRule(cur) && cur.pattern.kind === pattern.kind &&
      cur.pattern.index === pattern.index && cur.pattern.name === pattern.name) {
    next[pattern.shape] = { ...cur, count: cur.count + 1, misses: 0, lastSeen: Date.now() };
  } else {
    next[pattern.shape] = { pattern, count: 1, misses: 0, lastSeen: Date.now() };
  }
  return pruneRules(next, pattern.shape);
}

// The active rule for this URL, if its pattern has repeated enough.
export function activeRuleFor(rules, url) {
  if (!rules) return null;
  const shape = urlShape(url);
  const r = shape ? rules[shape] : null;
  if (!isValidRule(r) || r.count < LEARN_REPEATS) return null;
  if (r.pattern.kind !== 'seg' && r.pattern.kind !== 'dash' && r.pattern.kind !== 'query') return null;
  return { pattern: r.pattern, key: shape };
}

// Score one outcome: success resets the miss streak; a miss counts up and
// drops the rule at LEARN_MAX_MISSES so learning starts again from zero.
export function noteLearnResult(rules, key, ok) {
  const next = { ...(rules || {}) };
  const r = next[key];
  if (!isValidRule(r)) {
    if (r) delete next[key]; // corrupt entry: drop instead of wedging
    return pruneRules(next, null);
  }
  if (ok) {
    next[key] = { ...r, misses: 0, lastSeen: Date.now() };
    return pruneRules(next, key);
  }
  // A missing/corrupt misses used to yield NaN and never delete.
  const misses = (Number.isFinite(r.misses) ? r.misses : 0) + 1;
  if (misses >= LEARN_MAX_MISSES) delete next[key];
  else next[key] = { ...r, misses, lastSeen: Date.now() };
  return pruneRules(next, key);
}
