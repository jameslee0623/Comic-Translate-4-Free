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
 * Base (parent) domain of a host: the last two DNS labels.
 * 'iumglla.ffaixopsskuh.hath.network' -> 'hath.network'.
 * IP literals and single-label hosts have no parent: returned as-is.
 *
 * NOTE: naive last-two-labels over-broadens under multi-label public
 * suffixes ('pic.example.co.uk' -> 'co.uk'). Accepted: such image hosts are
 * rare, and the permission prompt always shows the exact pattern being
 * requested, so the user can judge before granting.
 */
export function baseDomain(host) {
  const h = normalizeHost(host);
  if (!h) return '';
  // IPv4 / IPv6 literal: no parent domain exists. A single colon here
  // can only be a leftover port separator — normalizeHost already
  // stripped host:port, so only 2+ colons counts as IPv6.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || isIPv6Literal(h)) return h;
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  return parts.slice(-2).join('.');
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
 * Exact hostname or parent-domain match against the site-access list:
 * 'example.com' covers 'img.example.com'.
 */
export function isSiteAllowed(host, list) {
  const h = normalizeHost(host);
  return (list || []).some(e => {
    const w = normalizeHost(e);
    return w && (h === w || h.endsWith('.' + w));
  });
}
