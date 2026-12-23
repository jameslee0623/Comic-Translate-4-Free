// Regression: private/localhost block must not be bypassable by a
// redirect hop or by an exotic host spelling (re-audit round 2 HIGH).
// Run: node hidden-audit/private-redirect-test.mjs
import { isPrivateHost, fetchWithRedirectGuard } from '../src/shared/site-access.js';

let fail = 0;
const eq = (name, got, want) => {
  if (got !== want) { console.log(`FAIL ${name}: got ${got}, want ${want}`); fail++; }
  else console.log(`ok ${name}`);
};

// Host spellings a public page can put in an image URL.
for (const h of [
  'localhost', 'foo.localhost', '127.0.0.1', '10.0.0.5', '172.16.0.1',
  '192.168.1.10', '169.254.1.1', '100.64.0.1', '0.0.0.0',
  'printer.local', 'nas.home.arpa', 'box.internal',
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
  const fetchImpl = async (u, init) => {
    calls.push(u);
    eq(name + ' manual mode', init.redirect, opts.allowPrivate ? 'follow' : 'manual');
    const r = routes[u];
    if (!r) throw new Error('unexpected fetch ' + u);
    return r;
  };
  try {
    const res = await fetchWithRedirectGuard(opts.start, {}, { fetchImpl, ...opts });
    return { res, calls };
  } catch (e) { return { err: e, calls }; }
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
{ // private page: follow as before, private hops allowed
  const { res } = await run('private-page', {
    'http://192.168.1.10/a.jpg': resp(200, null),
  }, { start: 'http://192.168.1.10/a.jpg', allowPrivate: true });
  eq('private-page status', res && res.status, 200);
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

console.log(fail ? `\n${fail} FAIL` : '\nALL PASS');
process.exit(fail ? 1 : 0);
