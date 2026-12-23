// Regression: private/localhost block must not be bypassable by a
// redirect hop or by an exotic host spelling (re-audit round 2 HIGH).
// Run: node hidden-audit/private-redirect-test.mjs
import { isPrivateHost, isSameHost, fetchWithRedirectGuard, privateHostDnrRegexFilters, sameHostDnrAllowRegexFilter, privateBlockResourceTypeLists } from '../src/shared/site-access.js';

let fail = 0;
const eq = (name, got, want) => {
  if (got !== want) { console.log(`FAIL ${name}: got ${got}, want ${want}`); fail++; }
  else console.log(`ok ${name}`);
};

// Host spellings a public page can put in an image URL.
for (const h of [
  'localhost', 'foo.localhost', '127.0.0.1', '10.0.0.5', '172.16.0.1',
  '192.168.1.10', '169.254.1.1', '100.64.0.1', '0.0.0.0',
  'printer.local', 'nas.home.arpa', 'box.internal', 'my_host.local', 'foo_bar.localhost', 'a_b.internal',
  '::1', '[::1]', '::', 'fd::1', 'fc00::1', 'fd12:3456::1',
  'fe80::1', 'fe9a::1', 'febf::1',
  '::ffff:7f00:1', '[::ffff:7f00:1]', '::ffff:127.0.0.1',
  '::ffff:c0a8:101', '::7f00:1', '2002:7f00:1::1', 'ff02::1', 'fb00::1', 'fe70::1',
]) eq(`private ${h}`, isPrivateHost(h), true);
for (const h of [
  'example.com', 'img.example.co.uk', '8.8.8.8', '172.32.0.1',
  '100.128.0.1', '192.169.0.1', '2606:4700::6810:85e5',
  '::ffff:808:808', '2002:808:808::1', 'notlocalhost.com',
  'local.example.com', '',
]) eq(`public ${h || '(empty)'}`, isPrivateHost(h), false);
// URL.hostname spellings feed the helper directly.
eq('url mapped', isPrivateHost(new URL('http://[::ffff:127.0.0.1]/').hostname), true);
eq('url fd::1', isPrivateHost(new URL('http://[fd::1]/').hostname), true);
eq('url printer.local', isPrivateHost(new URL('http://printer.local/').hostname), true);

// Redirect guard with a scripted fetch.
const resp = (status, location) => ({
  type: 'basic', status,
  headers: { get: n => (n === 'location' ? location : null) },
});
async function run(name, routes, opts = {}) {
  const calls = [];
  const inits = [];
  const fetchImpl = async (u, init) => {
    calls.push(u);
    inits.push(init);
    eq(name + ' manual mode', init.redirect, 'manual');
    const r = routes[u];
    if (!r) throw new Error('unexpected fetch ' + u);
    return r;
  };
  try {
    const res = await fetchWithRedirectGuard(opts.start, {}, { fetchImpl, ...opts });
    return { res, calls, inits };
  } catch (e) { return { err: e, calls, inits }; }
}

{ // public -> private hop refused BEFORE requesting it
  const { err, calls } = await run('hop-private', {
    'https://cdn.example.com/a.jpg': resp(302, 'http://127.0.0.1:1234/admin'),
  }, { start: 'https://cdn.example.com/a.jpg' });
  eq('hop-private blocked', !!(err && err.privateBlocked), true);
  eq('hop-private not requested', calls.length, 1);
}
{ // relative + cross-host public hops still work
  const { res, calls } = await run('hop-public', {
    'https://a.example.com/x': resp(302, '/y'),
    'https://a.example.com/y': resp(301, 'https://b.example.net/z.jpg'),
    'https://b.example.net/z.jpg': resp(200, null),
  }, { start: 'https://a.example.com/x' });
  eq('hop-public status', res && res.status, 200);
  eq('hop-public calls', calls.length, 3);
}
{ // mapped-IPv6 / .local hops refused too
  for (const target of ['http://[::ffff:7f00:1]/x', 'http://[fd::1]/x', 'http://printer.local/x']) {
    const { err, calls } = await run('hop-exotic', {
      'https://cdn.example.com/a.jpg': resp(307, target),
    }, { start: 'https://cdn.example.com/a.jpg' });
    eq('hop-exotic blocked ' + target, !!(err && err.privateBlocked), true);
    eq('hop-exotic not requested ' + target, calls.length, 1);
  }
}
{ // opaque redirect (Chrome manual mode) fails closed, never follows
  const { err } = await run('opaque', {
    'https://cdn.example.com/a.jpg': { type: 'opaqueredirect', status: 0, headers: { get: () => null } },
  }, { start: 'https://cdn.example.com/a.jpg' });
  eq('opaque unverifiable', !!(err && err.redirectUnverifiable), true);
}
{ // same-host rule (round 6): private page, same host allowed, no pin
  const { res, inits } = await run('same-host-private', {
    'http://192.168.1.10/a.jpg': resp(200, null),
  }, { start: 'http://192.168.1.10/a.jpg', sourceHost: '192.168.1.10' });
  eq('same-host-private status', res && res.status, 200);
  eq('same-host-private no pin', inits[0].targetAddressSpace || null, null);
}
{ // private page, cross-host private blocked (no blanket allow)
  const { err, calls } = await run('private-cross-private', {
    'http://192.168.1.10/a.jpg': resp(302, 'http://192.168.1.1/admin'),
  }, { start: 'http://192.168.1.10/a.jpg', sourceHost: '192.168.1.10' });
  eq('private-cross-private blocked', !!(err && err.privateBlocked), true);
  eq('private-cross-private not requested', calls.length, 1);
}
{ // split-DNS LAN hostname: same host no pin, cross hop pinned
  const { res, inits } = await run('split-dns', {
    'http://lan.example.com/ch1': resp(302, 'http://lan.example.com/ch2'),
    'http://lan.example.com/ch2': resp(302, 'https://cdn.example.net/i.jpg'),
    'https://cdn.example.net/i.jpg': resp(200, null),
  }, { start: 'http://lan.example.com/ch1', sourceHost: 'lan.example.com' });
  eq('split-dns status', res && res.status, 200);
  eq('split-dns pins same,same,cross',
    JSON.stringify(inits.map(i => i.targetAddressSpace || null)),
    JSON.stringify([null, null, 'public']));
}
{ // split-DNS source redirecting cross-host private: blocked
  const { err, calls } = await run('split-dns-cross-private', {
    'http://lan.example.com/a.jpg': resp(302, 'http://10.0.0.5/admin'),
  }, { start: 'http://lan.example.com/a.jpg', sourceHost: 'lan.example.com' });
  eq('split-dns-cross-private blocked', !!(err && err.privateBlocked), true);
  eq('split-dns-cross-private not requested', calls.length, 1);
}
{ // subdomain is cross-host: private subdomain + pin applies
  const { err, calls } = await run('subdomain-cross', {
    'http://img.lan.example.com/a.jpg': resp(200, null),
  }, { start: 'http://img.lan.example.com/a.jpg', sourceHost: 'lan.example.com' });
  eq('subdomain-cross not private-blocked (public name)', !err, true);
  eq('subdomain-cross requested pinned', calls.length, 1);
}
eq('isSameHost exact', isSameHost('lan.example.com.', 'LAN.example.com'), true);
eq('isSameHost subdomain no', isSameHost('img.lan.example.com', 'lan.example.com'), false);
eq('isSameHost empty no', isSameHost('', ''), false);
// DNR same-host allow regex: exact host only.
{
  const re = new RegExp(sameHostDnrAllowRegexFilter('lan.example.com'), 'i');
  for (const u of ['http://lan.example.com/x', 'https://lan.example.com:8443/x',
    'http://user@lan.example.com/x', 'http://lan.example.com./x'])
    eq('dnr-allow ' + u, re.test(u), true);
  for (const u of ['http://sub.lan.example.com/x', 'http://lan.example.com.evil.com/x',
    'http://lan.example.com@127.0.0.1/x', 'http://127.0.0.1/x', 'http://evillan.example.com/x'])
    eq('dnr-allow-no ' + u, re.test(u), false);
  const re6 = new RegExp(sameHostDnrAllowRegexFilter('::1'), 'i');
  eq('dnr-allow v6', re6.test('http://[::1]:8080/x'), true);
  eq('dnr-allow v6 cross no', re6.test('http://[::2]/x'), false);
}
{ // redirect loop capped
  const routes = {};
  for (let i = 0; i <= 25; i++) routes['https://a.example.com/' + i] = resp(302, '/' + (i + 1));
  const { err, calls } = await run('loop', routes, { start: 'https://a.example.com/0' });
  eq('loop capped', /too many redirects/.test(err ? err.message : ''), true);
  eq('loop calls = cap+1', calls.length, 21);
}
{ // non-http hop refused
  const { err, calls } = await run('hop-scheme', {
    'https://cdn.example.com/a.jpg': resp(302, 'file:///etc/passwd'),
  }, { start: 'https://cdn.example.com/a.jpg' });
  eq('hop-scheme blocked', !!err, true);
  eq('hop-scheme not requested', calls.length, 1);
}

// DNR regex twin (background-tab guard): same verdicts on canonical URLs.
{
  const res = privateHostDnrRegexFilters().map(f => new RegExp(f, 'i'));
  const re = { test: u => res.some(r => r.test(u)) };
  for (const u of [
    'http://127.0.0.1/x', 'http://127.0.0.1:8080', 'https://10.0.0.5/a',
    'http://172.31.255.1/', 'http://192.168.1.1/', 'http://169.254.1.1/',
    'http://100.64.0.1/', 'http://100.127.0.1/', 'http://0.0.0.0/',
    'http://localhost:1234/a', 'http://foo.localhost/', 'http://printer.local/',
    'http://box.internal/', 'http://nas.home.arpa/', 'http://localhost./',
    'http://example.com@127.0.0.1/admin',
    'http://[::1]/', 'http://[::]/', 'http://[fd::1]/', 'http://[fe80::1]:80/x',
    'http://[::ffff:7f00:1]/', 'http://[2001:db8::1]/', 'http://[2001::1]/',
    'http://[2002:7f00:1::]/', 'http://[2002:a00:1::]/', 'http://[2002:c0a8:101::]/',
    'http://[ff02::1]/',
    'ws://127.0.0.1:1234/socket', 'wss://192.168.1.1/socket',
    'ws://printer.local/socket', 'http://my_host.local/x',
    'http://foo_bar.localhost/x', 'https://a_b.internal/x',
    'http://my_host.home.arpa/x', 'ws://[::1]/socket',
  ]) eq('dnr private ' + u, re.test(u), true);
  for (const u of [
    'https://example.com/x', 'https://cdn.example.co.uk/a.jpg', 'http://8.8.8.8/',
    'http://172.32.0.1/', 'http://100.128.0.1/', 'http://192.169.0.1/',
    'http://127.0.0.1@example.com/', 'http://foo.internal.example.com/',
    'http://notlocalhost.com/', 'http://local.example.com/',
    'http://[2606:4700::6810:85e5]/', 'http://[2002:808:808::]/',
    'http://[2002:ac20:1::]/', 'https://example.com@cdn.example.net/x',
    'ws://example.com/socket', 'wss://cdn.example.net/socket',
    'http://my_host.example.com/x', 'http://foo_bar.internal.example.com/x',
  ]) eq('dnr public ' + u, re.test(u), false);
}

// resourceTypes candidate lists: complete per browser, core last.
{
  const lists = privateBlockResourceTypeLists();
  const has = (list, t) => list.includes(t);
  eq('rt lists count', lists.length, 4);
  eq('rt union beacon+imageset+webtransport',
    ['beacon','imageset','webtransport','webbundle','xslt','web_manifest','speculative','json','xml_dtd','object_subrequest']
      .every(t => has(lists[0], t)), true);
  eq('rt chrome webtransport+webbundle, no beacon',
    has(lists[1], 'webtransport') && has(lists[1], 'webbundle') && !has(lists[1], 'beacon'), true);
  eq('rt firefox beacon+imageset, no webtransport',
    has(lists[2], 'beacon') && has(lists[2], 'imageset') && !has(lists[2], 'webtransport'), true);
  eq('rt every list main_frame+websocket+image',
    lists.every(l => ['main_frame','websocket','image','other'].every(t => has(l, t))), true);
}

console.log(fail ? `\n${fail} FAIL` : '\nALL PASS');
process.exit(fail ? 1 : 0);
