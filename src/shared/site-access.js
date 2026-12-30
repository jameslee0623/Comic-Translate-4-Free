// Shared helpers for host-permission grants around the page's picture host.
import { updateSettingsTransform } from './settings.js';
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
  // Same class, added with the M9 residual fix: user-site platforms
  // where the subdomain is the site (Replit/Streamlit/HF Spaces apps,
  // docs, blogs, shops). Adding an entry only ever narrows a grant.
  'repl.co', 'replit.app', 'streamlit.app', 'hf.space',
  'readthedocs.io', 'gitbook.io', 'notion.site', 'webflow.io',
  'ghost.io', 'substack.com', 'myshopify.com',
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
 * True when a normalised host is safe to put in a match pattern:
 * a hostname of well-formed labels, an IPv4/IPv6 literal, or a
 * single label ('localhost', an intranet name, a bare TLD). Anything
 * carrying pattern/URL syntax ('*', '/', '?', '#', '@', whitespace,
 * empty labels, a label starting/ending with '-') is rejected, so a
 * malformed host from a content script or storage can never poison a
 * whole permissions.request with an invalid pattern (audit M11).
 * Underscore labels pass: real intranet/CDN hostnames use them and
 * URL parsing accepts them; they cannot widen a pattern.
 */
export function isValidHost(host) {
  const h = normalizeHost(host);
  if (!h || h.length > 253) return false; // 253 = max DNS name length
  if (isIPv6Literal(h)) {
    // Let the URL parser judge IPv6 syntax (zone ids, '::' placement).
    if (h.includes('%')) return false; // zone ids have no match pattern
    try { return !!new URL(`http://[${h}]`).hostname; } catch { return false; }
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return h.split('.').every(o => Number(o) <= 255);
  return h.split('.').every(label =>
    label.length >= 1 && label.length <= 63 && // 63 = max DNS label length
    /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(label));
}

/**
 * Validate a host string from an untrusted source (content script,
 * storage, a failed run's grant list): returns the normalised host,
 * or null when it is not a plain hostname. A ':port' suffix is
 * stripped by normalizeHost; path/query/userinfo/'*' make it null
 * instead of being silently salvaged into a different host.
 */
export function sanitizeHost(host) {
  if (typeof host !== 'string') return null;
  // Userinfo must never be salvaged into a different host (reaudit
  // LOW): normalizeHost strips ':port' at the first colon, so
  // 'evil.com:80@good.com' used to come back as 'evil.com'. '@' (and
  // backslash, a URL separator some parsers honour) reject outright.
  if (/[@\\]/.test(host)) return null;
  // Round9 B2: a recorded missing-host entry may carry its
  // scheme ('http://cdn.example') — the host part is what every
  // host consumer wants; the scheme rides separately
  // (parseSchemeHostEntry) for the access check.
  const h = normalizeHost(host.replace(/^https?:\/\//i, ''));
  return h && isValidHost(h) ? h : null;
}
// A missing/grant host entry: 'scheme://host' when the picture
// scheme is known, bare host when it is not (legacy records).
// Round9 B2: the scheme must survive recording — a bare host
// read as any-scheme in the popup, so a wrong-scheme grant hid
// the grant row for a host that was still missing.
export function parseSchemeHostEntry(entry) {
  const m = /^(https?):\/\/(.+)$/i.exec(String(entry || '').trim());
  const h = sanitizeHost(m ? m[2] : entry);
  if (!h) return null;
  const scheme = m ? m[1].toLowerCase() : '';
  return { host: h, scheme, entry: scheme ? scheme + '://' + h : h };
}
export function schemeHostEntry(entry) {
  const parsed = parseSchemeHostEntry(entry);
  return parsed ? parsed.entry : null;
}
// Merge entries by host: known schemes win over a bare entry for
// the same host (bare = scheme unknown, never proof of access);
// http+https for one host stay two entries.
export function mergeSchemeHostEntries(entries) {
  const byHost = new Map();
  for (const raw of entries || []) {
    const parsed = parseSchemeHostEntry(raw);
    if (!parsed) continue;
    if (!byHost.has(parsed.host)) byHost.set(parsed.host, new Set());
    if (parsed.scheme) byHost.get(parsed.host).add(parsed.scheme);
  }
  const out = [];
  for (const [host, schemes] of byHost) {
    if (schemes.size) for (const sch of schemes) out.push(sch + '://' + host);
    else out.push(host);
  }
  return out;
}

/**
 * Parse a hostname the user typed in Settings (audit M28): accepts
 * the forms people actually paste — a full http(s) URL, host:port,
 * user@host, host/path, host?query, '*.host', a Unicode name
 * (punycoded, so it can match the hostname hostOf() returns),
 * 'localhost', and IPv4/IPv6 literals — and returns the bare
 * normalised host. Returns null for anything that is not one site:
 * another scheme, a public suffix / bare TLD ('co.uk', 'com'), a
 * single label other than localhost (indistinguishable from a TLD),
 * or malformed labels. The caller shows the invalid-host message and
 * keeps the typed text; nothing is silently cleared or stored.
 */
export function parseManualHostInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/^\*\./, '');
  // A scheme other than http(s) is not a site the extension can run
  // on; without a scheme, parse as http so URL does the punycode /
  // port / userinfo / path stripping exactly like hostOf() does.
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  if (scheme && !/^https?$/i.test(scheme[1])) return null;
  let hostname;
  try {
    hostname = new URL(scheme ? s : 'http://' + s).hostname;
  } catch { return null; }
  const h = normalizeHost(hostname);
  if (!h || !isValidHost(h)) return null;
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h);
  if (isIp || h === 'localhost') return h;
  if (!h.includes('.') || isPublicSuffix(h)) return null;
  return h;
}

/**
 * Origins to request for an image host: base domain, its subdomains, and
 * the exact host (covers the no-subdomain case). One grant then survives
 * random per-visit subdomains.
 */
export function imageHostOrigins(host) {
  const h = sanitizeHost(host);
  if (!h) return [];
  // Exact host only when there is no registrable parent to wildcard:
  // a bare public suffix ('*://*.co.uk/*' would cover every .co.uk
  // site), a single label ('com' -> '*://*.com/*' would cover every
  // .com site; 'localhost' has no subdomains to grant), and IP
  // literals ('*://*.192.168.1.5/*' is not a valid pattern, and one
  // invalid pattern can reject the whole permissions.request).
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h);
  if (isIp || !h.includes('.') || isPublicSuffix(h)) return [`*://${bracketIPv6(h)}/*`];
  const base = baseDomain(h);
  const hb = bracketIPv6(h), bb = bracketIPv6(base);
  const out = [`*://${bb}/*`, `*://*.${bb}/*`];
  if (bb !== hb) out.push(`*://${hb}/*`);
  return [...new Set(out)];
}

/**
 * Origins to request for a PAGE host: the exact host, plus its
 * subdomain wildcard only when the host is a real site that may
 * parent-match. A bare suffix/TLD ('com', 'co.uk'), a single label
 * ('localhost'), and IP literals get the exact host only — the old
 * popup builder wildcarded all of them, including the invalid
 * '*://*.[::1]/*' for an IPv6 page (audit M9).
 */
export function pageHostOrigins(host) {
  const h = sanitizeHost(host);
  if (!h) return [];
  const hb = bracketIPv6(h);
  const out = [`*://${hb}/*`];
  if (whitelistEntryCanParentMatch(h)) out.push(`*://*.${hb}/*`);
  return out;
}

/**
 * Origins for allowing ONE site (James, 2026-12-30): the site, its
 * related subdomains, known related picture hosts, and picture hosts
 * discovered on the page. Never <all_urls>: allowing nhentai means
 * nhentai + i1-i4.nhentai.net, not every site. A new related picture
 * host found later is requested by itself (popup grant row / pill /
 * manual gate), and recordGrantOwners remembers it under this site.
 */
const KNOWN_RELATED_HOSTS = new Map([
  ['drive.google.com', ['drive.google.com', 'lh3.google.com', 'lh3.googleusercontent.com', 'drive.usercontent.google.com']],
]);
// Known related WILDCARD picture network (round5 B4): hath.network
// serves each picture from a random per-visit subdomain, so an exact
// grant re-asks on every visit. Like Drive's known hosts it rides
// the ONE site permission — as *.hath.network, named that way in
// the ask. Every other unrelated CDN stays exact-host only.
const KNOWN_RELATED_WILDCARD_BASES = new Map([
  ['e-hentai.org', ['hath.network']],
  ['exhentai.org', ['hath.network']],
]);
function isHathHost(host) {
  const h = sanitizeHost(host);
  return h === 'hath.network' || h.endsWith('.hath.network');
}
function exactHostOrigin(host) {
  const h = sanitizeHost(host);
  return h ? [`*://${bracketIPv6(h)}/*`] : [];
}
// The site a grant belongs to, for provenance / missing-host scoping:
// the registrable base domain (www.nhentai.net and nhentai.net are the
// same site), EXCEPT a platform base like google.com, where each
// subdomain is a different site (drive.google.com is its own site,
// never 'google.com'). Public-suffix bases (foo.github.io) are already
// the site itself.
export function grantOwnerSite(host) {
  const h = sanitizeHost(host);
  if (!h) return '';
  const base = baseDomain(h);
  if (base && base !== h && base !== 'google.com' && whitelistEntryCanParentMatch(base)) return base;
  return h;
}
// Does a failed run's grant status belong to the site the popup is
// showing? When the run recorded its owner site, the owner MUST
// match: the same tab navigated to another site keeps its tabId,
// and a tabId-only match leaked the previous site's grant hosts
// into the new site's ask. The tabId match is only the fallback
// for a status with no owner recorded (older run).
export function grantStatusOwnedBySite(lastStatus, currentHost, tabId) {
  if (!lastStatus || !currentHost) return false;
  if (lastStatus.grantOwner) {
    const owner = grantOwnerSite(lastStatus.grantOwner);
    return !!owner && owner === grantOwnerSite(currentHost);
  }
  return tabId != null && lastStatus.tabId != null && lastStatus.tabId === tabId;
}
// True when a picture host is related to the page site by sharing its
// registrable base domain (i1.nhentai.net for www.nhentai.net) — the
// only case a picture-host grant may wildcard. Google hosts never
// wildcard: drive.google.com must not grant *.drive.google.com or
// *.google.com, and a googleusercontent host is exact.
function pictureHostSharesSiteBase(host, siteHost) {
  const h = sanitizeHost(host), site = sanitizeHost(siteHost);
  if (!h || !site) return false;
  if (baseDomain(h) === 'google.com' || baseDomain(site) === 'google.com') return false;
  if (h.endsWith('.googleusercontent.com') || site.endsWith('.googleusercontent.com')) return false;
  const base = baseDomain(site);
  return !!base && baseDomain(h) === base && whitelistEntryCanParentMatch(base);
}
// A private/localhost picture host on a DIFFERENT host than the
// page can never be fetched (same-host rule), so no grant ask may
// name it: Allow / grant row / pill / manual gate asking for it
// sent the user on an errand that fixes nothing. Unknown page
// host fails closed for private hosts. Same-host private (the
// user navigated to that LAN host) is a normal grant.
export function isCrossHostPrivateHost(host, siteHost) {
  const h = sanitizeHost(host);
  return !!h && isPrivateHost(h) && !isSameHost(h, siteHost);
}
export function pictureHostGrantOrigins(host, siteHost = '') {
  const h = sanitizeHost(host);
  if (!h) return [];
  if (isCrossHostPrivateHost(h, siteHost)) return [];
  // Same base domain as the page: one wildcard covers the related
  // picture subdomains (nhentai i1-i4, img.example.com). An unrelated
  // CDN gets its EXACT host only — widening it to base+*.base granted
  // every subdomain of a third party the user never allowed, and a
  // new random host later is asked for by itself (popup/pill), never
  // silently covered.
  if (pictureHostSharesSiteBase(h, siteHost)) return imageHostOrigins(h);
  // Known related random-host network: one wildcard grant covers
  // every future hath subdomain (see KNOWN_RELATED_WILDCARD_BASES).
  if (isHathHost(h)) return imageHostOrigins(h);
  return exactHostOrigin(h);
}
export function siteGrantOrigins(siteHost, pictureHosts = []) {
  const site = sanitizeHost(siteHost);
  if (!site) return [];
  const out = [...exactHostOrigin(site)];
  const base = baseDomain(site);
  // Related subdomains of the same site (www.nhentai.net -> the
  // nhentai.net wildcard covers i1-i4; nhentai.net -> *.nhentai.net).
  // Never widen to a platform base like google.com, and never
  // wildcard the page subdomain itself: Drive gets exact known hosts
  // below, not *.drive.google.com.
  if (base && base !== 'google.com' && whitelistEntryCanParentMatch(base)) {
    out.push(`*://${bracketIPv6(base)}/*`, `*://*.${bracketIPv6(base)}/*`);
  }
  for (const h of KNOWN_RELATED_HOSTS.get(site) || []) out.push(...exactHostOrigin(h));
  // Known related wildcard bases ride the same one permission, so
  // the first random hath host never needs a second ask.
  for (const b of KNOWN_RELATED_WILDCARD_BASES.get(baseDomain(site)) || []) out.push(...imageHostOrigins(b));
  for (const raw of Array.isArray(pictureHosts) ? pictureHosts : []) {
    const h = sanitizeHost(raw);
    if (!h || h === site) continue;
    out.push(...pictureHostGrantOrigins(h, site));
  }
  return [...new Set(out)];
}

/**
 * Origin patterns a has-access check accepts for a host: an exact-host
 * grant (any scheme form, incl. the scheme-specific grants Firefox records)
 * OR a base-domain grant. Existing exact-host grants keep working — no
 * re-prompt after this change, unless the host itself is random per visit.
 */
export function originAccessPatterns(host, scheme = '') {
  const h = sanitizeHost(host);
  if (!h) return [];
  const base = baseDomain(h);
  const hb = bracketIPv6(h), bb = bracketIPv6(base);
  // Round8 B2 scheme-aware: a scheme-specific grant for the OTHER
  // scheme does not cover this picture/page — accepting either
  // passed the gate, the fetch/injection then failed with no
  // grant ask (popup row hidden too). Unknown scheme keeps the
  // legacy any-scheme acceptance (recorded hosts carry no scheme).
  const sch = String(scheme || '').replace(/:$/, '').toLowerCase();
  const pats = (sch === 'http' || sch === 'https')
    ? [`*://${hb}/*`, `${sch}://${hb}/*`]
    : [`*://${hb}/*`, `http://${hb}/*`, `https://${hb}/*`];
  // The base wildcard only counts when the base may parent-match:
  // for 'img.com' the base is the TLD itself, and a '*://*.com/*'
  // grant must never satisfy the check (audit M9). The base-EXACT
  // pattern is deliberately absent (reaudit LOW): '*://example.com/*'
  // does not cover 'a.img.example.com', so counting it hid the grant
  // row while the image host stayed uncovered. imageHostOrigins
  // requests exact+wildcard together, so a real base grant always
  // holds the wildcard too.
  if (base && bb !== hb && whitelistEntryCanParentMatch(base)) {
    pats.push(`*://*.${bb}/*`);
    if (sch === 'http' || sch === 'https') pats.push(`${sch}://*.${bb}/*`);
  }
  return pats;
}

/**
 * Short display form for messages and the grant button: '*.nhentai.net'
 * only when the grant really wildcards (picture host shares the page
 * site's base domain); an unrelated CDN grant is exact, so it is
 * named exactly — never '*.other-cdn.example' for an exact grant.
 */
export function displayHost(host, siteHost = '') {
  const h = normalizeHost(String(host || '').replace(/^https?:\/\//i, ''));
  if (!h) return '';
  if (pictureHostSharesSiteBase(h, siteHost)) return '*.' + baseDomain(h);
  if (isHathHost(h)) return '*.hath.network';
  return h;
}

// --- Missing picture hosts, scoped to their owner site -----------------
// A host that failed for lack of permission is remembered under the
// SITE whose pictures need it (grantOwnerSite identity), so the popup
// on another site never merges — and never asks to grant — a previous
// site's hosts. Stored shape: { [ownerSite]: { hosts: [...], at } }, hosts
// are scheme://host entries when the scheme is known (round9 B2).
// The legacy shape was a bare array with no owner; it is dropped, not
// merged anywhere (its hosts are rediscovered by the collector / next
// run on their own site). The current owner's list is never capped:
// dropping a host would lose it from the one grant ask. Only the
// number of remembered owner sites is bounded (oldest first), as a
// storage-hygiene limit for a hint cache.
export const MISSING_HOSTS_KEY = 'ct-missing-hosts';
const MISSING_HOST_OWNERS_MAX = 20;
function missingHostsStore(stored) {
  const out = {};
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return out;
  for (const [owner, rec] of Object.entries(stored)) {
    const o = grantOwnerSite(owner);
    if (!o || !rec || typeof rec !== 'object') continue;
    const hosts = mergeSchemeHostEntries(Array.isArray(rec.hosts) ? rec.hosts : []);
    if (hosts.length) {
      const cur = out[o] ? out[o].hosts : [];
      out[o] = { hosts: mergeSchemeHostEntries([...cur, ...hosts]),
        at: Math.max(out[o] ? out[o].at : 0, Number(rec.at) || 0) };
    }
  }
  return out;
}
export function addMissingHosts(stored, ownerHost, hosts, now = Date.now()) {
  const owner = grantOwnerSite(ownerHost);
  const store = missingHostsStore(stored);
  if (!owner) return store;
  const add = mergeSchemeHostEntries(Array.isArray(hosts) ? hosts : [hosts])
    .filter(e => !isCrossHostPrivateHost(e, ownerHost));
  if (!add.length) return store;
  const cur = store[owner] ? store[owner].hosts : [];
  store[owner] = { hosts: mergeSchemeHostEntries([...cur, ...add]), at: now };
  const owners = Object.keys(store);
  if (owners.length > MISSING_HOST_OWNERS_MAX) {
    owners.sort((a, b) => (store[a].at || 0) - (store[b].at || 0));
    for (const o of owners) {
      if (Object.keys(store).length <= MISSING_HOST_OWNERS_MAX) break;
      if (o !== owner) delete store[o]; // never drop the current site
    }
  }
  return store;
}
export function missingHostsForSite(stored, siteHost) {
  const owner = grantOwnerSite(siteHost);
  if (!owner) return [];
  const rec = missingHostsStore(stored)[owner];
  // Stored cross-host private hosts (recorded before the filter)
  // never surface in this site's grant ask either.
  return rec ? rec.hosts.filter(h => !isCrossHostPrivateHost(h, siteHost)) : [];
}
// Clear granted hosts for one owner site (all of them when hosts is
// null). Other sites' records are untouched.
export function clearMissingHosts(stored, ownerHost, hosts = null) {
  const owner = grantOwnerSite(ownerHost);
  const store = missingHostsStore(stored);
  if (!owner || !store[owner]) return store;
  if (hosts == null) { delete store[owner]; return store; }
  // Granted = every scheme entry for that host goes (the grant
  // origins cover both schemes).
  const drop = new Set((Array.isArray(hosts) ? hosts : [hosts])
    .map(sanitizeHost).filter(Boolean));
  store[owner].hosts = store[owner].hosts.filter(h => !drop.has(sanitizeHost(h)));
  if (!store[owner].hosts.length) delete store[owner];
  return store;
}

// A displayed picture is eligible when its LONG dimension reaches
// the user's minimum (James, long page: translate every picture
// above the size limit). A long-strip slice displayed 800x100 is a
// real picture even though one dimension is under the old 120px
// floor; a thumbnail/icon is excluded because BOTH dimensions are
// under the limit, so its long dimension is too. A wide logo/banner
// is geometrically the same as a slice and runs too — it settles as
// no-text and is then marked done-for-ordering (below), so it can
// never block the tail. Zero in either dimension is not displayed.
export function displayedPictureEligible(w, h, minSize) {
  const min = Math.min(4000, Math.max(100, Number(minSize) || 460));
  return w > 0 && h > 0 && Math.max(w, h) >= min;
}
// Inventory listing floor (content twin): the old 120x120 listing
// stays (below-minimum pictures are still reported as skipped), and
// a slice above the limit lists even when one dimension is < 120.
export function inventoryListedSize(w, h, minSize) {
  return (w >= 120 && h >= 120) || displayedPictureEligible(w, h, minSize);
}
// Host-ask eligibility: may this picture's host join the one grant
// ask? Same rule as the popup/content host collectors (twins
// there, keep in sync). A final displayed box decides by
// displayedPictureEligible alone: a big file shown as a thumbnail
// (or shown under a raised minimum) is not eligible, however big
// its natural size is — asking for its host is an over-ask. An
// eligible slice under the old 500px natural-size line (displayed
// 470x80 at minimum 460, natural 470) IS eligible — the old
// natural>=500 inventory test missed its host (under-ask, tail
// host never in the ask). A dimension still unknown (not laid
// out / height auto before load): a known-big picture (natural or
// width/height attribute at/above the minimum), or a page-width
// picture with a real URL still loading, can become eligible, so
// its host belongs in the one ask now.
export function pictureHostAskEligible({ w = 0, h = 0, known = 0, minSize, hasRealUrl = false } = {}) {
  const min = Math.min(4000, Math.max(100, Number(minSize) || 460));
  if (w > 0 && h > 0) return Math.max(w, h) >= min;
  if (known >= min) return true;
  return Math.max(w, h) >= min && !!hasRealUrl;
}
// Session/page progress markers, by OCCURRENCE. A marker settles
// one showing of a picture for ordering on one page this session:
// 'noText' / 'failed' (finished that way), or 'done' (finished
// translated — only its attempt order matters, for the >cap
// rotation in pickRunImages). Identity alone collapses showings:
// the same picture shown 60 times, or distinct variants whose
// URLs collapse to one identity, shared one marker, so one
// settled showing settled them all and the tail re-picked the
// head forever. Entries therefore carry the element uid when
// known: assign() matches an entry to its exact uid+identity
// occurrence first, and only the leftover entries form a
// per-identity count pool for the leftover occurrences (element
// recreated / page reloaded, uid changed: 50 settled showings
// still settle exactly 50 occurrences, the tail stays unmarked).
// note() updates the entry assign() gave the picture (stamped
// _ctMarkerEntryId by the caller) instead of adding a second
// entry for the same showing, so the count never grows past the
// number of showings. seq is a global attempt order: re-attempting
// a picture moves it to the back of its tier, so the next batch
// reaches the tail instead of re-picking the settled head.
// Bounded: maxPages pages, maxEntriesPerPage entries per page
// (oldest attempt evicted first; a note evicting a settled
// marker is not continuation progress — round10 D2).
export function createProgressMarkers({ identityKey, maxPages = 20, maxEntriesPerPage = 5000 } = {}) {
  const pages = new Map(); // pageKey -> Map entryId -> {identity, uid, kind, seq}
  let seq = 0;
  let nextId = 1;
  const identityOf = (img) => {
    try { return (identityKey && identityKey(img)) || ''; } catch { return ''; }
  };
  const pageOf = (pageKey, create) => {
    let page = pages.get(pageKey);
    if (!page && create) {
      page = new Map();
      pages.set(pageKey, page);
      while (pages.size > maxPages) pages.delete(pages.keys().next().value);
    }
    return page || null;
  };
  // Map image -> {kind, seq, entryId} for the images that carry
  // a marker. Read-only: safe on every inventory poll.
  const assignMarkers = (pageKey, images) => {
    const out = new Map();
    const page = pageOf(pageKey, false);
    if (!page || !page.size) return out;
    const entries = [...page.entries()]
      .map(([entryId, e]) => ({ entryId, ...e }))
      .sort((a, b) => a.seq - b.seq);
    const used = new Set();
    const list = [...(images || [])];
    // Exact occurrence first: same uid AND same identity (a
    // recycled uid showing a different picture must not inherit
    // the old picture's marker).
    const exact = new Map();
    for (const e of entries) {
      if (!e.uid) continue;
      const k = e.uid + '|' + e.identity;
      if (!exact.has(k)) exact.set(k, []);
      exact.get(k).push(e);
    }
    for (const im of list) {
      if (!im || !im.uid) continue;
      const id = identityOf(im);
      if (!id) continue;
      const q = exact.get(im.uid + '|' + id);
      const hit = q && q.find(e => !used.has(e.entryId));
      if (hit) { used.add(hit.entryId); out.set(im, { kind: hit.kind, seq: hit.seq, entryId: hit.entryId }); }
    }
    // Count pool: leftover entries settle leftover occurrences
    // of the same identity, oldest attempt first, one entry per
    // occurrence — never more showings than actually settled.
    const pool = new Map();
    for (const e of entries) {
      if (used.has(e.entryId)) continue;
      if (!pool.has(e.identity)) pool.set(e.identity, []);
      pool.get(e.identity).push(e);
    }
    for (const im of list) {
      if (!im || out.has(im)) continue;
      const id = identityOf(im);
      const q = id && pool.get(id);
      if (q && q.length) {
        const hit = q.shift();
        out.set(im, { kind: hit.kind, seq: hit.seq, entryId: hit.entryId });
      }
    }
    return out;
  };
  return {
    assign: assignMarkers,
    // Record one showing's outcome. Returns true only when the
    // picture NEWLY settled as no-text/failed (the over-cap
    // continuation progress signal): re-settling an already
    // settled showing is rotation, not progress toward an
    // unmarked tail, and counting it would refire forever.
    note(pageKey, img, kind) {
      const id = identityOf(img);
      if (!id || !pageKey) return false;
      const page = pageOf(pageKey, true);
      // Keep the active page from being the eviction victim.
      pages.delete(pageKey); pages.set(pageKey, page);
      let entry = null;
      const stamped = img && img._ctMarkerEntryId;
      if (stamped != null && page.has(stamped) && page.get(stamped).identity === id) {
        entry = page.get(stamped);
      } else if (img && img.uid) {
        for (const e of page.values()) {
          if (e.uid === img.uid && e.identity === id) { entry = e; break; }
        }
      }
      if (entry) {
        // Round8 B1 cache-miss rotation: a cache-only miss is NOT
        // settled (no no-text/failed proof) — it only rotates the
        // showing behind the unmarked tail. It never overwrites a
        // settled/done marker, and re-noting the same showing is
        // rotation, not progress (counting it refired forever).
        if (kind === 'cacheMiss') {
          if (entry.kind !== 'cacheMiss') return false;
          entry.seq = ++seq;
          if (img && img.uid) entry.uid = img.uid;
          return false;
        }
        const newlySettled = (entry.kind === 'done' || entry.kind === 'cacheMiss') &&
          kind !== 'done';
        entry.kind = kind;
        entry.seq = ++seq;
        if (img && img.uid) entry.uid = img.uid;
        return newlySettled;
      }
      page.set(nextId++, { identity: id, uid: (img && img.uid) || '', kind, seq: ++seq });
      // Round10 D2: past the entry cap (>5000 showings) every new
      // marker evicted the oldest settled one, which became
      // unmarked work again — each continuation batch re-settled
      // the evicted head, counted it as progress, and refired
      // forever. A note that evicts a settled (noText/failed)
      // marker makes NO net progress (settled count unchanged),
      // so it returns false: the continuation stops instead of
      // looping, and the tail stays reported over-cap/partial.
      // Evicting a done/cacheMiss marker resurrects no settled
      // work, so that note still counts.
      let evictedSettled = false;
      while (page.size > maxEntriesPerPage) {
        let oldestId = null, oldestSeq = Infinity;
        for (const [eid, e] of page) if (e.seq < oldestSeq) { oldestSeq = e.seq; oldestId = eid; }
        if (oldestId == null) break;
        const evicted = page.get(oldestId);
        if (evicted && (evicted.kind === 'noText' || evicted.kind === 'failed')) evictedSettled = true;
        page.delete(oldestId);
      }
      return kind !== 'done' && !evictedSettled;
    },
    // Drop one showing's marker (a manual single-picture success
    // clearing its stale failed marker). Exact occurrence when
    // known; otherwise one entry of that identity — the settled
    // count drops by the one showing that just finished.
    clear(pageKey, img) {
      const page = pageOf(pageKey, false);
      if (!page) return;
      const id = identityOf(img);
      const stamped = img && img._ctMarkerEntryId;
      if (stamped != null && page.has(stamped) && page.get(stamped).identity === id) {
        page.delete(stamped);
        return;
      }
      if (img && img.uid) {
        for (const [eid, e] of page) {
          if (e.uid === img.uid && e.identity === id) { page.delete(eid); return; }
        }
      }
      let oldestId = null, oldestSeq = Infinity;
      for (const [eid, e] of page) {
        if (e.identity === id && (e.kind === 'failed' || e.kind === 'noText' || e.kind === 'partial') && e.seq < oldestSeq) { oldestSeq = e.seq; oldestId = eid; }
      }
      if (oldestId != null) page.delete(oldestId);
    },
    // Scoped failed check: with `images` (the current inventory's
    // eligible occurrences, or the single current picture) only a
    // failed marker assigned to one of those untranslated
    // occurrences counts — a different Drive picture's marker on
    // the same tab bucket, or a failed picture since removed from
    // the page, must not block this picture/page's done record.
    // Without images the whole bucket counts (fail-closed).
    hasFailed(pageKey, images) {
      const page = pageOf(pageKey, false);
      if (!page) return false;
      if (!Array.isArray(images)) {
        for (const e of page.values()) if (e.kind === 'failed') return true;
        return false;
      }
      // A partial picture rendered its finished bubbles, so the
      // inventory calls it translated — its marker still blocks
      // the done record until a retry finishes every bubble.
      const assigned = assignMarkers(pageKey, images.filter(Boolean));
      for (const [im, a] of assigned) {
        if (a.kind === 'partial') return true;
        if (a.kind === 'failed' && im && !im.translated) return true;
      }
      return false;
    },
    clearAll() { pages.clear(); },
  };
}
// Pick one run's batch from the eligible pictures. markerKind(im)
// is the session/page progress marker: 'noText', 'failed', 'done'
// (attempt order only), else null; markerSeq(im) is its attempt
// order (0 = never attempted this session). Both are read ONCE
// per picture, in eligible order, so an occurrence assigner
// behind them cannot be consumed twice.
// Tiers: unmarked untranslated first (a settled head never blocks
// the tail), then manual failed retry. Auto settled failed/no-text
// wait while unmarked work exists (no re-OCR of a settled head on
// every batch), but a translated picture is NOT work that can
// suppress them: auto translated needs nothing, so settled picks
// before it, and a page of translated+settled retries the settled
// instead of abandoning them forever (round7 B1/D3). Manual
// translated (fresh re-translate) and manual no-text share one
// revisit tier, oldest attempt first, so neither starves the
// other past the cap. Within a tier the OLDEST attempt picks
// first: a >cap head re-attempted last batch moves behind the
// tail, so the next batch reaches the tail instead of re-picking
// the same head forever.
// overCapList = untranslated pictures past the cap worth a
// skipped-detail line and a continuation: unmarked/manual-failed
// tail, plus settled pictures the cap cut when they were pickable
// (no auto work ahead of them, or manual) — the summary names
// them missed/partial instead of silently dropping them, and a
// batch that made progress refires for them. Translated past the
// cap counts DONE, not over-cap: counting it blocked the done
// record and fired continuations over pictures that need nothing.
// Auto settled suppressed by unmarked work are not over-cap
// either: they pick on the next visit once the work settles, and
// counting them refired batches that only re-checked settled
// pictures.
// translatedImages = every translated occurrence (picked or
// past the cap), so the caller counts done by occurrence.
export function pickRunImages(eligible, { cap, manual, markerKind, markerSeq }) {
  const list = [...(eligible || [])];
  const info = new Map(list.map((im, at) => [im, {
    kind: markerKind ? markerKind(im) : null,
    seq: markerSeq ? (Number(markerSeq(im)) || 0) : 0,
    at,
  }]));
  const tier = (im) => {
    const kind = info.get(im).kind;
    // Partial translation (some bubbles failed, finished ones
    // rendered): still work, even though the inventory stamps it
    // translated — a refire must re-pick it ahead of finished
    // pictures, or the failed bubbles stay blank forever.
    if (kind === 'partial') return manual ? 1 : 0;
    if (im.translated) return manual ? 2 : 5;
    if (!kind || kind === 'done' || kind === 'cacheMiss') return 0; // cacheMiss: rotation only, still work
    if (kind === 'failed' && manual) return 1;
    if (kind === 'failed') return 3;
    return manual ? 2 : 4; // noText: manual revisit tier, auto settled
  };
  // Seq order in EVERY tier, tier 0 included (round5 B1): a
  // done-marked-but-untranslated head (seq > 0) sorted by page
  // position alone re-picked itself every batch and starved the
  // unmarked tail (seq 0) past the cap forever. Oldest attempt
  // first rotates the head behind the tail.
  const ordered = [...list].sort((a, b) =>
    (tier(a) - tier(b)) ||
    (info.get(a).seq - info.get(b).seq) ||
    (info.get(a).at - info.get(b).at));
  const work = ordered.filter(im => tier(im) <= 1);
  const settled = ordered.filter(im => !im.translated &&
    (info.get(im).kind === 'failed' || info.get(im).kind === 'noText'));
  // Auto with unmarked work: work only, settled wait (above).
  // Otherwise fill the cap in tier order — settled before auto
  // translated, manual revisit rotating by attempt order.
  const picked = (!manual && work.length ? work : ordered).slice(0, cap);
  const pickedSet = new Set(picked);
  const overCapList = ordered.filter(im => !pickedSet.has(im) && !im.translated &&
    (manual || !work.length || tier(im) <= 1));
  return {
    picked,
    // Work in this listing (tier <=1): zero + a known eligible
    // tail past the inventory cap = page the next window instead
    // of running a settled batch (round9 D1).
    workCount: work.length,
    overCapList,
    unmarkedOverCap: overCapList.filter(im => tier(im) === 0).length,
    settledSkipped: settled.filter(im => !pickedSet.has(im)).length,
    settledFailedSkipped: settled.filter(im => !pickedSet.has(im) && info.get(im).kind === 'failed').length,
    translatedImages: list.filter(im => im.translated),
  };
}
// Over-cap continuation guard: a >50-picture auto run may refire for
// the tail ONLY when this batch made real progress — at least one
// picture newly settled (translated, or first no-text/failed marker
// this visit). Settled head pictures are skipped by pickRunImages,
// so each continuation batch picks unmarked tail pictures and the
// tail is reached in the same visit; a batch that settles nothing
// new would redo the same pictures forever, so it stops instead.
export function overCapContinuationWanted(result) {
  return !!(result && result.ok && !result.cancelled &&
    Number(result.overCap) > 0 && Number(result.progress) > 0);
}
// Lazy-tail continuation (James, myreadingmanga 2026-12-30): a
// page run that ended partial with pictures still loading (or a
// partial force-load, or an over-cap tail) continues in the same
// visit ONLY when this batch made real progress — at least one
// picture newly done (previously untranslated) or newly settled
// (no-text/failed marker). A batch settling nothing new would
// re-run the same head forever, so it stops and the result stays
// a true partial. Blocked-big alone (failed/hidden, nothing still
// loading) never continues: a hidden picture cannot load by
// re-running, and a failed one is named in the footer instead.
export function lazyContinuationWanted(result) {
  return !!(result && result.ok && !result.cancelled && result.partial &&
    Number(result.progress) > 0 &&
    (Number(result.overCap) > 0 || Number(result.unresolved) > 0 ||
     Number(result.translationPartial) > 0 ||
     result.forceLoadPartial));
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
 * Private / loopback / link-local host. The manifest grants
 * localhost for LM Studio; that grant must not let a public page
 * make the worker fetch local-network image URLs (SSRF-ish: the
 * response is decoded as a picture, but the request itself hits
 * local services). A private target is allowed only when it is
 * the exact host of the source page the user navigated to and
 * granted (same-host rule, re-audit round 6): a LAN page does not
 * blanket-allow other LAN devices, and an intended LAN hostname
 * served by split DNS (public-looking name, private resolved
 * address) keeps working for its own host only.
 */
function isPrivateIPv4(a, b) {
  return a === 127 || a === 10 || a === 0 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127);
}

// Expand an IPv6 literal to its 8 hextets, or null when unparsable.
// Handles '::' compression and an embedded dotted-IPv4 tail
// ('::ffff:127.0.0.1'). A regex over the text form misses compressed
// forms like 'fd::1' (unique-local) and mapped forms like
// '::ffff:7f00:1' (127.0.0.1), which is how URL.hostname spells them.
function parseIPv6(h) {
  let s = h.split('%')[0]; // drop zone id ('fe80::1%eth0')
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const o = v4.slice(1).map(Number);
    if (o.some(n => n > 255)) return null;
    s = s.slice(0, v4.index) +
      ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = t => (t === '' ? [] : t.split(':'));
  let groups;
  if (halves.length === 2) {
    const left = part(halves[0]), right = part(halves[1]);
    if (left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  } else {
    groups = part(s);
    if (groups.length !== 8) return null;
  }
  const nums = groups.map(g => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

export function isPrivateHost(host) {
  let h = String(host || '').toLowerCase().trim().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return false;
  // Names that only resolve on the local network: localhost, mDNS
  // '.local' (printer.local), and the private-use '.internal' /
  // '.home.arpa' namespaces.
  if (h === 'localhost' || h.endsWith('.localhost') ||
      h === 'local' || h.endsWith('.local') ||
      h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) return isPrivateIPv4(Number(m[1]), Number(m[2]));
  if (h.includes(':')) {
    const g = parseIPv6(h);
    if (!g) return false;
    if (g.every(n => n === 0)) return true; // '::' unspecified
    if (g.slice(0, 7).every(n => n === 0) && g[7] === 1) return true; // '::1'
    // IPv4-mapped / compatible ('::ffff:7f00:1', '::7f00:1'): judge
    // the embedded IPv4 address.
    if (g.slice(0, 5).every(n => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateIPv4(g[6] >> 8, g[6] & 0xff);
    }
    // 6to4 ('2002:7f00:1::') and Teredo ('2001:0:...') embed an
    // IPv4 address in the next hextets — judge that address.
    if (g[0] === 0x2002) return isPrivateIPv4(g[1] >> 8, g[1] & 0xff);
    if (g[0] === 0x2001 && g[1] === 0) return isPrivateIPv4(g[2] >> 8, g[2] & 0xff);
    // Global unicast is 2000::/3. Everything else — unique-local
    // fc00::/7 (incl. compressed spellings like 'fd::1', whose first
    // hextet is 0x00fd), link-local fe80::/10, multicast, discard,
    // documentation, unallocated — is not a public host.
    return (g[0] & 0xe000) !== 0x2000;
  }
  return false;
}

/**
 * Exact-host comparison for the same-host private rule. Hostnames
 * only: port and scheme do not matter (the user navigated to and
 * granted this host), subdomains do NOT count (img.lan.example is
 * a different host from lan.example), and an empty side never
 * matches (fail closed when the source is unknown).
 */
export function isSameHost(a, b) {
  const x = normalizeHost(a), y = normalizeHost(b);
  return !!x && !!y && x === y;
}

export function privateHostBlockedError(what) {
  return Object.assign(
    new Error(what + ' blocked: private/localhost host from a public page (HTTP 403)'),
    { status: 403, privateBlocked: true });
}

/**
 * fetch() with redirects followed one hop at a time under the
 * same-host private rule (re-audit round 6):
 * - A hop to the exact source-page host (opts.sourceHost, the
 *   run/job's immutable start page) is allowed even when that
 *   host is private by name or resolves private by split DNS —
 *   the user navigated to and granted that host. No address-space
 *   pin on such hops, or an intended LAN hostname would break.
 * - Every cross-host hop is pinned targetAddressSpace:'public',
 *   so the browser verifies the RESOLVED address is public and
 *   refuses pre-send otherwise (DNS rebinding: a public name
 *   resolving to 127.0.0.1 passes hostname checks). A cross-host
 *   private hostname is refused before the hop is requested.
 *   This holds whatever the source page is: a private page gets
 *   no blanket allowPrivate for other LAN devices.
 * - No sourceHost = every hop cross-host (fail closed).
 *
 * Chrome answers a manual-redirect fetch with an opaque response
 * (type 'opaqueredirect', status 0, no Location header), so the
 * hop target cannot be checked there. That fails closed with a
 * 403 the caller can route to the background-tab read; it never
 * follows blindly. Direct (non-redirecting) same-host LAN
 * fetches — the split-DNS case — need no hop check and succeed.
 *
 * Firefox parses targetAddressSpace in recent versions and has
 * its own LNA blocking; where the option is unknown it is
 * ignored and the hostname/redirect checks above remain
 * (residual on old browsers, documented in
 * hidden-audit/dns-rebinding-test.mjs).
 */
export async function fetchWithRedirectGuard(url, init, opts = {}) {
  const doFetch = opts.fetchImpl || ((u, i) => fetch(u, i));
  // 20 is the fetch spec's own redirect limit — the same cap a
  // following fetch would apply, so no legitimate chain breaks.
  const maxRedirects = opts.maxRedirects ?? 20;
  let current = String(url);
  for (let hop = 0; ; hop++) {
    const host = hostOf(current);
    if (!host) throw new Error('blocked: not an http(s) URL: ' + current.slice(0, 80));
    const sameHost = isSameHost(host, opts.sourceHost);
    if (!sameHost && isPrivateHost(host)) throw privateHostBlockedError(opts.what || 'download');
    const res = await doFetch(current,
      { ...init, redirect: 'manual',
        ...(sameHost ? {} : { targetAddressSpace: 'public' }) });
    if (res && res.type === 'opaqueredirect') {
      throw Object.assign(
        new Error((opts.what || 'download') + ' blocked: redirect target could not be verified (HTTP 403)'),
        { status: 403, redirectUnverifiable: true });
    }
    const status = res ? res.status : 0;
    const location = res && res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('location') : null;
    if (![301, 302, 303, 307, 308].includes(status) || !location) return res;
    if (hop >= maxRedirects) throw new Error('too many redirects (HTTP ' + status + ')');
    current = new URL(location, current).href;
  }
}

/**
 * True only on Chromium with Local Network Access (Chrome 142+:
 * Request.targetAddressSpace exists). A background-tab navigation
 * cannot carry targetAddressSpace and DNR rules match hostnames,
 * not resolved IPs, so a rebinding hostname would sail through
 * the tab guard — except Chromium LNA itself blocks/prompts the
 * navigation when the resolved address is local (verified
 * headless: extension-created tab to a rebinding name landed on
 * ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS, 0 server hits).
 * Firefox has LNA too, but its tab-navigation behaviour from an
 * extension is unverified here, so the guarded tab stays closed
 * there for public pages (fail soft / page-context fetch).
 */
export function hasChromiumLocalNetworkGuard() {
  try {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    return typeof Request !== 'undefined' &&
      'targetAddressSpace' in Request.prototype &&
      /Chrome\//.test(ua) && !/Firefox\//.test(ua);
  } catch { return false; }
}


/**
 * DNR allow-rule regex for the exact source host, installed at
 * higher priority than the private-block rules in a guarded tab:
 * the tab may load/redirect within the host the user navigated
 * to and granted (private name or split-DNS LAN hostname), while
 * every cross-host private request stays blocked. Exact host
 * only — the end anchor (port/path/query/fragment/end) keeps
 * subdomains and lookalikes (lan.example.evil.com,
 * evil-lan.example) out, and userinfo cannot smuggle another
 * host past it (http://lan.example@127.0.0.1/ does not match:
 * after the exact host the next char must be port/path/end,
 * not '@').
 */
export function sameHostDnrAllowRegexFilter(host) {
  const h = normalizeHost(host);
  if (!h) return null;
  const esc = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hostPat = h.includes(':') ? '\\[' + esc + '\\]' : esc + '\\.?';
  return '^[^:]+://(?:[^/@]*@)?' + hostPat + '(?::[0-9]+)?(?:[/?#]|$)';
}

/**
 * RE2 regexFilters matching a URL (any scheme: http/https/ws/wss/…) whose HOST is private —
 * the declarativeNetRequest twin of isPrivateHost, for the
 * background-tab reads. A tab follows redirects itself, and closing
 * it when the private URL appears is too late: the GET already went
 * out. Session rules scoped to that one tab block the request
 * before it is sent, intermediate hops included.
 *
 * The URL DNR matches is the browser-canonicalised one: exotic IPv4
 * spellings (0x7f.1, 2130706433, 0177.0.0.1) arrive as dotted
 * decimal, IPv6 arrives bracketed with hextets as typed/compressed.
 * RE2 has no lookahead, so the IPv6 non-global space is spelled as
 * alternatives: a first hextet under 4 digits or starting '::'
 * (never 2000::/3), a 4-digit first hextet outside 2xxx/3xxx, and
 * the special cases inside global space isPrivateHost also refuses
 * (Teredo 2001:0::/32, documentation 2001:db8::/32, 6to4 embedding
 * a private IPv4). Userinfo is allowed before the host so
 * http://example.com@127.0.0.1/ still matches; the end anchor
 * (port, path, query, fragment, or end) keeps
 * http://127.0.0.1@example.com/ and foo.internal.example.com out.
 */
export function privateHostDnrRegexFilters() {
  const end = '(?::[0-9]+)?(?:[/?#]|$)';
  const auth = '(?:[^/@]*@)?';
  // Named split in two: one combined named regex + ws scheme
  // compiled past Chrome's 2KB DNR regex limit (verified headless).
  const named = '(?:[a-z0-9_-]+\\.)*(?:localhost|local|internal)\\.?';
  const homeArpa = '(?:[a-z0-9_-]+\\.)+home\\.arpa\\.?';
  const v4 = '(?:(?:0|10|127)\\.[0-9]+\\.[0-9]+\\.[0-9]+' +
    '|172\\.(?:1[6-9]|2[0-9]|3[01])\\.[0-9]+\\.[0-9]+' +
    '|192\\.168\\.[0-9]+\\.[0-9]+' +
    '|169\\.254\\.[0-9]+\\.[0-9]+' +
    '|100\\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.[0-9]+\\.[0-9]+)';
  const v6a = '\\[(?:[0-9a-f]{0,3}:|::)[0-9a-f:]*\\]'; // compressed / short first hextet
  const v6b = '\\[[014-9a-f][0-9a-f]{3}:[0-9a-f:]*\\]'; // first hextet outside 2000::/3
  const v6c = '\\[(?:2001:(?:0*:|db8:)|2002::|2002:(?:0{1,3}|0?a[0-9a-f]{2}' +
    '|7f[0-9a-f]{2}|ac1[0-9a-f]|c0a8|a9fe|64[4-7][0-9a-f]):)[0-9a-f:]*\\]';
  // One rule per family: a single combined regex compiles past
  // Chrome's 2KB DNR regex memory limit and is silently skipped
  // (updateSessionRules rejects) — verified headless.
  return [named, homeArpa, v4, v6a, v6b, v6c].map(host =>
    '^[^:]+://' + auth + '(?:' + host + ')' + end);
}

/**
 * DNR resourceTypes candidate lists, most complete first. Chrome and
 * Firefox enums differ (Chrome: webtransport/webbundle, no beacon/
 * imageset; Firefox: beacon/imageset/xslt/web_manifest/speculative/
 * json/xml_dtd/object_subrequest, no webtransport), and older
 * versions reject newer values — one unknown value rejects the whole
 * atomic rule install. The caller tries each list until one installs:
 * union (future browser accepting all), then each browser's complete
 * current list, then the long-standing common core. Whichever installs
 * is complete for that browser; a rejected attempt installs nothing.
 */
export function privateBlockResourceTypeLists() {
  const chrome = ['main_frame', 'sub_frame', 'stylesheet', 'script',
    'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report',
    'media', 'websocket', 'webtransport', 'webbundle', 'other'];
  const firefox = ['main_frame', 'sub_frame', 'stylesheet', 'script',
    'image', 'object', 'object_subrequest', 'xmlhttprequest', 'xslt',
    'ping', 'beacon', 'xml_dtd', 'font', 'media', 'websocket',
    'csp_report', 'imageset', 'web_manifest', 'speculative', 'json',
    'other'];
  const core = ['main_frame', 'sub_frame', 'stylesheet', 'script',
    'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report',
    'media', 'websocket', 'other'];
  const union = [...new Set([...chrome, ...firefox])];
  return [union, chrome, firefox, core];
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

// --- Grant provenance (reaudit UI-1) -----------------------------------
// A granted pattern's shape does not prove who asked for it: an
// image-CDN base grant ('*://shared-cdn.com/*' + wildcard, requested
// for allowed site A) is indistinguishable from the page grant for a
// whitelist entry 'shared-cdn.com', the LM Studio grant is
// 'http://192.168.1.10/*', and permissions.getAll() also lists the
// manifest's required host_permissions. Revoking by shape alone
// broke remaining sites' CDNs, the LM Studio backend, and (unproven
// browser behaviour) possibly whole remove() batches containing a
// required pattern. So every grant request now records its owner:
// 'site:<host>' for a whitelisted page host and its picture
// hosts, 'allow-all:<host>' / 'manual:<host>' for a grant made
// for a host that is not a whitelist entry (allow-all browsing,
// pill/manual picture), 'lmstudio' for the LM Studio grant
// (round13 B2: those owners are live even though no whitelist
// entry names them, so revoke must never prune/revoke them as
// stale). originsToRevoke only revokes a pattern
// whose recorded owners are all removed sites (plus the narrow
// legacy shapes below that are provable without a record).
export const GRANT_OWNERS_KEY = 'ct-grant-owners';

// Round12 B3: grant-provenance and missing-host records are
// read-modify-write on shared storage keys, and their writers
// live in different contexts (SW manual prompt + pill, popup,
// options). Unserialized, concurrent grants sharing a CDN lost
// an owner (later revoke broke the remaining site) and a
// missing-host record/clear race lost a host from the one ask
// or re-recorded a granted host. One owner serializes every
// mutation: the background (initGrantStoreOwner at SW load)
// runs them on a single queue; popup/options send the op to
// the background and await it. A per-context chain alone
// cannot order cross-context writes. If the background is
// unreachable the caller falls back to its own queue (the old
// behaviour) rather than dropping the record.
let grantStoreOwner = false;
let grantStoreChain = Promise.resolve();
function queueGrantStore(fn) {
  const w = grantStoreChain.then(() => fn());
  grantStoreChain = w.catch(() => {});
  return w;
}
const strList = (v) => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x) : []);

// Settings view for grant-owner liveness (round13 B2): the
// whitelist and allow-all flag decide whether a site: owner
// names a live whitelist entry or a live non-whitelist grant.
async function grantLiveness() {
  try {
    const got = await chrome.storage.local.get(['settings', PENDING_SITE_GRANT_KEY]);
    const st = (got && got.settings) || {};
    // Round14 B3: pending intents are a list, not one slot —
    // every marker host is a pending-save site for owner
    // classification / prune liveness.
    const pendingSites = new Set(normalizePendingMarkers(got && got[PENDING_SITE_GRANT_KEY])
      .filter(m => !m.state)
      .map(m => grantOwnerSite(m.host)).filter(Boolean));
    return {
      whitelistSites: new Set(strList(st.siteWhitelist)
        .map(e => grantOwnerSite(e)).filter(Boolean)),
      allowAll: !!st.allowAllSites,
      pendingSites,
      pendingSite: [...pendingSites][0] || '',
    };
  } catch {
    return { whitelistSites: new Set(), allowAll: false, pendingSites: new Set(), pendingSite: '' };
  }
}

async function recordGrantOwnersLocal(patterns, owner, forceKind, guard) {
  // Round17 B: tombstone-checked inside the grant-store
  // queue. A resolver that checked before queueing could
  // record provenance for a site removed while its record
  // waited in the queue — the granted origins then read
  // as owned by a removed site and nobody revoked them.
  if (guard && guard.host) {
    try {
      const markers = await readPendingMarkersLocal();
      const tomb = removedTombstoneFor(markers, guard.host);
      // Round19 B4: re-added after the remove — recording
      // provenance for the legit entry is correct.
      if (tomb && (Number(tomb.at) || 0) >
          (Number(guard.intentAt) || 0) &&
          !laterReaddProof(markers, guard.host, tomb)) return false;
    } catch { /* record is best-effort below */ }
  }
  try {
    if (!Array.isArray(patterns) || !patterns.length || !owner) return;
    // Normalise a site owner to its base site (www.nhentai.net ->
    // nhentai.net): the whitelist entry is often the base, and an
    // exact-host owner record poisoned revoke — removing nhentai.net
    // kept every pattern a www-page grant had recorded.
    const ownerM = typeof owner === 'string' &&
      /^(site|manual|allow-all):(.+)$/.exec(owner);
    if (ownerM) {
      const site = grantOwnerSite(ownerM[2]);
      if (!site) return;
      let kind = ownerM[1];
      // Round13 B2: a grant recorded for a host with NO
      // whitelist entry (allow-all browsing, pill/manual
      // picture) is not a site: owner — recording it as one
      // let a later revoke prune it as "stale" (neither
      // remaining nor removed) and revoke its shared CDN out
      // from under the live host. Classify at record time,
      // inside the queue: whitelisted or pending-save (options
      // add marker) stays site:, allow-all stays allow-all:,
      // anything else is a manual grant. Reconcile forces
      // site: for the marker host it is adding/keeping.
      if (kind === 'site' && !forceKind) {
        const live = await grantLiveness();
        if (!live.whitelistSites.has(site) && !live.pendingSites.has(site)) {
          kind = live.allowAll ? 'allow-all' : 'manual';
        }
      }
      owner = kind + ':' + site;
    }
    const stored = await chrome.storage.local.get(GRANT_OWNERS_KEY);
    const map = (stored && stored[GRANT_OWNERS_KEY]
      && typeof stored[GRANT_OWNERS_KEY] === 'object'
      && !Array.isArray(stored[GRANT_OWNERS_KEY])) ? stored[GRANT_OWNERS_KEY] : {};
    for (const pat of patterns) {
      if (typeof pat !== 'string' || !pat) continue;
      let owners = Array.isArray(map[pat]) ? map[pat] : [];
      // Round14 B2: owner kind is a transition, not an
      // accumulation. A host first granted under allow-all /
      // manual, later whitelisted (site:), kept BOTH owners;
      // removing it then kept the pattern for the stale
      // allow-all/manual leg and originsToRevoke (every owner
      // site:removed) could never revoke it — orphan forever.
      // Recording the current kind for a site replaces that
      // same site's other kinds on this pattern. Other sites
      // sharing the pattern (shared CDN) are untouched, and a
      // later manual/allow-all record after removal likewise
      // replaces the stale site: leg.
      if (ownerM) {
        const site = grantOwnerSite(ownerM[2]);
        owners = owners.filter(o => {
          const m = typeof o === 'string' &&
            /^(site|manual|allow-all):(.+)$/.exec(o);
          return !(m && grantOwnerSite(m[2]) === site && o !== owner);
        });
      }
      if (!owners.includes(owner)) owners.push(owner);
      map[pat] = owners;
    }
    await chrome.storage.local.set({ [GRANT_OWNERS_KEY]: map });
  } catch { /* provenance is best-effort */ }
  return true;
}

export async function readGrantOwners() {
  try {
    const stored = await chrome.storage.local.get(GRANT_OWNERS_KEY);
    const map = stored && stored[GRANT_OWNERS_KEY];
    return (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
  } catch { return {}; }
}

// Drop records for patterns actually revoked, so a later re-grant of
// the same shape starts with fresh provenance.
async function forgetGrantOwnersLocal(patterns) {
  try {
    if (!Array.isArray(patterns) || !patterns.length) return;
    const map = await readGrantOwners();
    let changed = false;
    for (const pat of patterns) {
      if (pat in map) { delete map[pat]; changed = true; }
    }
    if (changed) await chrome.storage.local.set({ [GRANT_OWNERS_KEY]: map });
  } catch { /* stale records only make revoke keep the pattern */ }
}

async function recordMissingHostsLocal(ownerHost, hosts) {
  try {
    if (!ownerHost || !hosts || !hosts.length) return;
    const got = await chrome.storage.local.get(MISSING_HOSTS_KEY);
    await chrome.storage.local.set({ [MISSING_HOSTS_KEY]:
      addMissingHosts(got[MISSING_HOSTS_KEY], ownerHost, hosts) });
  } catch { /* recording must never break the run */ }
}
async function clearMissingHostsLocal(ownerHost, hosts) {
  try {
    if (!ownerHost) return;
    const got = await chrome.storage.local.get(MISSING_HOSTS_KEY);
    await chrome.storage.local.set({ [MISSING_HOSTS_KEY]:
      clearMissingHosts(got[MISSING_HOSTS_KEY], ownerHost, hosts) });
  } catch { /* stale record only re-offers a granted host */ }
}

// Revoke decision + remove + forget as ONE queued op (round12
// B3): reading owners in the popup/options, then removing, then
// forgetting left a window where a concurrent grant for a
// remaining site recorded its owner and the forget deleted it
// (or the remove took its pattern). Inside the queue the
// record either lands first (revoke sees the owner and keeps
// the pattern) or after (the grant request re-grants).
async function revokeRemovedOriginsLocal(removed, remaining, manifestOrigins, protectedPatterns) {
  if (!chrome.permissions || !chrome.permissions.getAll) return [];
  const all = await chrome.permissions.getAll();
  // Prune stale owners first (round12 B3): a site removed in an
  // earlier revoke kept its owner record on a shared pattern,
  // and that stale record then blocked revoking the pattern
  // when the last remaining owner was removed — an orphan
  // grant forever. Round13 B2: prune ONLY proven-stale owners.
  // The round12 rule (neither remaining nor removed = stale)
  // deleted live owners with no whitelist entry: an allow-all
  // or pill/manual host X sharing a CDN with whitelist site A
  // lost its owner when A was removed (remaining []), the CDN
  // was revoked, and X broke; an options add whose provenance
  // landed before its whitelist save was pruned the same way.
  // Live and never pruned: 'lmstudio', 'manual:*' (a manual
  // grant has no whitelist entry to remove), 'allow-all:*'
  // while allow-all is on or the host is whitelisted/pending,
  // and 'site:*' while the host is remaining, being removed,
  // whitelisted, pending-save, or allow-all is on (legacy
  // site: records for allow-all/manual hosts). A site: owner
  // with none of those proofs is the round12 stale record.
  const live = await grantLiveness();
  const liveSites = new Set([...strList(remaining), ...strList(removed)]
    .map(e => grantOwnerSite(e)).filter(Boolean));
  for (const site of live.whitelistSites) liveSites.add(site);
  for (const site of live.pendingSites) liveSites.add(site);
  const ownerLive = (o) => {
    if (o === 'lmstudio') return true;
    const m = typeof o === 'string' && /^(site|manual|allow-all):(.+)$/.exec(o);
    if (!m) return false;
    const site = grantOwnerSite(m[2]);
    if (!site) return false;
    if (m[1] === 'manual') return true;
    if (liveSites.has(site)) return true;
    return live.allowAll;
  };
  const owners = await readGrantOwners();
  let pruned = false;
  for (const pat of Object.keys(owners)) {
    const list = Array.isArray(owners[pat]) ? owners[pat] : [];
    // Round14 B2 legacy coalesce: records written before
    // record-time kind transition can hold allow-all:x /
    // manual:x AND site:x for one pattern. When site:x is
    // authoritative (x whitelisted, pending, remaining, or
    // being removed here), the non-site leg is the stale
    // pre-whitelist transition — dropping it lets removing
    // x revoke, while a live allow-all/manual owner for a
    // DIFFERENT host sharing the pattern is preserved. A
    // lone manual:/allow-all: owner (no site: leg) is live
    // and never coalesced away.
    const siteKindSites = new Set(list.map(o => {
      const m = typeof o === 'string' && /^site:(.+)$/.exec(o);
      return m ? grantOwnerSite(m[1]) : '';
    }).filter(site => site && liveSites.has(site)));
    const coalesced = list.filter(o => {
      const m = typeof o === 'string' &&
        /^(manual|allow-all):(.+)$/.exec(o);
      return !(m && siteKindSites.has(grantOwnerSite(m[2])));
    });
    const kept = coalesced.filter(ownerLive);
    if (kept.length !== list.length) {
      pruned = true;
      if (kept.length) owners[pat] = kept; else delete owners[pat];
    }
  }
  if (pruned) {
    try { await chrome.storage.local.set({ [GRANT_OWNERS_KEY]: owners }); } catch {}
  }
  const origins = originsToRevoke(all && all.origins, removed, remaining, {
    owners,
    manifestOrigins: strList(manifestOrigins),
    protectedPatterns: strList(protectedPatterns),
  });
  if (origins.length) {
    await chrome.permissions.remove({ origins });
    await forgetGrantOwnersLocal(origins);
  }
  // Round14 B2: a pattern kept for another live owner must
  // not keep the removed site's owner leg — that stale leg
  // later blocked revoking the pattern when the last live
  // owner went away (orphan). Drop site: legs for sites
  // removed here (unless a remaining/whitelisted entry
  // shares the base site) from patterns not revoked.
  try {
    const removedSites = new Set(strList(removed)
      .map(e => grantOwnerSite(e)).filter(Boolean));
    const keptSites = new Set([...strList(remaining)
      .map(e => grantOwnerSite(e)).filter(Boolean),
      ...live.whitelistSites]);
    const current = await readGrantOwners();
    let changed = false;
    for (const pat of Object.keys(current)) {
      if (origins.includes(pat)) continue;
      const list = Array.isArray(current[pat]) ? current[pat] : [];
      const kept = list.filter(o => {
        const m = typeof o === 'string' && /^site:(.+)$/.exec(o);
        if (!m) return true;
        const site = grantOwnerSite(m[1]);
        return !(removedSites.has(site) && !keptSites.has(site));
      });
      if (kept.length !== list.length) {
        changed = true;
        if (kept.length) current[pat] = kept; else delete current[pat];
      }
    }
    if (changed) {
      await chrome.storage.local.set({ [GRANT_OWNERS_KEY]: current });
    }
  } catch { /* stale leg only makes a later revoke keep */ }
  return origins;
}

// --- Pending site grant (round12 B1, round13 B3/B4) ----------
// The popup Allow click writes the whitelist optimistically
// before the permission prompt, because the prompt can close
// the popup and kill its context before the answer arrives.
// Round11 rolled the add back on decline — but only in the
// surviving popup's .then. A killed popup left the site
// allowed despite the decline. So the click also persists a
// pending-grant marker (host + requested origins); the next
// popup open and background start reconcile it against the
// actual permission: granted -> keep + record provenance the
// dead popup never recorded; not granted -> remove ONLY that
// marker host's optimistic entry. Ordinary Settings-typed
// whitelist entries (no marker) are never pruned for lacking
// a grant yet.
//
// Round13 B3: EVERY grant entry point writes a marker, not
// only popup Allow — the grant row / Translate prompt could
// kill the popup with the grant landed and provenance lost
// (orphan grant), and an options add whose tab closed after
// granting never added the site at all. The marker kind
// names the intent reconcile must settle:
//  - 'popup-allow': optimistic whitelist entry exists;
//    granted -> keep + provenance, declined -> roll the
//    optimistic entry back.
//  - 'grant': site already allowed (grant row / Translate);
//    granted -> provenance + clear missing, declined ->
//    nothing (no whitelist change, no orphan record).
//  - 'options-add': typed in Settings, entry NOT added yet;
//    granted -> add the site + provenance, declined ->
//    nothing (never prune a typed entry, round13 B4: the
//    typed intent supersedes an earlier popup-allow marker
//    for the host, so its entry is typed intent, not the
//    popup's optimistic one).
// Reconcile runs on popup open, background start, and
// options start. A legacy marker with no kind is popup-allow.
export const PENDING_SITE_GRANT_KEY = 'ct-pending-site-grant';
// Round14 B3/B4 marker model:
//  - MULTI-INTENT: the stored value is a LIST of markers,
//    each with a unique token. The old single slot lost a
//    settlement whenever a second intent overwrote it
//    (popup decline for A, then options add B: A's rollback
//    never happened). Writes/clears/reconcile all run as
//    grant-store queue ops in the background owner, so the
//    list read-modify-write is serialized cross-context;
//    write initiation is still synchronous in the click
//    turn (message sent before permissions.request), so a
//    popup killed by the prompt has already handed its
//    intent to the browser.
//  - TOKEN/KIND-AWARE CLEAR: resolving a prompt clears only
//    its own token, so a newer same-host intent of another
//    kind (or a retry of the same kind) survives. Clearing
//    by kind removes that kind for the exact host. Clearing
//    with no selector is the explicit-remove path: it
//    removes every marker for the host AND its subdomains,
//    so removing a parent cannot leave a sub marker that
//    later reconciles and resurrects the site.
//  - PROMPT-ALIVE LEASE: age alone never proved a prompt
//    ended (prompt open >2min, SW wake / options in another
//    window reconciled not-granted, rolled back, deleted
//    the marker, then the grant landed with no provenance
//    or site). A marker carries leaseUntil: an initial
//    lease covering a dead-popup prompt (the popup context
//    dies when the prompt shows; no heartbeat can come from
//    it), extended by heartbeat while the requesting
//    context lives (options tab / surviving popup) and its
//    request is still unresolved. Reconcile settles a
//    GRANTED marker at once (grant is proof; also driven
//    by permissions.onAdded in the owner), but a
//    not-granted marker only settles after its lease
//    expires — decline still eventually rolls back, grant
//    provenance is never deleted out from under a prompt.
//    minAgeMs === 0 remains the explicit "prompt proven
//    over, settle now" contract; real callers pass an age.
const PENDING_LEASE_MS = 10 * 60 * 1000;
const PENDING_HEARTBEAT_MS = 10000;
const PENDING_TOUCH_LEASE_MS = 45000;
const PENDING_KINDS = ['popup-allow', 'grant', 'options-add'];

export function normalizePendingMarkers(raw) {
  const list = Array.isArray(raw) ? raw
    : (raw && typeof raw === 'object' && raw.host) ? [raw] : [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object' || !m.host) continue;
    const at = Number(m.at) || 0;
    const kind = PENDING_KINDS.includes(m.kind) ? m.kind : 'popup-allow';
    out.push({
      token: String(m.token || ('legacy:' + at + ':' + m.host + ':' + kind)),
      host: String(m.host),
      origins: strList(m.origins),
      requestedHosts: strList(m.requestedHosts),
      at,
      kind,
      leaseUntil: Number(m.leaseUntil) || (at + PENDING_LEASE_MS),
      // Round15 B2/B3: proof and tombstone state survive
      // normalize — proofAt/outcome decide supersede, the
      // removed tombstone's at decides resurrect.
      ...(m.state === 'declined-typed' || m.state === 'removed'
        ? { state: m.state } : {}),
      // Round17 B: origins already held when the intent
      // started — an Allow landing after a remove revokes
      // only what that Allow newly granted, never these.
      ...(Array.isArray(m.preGrantedOrigins) &&
          (m.preGrantedOrigins.length || Number(m.snapshotAt))
        ? { preGrantedOrigins: strList(m.preGrantedOrigins) } : {}),
      // Round19 B3: when the pre-granted snapshot was
      // observed, and the tombstone's per-intent snapshots
      // (never a union — one intent's snapshot must not
      // shield another intent's newly granted origins).
      ...(Number(m.snapshotAt)
        ? { snapshotAt: Number(m.snapshotAt) } : {}),
      ...(Array.isArray(m.preGrantedByIntent) &&
          m.preGrantedByIntent.length
        ? { preGrantedByIntent: m.preGrantedByIntent
            .filter(x => x && typeof x === 'object')
            .map(x => ({
              token: String(x.token || ''),
              at: Number(x.at) || 0,
              snapshotAt: Number(x.snapshotAt) || 0,
              origins: strList(x.origins),
              pre: strList(x.pre),
            })) } : {}),
      ...(Number(m.proofAt) ? { proofAt: Number(m.proofAt) } : {}),
      ...(m.outcome === 'granted' || m.outcome === 'declined'
        ? { outcome: m.outcome } : {}),
    });
  }
  return out;
}

// Round15 B2: ONE supersede predicate, shared by reconcile
// and the popup resolver. A 'grant' intent (already-allowed
// site, extra hosts) never supersedes a popup-allow
// rollback — it carries no whitelist intent. A typed
// (options-add) proof supersedes only when the typed intent
// came AFTER the popup marker (at > marker.at); a granted
// proof supersedes only when the grant landed after the
// popup marker started (proofAt > marker.at) — an older
// proof must not protect a newer optimistic entry from its
// own decline rollback.
export function pendingIntentSupersedesPopup(x, marker) {
  if (!x || !marker || x.token === marker.token) return false;
  if (String(x.host || '').toLowerCase() !==
      String(marker.host || '').toLowerCase()) return false;
  if (x.state === 'removed') return false;
  if (x.state === 'declined-typed') {
    if (x.outcome === 'granted') {
      return (Number(x.proofAt) || 0) > (Number(marker.at) || 0);
    }
    return x.kind === 'options-add' &&
      (Number(x.at) || 0) > (Number(marker.at) || 0);
  }
  if (x.kind === 'grant') return false;
  return (Number(x.at) || 0) > (Number(marker.at) || 0);
}
function removedTombstoneFor(markers, host) {
  const hostLc = String(host || '').toLowerCase();
  // Round16 B: newest matching tombstone, not first match.
  // A parent-host remove followed by a sub-host remove (or
  // the reverse) left two tombstones; first-match returned
  // the older one, so an intent between the two removes
  // read as after-the-remove and resurrected the site.
  let best = null;
  for (const m of markers || []) {
    if (!m || m.state !== 'removed' || !m.host) continue;
    const mh = String(m.host).toLowerCase();
    if (mh !== hostLc && !hostLc.endsWith('.' + mh)) continue;
    if (!best || (Number(m.at) || 0) > (Number(best.at) || 0)) best = m;
  }
  return best;
}
// Round19 B4: a legitimate re-add after the remove —
// the old prompt's resolver must not delete that entry
// (remove -> re-add -> old Allow answered deleted the
// legit entry and re-tombstoned it).
// Round20 B2: ONLY a granted proof for the EXACT host,
// stamped after the tombstone, is proof. A still-pending
// intent may yet decline (it protected the old Allow's
// resurrection), and a subdomain re-add does not prove
// the parent entry was re-added. The pending re-add's
// own resolver re-adds the entry when its Allow lands,
// so nothing legit is lost by standing down here.
function laterReaddProof(markers, host, tomb) {
  if (!tomb) return false;
  const hostLc = String(host || '').toLowerCase();
  const tombAt = Number(tomb.at) || 0;
  return (markers || []).some(m =>
    m && m.state === 'declined-typed' &&
    m.outcome === 'granted' &&
    String(m.host || '').toLowerCase() === hostLc &&
    (Number(m.proofAt) || 0) > tombAt);
}
// Resolver check (round15 B3): was this site removed after
// the intent started, with no legitimate re-add since? A
// tombstone newer than the intent means the resolver
// must not re-add the site — unless a later proof
// (round19 B4) shows the user re-added it, in which case
// the entry is legit and the old answer changes nothing.
export async function siteRemovedAfterIntent(host, intentAt) {
  try {
    const markers = await readPendingMarkersLocal();
    const tomb = removedTombstoneFor(markers, host);
    if (!tomb || (Number(tomb.at) || 0) <= (Number(intentAt) || 0)) {
      return false;
    }
    return !laterReaddProof(markers, host, tomb);
  } catch { return false; }
}

async function readPendingMarkersLocal() {
  const got = await chrome.storage.local.get(PENDING_SITE_GRANT_KEY);
  return normalizePendingMarkers(got && got[PENDING_SITE_GRANT_KEY]);
}
async function writePendingMarkersLocal(markers) {
  if (markers.length) {
    await chrome.storage.local.set({ [PENDING_SITE_GRANT_KEY]: markers });
  } else {
    await chrome.storage.local.remove(PENDING_SITE_GRANT_KEY);
  }
}

const pendingHeartbeats = new Map();
// Round19 B1: awaiting the marker write before
// permissions.request broke Firefox/pill gestures — the
// request must fire synchronously in the click/message
// turn. The marker/intent write is still INITIATED
// synchronously before the request, the pre-granted
// snapshot comes from the click-time cache below (never
// awaited), and the RESOLVER queue-settles: it awaits
// this write after the answer, before any
// revoke/record/clear decision, so queue ordering still
// decides every race the round18 await decided.
const pendingWritePromises = new Map();
// Click-time granted-origins cache for the snapshot:
// refreshed at module load and on every grant change in
// this context, so writePendingSiteGrant can stamp what
// was held BEFORE the prompt, synchronously. A cold
// cache falls back to the owner's queued read, stamped
// with its observation time (round19 B3: a snapshot
// observed after the remove never shields).
let grantedOriginsCache = null; // string[] | null (cold)
let grantedOriginsCacheAt = 0;
function refreshGrantedOriginsCache() {
  if (typeof chrome === 'undefined' || !chrome.permissions ||
      !chrome.permissions.getAll) return;
  const startedAt = Date.now();
  try {
    chrome.permissions.getAll().then((all) => {
      if (startedAt < grantedOriginsCacheAt) return;
      grantedOriginsCache = strList(all && all.origins);
      grantedOriginsCacheAt = startedAt;
    }).catch(() => {});
  } catch {}
}
try {
  if (typeof chrome !== 'undefined' && chrome.permissions &&
      chrome.permissions.onAdded &&
      chrome.permissions.onAdded.addListener) {
    chrome.permissions.onAdded.addListener((perms) => {
      if (grantedOriginsCache) {
        grantedOriginsCache = [...new Set([
          ...grantedOriginsCache, ...strList(perms && perms.origins)])];
        grantedOriginsCacheAt = Date.now();
      } else refreshGrantedOriginsCache();
    });
  }
  if (chrome.permissions && chrome.permissions.onRemoved &&
      chrome.permissions.onRemoved.addListener) {
    chrome.permissions.onRemoved.addListener((perms) => {
      if (grantedOriginsCache) {
        const gone = new Set(strList(perms && perms.origins));
        grantedOriginsCache =
          grantedOriginsCache.filter(o => !gone.has(o));
        grantedOriginsCacheAt = Date.now();
      } else refreshGrantedOriginsCache();
    });
  }
} catch {}
refreshGrantedOriginsCache();
export async function awaitPendingSiteGrantWrite(token) {
  const w = pendingWritePromises.get(token);
  if (w) await w.catch(() => {});
}
export function stopPendingSiteGrantHeartbeat(token) {
  const iv = pendingHeartbeats.get(token);
  if (iv) { clearInterval(iv); pendingHeartbeats.delete(token); }
}

export function writePendingSiteGrant(host, origins, requestedHosts, kind) {
  // Synchronous initiation in the click turn, before
  // permissions.request; returns the marker token the
  // resolver clears by (round14 B3).
  const now = Date.now();
  let token = '';
  try { token = crypto.randomUUID(); } catch {}
  if (!token) {
    token = now.toString(36) + '-' +
      Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }
  const marker = {
    token,
    host: String(host || ''), origins: strList(origins),
    requestedHosts: strList(requestedHosts), at: now,
    kind: PENDING_KINDS.includes(kind) ? kind : 'popup-allow',
    leaseUntil: now + PENDING_LEASE_MS,
  };
  // Round19 B1/B3: click-time snapshot from the cache —
  // observed before this intent's prompt, never awaited.
  // Cold cache: no snapshot here; the owner reads and
  // stamps it in the queue (trusted only if observed
  // before any remove, see revoke).
  if (grantedOriginsCache) {
    marker.preGrantedOrigins = grantedOriginsCache.filter(hp =>
      marker.origins.some(rp => originPatternCovers(rp, hp)));
    marker.snapshotAt = grantedOriginsCacheAt || now;
  } else refreshGrantedOriginsCache();
  try {
    const w = grantStoreOp('write-pending', { marker }).catch(() => '');
    pendingWritePromises.set(token, w);
    w.finally(() => {
      const t = setTimeout(() => pendingWritePromises.delete(token), 60000);
      if (t && typeof t.unref === 'function') t.unref();
    });
  } catch {}
  // Heartbeat while this context lives and the request is
  // unresolved: prompt-alive proof past the initial lease
  // (options tab prompt open for many minutes). Stops when
  // the resolver clears/stops it, or the marker is gone.
  try {
    const iv = setInterval(() => {
      grantStoreOp('touch-pending', { token })
        .then((alive) => { if (!alive) stopPendingSiteGrantHeartbeat(token); })
        .catch(() => {});
    }, PENDING_HEARTBEAT_MS);
    if (iv && typeof iv.unref === 'function') iv.unref();
    pendingHeartbeats.set(token, iv);
  } catch { /* initial lease still covers a dead context */ }
  return token;
}

async function writePendingSiteGrantLocal(marker) {
  const m = normalizePendingMarkers([marker])[0];
  if (!m || !m.host) return '';
  const markers = await readPendingMarkersLocal();
  const tomb = removedTombstoneFor(markers, m.host);
  // Round17 B: snapshot which requested origins are
  // already held, inside the queue before the prompt can
  // answer (the remove that may land while it is open
  // carries this snapshot onto its tombstone). An Allow
  // after that remove revokes only newly granted origins.
  if (m.origins.length && chrome.permissions && !m.snapshotAt) {
    // Round18 B5: snapshot the HELD patterns scheme-exact.
    // Firefox records a '*://host/*' grant scheme-
    // specifically (https leg only, say); the old lenient
    // contains snapshot stored the requested '*://' pat,
    // so a later Allow's new http leg read as pre-held
    // and survived the remove-revoke as an orphan.
    let pre = [];
    let snapshotRead = false;
    try {
      const all = chrome.permissions.getAll
        ? await chrome.permissions.getAll() : null;
      if (all) {
        snapshotRead = true;
        const held = strList(all.origins);
        pre = held.filter(hp => m.origins.some(
          rp => originPatternCovers(rp, hp)));
      }
    } catch { /* exact-contains fallback below */ }
    if (!snapshotRead && chrome.permissions.contains) {
      for (const pat of m.origins) {
        try {
          if (await chrome.permissions.contains({ origins: [pat] })) {
            pre.push(pat);
          }
        } catch { /* not held in this exact shape */ }
      }
    }
    m.preGrantedOrigins = [...new Set(pre)];
    // Round19 B3: stamp when this snapshot was observed.
    // If the prompt was already answered / the site
    // already removed before this queued read ran, the
    // snapshot may include the new grant — revoke only
    // trusts a snapshot observed before the remove.
    m.snapshotAt = Date.now();
  }
  // Round15 B3: an intent that started before a remove
  // tombstone must not re-enter the marker list (its write
  // was queued behind the remove) and resurrect the site.
  // Round20 B4: rejecting the write used to lose this
  // intent's snapshot entirely — its resolver's revoke
  // then fell back to ANOTHER intent's snapshot (or the
  // union), shielding origins this Allow newly granted.
  // Preserve the snapshot on the tombstone, keyed by this
  // token, so the revoke uses exactly this intent's.
  if (tomb && (Number(tomb.at) || 0) >= (Number(m.at) || 0)) {
    const byIntent = Array.isArray(tomb.preGrantedByIntent)
      ? tomb.preGrantedByIntent : [];
    if (!byIntent.some(x => x.token === m.token)) {
      tomb.preGrantedByIntent = [...byIntent, {
        token: m.token, at: Number(m.at) || 0,
        snapshotAt: Number(m.snapshotAt) || 0,
        origins: strList(m.origins),
        pre: strList(m.preGrantedOrigins),
      }];
      tomb.origins = [...new Set([
        ...strList(tomb.origins), ...strList(m.origins)])];
      if (strList(m.preGrantedOrigins).length) {
        tomb.preGrantedOrigins = [...new Set([
          ...strList(tomb.preGrantedOrigins),
          ...strList(m.preGrantedOrigins)])];
      }
      await writePendingMarkersLocal(markers);
    }
    return '';
  }
  // Strictly order sequential intents: two markers written
  // in the same millisecond still have a before/after, and
  // the supersede predicate compares at strictly.
  const maxAt = markers.reduce((a, x) => Math.max(a, Number(x.at) || 0), 0);
  if (maxAt >= m.at) m.at = maxAt + 1;
  if (!markers.some(x => x.token === m.token)) {
    markers.push(m);
    await writePendingMarkersLocal(markers);
  }
  return m.token;
}

async function touchPendingSiteGrantLocal(token) {
  const markers = await readPendingMarkersLocal();
  const m = markers.find(x => x.token === token);
  if (!m || m.state) return false;
  m.leaseUntil = Math.max(m.leaseUntil || 0, Date.now() + PENDING_TOUCH_LEASE_MS);
  await writePendingMarkersLocal(markers);
  return true;
}

// Read pending markers (options add click: a typed add for
// a host with a popup-allow marker is typed intent, B4).
export async function readPendingSiteGrants() {
  try { return await readPendingMarkersLocal(); } catch { return []; }
}
export async function readPendingSiteGrant() {
  const markers = await readPendingSiteGrants();
  return markers.length ? markers[0] : null;
}

// One requested origin satisfied? Lenient on scheme: Firefox
// records a '*://host/*' grant scheme-specifically, so any
// scheme shape of the same host pattern counts (same leniency
// as hasOriginAccess in the popup).
// Round18 B5: does a requested pattern cover a held
// pattern, scheme-exact? '*://' requested covers either
// scheme leg Firefox recorded; a scheme-specific request
// covers only that leg (or a held '*://' grant).
function originPatternCovers(requested, held) {
  const parse = (pat) => {
    const m = /^([a-z*]+):\/\/(\*\.)?([^/]+)\//i
      .exec(String(pat || ''));
    return m ? { scheme: m[1].toLowerCase(),
      hostPat: ((m[2] || '') + m[3]).toLowerCase() } : null;
  };
  const r = parse(requested), h = parse(held);
  if (!r || !h || r.hostPat !== h.hostPat) return false;
  return r.scheme === '*' || h.scheme === '*' ||
    r.scheme === h.scheme;
}
async function originPatternGranted(pattern) {
  const m = /^([a-z*]+):\/\/(\*\.)?([^/]+)\//i.exec(String(pattern || ''));
  if (!m) return false;
  const hostPat = (m[2] || '') + m[3];
  for (const sch of ['*', 'https', 'http']) {
    try {
      if (await chrome.permissions.contains({ origins: [`${sch}://${hostPat}/*`] })) return true;
    } catch { /* try the next shape */ }
  }
  return false;
}

async function reconcilePendingSiteGrantLocal(minAgeMs, addedOrigins) {
  // Round20 B1: addedOrigins names the grant that just
  // landed (permissions.onAdded). The tombstone-lease
  // bypass below is proven per intent from it — any
  // unrelated grant landing used to bypass every expired
  // tombstone and revoke a legit late re-grant.
  const added = strList(addedOrigins);
  const grantProvenFor = (requested) => added.length &&
    strList(requested).some(rp =>
      added.some(ap => originPatternCovers(rp, ap)));
  let markers = [];
  try { markers = await readPendingMarkersLocal(); }
  catch { return { action: 'none' }; }
  if (!markers.length) return { action: 'none' };
  markers.sort((a, b) => a.at - b.at);
  const now = Date.now();
  const settled = new Map(); // token -> {marker, action}
  const results = [];
  const pending = [];
  for (const marker of markers) {
    if (marker.state === 'removed') {
      // Round17 B: a tombstone carrying the removed
      // intent's origins (popup died, Allow landed after
      // the remove) revokes the newly granted origins
      // here — onAdded reconcile is the path that sees
      // the grant land with no resolver left alive.
      if (strList(marker.origins).length) {
        // Round20 B1: bypass the lease only when the grant
        // that just landed is proven from a pre-remove
        // prompt — a carried intent (at < tombstone) that
        // requested a just-added origin. An unrelated
        // onAdded, or a legit re-grant with no pre-remove
        // prompt behind it, never bypasses.
        const proven = (Array.isArray(marker.preGrantedByIntent)
          ? marker.preGrantedByIntent : []).some(x =>
            (Number(x.at) || 0) <= (Number(marker.at) || 0) &&
            grantProvenFor(x.origins));
        await revokeGrantedAfterRemoveLocal(marker.host,
          marker.origins, (Number(marker.at) || 1) - 1,
          marker.token, { justAnswered: proven })
          .catch(() => {});
      }
      // Round15 B3 tombstone: never settles as a decline,
      // never expires while a late resolver could still
      // re-add — at comparisons make it harmless to newer
      // intents. Kept in storage, out of the pending list.
      continue;
    }
    if (marker.state === 'declined-typed') {
      // Intent proof: it only guards a same-host
      // popup-allow rollback it actually supersedes
      // (round15 B2 predicate). Round15 B1: never expire
      // it while the guarded popup marker is still
      // unsettled — lease expiry deleted the proof, then
      // the popup decline rolled back a typed/granted
      // entry. Clean up only once nothing is guarded.
      const guards = markers.some(x => x.token !== marker.token &&
        x.kind === 'popup-allow' && !x.state &&
        !settled.has(x.token) &&
        pendingIntentSupersedesPopup(marker, x));
      // Round20 B2: a GRANTED proof is also what non-popup
      // resolvers (options-add / grant / pill prompts still
      // open from before a remove) check via
      // siteRemovedAfterIntent — deleting it as soon as no
      // popup marker remained let an old resolver delete
      // the legit re-added entry. Keep it for its lease.
      if (marker.outcome === 'granted' &&
          (Number(marker.leaseUntil) || 0) > now) {
        pending.push(marker);
        continue;
      }
      if (!guards) {
        settled.set(marker.token, { marker, action: 'declined' });
      } else pending.push(marker);
      continue;
    }
    // Round15 B3: an intent older than a remove tombstone
    // settles as removed — no whitelist re-add, no
    // provenance, whatever the prompt answered.
    const tomb = removedTombstoneFor(markers, marker.host);
    if (tomb && (Number(tomb.at) || 0) > (Number(marker.at) || 0)) {
      // Round17 B: granted after the remove = orphan
      // permission unless revoked (queue-checked inside).
      // Round20 B1: this marker IS the pre-remove prompt;
      // bypass only when the just-added grant is one it
      // requested.
      await revokeGrantedAfterRemoveLocal(marker.host,
        marker.origins, marker.at, marker.token,
        { justAnswered: grantProvenFor(marker.origins) })
        .catch(() => {});
      settled.set(marker.token, { marker, action: 'removed' });
      results.push({ action: 'removed', host: marker.host, kind: marker.kind });
      continue;
    }
    const origins = strList(marker.origins);
    let granted = origins.length > 0;
    for (const pat of origins) {
      if (!(await originPatternGranted(pat))) { granted = false; break; }
    }
    const kind = marker.kind;
    if (granted) {
      // The requesting context died before recording
      // provenance / clearing missing hosts; do it here,
      // inside the queue. An options-add intent also adds
      // the site itself (its tab closed after granting,
      // before the save) — computed from the fresh list
      // inside the settings lock, never clobbering a
      // concurrent edit. Popup-allow keeps its optimistic
      // entry (re-added if a rollback raced the grant).
      if (kind !== 'grant') {
        const hostLc = String(marker.host).toLowerCase();
        await updateSettingsTransform((fresh) => {
          const wl = Array.isArray(fresh.siteWhitelist) ? fresh.siteWhitelist : [];
          if (wl.some(e => String(e).toLowerCase() === hostLc)) return null;
          return { siteWhitelist: [...wl, marker.host] };
        }).catch(() => {});
      }
      await recordGrantOwnersLocal(origins, 'site:' + marker.host, true);
      await clearMissingHostsLocal(marker.host, strList(marker.requestedHosts));
      settled.set(marker.token, { marker, action: 'granted' });
      results.push({ action: 'granted', host: marker.host, kind });
      continue;
    }
    // Not granted: a prompt may still be open. Age guards
    // (SW 120s, popup/options page-open age) are not proof
    // — the lease is. Defer without touching the whitelist
    // or the marker; decline settles after lease expiry.
    if (minAgeMs > 0 && (now - (Number(marker.at) || 0) < minAgeMs ||
        (Number(marker.leaseUntil) || 0) > now)) {
      pending.push(marker);
      continue;
    }
    let action = 'declined';
    if (kind === 'popup-allow') {
      // Roll back ONLY the optimistic entry, and only when
      // no newer intent for this host supersedes it: a
      // typed options add (pending or declined-typed proof)
      // or any newer marker means the entry is that
      // intent's, not this declined prompt's (round13 B4,
      // round14 B3). Re-read so an intent written during
      // this reconcile also guards.
      let current = markers;
      try { current = await readPendingMarkersLocal(); } catch {}
      const hostLc = String(marker.host).toLowerCase();
      const superseded = current.some(x =>
        pendingIntentSupersedesPopup(x, marker));
      if (!superseded) {
        await updateSettingsTransform((fresh) => {
          const wl = Array.isArray(fresh.siteWhitelist) ? fresh.siteWhitelist : [];
          const next = wl.filter(e => String(e).toLowerCase() !== hostLc);
          return next.length === wl.length ? null : { siteWhitelist: next };
        }).catch(() => {});
        action = 'rolled-back';
      }
    }
    settled.set(marker.token, { marker, action });
    results.push({ action, host: marker.host, kind });
  }
  if (settled.size) {
    // Compare-delete: remove only the settled tokens from
    // the CURRENT list. A marker written during this
    // reconcile (fallback direct write, legacy overwrite)
    // survives; a decline marker whose lease was refreshed
    // during settlement (prompt still open) is kept.
    try {
      const current = await readPendingMarkersLocal();
      const kept = [];
      for (const x of current) {
        const s = settled.get(x.token);
        if (!s) { kept.push(x); continue; }
        if (s.action !== 'granted' && minAgeMs > 0 &&
            (Number(x.leaseUntil) || 0) > (Number(s.marker.leaseUntil) || 0) &&
            (Number(x.leaseUntil) || 0) > Date.now()) { kept.push(x); continue; }
        // Round15 B1: reconcile settling a granted (or
        // typed-declined) intent before its resolver could
        // clear it with proof left NO proof behind — a
        // same-host popup-allow decline then rolled back
        // the granted/typed entry. Leave the proof here
        // when such a popup marker remains unsettled.
        const proofOutcome = s.action === 'granted' ? 'granted'
          : (s.marker.kind === 'options-add' && s.action === 'declined')
            ? 'declined' : '';
        if (proofOutcome && s.marker.kind !== 'grant' && !x.state) {
          const proof = { ...x, state: 'declined-typed',
            outcome: proofOutcome, proofAt: Date.now(),
            leaseUntil: Date.now() + PENDING_LEASE_MS };
          const guards = current.some(y => y.token !== x.token &&
            y.kind === 'popup-allow' && !y.state &&
            !settled.has(y.token) &&
            pendingIntentSupersedesPopup(proof, y));
          // Round20 B2: granted proof kept for non-popup
          // resolvers too, not only a guarded popup marker.
          if (guards || proofOutcome === 'granted') {
            kept.push(proof); continue;
          }
        }
      }
      if (kept.length !== current.length ||
          kept.some((x, i) => x !== current[i])) {
        await writePendingMarkersLocal(kept);
      }
    } catch { /* next reconcile retries */ }
  }
  const primary = results.find(r => r.action === 'rolled-back') ||
    results.find(r => r.action === 'granted') || results[0] ||
    (pending.length
      ? { action: 'pending', host: pending[0].host, kind: pending[0].kind }
      : { action: 'none' });
  return { ...primary, settled: results, pending: pending.map(m => m.host) };
}

async function clearPendingSiteGrantLocal(host, selector) {
  try {
    const hostLc = String(host || '').toLowerCase();
    const sel = (selector && typeof selector === 'object') ? selector
      : PENDING_KINDS.includes(selector) ? { kind: selector }
      : selector ? { token: String(selector) } : {};
    const markers = await readPendingMarkersLocal();
    let changed = false;
    const kept = [];
    for (const m of markers) {
      const mHost = m.host.toLowerCase();
      if (sel.token) {
        if (m.token !== sel.token) { kept.push(m); continue; }
        changed = true;
        // Intent proof: a settled typed add (declined or
        // granted+saved) or granted popup Allow leaves a
        // short-lived proof marker so an older/concurrent
        // same-host popup-allow decline cannot prune the
        // entry this intent just settled (round13 B4 under
        // multi-marker). Reconcile cleans it up once no
        // popup-allow marker for the host remains.
        if (sel.typedProof || sel.proof) {
          kept.push({ ...m, state: 'declined-typed',
            outcome: sel.outcome === 'granted' || sel.outcome === 'declined'
              ? sel.outcome
              : (m.kind === 'options-add' ? 'declined' : 'granted'),
            proofAt: Date.now(),
            leaseUntil: Date.now() + PENDING_LEASE_MS });
        }
        continue;
      }
      if (sel.kind) {
        if (mHost === hostLc && m.kind === sel.kind &&
            (!sel.beforeAt || m.at <= sel.beforeAt)) {
          changed = true; continue;
        }
        kept.push(m); continue;
      }
      // Explicit remove: host + every subdomain marker, all
      // kinds — a sub marker must not resurrect a removed
      // parent (round14 B3). Round15 B3: leave a tombstone
      // (state removed, at) so a late resolver / queued
      // intent older than the remove cannot re-add it.
      if (hostLc && (mHost === hostLc || mHost.endsWith('.' + hostLc))) {
        changed = true; continue;
      }
      kept.push(m);
    }
    if (!sel.token && !sel.kind && hostLc) {
      // Round17 B: carry the removed intents' origins +
      // pre-granted snapshot onto the tombstone, so a
      // late Allow's newly granted origins can be revoked
      // without touching what was already held.
      const carried = markers.filter(m => {
        const mh = m.host.toLowerCase();
        return mh === hostLc || mh.endsWith('.' + hostLc);
      });
      const carriedOrigins = [...new Set(carried.flatMap(
        m => strList(m.origins)))];
      const carriedPre = [...new Set(carried.flatMap(
        m => strList(m.preGrantedOrigins)))];
      // Round19 B3: per-intent snapshots, not only the
      // union — intent B's snapshot (taken after intent A
      // granted an origin) must not shield A's grant.
      const carriedByIntent = carried.flatMap(m =>
        m.state === 'removed'
          ? (Array.isArray(m.preGrantedByIntent)
              ? m.preGrantedByIntent : [])
          : [{ token: m.token, at: Number(m.at) || 0,
              snapshotAt: Number(m.snapshotAt) || 0,
              origins: strList(m.origins),
              pre: strList(m.preGrantedOrigins) }]);
      const now = Date.now();
      const prior = kept.find(m => m.state === 'removed' &&
        m.host.toLowerCase() === hostLc);
      const at = Math.max(now,
        markers.reduce((a, x) => Math.max(a, (Number(x.at) || 0) + 1), 0));
      const rest = kept.filter(m => m !== prior);
      rest.push({ token: 'removed:' + hostLc + ':' + at, host: hostLc,
        origins: carriedOrigins, requestedHosts: [], at, kind: 'grant',
        ...(carriedPre.length
          ? { preGrantedOrigins: carriedPre } : {}),
        ...(carriedByIntent.length
          ? { preGrantedByIntent: carriedByIntent } : {}),
        state: 'removed',
        leaseUntil: Math.max(at + PENDING_LEASE_MS,
          ...carried.map(m => Number(m.leaseUntil) || 0)) });
      await writePendingMarkersLocal(rest);
      return true;
    }
    if (changed) await writePendingMarkersLocal(kept);
    return changed;
  } catch { return false; /* reconcile will settle it */ }
}

// Round15 B3: atomic remove — markers cleared, tombstone
// left, and whitelist entries removed in ONE grant-store
// queue step. The old flow (whitelist save, then marker
// clear as a separate op) let a reconcile queued between
// them re-add the site, and a resolver settling after the
// clear re-added it with no tombstone to check.
async function removeSiteGrantLocal(hosts) {
  const list = strList(hosts).map(h => h.toLowerCase()).filter(Boolean);
  if (!list.length) return false;
  const markers = await readPendingMarkersLocal();
  const now = Date.now();
  const kept = markers.filter(m => {
    const mh = m.host.toLowerCase();
    return !list.some(h => mh === h || mh.endsWith('.' + h));
  });
  for (const h of list) {
    const at = Math.max(now,
      markers.reduce((a, x) => Math.max(a, (Number(x.at) || 0) + 1), 0));
    // Round17 B: carry removed intents' origins +
    // pre-granted snapshot onto the tombstone (see
    // clearPendingSiteGrantLocal) — the intent marker is
    // deleted here, and a late Allow must still be able
    // to revoke exactly what it newly granted.
    const carried = markers.filter(m => {
      const mh = m.host.toLowerCase();
      return mh === h || mh.endsWith('.' + h);
    });
    const carriedOrigins = [...new Set(carried.flatMap(
      m => strList(m.origins)))];
    const carriedPre = [...new Set(carried.flatMap(
      m => strList(m.preGrantedOrigins)))];
    // Round19 B3: per-intent snapshots (see clearPending).
    const carriedByIntent = carried.flatMap(m =>
      m.state === 'removed'
        ? (Array.isArray(m.preGrantedByIntent)
            ? m.preGrantedByIntent : [])
        : [{ token: m.token, at: Number(m.at) || 0,
            snapshotAt: Number(m.snapshotAt) || 0,
            origins: strList(m.origins),
            pre: strList(m.preGrantedOrigins) }]);
    kept.push({ token: 'removed:' + h + ':' + at, host: h,
      origins: carriedOrigins, requestedHosts: [], at, kind: 'grant',
      ...(carriedPre.length
        ? { preGrantedOrigins: carriedPre } : {}),
      ...(carriedByIntent.length
        ? { preGrantedByIntent: carriedByIntent } : {}),
      state: 'removed',
      leaseUntil: Math.max(at + PENDING_LEASE_MS,
        ...carried.map(m => Number(m.leaseUntil) || 0)) });
  }
  await writePendingMarkersLocal(kept);
  await updateSettingsTransform((fresh) => {
    const wl = Array.isArray(fresh.siteWhitelist) ? fresh.siteWhitelist : [];
    const next = wl.filter(e => !list.includes(String(e).toLowerCase()));
    return next.length === wl.length ? null : { siteWhitelist: next };
  });
  return true;
}

// Round17 B: remove-while-prompt-open, then Allow. The
// browser grant lands for a site the user just removed;
// recording nothing (round15) left the permission held
// with no owner — an orphan nobody revoked. Revoke the
// origins that Allow newly granted (not pre-granted at
// intent start, not needed by a remaining entry, a newer
// pending intent, a live recorded owner, the manifest,
// or the LM Studio grant), tombstone-checked inside the
// grant-store queue so a re-add after the remove (newer
// intent / remaining entry) keeps its grant.
async function revokeGrantedAfterRemoveLocal(
    host, origins, intentAt, token, opts = {}) {
  if (!chrome.permissions || !chrome.permissions.getAll ||
      !chrome.permissions.remove) return [];
  const markers = await readPendingMarkersLocal();
  const tomb = removedTombstoneFor(markers, host);
  if (!tomb || (Number(tomb.at) || 0) <= (Number(intentAt) || 0)) {
    return [];
  }
  // Round18 B2: the tombstone revoke is scoped to the
  // intent window (the prompt lease). It was immortal:
  // every later reconcile revoked the carried origins
  // again, including a legitimate re-grant made long
  // after the remove whose owner record was missing.
  const tombLeaseUntil = Number(tomb.leaseUntil) ||
    ((Number(tomb.at) || 0) + PENDING_LEASE_MS);
  // Round19 B2: lease expiry must not orphan a PROVEN
  // just-answered prompt — the resolver (or the onAdded
  // reconcile) knows the grant landed just now, however
  // long the prompt sat open past the tombstone lease.
  // Expiry still gates unproven periodic reconciles, and
  // the later-intent/proof protection below still
  // carries over the bypass (a legit re-grant's origins
  // stay protected even on a just-answered revoke).
  if (!opts.justAnswered && Date.now() > tombLeaseUntil) return [];
  const marker = token
    ? markers.find(m => m.token === token) : null;
  const requested = strList(origins).length
    ? strList(origins) : strList(tomb.origins);
  if (!requested.length) return [];
  // Round18 B5: scheme-exact keys. A pre-held https leg
  // must not protect a newly granted http leg (Firefox
  // scheme-specific grants); a '*://' key still covers
  // either leg (Chrome shape / legacy snapshot).
  const keyOf = (pat) => {
    const m = /^([a-z*]+):\/\/(\*\.)?([^/]+)\//i
      .exec(String(pat || ''));
    return m ? (m[1].toLowerCase() + '|' +
      (m[2] || '') + m[3].toLowerCase()) : '';
  };
  const keyMatches = (pat, keys) => {
    const k = keyOf(pat);
    if (!k) return false;
    if (keys.has(k)) return true;
    return keys.has('*|' + k.split('|')[1]);
  };
  const reqKeys = new Set(requested.map(keyOf).filter(Boolean));
  // Round19 B3: snapshot only pre-intent, per intent.
  // A snapshot observed after the remove may already
  // include the late Allow's grant — it shields nothing.
  // The tombstone union contaminated across intents:
  // intent B's snapshot, taken after intent A granted an
  // origin, shielded A's grant from A's revoke. Use the
  // revoking intent's own snapshot; with no named intent
  // (tombstone reconcile) an origin is pre-held only
  // when the EARLIEST intent that requested it already
  // held it in a pre-remove snapshot.
  // Round20 B3: trust a snapshot only when it was
  // observed at or before its OWN intent started (the
  // click-time cache). A cold-cache snapshot read in the
  // queue after the prompt already answered — but before
  // the remove — includes the new grant, and trusting it
  // up to the remove time shielded that grant forever.
  const trustedPre = (snapshotAt, pre, intentAt) =>
    (Number(snapshotAt) || 0) > 0 &&
    (Number(snapshotAt) || 0) <= (Number(intentAt) || 0)
      ? strList(pre) : [];
  const snapshotTrusted = (snapshotAt, intentAt) =>
    (Number(snapshotAt) || 0) > 0 &&
    (Number(snapshotAt) || 0) <= (Number(intentAt) || 0);
  const byIntent = Array.isArray(tomb.preGrantedByIntent)
    ? tomb.preGrantedByIntent : [];
  let prePatterns;
  // Tombstone reconcile names the tombstone's own token:
  // that is no named intent, so the earliest-intent
  // snapshot logic below still applies there.
  const namedToken = token && token !== tomb.token ? token : '';
  const ownEntry = namedToken
    ? byIntent.find(x => x.token === namedToken) : null;
  if (marker && snapshotTrusted(marker.snapshotAt, marker.at)) {
    prePatterns = strList(marker.preGrantedOrigins);
  } else if (ownEntry &&
      snapshotTrusted(ownEntry.snapshotAt, ownEntry.at)) {
    prePatterns = strList(ownEntry.pre);
  } else if (namedToken) {
    // Round20 B4: a named intent with no trusted snapshot
    // of its own gets NO other intent's snapshot as a
    // fallback — that shielded its newly granted origins.
    prePatterns = [];
  } else if (byIntent.length) {
    prePatterns = [];
    const earliest = new Map(); // origin key -> entry
    for (const entry of [...byIntent]
        .sort((a, b) => (a.at || 0) - (b.at || 0))) {
      for (const pat of strList(entry.origins)) {
        const k = keyOf(pat);
        if (k && !earliest.has(k)) earliest.set(k, entry);
      }
    }
    for (const entry of new Set(earliest.values())) {
      for (const pat of trustedPre(entry.snapshotAt, entry.pre, entry.at)) {
        const k = keyOf(pat);
        if (k && earliest.get(k) === entry) prePatterns.push(pat);
        // A '*://' pre pattern covers either scheme leg
        // of the earliest intent's request for that host.
        const hostPart = k ? k.split('|')[1] : '';
        if (hostPart && [...earliest.keys()].some(
            ek => ek.split('|')[1] === hostPart &&
              earliest.get(ek) === entry)) {
          prePatterns.push(pat);
        }
      }
    }
  } else {
    // Legacy tombstone/marker with no snapshot stamp:
    // the round17/18 union, as before.
    prePatterns = [
      ...strList(marker && marker.preGrantedOrigins),
      ...strList(tomb.preGrantedOrigins),
    ];
  }
  const preKeys = new Set(prePatterns.map(keyOf).filter(Boolean));
  // Round18 B2: a later intent for this host (pending, or
  // a granted proof) is a legitimate re-grant — its
  // origins are protected even inside the tombstone
  // window, not just while its marker is still pending.
  const hostLc = String(host || '').toLowerCase();
  const laterKeys = new Set(markers.filter(m =>
    m.token !== tomb.token && m.state !== 'removed' &&
    (!m.state || m.outcome === 'granted') &&
    Math.max(Number(m.at) || 0, Number(m.proofAt) || 0) >
      (Number(tomb.at) || 0) &&
    (String(m.host || '').toLowerCase() === hostLc ||
     String(m.host || '').toLowerCase().endsWith('.' + hostLc)))
    .flatMap(m => strList(m.origins)).map(keyOf).filter(Boolean));
  let remaining = [];
  let protectedPatterns = strList(opts.protectedPatterns);
  try {
    const got = await chrome.storage.local.get('settings');
    const st = (got && got.settings) || {};
    remaining = strList(st.siteWhitelist)
      .map(e => String(e).toLowerCase());
    if (!protectedPatterns.length) {
      try {
        const u = new URL(st.lmStudioUrl || '');
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          protectedPatterns = [`${u.protocol}//${u.hostname}/*`];
        }
      } catch { /* no LM URL configured */ }
    }
  } catch { /* remaining unknown: owner/pending proofs still gate */ }
  let manifestOrigins = strList(opts.manifestOrigins);
  if (!manifestOrigins.length) {
    try {
      manifestOrigins = strList(
        (chrome.runtime.getManifest() || {}).host_permissions);
    } catch { /* no manifest access in this context */ }
  }
  const never = new Set([...manifestOrigins, ...protectedPatterns]);
  const remainingSites = new Set(remaining
    .map(e => grantOwnerSite(e)).filter(Boolean));
  const pendingNewer = markers.filter(m => !m.state &&
    (Number(m.at) || 0) > (Number(tomb.at) || 0));
  const pendingKeys = new Set(pendingNewer
    .flatMap(m => strList(m.origins)).map(keyOf).filter(Boolean));
  for (const k of laterKeys) pendingKeys.add(k);
  const pendingSites = new Set(pendingNewer
    .map(m => grantOwnerSite(m.host)).filter(Boolean));
  const remainingKnownKeys = new Set(remaining
    .flatMap(e => {
      try { return siteGrantOrigins(e); } catch { return []; }
    }).map(keyOf).filter(Boolean));
  const owners = await readGrantOwners();
  const liveOwner = (o) => {
    if (o === 'lmstudio') return true;
    const m = typeof o === 'string' &&
      /^(site|manual|allow-all):(.+)$/.exec(o);
    if (!m) return false;
    if (m[1] !== 'site') return true;
    const site = grantOwnerSite(m[2]);
    return remainingSites.has(site) || pendingSites.has(site);
  };
  const all = await chrome.permissions.getAll();
  const candidates = [];
  for (const pat of (all && all.origins) || []) {
    if (typeof pat !== 'string' || pat === '<all_urls>') continue;
    if (never.has(pat)) continue;
    const key = keyOf(pat);
    if (!key || !keyMatches(pat, reqKeys) ||
        keyMatches(pat, preKeys)) continue;
    if (keyMatches(pat, pendingKeys) ||
        keyMatches(pat, remainingKnownKeys)) continue;
    const m = /^([a-z*]+):\/\/(\*\.)?([^/]+)\//i.exec(pat);
    const wildcard = !!(m && m[2]);
    const patternHost = sanitizeHost(m && m[3]);
    if (patternHost && remaining.some(r =>
        r === patternHost ||
        (wildcard && r.endsWith('.' + patternHost)))) continue;
    const recorded = Array.isArray(owners[pat]) ? owners[pat] : [];
    if (recorded.some(liveOwner)) continue;
    candidates.push(pat);
  }
  if (candidates.length) {
    await chrome.permissions.remove({ origins: candidates });
    await forgetGrantOwnersLocal(candidates);
  }
  return candidates;
}

async function runGrantStoreOp(op, msg) {
  switch (op) {
    case 'record-owners': return recordGrantOwnersLocal(
      strList(msg.patterns), String(msg.owner || ''), false,
      msg.guardHost ? { host: String(msg.guardHost),
        intentAt: Number(msg.guardIntentAt) || 0 } : null);
    case 'forget-owners': return forgetGrantOwnersLocal(strList(msg.patterns));
    case 'record-missing': return recordMissingHostsLocal(String(msg.ownerHost || ''), strList(msg.hosts));
    case 'clear-missing': return clearMissingHostsLocal(String(msg.ownerHost || ''),
      msg.hosts == null ? null : strList(msg.hosts));
    case 'revoke-removed': return revokeRemovedOriginsLocal(
      strList(msg.removed), strList(msg.remaining),
      msg.manifestOrigins, msg.protectedPatterns);
    case 'write-pending': return writePendingSiteGrantLocal(msg.marker);
    case 'touch-pending': return touchPendingSiteGrantLocal(String(msg.token || ''));
    case 'clear-pending': return clearPendingSiteGrantLocal(
      String(msg.host || ''), msg.selector);
    case 'reconcile-pending': return reconcilePendingSiteGrantLocal(
      Number(msg.minAgeMs) || 0, strList(msg.addedOrigins));
    case 'remove-site': return removeSiteGrantLocal(strList(msg.hosts));
    case 'allow-all-intent': return writeAllowAllIntentLocal(
      !!msg.on, String(msg.token || ''));
    case 'allow-all-current': return readAllowAllIntentLocal();
    case 'revoke-granted-removed': return revokeGrantedAfterRemoveLocal(
      String(msg.host || ''), strList(msg.origins),
      Number(msg.intentAt) || 0, String(msg.token || ''),
      { manifestOrigins: msg.manifestOrigins,
        protectedPatterns: msg.protectedPatterns,
        justAnswered: !!msg.justAnswered });
    default: return null;
  }
}

async function grantStoreOp(op, payload) {
  if (grantStoreOwner) return queueGrantStore(() => runGrantStoreOp(op, payload));
  try {
    const r = await chrome.runtime.sendMessage({ type: 'ct/grant-store', op, ...payload });
    if (r && r.ok) return r.result;
    throw new Error((r && r.error) || 'grant-store unavailable');
  } catch (e) {
    // Background unreachable (update/teardown): local queue is
    // the old behaviour — still ordered within this context.
    // Revoke failures must surface to the caller, not retry
    // silently into a second remove attempt with stale state;
    // the ops are idempotent, so a local re-run is safe.
    return queueGrantStore(() => runGrantStoreOp(op, payload));
  }
}

// Round13 B1: who may drive grant-store mutations. The
// round12 check rejected every sender with sender.tab — but
// the options page lives IN a tab, so every options revoke /
// add / LM Studio record was refused by the owner and fell
// back to the options-local queue, and the cross-context race
// round12 closed stayed open from that side. Distinguish the
// sender's own URL: an extension page of THIS extension
// (options/popup/welcome) is trusted with or without a tab;
// a content script's sender.url is the web page it runs in
// and is rejected; a tab sender with no URL fails closed.
// A tab-less sender (popup, background) keeps the old trust.
// Round14 B1: compare against chrome.runtime.getURL('')
// — in Firefox the sender URL host is the per-install
// moz-extension UUID, while runtime.id is the gecko id
// (an email-like string), so the round13 id comparison
// NEVER matched a real Firefox options page and every
// options grant-store op fell back to the local queue.
// getURL('') is this extension's own base in both
// browsers. The id-prefix check remains only as a fallback
// where getURL is unavailable.
export function grantStoreSenderAllowed(sender) {
  if (!sender || !sender.tab) return true;
  const url = String(sender.url || '');
  try {
    const ownBase = (chrome.runtime && chrome.runtime.getURL)
      ? chrome.runtime.getURL('') : '';
    if (ownBase) return url.startsWith(ownBase);
  } catch {}
  let ownId = '';
  try { ownId = (chrome.runtime && chrome.runtime.id) || ''; } catch {}
  if (!ownId) return false;
  return url.startsWith('chrome-extension://' + ownId + '/') ||
    url.startsWith('moz-extension://' + ownId + '/');
}

// Background only: become the one serialization owner. The
// message is extension-page only — a content script can
// never drive grant-store mutations (grantStoreSenderAllowed).
export function initGrantStoreOwner() {
  if (grantStoreOwner) return;
  grantStoreOwner = true;
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== 'ct/grant-store') return false;
      if (!grantStoreSenderAllowed(sender)) return false;
      queueGrantStore(() => runGrantStoreOp(msg.op, msg)).then(
        (result) => { try { sendResponse({ ok: true, result }); } catch {} },
        (e) => { try { sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 160) }); } catch {} });
      return true;
    });
  } catch { /* owner queue still serializes background writers */ }
  // Round14 B4: a grant landing is proof its prompt ended.
  // Settle granted markers promptly (provenance / site add
  // the dead requesting context never recorded) instead of
  // waiting out the prompt-alive lease; not-granted markers
  // still defer to their lease inside reconcile.
  try {
    if (chrome.permissions && chrome.permissions.onAdded &&
        chrome.permissions.onAdded.addListener) {
      chrome.permissions.onAdded.addListener((perms) => {
        // Round19 B2 / round20 B1: a grant just landed —
        // name WHICH origins, so reconcile bypasses a
        // tombstone lease only for a grant proven from a
        // pre-remove prompt requesting them, never for
        // any unrelated grant. Later-proof, remaining-
        // entry and owner protection inside the revoke
        // still shield a legit re-grant.
        reconcilePendingSiteGrant(120000,
          strList(perms && perms.origins)).catch(() => {});
      });
    }
  } catch { /* lease-expiry reconcile still settles */ }
}

// Best-effort: a failed record only means the grant is treated as
// legacy (kept) at revoke time — never block the grant itself.
export function recordGrantOwners(patterns, owner, guard) {
  return grantStoreOp('record-owners', {
    patterns: strList(patterns), owner: String(owner || ''),
    ...(guard && guard.host ? { guardHost: String(guard.host),
      guardIntentAt: Number(guard.intentAt) || 0 } : {}),
  });
}
// Round18 B4: allow-all intent marker. Turning allow-all
// ON prompts; turning it OFF in another context while
// that prompt is open must win — the late Allow used to
// resurrect <all_urls> + allowAllSites:true over the
// off. Every on/off flip writes a generation-stamped
// intent through the grant-store queue before its
// prompt/remove; an ON resolver that finds a newer OFF
// intent removes <all_urls> and saves nothing.
export const ALLOW_ALL_INTENT_KEY = 'ct-allow-all-intent';
async function writeAllowAllIntentLocal(on, token) {
  const got = await chrome.storage.local.get(ALLOW_ALL_INTENT_KEY)
    .catch(() => ({}));
  const cur = (got && got[ALLOW_ALL_INTENT_KEY]) || {};
  const marker = { token, on: !!on,
    gen: (Number(cur.gen) || 0) + 1, at: Date.now() };
  await chrome.storage.local.set({ [ALLOW_ALL_INTENT_KEY]: marker });
  return marker;
}
async function readAllowAllIntentLocal() {
  const got = await chrome.storage.local.get(ALLOW_ALL_INTENT_KEY)
    .catch(() => ({}));
  return (got && got[ALLOW_ALL_INTENT_KEY]) || null;
}
const allowAllWritePromises = new Map();
export function writeAllowAllIntent(on) {
  let token = '';
  try { token = crypto.randomUUID(); } catch {}
  if (!token) {
    token = 'aa-' + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2);
  }
  try {
    const w = grantStoreOp('allow-all-intent', { on: !!on, token })
      .catch(() => null);
    allowAllWritePromises.set(token, w);
    w.finally(() => {
      const t = setTimeout(() => allowAllWritePromises.delete(token), 60000);
      if (t && typeof t.unref === 'function') t.unref();
    });
  } catch {}
  return token;
}
export async function awaitAllowAllIntentWrite(token) {
  const w = allowAllWritePromises.get(token);
  if (w) await w.catch(() => {});
}
// True when a newer OFF intent superseded this ON intent.
export async function allowAllOffWins(token) {
  try {
    const mine = allowAllWritePromises.get(token)
      ? await allowAllWritePromises.get(token).catch(() => null)
      : null;
    const cur = await grantStoreOp('allow-all-current', {});
    if (!cur || cur.on) return false;
    if (mine && Number(cur.gen) > (Number(mine.gen) || 0)) return true;
    return cur.token !== token;
  } catch { return false; }
}
// Round17 B: revoke what an Allow newly granted after
// the site was removed while its prompt was open.
export function revokeGrantedAfterRemove(
    host, origins, intentAt, token, opts = {}) {
  return grantStoreOp('revoke-granted-removed', {
    host: String(host || ''), origins: strList(origins),
    intentAt: Number(intentAt) || 0, token: String(token || ''),
    manifestOrigins: strList(opts.manifestOrigins),
    protectedPatterns: strList(opts.protectedPatterns),
    justAnswered: !!opts.justAnswered,
  });
}
export function forgetGrantOwners(patterns) {
  return grantStoreOp('forget-owners', { patterns: strList(patterns) });
}
export function recordMissingHosts(ownerHost, hosts) {
  return grantStoreOp('record-missing', { ownerHost: String(ownerHost || ''), hosts: strList(hosts) });
}
export function clearMissingHostsForSite(ownerHost, hosts) {
  return grantStoreOp('clear-missing', {
    ownerHost: String(ownerHost || ''),
    hosts: hosts == null ? null : strList(hosts),
  });
}
export function revokeRemovedOrigins(removed, remaining, opts = {}) {
  return grantStoreOp('revoke-removed', {
    removed: strList(removed), remaining: strList(remaining),
    manifestOrigins: strList(opts.manifestOrigins),
    protectedPatterns: strList(opts.protectedPatterns),
  });
}
// Selector: a marker token (exact intent), a kind string
// (that kind for the exact host), an object
// {token|kind, beforeAt, typedProof}, or omitted for the
// explicit-remove clear (host + subdomains, all kinds).
export function clearPendingSiteGrant(host, selector) {
  if (selector && typeof selector === 'string' &&
      !PENDING_KINDS.includes(selector)) {
    stopPendingSiteGrantHeartbeat(selector);
  }
  if (selector && typeof selector === 'object' && selector.token) {
    stopPendingSiteGrantHeartbeat(selector.token);
  }
  return grantStoreOp('clear-pending', {
    host: String(host || ''), selector: selector || null,
  });
}
export function removeSiteGrant(hosts) {
  return grantStoreOp('remove-site', { hosts: strList(hosts) });
}
export function reconcilePendingSiteGrant(minAgeMs = 0, addedOrigins = []) {
  return grantStoreOp('reconcile-pending', {
    minAgeMs: Number(minAgeMs) || 0,
    addedOrigins: strList(addedOrigins) });
}

/**
 * Which granted origin patterns to revoke when whitelist entries are
 * removed (audit M10: disallowing a site never gave its host
 * permission back; reaudit UI-1: shape alone does not prove
 * ownership). Pure: the caller passes chrome.permissions
 * .getAll().origins, the provenance map (readGrantOwners), the
 * manifest's required host_permissions, and any protected patterns
 * (the current LM Studio grant), and hands the result to
 * permissions.remove().
 *
 * A pattern is revoked only when ownership is provable:
 *  - Recorded: every recorded owner is 'site:<removed entry>' and
 *    none is a remaining entry or 'lmstudio'. This covers the page
 *    grant AND the site's picture-CDN grants (their hosts differ
 *    from the site host). A pattern another remaining site also
 *    recorded (shared CDN) is kept.
 *  - Legacy scheme-specific ('https://example.com/*', the shape
 *    Firefox records): CDN grants are always '*://', so a
 *    scheme-specific pattern for a removed entry is a page grant —
 *    unless it is a manifest pattern or the protected LM Studio
 *    pattern, which are never revoked.
 *  - Legacy '*://' (page or CDN, ambiguous): revoked only when no
 *    whitelist entries remain — nothing left could own it as a CDN
 *    grant. With entries remaining it is kept (orphan grant, safe
 *    direction) until provenance records cover it.
 * '<all_urls>' and the all-hosts wildcard are never revoked here
 * (allow-all has its own toggle). A pattern is also kept when it
 * still covers a remaining whitelist entry — removing 'example.com'
 * must not revoke '*://*.example.com/*' while 'img.example.com'
 * stays allowed.
 */
export function originsToRevoke(grantedOrigins, removedEntries, remainingEntries, opts = {}) {
  const removed = (Array.isArray(removedEntries) ? removedEntries : [])
    .map(e => sanitizeHost(e)).filter(Boolean);
  if (!removed.length || !Array.isArray(grantedOrigins)) return [];
  const remaining = (Array.isArray(remainingEntries) ? remainingEntries : [])
    .map(e => sanitizeHost(e)).filter(Boolean);
  // Owner identity is the base site (grantOwnerSite): a record made
  // from a www page ('site:www.nhentai.net', including records stored
  // before normalisation) belongs to the nhentai.net entry, and a
  // remaining entry under the same base keeps the pattern.
  const removedSites = removed.map(grantOwnerSite);
  const remainingSites = remaining.map(grantOwnerSite);
  const owners = (opts && opts.owners && typeof opts.owners === 'object') ? opts.owners : {};
  const never = new Set([
    ...(Array.isArray(opts && opts.manifestOrigins) ? opts.manifestOrigins : []),
    ...(Array.isArray(opts && opts.protectedPatterns) ? opts.protectedPatterns : []),
  ]);
  const out = [];
  for (const pattern of grantedOrigins) {
    if (typeof pattern !== 'string' || pattern === '<all_urls>') continue;
    if (never.has(pattern)) continue; // manifest-required / LM Studio
    // Match pattern shape: scheme://host/path — host may be
    // '*.base', a hostname, or a bracketed IPv6 literal.
    const m = pattern.match(/^([a-z*]+):\/\/(\*\.)?([^/]+)\//i);
    if (!m) continue;
    const scheme = m[1].toLowerCase();
    const wildcard = !!m[2];
    const patternHost = sanitizeHost(m[3]);
    if (!patternHost) continue; // '*', malformed: never ours to revoke
    // Still needed: the pattern covers a remaining entry. A wildcard
    // '*.base' covers base itself and every subdomain (Chrome match
    // pattern semantics); an exact pattern covers only its host.
    const needed = remaining.some(r =>
      r === patternHost || (wildcard && r.endsWith('.' + patternHost)));
    if (needed) continue;
    const recorded = Array.isArray(owners[pattern])
      ? owners[pattern].filter(o => typeof o === 'string') : null;
    if (recorded && recorded.length) {
      const provable = recorded.every(o =>
        o.startsWith('site:') && removedSites.includes(grantOwnerSite(o.slice(5)))
        && !remainingSites.includes(grantOwnerSite(o.slice(5))));
      if (provable) out.push(pattern);
      continue;
    }
    // Legacy (no provenance record): only the provable shapes. The
    // pattern host may be a subdomain of the removed base site
    // (www.nhentai.net pattern, nhentai.net entry removed).
    if (!removed.includes(patternHost) &&
        !removedSites.includes(grantOwnerSite(patternHost))) continue;
    if (remainingSites.includes(grantOwnerSite(patternHost)) &&
        !removed.includes(patternHost)) continue;
    if (scheme !== '*') out.push(pattern); // Firefox page-grant shape
    else if (!remaining.length) out.push(pattern); // nothing left to own a CDN grant
  }
  return [...new Set(out)];
}
