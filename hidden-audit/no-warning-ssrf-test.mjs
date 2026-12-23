// Headless proof (James 2026-12-23): no install-warning permission,
// private/localhost SSRF protection kept.
// - declarativeNetRequestWithHostAccess shows NO "Block content on
//   any page" warning (plain declarativeNetRequest does, and cannot
//   be optional in Chrome or Firefox).
// - With the manifest localhost/127.0.0.1 host grants, its session
//   rules block a redirect into loopback before the GET is sent
//   (private hit count 0), while a redirect to another hostname
//   still loads. NOTE: cdn.example.com is mapped to 127.0.0.1 in
//   this harness, so by resolved IP it is a DNS-rebinding name —
//   this raw-fetch DNR test only proves hostname rules; the
//   shipped fetch guard refuses that name via
//   targetAddressSpace:'public' (dns-rebinding-test.mjs).
// - It does NOT block router.local (no host pattern can name private
//   IP ranges), which is why openGuardedTab only opens the guarded
//   tab when <all_urls> is granted; without it, no tab is opened for
//   an unverified redirect (clean fail-soft / content-fetch fallback).
// Run: ./build.sh chrome && node hidden-audit/no-warning-ssrf-test.mjs
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
const CHROME = '/opt/meta-chromium/chrome';
const EXT = new URL('../dist/chrome', import.meta.url).pathname;
const PROFILE = '/tmp/ct-no-warning-profile';
const POLICY_FILE = '/var/lib/hatch-browser/rootfs-base/usr/share/hatch/chromium/webgl-allowed-domains.txt';
const policyFlags = existsSync(POLICY_FILE) ? [
  `--hatch-webgl-allowed-domains-file=${POLICY_FILE}`,
  `--hatch-webgl-allowed-domains-sha256=${createHash('sha256').update(readFileSync(POLICY_FILE)).digest('hex')}`,
] : [];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
let hits = {};
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const k = req.method + ' ' + req.headers.host + u.pathname;
  hits[k] = (hits[k] || 0) + 1;
  const redir = (loc) => { res.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: loc }); res.end(); };
  if (u.pathname === '/redir-127') return redir(`http://127.0.0.1:${server.address().port}/private-hit`);
  if (u.pathname === '/redir-router') return redir(`http://router.local:${server.address().port}/private-hit`);
  if (u.pathname === '/redir-public') return redir(`http://cdn.example.com:${server.address().port}/img.png`);
  if (u.pathname === '/private-hit' || u.pathname === '/img.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*' }); res.end(PNG); return;
  }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, r));
const PORT = server.address().port;
rmSync(PROFILE, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--no-proxy-server', '--disable-gpu', '--disable-dev-shm-usage',
  `--user-data-dir=${PROFILE}`, '--remote-debugging-port=19225',
  `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check',
  '--host-resolver-rules=MAP cdn.example.com 127.0.0.1, MAP router.local 127.0.0.1',
  ...policyFlags,
], { stdio: 'ignore', env: { ...process.env, http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '', all_proxy: '', ALL_PROXY: '' } });
const getJson = p => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: 19225, path: p }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => res(JSON.parse(d)));
  }).on('error', rej);
});
let failures = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { console.log(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); failures++; }
  else console.log(`ok ${name}`);
};
try {
  await sleep(4000);
  const targets = await getJson('/json/list');
  const sw = targets.find(t => t.type === 'service_worker' && t.url.includes('service-worker.js'));
  if (!sw) throw new Error('service worker not found');
  const ws = new WebSocket(sw.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const evaluate = expr => new Promise((res, rej) => {
    const id = ++seq;
    const h = ev => {
      const m = JSON.parse(ev.data);
      if (m.id !== id) return;
      ws.removeEventListener('message', h);
      if (m.result && m.result.exceptionDetails) rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 500)));
      else res(m.result && m.result.result && m.result.result.value);
    };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    setTimeout(() => rej(new Error('evaluate timeout')), 30000);
  });
  const man = JSON.parse(readFileSync(EXT + '/manifest.json', 'utf8'));
  eq('manifest uses WithHostAccess, not plain DNR',
    man.permissions.filter(p => p.startsWith('declarativeNetRequest')),
    ['declarativeNetRequestWithHostAccess']);
  const warnings = await evaluate(`new Promise(r => chrome.management.getPermissionWarningsByManifest(${JSON.stringify(JSON.stringify(man))}, r))`);
  console.log('install warnings:', JSON.stringify(warnings));
  eq('no "Block content on any page" warning', warnings.includes('Block content on any page'), false);
  eq('<all_urls> not granted in fresh profile (guarded tab stays closed)',
    await evaluate(`chrome.permissions.contains({origins:['<all_urls>']})`), false);
  eq('private IP range is not a valid match pattern',
    await evaluate(`chrome.permissions.contains({origins:['http://192.168.*/*']}).then(()=>'valid').catch(e=>'invalid')`),
    'invalid');
  const { privateHostDnrRegexFilters, privateBlockResourceTypeLists } = await import('../src/shared/site-access.js');
  const filters = JSON.stringify(privateHostDnrRegexFilters());
  const rtLists = JSON.stringify(privateBlockResourceTypeLists());
  const guardedFetch = path => evaluate(`(async () => {
    const filters = ${filters};
    const base = 230000000 + Math.floor(Math.random() * 1000000);
    // Install like the worker: most-complete resourceTypes list
    // first, fall through on unknown-enum rejection.
    let addRules = null, installedTypes = null;
    for (const resourceTypes of ${rtLists}) {
      const rules = filters.map((regexFilter, i) => ({ id: base + i, priority: 1,
        action: { type: 'block' },
        condition: { regexFilter, isUrlFilterCaseSensitive: false, tabIds: [-1], resourceTypes } }));
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
        addRules = rules; installedTypes = resourceTypes; break;
      } catch (e) { globalThis.__ctRuleErr = String((e && e.message) || e); }
    }
    if (!addRules) return 'RULE-INSTALL-FAILED: ' + (globalThis.__ctRuleErr || '');
    globalThis.__ctInstalledTypes = installedTypes;
    let r;
    try { const res = await fetch('http://cdn.example.com:${PORT}${path}'); r = 'status ' + res.status; }
    catch (e) { r = 'ERR'; }
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: addRules.map(x => x.id) }).catch(() => {});
    return r;
  })()`);
  hits = {};
  console.log('loopback redirect:', await guardedFetch('/redir-127'), JSON.stringify(hits));
  eq('private loopback GET hits = 0', Object.keys(hits).filter(k => k.includes('/private-hit')).length, 0);
  hits = {};
  console.log('public redirect:', await guardedFetch('/redir-public'), JSON.stringify(hits));
  eq('public redirect still loads', Object.values(hits).reduce((a, b) => a + b, 0), 2);
  hits = {};
  console.log('router.local redirect (documented gap, tab gate covers it):',
    await guardedFetch('/redir-router'), JSON.stringify(hits));
  eq('rule install succeeded with a complete list', await evaluate(`Array.isArray(globalThis.__ctInstalledTypes) && globalThis.__ctInstalledTypes.includes('websocket')`), true);
  console.log('installed resourceTypes:', await evaluate(`JSON.stringify(globalThis.__ctInstalledTypes)`));
  // Private websocket: regex + resourceTypes cover ws/wss (unit
  // test), but DNR-with-host-access only acts with host access to
  // the ws URL — manifest grants are http:// loopback, and the
  // guarded tab only opens under <all_urls>, which a fresh headless
  // profile cannot grant. Live ws block is therefore unverified
  // here; do not claim it.
  console.log('note: private ws/wss covered by regex+resourceTypes unit test; live block needs <all_urls> grant, unverified headless');
  ws.close();
} finally {
  chrome.kill();
  server.close();
}
console.log(failures ? `\n${failures} FAIL` : '\nALL PASS');
process.exit(failures ? 1 : 0);
