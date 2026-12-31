// Pill Cancel (James approved preview 2026-12-31): Cancel button
// pinned to the live status pill's top-right corner, fixed-width
// row, message wraps left/below, red #8c2f2f, cancels this tab's
// current run/pre like popup Cancel.
// Run: node hidden-audit/pill-cancel-test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');

// Real pillProgress: capture the HTML it hands to showPill.
const a = content.indexOf('function pillProgress(');
const b = content.indexOf('\n  // ------------------------------------------------------------ completion chime', a);
if (a < 0 || b < 0) throw new Error('extract pillProgress failed');
let pillHtml = '', pillSticky = null;
const sandbox = {
  esc: (s) => String(s),
  stageLabel: (s) => s,
  showPill: (html, sticky) => { pillHtml = html; pillSticky = sticky; },
  chrome: { i18n: { getMessage: (k) => (k === 'cancel' ? 'Cancel' : '') } },
};
vm.createContext(sandbox);
vm.runInContext(content.slice(a, b) + '\nglobalThis.__run = pillProgress;', sandbox);
sandbox.__run('translate', 0.42);
check('fixed-width flex row, top-aligned', pillHtml.startsWith(
  '<span style="display:flex;align-items:flex-start;gap:8px;width:min(312px,calc(100vw - 60px))">'));
check('message column wraps left', pillHtml.includes(
  '<span style="flex:1;min-width:0;overflow-wrap:anywhere">Comic Translate 4 Free — translate 42%</span>'));
check('Cancel pinned right, never shrinks', pillHtml.includes(
  '<button id="ct-pill-cancel" style="flex:none;margin-left:auto;'));
check('Cancel after progress text', pillHtml.indexOf('42%') < pillHtml.indexOf('id="ct-pill-cancel"'));
check('Cancel red #8c2f2f', pillHtml.includes('background:#8c2f2f'));
check('Cancel label from locale key', pillHtml.includes('>Cancel</button>'));
check('progress pill sticky', pillSticky === true);

// Real bindPillButtons: click sends tab-scoped cancel, disables,
// re-enables only when the worker does not confirm.
const c = content.indexOf('function bindPillButtons(');
const d = content.indexOf('\n  // Stage labels', c);
if (c < 0 || d < 0) throw new Error('extract bindPillButtons failed');
const sent = [];
let reply = { ok: true };
const btn = { disabled: false, style: {}, onclick: null };
const pill = { style: {}, querySelector: (sel) => (sel === '#ct-pill-cancel' ? btn : null) };
const sandbox2 = {
  chrome: {
    runtime: {
      lastError: null,
      sendMessage: (msg, cb) => { sent.push(msg); cb(reply); },
    },
  },
  pillDeniedLabel: () => 'denied',
};
vm.createContext(sandbox2);
vm.runInContext(content.slice(c, d) + '\nglobalThis.__bind = bindPillButtons;', sandbox2);
sandbox2.__bind(pill, null);
check('cancel handler bound', typeof btn.onclick === 'function');
btn.onclick({ preventDefault() {} });
check('click sends ct/cancel-run, no tabId (sender tab inferred)',
  sent.length === 1 && sent[0].type === 'ct/cancel-run' && !('tabId' in sent[0]));
check('button stays disabled after confirmed cancel', btn.disabled === true);
reply = null;
btn.disabled = false;
btn.onclick({ preventDefault() {} });
check('no confirmation re-enables button', btn.disabled === false);

// Terminal pills carry no Cancel: only pillProgress adds the button.
check('only one ct-pill-cancel creation site',
  (content.match(/id="ct-pill-cancel"/g) || []).length === 1);
check('showPill re-binds buttons (re-shown pill Cancel stays live)',
  content.includes('bindPillButtons(p, null); // live progress pill'));

console.log(failures ? failures + ' FAIL' : 'ALL PASS');
process.exit(failures ? 1 : 0);
