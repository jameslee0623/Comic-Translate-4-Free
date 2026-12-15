// Shared helpers for host-permission grants around the page's picture host.
//
// Some sites serve every image from a per-visit random hostname (e.g.
// example-site's Example@Home network: <random>.<random>.hath.network:25565, with
// an expiring keystamp token in the image path). Granting the exact random
// host is whack-a-mole — the grant is useless on the next visit. For the
// IMAGE host we therefore grant the base (parent) domain instead: one grant
// covers all present and future random subdomains. The PAGE host keeps the
// existing exact-host + subdomain-wildcard grant.

/**
 * Normalise a host for comparison/pattern building: lowercase, trim,
 * strip a trailing dot (`example.com.` is the same host as `example.com`),
 * strip brackets around an IPv6 literal, and strip a `:port` suffix.
 * Exactly one colon means host:port; 2+ colons means an IPv6 literal,
 * which keeps its colons. `[::1]:8080` -> `::1`.
 */
function normalizeHost(host) {
  let h = String(host || '').toLowerCase().trim();
  if (!h) return '';
  const bracketed = h.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) h = bracketed[1];
  else if ((h.match(/:/g) || []).length === 1) h = h.slice(0, h.indexOf(':'));
  return h.replace(/\.$/, '');
}

function isIPv6Literal(h) {
  return (h.match(/:/g) || []).length >= 2;
}

/**
 * Multi-level public suffixes (a curated subset of the Public Suffix
 * List): registries and hosting platforms where each user/site gets a
 * subdomain — the last two labels there are NOT a registrable domain
 * ('foo.github.io' is its own site, not a subdomain of 'github.io').
 * Entries are matched as a whole suffix: 'github.io' matches
 * 'foo.github.io' and 'a.b.github.io', but not 'notgithub.io'.
 *
 * This list is deliberately a subset, not the full PSL (which is ~10k
 * entries and changes over time): the heuristic below covers the whole
 * class of ccTLD registry suffixes ('co.uk', 'com.au', 'co.jp', …),
 * and these entries cover the hosting platforms image hosts actually
 * appear under. Adding an entry is always safe — it only NARROWS the
 * grant (base = the full host instead of the suffix). Leaving a rare
 * suffix out (e.g. city suffixes like '*.kawasaki.jp') falls back to
 * last-two-labels for that host only.
 */
const MULTI_LEVEL_PUBLIC_SUFFIXES = new Set([
  // User-site hosting: every subdomain is a different site.
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev',
  'web.app', 'firebaseapp.com', 'herokuapp.com', 'azurewebsites.net',
  'cloudfront.net', 'appspot.com', 'onrender.com', 'railway.app',
  'fly.dev', 'ngrok.io', 'wordpress.com', 'blogspot.com', 'tumblr.com',
  // Site builders (2.4.37, M4-LOW): same class, lower likelihood as
  // manga image hosts — each subdomain is a different user's site.
  'wixsite.com', 'weebly.com',
  // User-content / cloud-storage suffixes (2.4.36, M4): each subdomain
  // is a different user's content. Without these the grant covered the
  // whole platform: 'foo.githubusercontent.com' granted
  // '*.githubusercontent.com', a GCS bucket granted '*.googleapis.com',
  // an Azure blob account granted '*.windows.net'.
  'githubusercontent.com', 'bitbucket.io', 'storage.googleapis.com',
  'blob.core.windows.net', 'r2.dev', 'workers.dev',
  // User-content suffixes (2.4.37, M4-M2/M4-M3): same class — each
  // subdomain is a different user's content (Google user content,
  // Supabase projects). Without these the grant covered the platform.
  'googleusercontent.com', 'supabase.co',
  // AWS: 'amazonaws.com' itself is not a PSL entry, but no user site
  // is 'amazonaws.com' either — treating it as a suffix caps a host's
  // base at the region ('us-east-1.amazonaws.com') instead of granting
  // all of AWS. The region pattern below goes one step further: any
  // '<label>.amazonaws.com' (the region, or any single label) is itself
  // a suffix, so the region is never a grant base — a non-S3 host like
  // 'nots3.us-east-1.amazonaws.com' is now its own base (2.4.37, M4-LOW).
  // 's3.amazonaws.com' is a real 3-label suffix.
  'amazonaws.com', 's3.amazonaws.com',
  // Registry second-levels sold as domains in their own right.
  'co.com',
  // User-content platforms found missing by the 2026-12-14 audit (M9):
  // each subdomain is a different user's site, so a grant/whitelist
  // entry for the bare suffix would cover the whole platform.
  'deno.dev', 'replit.dev', 'glitch.me', 'surge.sh', 'sch.uk',
]);

/**
 * Region-variable public suffixes (2.4.36, M4): same class as the set
 * above, but the region label varies, so no single literal entry can
 * match them — a literal 's3-website-*.amazonaws.com' in the set would
 * silently never match (the matcher is exact whole-suffix, see
 * publicSuffixLength). Each pattern is anchored to whole labels and
 * carries its label count: the trailing `labels` labels of the host
 * must match in full. Without these the base fell back to the bare
 * region ('mybucket.s3-website.eu-west-1.amazonaws.com' ->
 * 'eu-west-1.amazonaws.com'), granting every S3 endpoint and bucket
 * in the region. Forms: '<bucket>.s3-website-<region>.amazonaws.com'
 * (hyphen form, older regions), '<bucket>.s3-website.<region>.amazonaws.com'
 * (dot form, newer regions), '<bucket>.s3.<region>.amazonaws.com'.
 * Rarer forms (2.4.37, M4-M1) below: FIPS ('<bucket>.s3-fips.<region>.amazonaws.com',
 * also with .dualstack), dual-stack ('<bucket>.s3.dualstack.<region>.amazonaws.com'),
 * Transfer Acceleration ('<bucket>.s3-accelerate.amazonaws.com', also
 * .dualstack), access points ('<name>-<account>.s3-accesspoint.<region>.amazonaws.com',
 * also .dualstack) — each had the same region-wide grant without its pattern.
 * `labels` is the label count of the pattern itself: s3.dualstack.<region>
 * is 5 labels, not 4 — with 4 the trailing labels never match the regex.
 */
const MULTI_LEVEL_PUBLIC_SUFFIX_PATTERNS = [
  { re: /^s3-website-[a-z0-9-]+\.amazonaws\.com$/, labels: 3 },
  { re: /^s3-website\.[a-z0-9-]+\.amazonaws\.com$/, labels: 4 },
  { re: /^s3\.[a-z0-9-]+\.amazonaws\.com$/, labels: 4 },
  // Rarer S3 endpoint forms (2.4.37, M4-M1).
  { re: /^s3-fips\.[a-z0-9-]+\.amazonaws\.com$/, labels: 4 },
  { re: /^s3-fips\.dualstack\.[a-z0-9-]+\.amazonaws\.com$/, labels: 5 },
  { re: /^s3\.dualstack\.[a-z0-9-]+\.amazonaws\.com$/, labels: 5 },
  { re: /^s3-accelerate\.amazonaws\.com$/, labels: 3 },
  { re: /^s3-accelerate\.dualstack\.amazonaws\.com$/, labels: 4 },
  { re: /^s3-accesspoint\.[a-z0-9-]+\.amazonaws\.com$/, labels: 4 },
  { re: /^s3-accesspoint\.dualstack\.[a-z0-9-]+\.amazonaws\.com$/, labels: 5 },
  // Region base (2.4.37, M4-LOW): any '<label>.amazonaws.com' is a
  // suffix, so the region itself ('us-east-1.amazonaws.com') can never
  // be a grant base. Without this a non-S3 host like
  // 'nots3.us-east-1.amazonaws.com' fell back to the 'amazonaws.com'
  // set entry and granted the whole region. The S3 patterns above
  // (labels 4-5) still win for real S3 endpoint forms; this only
  // catches hosts no S3 pattern claims. It can only narrow the grant.
  { re: /^[a-z0-9-]+\.amazonaws\.com$/, labels: 3 },
];

/**
 * Second-level labels that mark a ccTLD registry suffix: when the TLD
 * is a 2-letter country code and the label before it is one of these,
 * the last two labels are the public suffix ('example.co.uk' ->
 * suffix 'co.uk', base 'example.co.uk'). Covers co.uk, com.au,
 * org.uk, ac.jp, ne.jp, co.kr, com.br, co.nz, … without enumerating
 * every country. A false positive here only narrows the grant (base
 * gains one label), never widens it.
 */
const REGISTRY_SECOND_LEVELS = new Set([
  'ac', 'co', 'com', 'edu', 'gen', 'go', 'gov', 'idv', 'me', 'mil',
  'ne', 'net', 'or', 'org',
]);

/**
 * Length in labels of the public suffix of a normalised host: 2 for
 * 'example.co.uk' / 'foo.github.io', 3 for 'x.s3.amazonaws.com', 1
 * for an ordinary TLD ('example.com', 'hath.network'). Single-label
 * hosts and IP literals have no suffix (0 — handled by callers).
 */
function publicSuffixLength(h) {
  const parts = h.split('.');
  if (parts.length < 2) return 0;
  let best = 0;
  for (const suffix of MULTI_LEVEL_PUBLIC_SUFFIXES) {
    const n = suffix.split('.').length;
    if (n <= best) continue;
    // Exact match (the host IS the suffix) or a longer host ending in it.
    if (h === suffix || (n < parts.length && h.endsWith('.' + suffix))) best = n;
  }
  // Region-variable suffixes: the trailing `labels` labels must match
  // the pattern in full (anchored, whole labels only — a partial-label
  // match can never widen the grant past the real suffix).
  for (const { re, labels } of MULTI_LEVEL_PUBLIC_SUFFIX_PATTERNS) {
    if (labels <= best || labels > parts.length) continue;
    if (re.test(parts.slice(-labels).join('.'))) best = labels;
  }
  if (best) return best;
  const tld = parts[parts.length - 1];
  if (tld.length === 2 && REGISTRY_SECOND_LEVELS.has(parts[parts.length - 2])) return 2;
  return 1;
}

/**
 * True when the host IS itself a public suffix ('co.uk', 'github.io'):
 * there is no registrable domain under it to grant, so no wildcard
 * over it may ever be requested. IP literals and single-label hosts
 * are not public suffixes.
 */
export function isPublicSuffix(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h)) return false;
  const parts = h.split('.');
  return parts.length > 1 && parts.length <= publicSuffixLength(h);
}

/**
 * Base (registrable) domain of a host: the public suffix plus one label.
 * 'iumglla.ffaixopsskuh.hath.network' -> 'hath.network'.
 * 'pic.example.co.uk' -> 'example.co.uk' (NOT 'co.uk').
 * 'foo.github.io' -> 'foo.github.io' (NOT 'github.io').
 * IP literals, single-label hosts, and bare public suffixes ('co.uk',
 * 'github.io') have no parent: returned as-is.
 */
export function baseDomain(host) {
  const h = normalizeHost(host);
  if (!h) return '';
  // IPv4 / IPv6 literal: no parent domain exists. A single colon here
  // can only be a leftover port separator — normalizeHost already
  // stripped host:port, so only 2+ colons counts as IPv6.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h)) return h;
  const parts = h.split('.');
  const suffixLen = publicSuffixLength(h);
  // Suffix plus one label; when the host is already just that (or is
  // the bare suffix itself) the slice returns the whole host.
  return parts.slice(-(suffixLen + 1)).join('.');
}

/**
 * Bracket an IPv6 literal for use in an origin pattern: `::1` -> `[::1]`.
 * IPv4 and hostnames pass through unchanged. Already-bracketed input is
 * left alone.
 */
function bracketIPv6(host) {
  const h = String(host || '');
  // IPv6 has 2+ colons; IPv4:port has exactly one.
  if ((h.match(/:/g) || []).length >= 2 && !h.startsWith('[')) return `[${h}]`;
  return h;
}

/**
 * Origins to request for an image host: base domain, its subdomains, and
 * the exact host (covers the no-subdomain case). One grant then survives
 * random per-visit subdomains.
 */
export function imageHostOrigins(host) {
  const h = normalizeHost(host);
  if (!h) return [];
  // A bare public suffix has no registrable parent: never grant a
  // wildcard over it — `*://*.co.uk/*` would cover every .co.uk site.
  // Grant the exact host only.
  if (isPublicSuffix(h)) return [`*://${bracketIPv6(h)}/*`];
  const base = baseDomain(h);
  // 2.2.12: no subdomain wildcard for IP literals — `*://*.192.168.1.5/*`
  // is not a valid pattern (subdomains of an IP cannot exist), and if
  // Chrome rejects the whole permissions.request over it, the grant fails
  // entirely for that page.
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h);
  const hb = bracketIPv6(h), bb = bracketIPv6(base);
  const out = [`*://${bb}/*`];
  if (!isIp) out.push(`*://*.${bb}/*`);
  if (bb !== hb) out.push(`*://${hb}/*`);
  return [...new Set(out)];
}

/**
 * Origin patterns a has-access check accepts for a host: an exact-host
 * grant (any scheme form, incl. the scheme-specific grants Firefox records)
 * OR a base-domain grant. Existing exact-host grants keep working — no
 * re-prompt after this change, unless the host itself is random per visit.
 */
export function originAccessPatterns(host) {
  const h = normalizeHost(host);
  if (!h) return [];
  const base = baseDomain(h);
  const hb = bracketIPv6(h), bb = bracketIPv6(base);
  const pats = [`*://${hb}/*`, `http://${hb}/*`, `https://${hb}/*`];
  if (base && bb !== hb) pats.push(`*://${bb}/*`, `*://*.${bb}/*`);
  return pats;
}

/**
 * Short display form for messages and the grant button: '*.hath.network'
 * when a base-domain grant applies, otherwise the host unchanged.
 */
export function displayHost(host) {
  const h = normalizeHost(host);
  if (!h) return '';
  const base = baseDomain(h);
  return base && base !== h ? '*.' + base : h;
}

/**
 * Hostname of an http(s) URL, lowercased. null for anything else.
 */
export function hostOf(url) {
  try {
    const u = new URL(url || '');
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname.toLowerCase();
  } catch { return null; }
}

/**
 * True when a whitelist entry may parent-match subdomains. An entry
 * that IS a public suffix ('co.uk', 'github.io') or a single label
 * ('com', 'uk') must never cover everything under it — a stored entry
 * like that (typed before this guard existed, or written by a corrupt
 * settings object) would whitelist a whole TLD/platform. Such entries
 * still exact-match a page served from the bare host itself.
 * IP literals exact-match only too (they have no subdomains).
 * Residual: a user-content suffix missing from the curated set above
 * (no full PSL dependency) can still parent-match its platform; the
 * set only ever narrows, and entries are added as platforms appear.
 */
export function whitelistEntryCanParentMatch(entry) {
  const w = normalizeHost(entry);
  if (!w) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(w) || isIPv6Literal(w)) return false;
  if (!w.includes('.')) return false; // single label: TLD or intranet name
  return !isPublicSuffix(w);
}

/**
 * Exact hostname or parent-domain match against the site-access list:
 * 'example.com' covers 'img.example.com'. Public-suffix / single-label
 * entries exact-match only (see whitelistEntryCanParentMatch), so a
 * stored 'co.uk' or 'com' can never whitelist every site under it.
 * A corrupt list (string/object instead of an array, non-string
 * entries) matches nothing instead of throwing on every check.
 */
export function isSiteAllowed(host, list) {
  const h = normalizeHost(host);
  if (!h || !Array.isArray(list)) return false;
  return list.some(e => {
    if (typeof e !== 'string') return false;
    const w = normalizeHost(e);
    if (!w) return false;
    if (h === w) return true;
    return whitelistEntryCanParentMatch(w) && h.endsWith('.' + w);
  });
}
