// Headless proof (re-audit rounds 5-6): DNS rebinding — a public
// hostname resolving to 127.0.0.1 — cannot make the extension
// request the local service cross-host, on any path, while an
// intended split-DNS LAN hostname works for its exact host:
// - worker fetch (fetchWithRedirectGuard): targetAddressSpace
//   'public' on every hop; browser refuses private resolved IP
//   pre-send. Control plain fetch DOES hit (proves the harness
//   name really resolves local).
// - pre-translate next-page fetch: same guard function.
// - page-context fetch (content script): same option spread in.
// - guarded tab navigation: DNR cannot see resolved IPs, so the
//   tab only opens for a public page on Chromium with Local
//   Network Access + allow-all grant; LNA blocks the navigation
//   itself (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS).
// Public-resolved success cannot be served from this harness
// (any local server is loopback/private by definition, and the
// VM proxy cannot be used by headless Chrome here), so it is
// proven by unit fetchImpl: a public 200 passes through with
// targetAddressSpace:'public' on the init, per spec a declared
// 'public' request to a public resolved address is a normal
// fetch (Chrome intent-to-ship: declaration verified against
// resolved address, mismatch blocked).
// Residual: browsers without targetAddressSpace (Chrome <142,
// old Firefox) ignore the option; hostname/redirect checks
// remain, rebinding there relies on that browser's own
// PNA/LNA. Firefox tab path is closed for public pages
// (hasChromiumLocalNetworkGuard false) — fail soft/page fetch.
// Run: ./build.sh chrome && node hidden-audit/dns-rebinding-test.mjs
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
const CHROME = '/opt/meta-chromium/chrome';
const EXT = new URL('../dist/chrome', import.meta.url).pathname;
const PROFILE = '/tmp/ct-rebind-profile';
const POLICY_FILE = '/var/lib/hatch-browser/rootfs-base/usr/share/hatch/chromium/webgl-allowed-domains.txt';
const policyFlags = existsSync(POLICY_FILE) ? [
  `--hatch-webgl-allowed-domains-file=${POLICY_FILE}`,
  `--hatch-webgl-allowed-domains-sha256=${createHash('sha256').update(readFileSync(POLICY_FILE)).digest('hex')}`,
] : [];
let hits = [];
const server = http.createServer((req, res) => {
  hits.push(req.method + ' ' + req.headers.host + req.url);
  if (req.url.startsWith('/redir')) {
    res.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: '/private-hit' });
    res.end(); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
  res.end('<html><body>hi</body></html>');
});
await new Promise(r => server.listen(0, r));
const PORT = server.address().port;
let failures = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { console.log(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); failures++; }
  else console.log(`ok ${name}`);
};

// --- unit: guard init + public pass-through + tab gate logic ---
const { fetchWithRedirectGuard, hasChromiumLocalNetworkGuard } =
  await import('../src/shared/site-access.js');
{
  const inits = [];
  const okFetch = async (u, i) => {
    inits.push(i);
    if (u.endsWith('/redir')) return { status: 302, type: 'basic',
      headers: { get: h => h === 'location' ? 'http://cdn.example.com/img.png' : null } };
    return { status: 200, type: 'basic', headers: { get: () => null } };
  };
  const res = await fetchWithRedirectGuard('http://cdn.example.com/redir', {},
    { fetchImpl: okFetch, what: 'image download' });
  eq('public-resolved fetch passes through (unit)', res.status, 200);
  eq('targetAddressSpace public on every hop',
    inits.map(i => i.targetAddressSpace), ['public', 'public']);
  const privInits = [];
  await fetchWithRedirectGuard('http://127.0.0.1:1234/x', {},
    { sourceHost: '127.0.0.1', fetchImpl: async (u, i) => { privInits.push(i);
      return { status: 200, type: 'basic', headers: { get: () => null } }; } });
  eq('same-host private fetch carries no address-space pin',
    privInits.map(i => i.targetAddressSpace || null), [null]);
  // private page, cross-host public target: pinned (no blanket)
  const crossInits = [];
  await fetchWithRedirectGuard('http://cdn.example.com/x', {},
    { sourceHost: '192.168.1.10', fetchImpl: async (u, i) => { crossInits.push(i);
      return { status: 200, type: 'basic', headers: { get: () => null } }; } });
  eq('private page cross-host fetch pinned public',
    crossInits.map(i => i.targetAddressSpace || null), ['public']);
}
eq('tab gate closed without Chromium LNA (node: no Request/navigator)',
  hasChromiumLocalNetworkGuard(), false);
// wiring: content fetches spread the option, SW gate consulted
const contentSrc = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
eq('content image+next fetches use pageFetchGuarded',
  (contentSrc.match(/pageFetchGuarded\(/g) || []).length >= 3, true);
eq('content guard pins cross-host only',
  /sameHost \? \{\} : \{ targetAddressSpace: 'public' \}/.test(contentSrc), true);
eq('no allowPrivate blanket anywhere in src',
  /allowPrivate/.test(contentSrc), false);
const swSrc = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
eq('openGuardedTab consults Chromium LNA gate',
  /openGuardedTab[\s\S]{0,400}hasChromiumLocalNetworkGuard\(\)/.test(swSrc), true);
eq('pre-translate next fetch uses the guard',
  /fetchWithRedirectGuard\(nextUrl/.test(swSrc), true);
eq('no allowPrivate/pagePrivate blanket in worker',
  /allowPrivate|pagePrivate/.test(swSrc), false);
eq('worker guard call sites pass sourceHost',
  (swSrc.match(/sourceHost/g) || []).length >= 10, true);

// --- live Chrome: rebinding name mapped to 127.0.0.1 ---
rmSync(PROFILE, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new', '--no-sandbox', '--no-proxy-server', '--disable-gpu', '--disable-dev-shm-usage',
  `--user-data-dir=${PROFILE}`, '--remote-debugging-port=19227',
  `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check',
  '--host-resolver-rules=MAP rebind.example.com 127.0.0.1, MAP lan.example.com 127.0.0.1, MAP other.example.com 127.0.0.1',
  ...policyFlags,
], { stdio: 'ignore', env: { ...process.env, http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '', all_proxy: '', ALL_PROXY: '' } });
const getJson = p => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: 19227, path: p }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => res(JSON.parse(d)));
  }).on('error', rej);
});
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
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
  return { ws, evaluate };
}
try {
  await sleep(4000);
  const targets = await getJson('/json/list');
  const sw = targets.find(t => t.type === 'service_worker' && t.url.includes('service-worker.js'));
  if (!sw) throw new Error('service worker not found');
  const { ws, evaluate } = await connect(sw.webSocketDebuggerUrl);
  eq('targetAddressSpace supported', await evaluate(`'targetAddressSpace' in Request.prototype`), true);
  // dynamic import() is disallowed in a service worker scope, so
  // the shipped guard module is exercised from an extension page
  // (same code, same fetch stack); the worker wiring is asserted
  // by the source checks above.
  await evaluate(`chrome.tabs.create({url:chrome.runtime.getURL('src/ui/welcome.html'),active:true}).then(t=>t.id)`);
  await sleep(2000);
  const extTargets = await getJson('/json/list');
  const extPage = extTargets.find(t => t.type === 'page' && t.url.includes('welcome.html'));
  if (!extPage) throw new Error('extension page target not found');
  const ec = await connect(extPage.webSocketDebuggerUrl);
  const extEval = ec.evaluate;
  eq('Chromium LNA gate true in extension context',
    await extEval(`import(chrome.runtime.getURL('src/shared/site-access.js')).then(m => m.hasChromiumLocalNetworkGuard())`), true);
  const guard = (path, what) => extEval(
    `import(chrome.runtime.getURL('src/shared/site-access.js'))
       .then(m => m.fetchWithRedirectGuard('http://rebind.example.com:${PORT}${path}', {},
         { what: ${JSON.stringify(what)}, sourceHost: 'manga.example.com' }))
       .then(r => 'status ' + r.status).catch(e => 'ERR ' + e.message)`);
  const guardUrl = (url, sourceHost) => extEval(
    `import(chrome.runtime.getURL('src/shared/site-access.js'))
       .then(m => m.fetchWithRedirectGuard(${JSON.stringify(url)}, {},
         { what: 'image download', sourceHost: ${JSON.stringify(sourceHost)} }))
       .then(r => 'status ' + r.status).catch(e => 'ERR ' + e.message)`);
  hits = [];
  console.log('control plain SW fetch:', await evaluate(
    `fetch('http://rebind.example.com:${PORT}/control').then(r => 'status ' + r.status).catch(e => 'ERR')`),
    JSON.stringify(hits));
  eq('control: plain fetch DOES hit local server (name resolves local)', hits.length, 1);
  hits = [];
  console.log('worker guard direct:', await guard('/img.png', 'image download'), JSON.stringify(hits));
  eq('worker fetch rebinding hits = 0', hits.length, 0);
  hits = [];
  console.log('worker guard redirect:', await guard('/redir', 'image download'), JSON.stringify(hits));
  eq('worker fetch rebinding redirect hits = 0', hits.length, 0);
  hits = [];
  console.log('pre-translate next guard:', await guard('/next', 'next page fetch'), JSON.stringify(hits));
  eq('pre-translate next rebinding hits = 0', hits.length, 0);
  // round 6: intended split-DNS LAN hostname, exact host works
  hits = [];
  console.log('same-host LAN hostname:', await guardUrl(`http://lan.example.com:${PORT}/img.png`, 'lan.example.com'), JSON.stringify(hits));
  eq('same-host LAN hostname hits = 1 (works)', hits.length, 1);
  // LAN source, cross-host rebinding target: pinned, 0 hits
  hits = [];
  console.log('LAN source cross rebinding:', await guardUrl(`http://other.example.com:${PORT}/img.png`, 'lan.example.com'), JSON.stringify(hits));
  eq('LAN source cross-host rebinding hits = 0', hits.length, 0);
  // private source, same host works; cross private blocked
  hits = [];
  console.log('private same-host:', await guardUrl(`http://127.0.0.1:${PORT}/img.png`, '127.0.0.1'), JSON.stringify(hits));
  eq('private same-host hits = 1 (works)', hits.length, 1);
  hits = [];
  console.log('private cross private:', await guardUrl(`http://localhost:${PORT}/img.png`, '127.0.0.1'), JSON.stringify(hits));
  eq('private page cross-host private hits = 0', hits.length, 0);
  // page-context fetch mechanism (page served from loopback so it
  // can load; the option is what the content script spreads in
  // for a public page)
  hits = [];
  await evaluate(`chrome.tabs.create({url:'http://127.0.0.1:${PORT}/page',active:true}).then(t=>t.id)`);
  await sleep(2000);
  const t2 = await getJson('/json/list');
  const page = t2.find(t => t.type === 'page' && t.url.includes('/page'));
  if (!page) throw new Error('page target not found');
  const pc = await connect(page.webSocketDebuggerUrl);
  hits = [];
  console.log('page fetch tas-public:', await pc.evaluate(
    `fetch('http://rebind.example.com:${PORT}/q',{targetAddressSpace:'public',redirect:'follow'})
       .then(r => 'status ' + r.status).catch(e => 'ERR ' + e.message)`), JSON.stringify(hits));
  eq('page fetch rebinding hits = 0', hits.length, 0);
  // Same-host page fetch mechanism: the harness tab to a local
  // server lands on an error page (see guarded-tab test), so the
  // unpinned manual fetch is exercised from the extension page;
  // content wiring to pageFetchGuarded is source-asserted above.
  hits = [];
  console.log('same-host unpinned manual fetch:', await extEval(
    `fetch('http://lan.example.com:${PORT}/q',{redirect:'manual'})
       .then(r => 'status ' + r.status).catch(e => 'ERR ' + e.message)`), JSON.stringify(hits));
  eq('same-host unpinned fetch hits = 1 (works)', hits.length, 1);
  pc.ws.close();
  // DNR: exact-host allow (priority 2) beats private block for
  // the source host only; cross-host private stays blocked.
  {
    const { privateHostDnrRegexFilters, sameHostDnrAllowRegexFilter, privateBlockResourceTypeLists } =
      await import('../src/shared/site-access.js');
    const filters = privateHostDnrRegexFilters();
    const allow = sameHostDnrAllowRegexFilter('127.0.0.1');
    const rt = privateBlockResourceTypeLists()[1]; // chrome list
    const base = 220000000 + Math.floor(Math.random() * 1000000);
    const rules = filters.map((regexFilter, i) => ({ id: base + i, priority: 1,
      action: { type: 'block' },
      condition: { regexFilter, isUrlFilterCaseSensitive: false, tabIds: [-1], resourceTypes: rt } }));
    rules.push({ id: base + filters.length, priority: 2, action: { type: 'allow' },
      condition: { regexFilter: allow, isUrlFilterCaseSensitive: false, tabIds: [-1], resourceTypes: rt } });
    await evaluate(`chrome.declarativeNetRequest.updateSessionRules({addRules:${JSON.stringify(rules)}}).then(()=>'ok')`);
    try {
      hits = [];
      console.log('DNR same-host allow fetch:', await evaluate(
        `fetch('http://127.0.0.1:${PORT}/img.png').then(r=>'status '+r.status).catch(e=>'ERR')`), JSON.stringify(hits));
      eq('DNR exact-host allow hits = 1', hits.length, 1);
      hits = [];
      console.log('DNR cross private fetch:', await evaluate(
        `fetch('http://localhost:${PORT}/img.png').then(r=>'status '+r.status).catch(e=>'ERR')`), JSON.stringify(hits));
      eq('DNR cross-host private hits = 0', hits.length, 0);
    } finally {
      await evaluate(`chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:${JSON.stringify(rules.map(r => r.id))}}).then(()=>'ok')`);
    }
  }
  // guarded-tab navigation itself: LNA blocks it pre-send
  hits = [];
  await evaluate(`chrome.tabs.create({url:'http://rebind.example.com:${PORT}/tabnav',active:false}).then(t=>t.id)`);
  await sleep(2500);
  console.log('tab navigation hits:', JSON.stringify(hits));
  eq('guarded tab rebinding navigation hits = 0', hits.length, 0);
  const man = JSON.parse(readFileSync(EXT + '/manifest.json', 'utf8'));
  const warnings = await evaluate(`new Promise(r => chrome.management.getPermissionWarningsByManifest(${JSON.stringify(JSON.stringify(man))}, r))`);
  console.log('install warnings:', JSON.stringify(warnings));
  eq('no "Block content on any page" warning', warnings.includes('Block content on any page'), false);
  ec.ws.close();
  ws.close();
} finally {
  chrome.kill();
  server.close();
}
console.log(failures ? `\n${failures} FAIL` : '\nALL PASS');
process.exit(failures ? 1 : 0);
